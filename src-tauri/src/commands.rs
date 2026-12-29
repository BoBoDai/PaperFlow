//! IPC commands: the frontend's sole entry point into Rust.
//!
//! Every command stays thin: parse inputs -> delegate to `paperflow-usecases`
//! or `AppState` -> return result. Errors are never masked with empty values.

use std::future::Future;

use crate::AppState;
use crate::settings::{LlmProbeInput, LlmSettingsInput, LlmSettingsView};
use crate::tasks::TaskRegistry;
use paperflow_adapters::{
    ConnectionTestResult, LlmConfig, LlmEndpointError, LlmErrorKind, LlmModelList,
    OpenAiCompatibleClient, PageTranslationProvider, ProviderProfileInfo, provider_catalog,
};
use paperflow_core::{
    CitationGraph, FeedPage, LibraryFilter, LibraryPaper, OutputLanguage, PageTranslation,
    PageTranslationEngine, Paper, PaperNote, PaperState, QaRequest, QaResponse, ReviewContext,
    ReviewRequest, ReviewResult, SearchResponse, Source, Summary, TranslatePageRequest,
    TranslateRequest, TranslatedBlock, Translation, TranslationLanguage, TrendingPeriod,
    TrendingResponse, TrendingSource,
};
use tauri::State;

type IpcResult<T> = std::result::Result<T, String>;

fn to_ipc(e: paperflow_core::Error) -> String {
    tracing::error!(error = %e, "usecase failed");
    e.to_string()
}

struct TaskGuard<'a> {
    tasks: &'a TaskRegistry,
    id: String,
    token: u64,
    abort_handle: tokio::task::AbortHandle,
    completed: bool,
}

impl Drop for TaskGuard<'_> {
    fn drop(&mut self) {
        if !self.completed {
            self.abort_handle.abort();
        }
        self.tasks.remove(&self.id, self.token);
    }
}

/// Run a long-lived async command on a spawned task registered under
/// `request_id` (when provided) so [`cancel_request`] can abort it immediately
/// and drop the underlying HTTP stream.
async fn run_cancellable<T, Fut>(
    tasks: &TaskRegistry,
    request_id: Option<String>,
    future: Fut,
) -> IpcResult<T>
where
    T: Send + 'static,
    Fut: Future<Output = IpcResult<T>> + Send + 'static,
{
    let Some(id) = request_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    else {
        return future.await;
    };

    let handle = tokio::spawn(future);
    let abort_handle = handle.abort_handle();
    let token = tasks.register(id.clone(), abort_handle.clone());
    let mut guard = TaskGuard {
        tasks,
        id,
        token,
        abort_handle,
        completed: false,
    };

    let outcome = handle.await;
    guard.completed = true;

    match outcome {
        Ok(result) => result,
        Err(join_error) if join_error.is_cancelled() => Err("请求已取消".into()),
        Err(join_error) => Err(format!("任务异常终止: {join_error}")),
    }
}

async fn run_store<T, F>(f: F) -> IpcResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> paperflow_core::Result<T> + Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| format!("存储任务异常终止: {e}"))?
        .map_err(to_ipc)
}

/// Abort an in-flight streaming, review, or PDF download command.
#[tauri::command]
pub fn cancel_request(state: State<'_, AppState>, request_id: String) -> bool {
    let trimmed = request_id.trim();
    if trimmed.is_empty() {
        return false;
    }
    state.tasks.cancel(trimmed)
}

/// Search papers across arXiv / OpenAlex.
#[tauri::command]
pub async fn search_papers(
    state: State<'_, AppState>,
    query: String,
    limit: Option<usize>,
) -> IpcResult<SearchResponse> {
    state
        .app
        .search_papers(&query, limit.unwrap_or(10))
        .await
        .map_err(to_ipc)
}

/// Interest-based feed pinned to `source` when paginating past page 1.
#[tauri::command]
pub async fn browse_feed(
    state: State<'_, AppState>,
    interests: Vec<String>,
    offset: Option<usize>,
    limit: Option<usize>,
    source: Option<Source>,
) -> IpcResult<FeedPage> {
    state
        .app
        .browse_feed_with_source(
            &interests,
            offset.unwrap_or(0),
            limit.unwrap_or(paperflow_usecases::FEED_DEFAULT_LIMIT),
            source,
        )
        .await
        .map_err(to_ipc)
}

/// Fetch daily, weekly, or monthly best papers from Hugging Face Daily Papers or OpenAlex.
#[tauri::command]
pub async fn fetch_trending_papers(
    state: State<'_, AppState>,
    source: TrendingSource,
    period: TrendingPeriod,
    limit: Option<usize>,
) -> IpcResult<TrendingResponse> {
    paperflow_usecases::fetch_trending_papers(
        state.huggingface.as_ref(),
        &state.app.openalex,
        source,
        period,
        limit.unwrap_or(paperflow_usecases::TRENDING_DEFAULT_LIMIT),
    )
    .await
    .map_err(to_ipc)
}

/// Resolve referenced and citing papers for `paper` via OpenAlex.
#[tauri::command]
pub async fn fetch_paper_citations(
    state: State<'_, AppState>,
    paper: Paper,
    limit: Option<usize>,
) -> IpcResult<CitationGraph> {
    paperflow_usecases::fetch_paper_citations(
        &state.app.openalex,
        &paper,
        limit.unwrap_or(paperflow_usecases::CITATIONS_DEFAULT_LIMIT),
    )
    .await
    .map_err(to_ipc)
}

/// Streaming paper summary: deltas via Channel, structured summary as return.
#[tauri::command]
pub async fn summarize_paper_stream(
    state: State<'_, AppState>,
    paper: Paper,
    on_event: tauri::ipc::Channel<String>,
    request_id: Option<String>,
    language: Option<OutputLanguage>,
) -> IpcResult<Summary> {
    let app = state.app.clone();
    let store = state.store.clone();
    let channel = on_event.clone();
    let language = language.unwrap_or_default();

    run_cancellable(&state.tasks, request_id, async move {
        let paper_id = paper.id.clone();
        let summary = app
            .summarize_stream_with_language(&paper, language, move |delta| {
                if let Err(error) = channel.send(delta) {
                    tracing::debug!(%error, "summary stream channel closed");
                }
            })
            .await
            .map_err(to_ipc)?;

        let summary_for_cache = summary.clone();
        let cache_result = tokio::task::spawn_blocking(move || {
            store.put_cached_summary(&paper_id, &summary_for_cache)
        })
        .await;
        match cache_result {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                tracing::warn!(%error, "failed to cache summary in SQLite");
            }
            Err(error) => {
                tracing::warn!(%error, "summary cache task panicked");
            }
        }

        Ok(summary)
    })
    .await
}

/// Streaming Q&A: deltas via Channel, full response as return value.
#[tauri::command]
pub async fn ask_paper_stream(
    state: State<'_, AppState>,
    request: QaRequest,
    on_event: tauri::ipc::Channel<String>,
    request_id: Option<String>,
) -> IpcResult<QaResponse> {
    let app = state.app.clone();
    let channel = on_event.clone();

    run_cancellable(&state.tasks, request_id, async move {
        app.ask_paper_stream(request, move |delta| {
            if let Err(error) = channel.send(delta) {
                tracing::debug!(%error, "Q&A stream channel closed");
            }
        })
        .await
        .map_err(to_ipc)
    })
    .await
}

/// Streaming translation: deltas via Channel, full result as return value.
#[tauri::command]
pub async fn translate_text_stream(
    state: State<'_, AppState>,
    request: TranslateRequest,
    on_event: tauri::ipc::Channel<String>,
    request_id: Option<String>,
) -> IpcResult<Translation> {
    let app = state.app.clone();
    let channel = on_event.clone();

    run_cancellable(&state.tasks, request_id, async move {
        app.translate_text_stream(request, move |delta| {
            if let Err(error) = channel.send(delta) {
                tracing::debug!(%error, "translation stream channel closed");
            }
        })
        .await
        .map_err(to_ipc)
    })
    .await
}

/// Toggle direct connections for arXiv/OpenAlex (bypassing the system proxy).
#[tauri::command]
pub fn set_academic_direct(state: State<'_, AppState>, direct: bool) -> IpcResult<()> {
    state
        .settings
        .set_academic_direct(direct)
        .map_err(|error| error.to_string())?;

    state.app.arxiv.set_direct(direct);
    state.app.openalex.set_direct(direct);

    Ok(())
}

/// Critical review: three orthogonal lenses review independently and return
/// structured results plus an aggregate verdict.
#[tauri::command]
pub async fn review_paper(
    state: State<'_, AppState>,
    request: ReviewRequest,
    request_id: Option<String>,
) -> IpcResult<ReviewResult> {
    let app = state.app.clone();
    let store = state.store.clone();
    run_cancellable(&state.tasks, request_id, async move {
        let review = app.review_paper(request).await.map_err(to_ipc)?;
        let review_for_cache = review.clone();
        let cache_result =
            tokio::task::spawn_blocking(move || store.put_cached_review(&review_for_cache)).await;
        match cache_result {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                tracing::warn!(%error, paper_id = %review.paper_id, "failed to cache review in SQLite");
            }
            Err(error) => {
                tracing::warn!(%error, paper_id = %review.paper_id, "review cache task panicked");
            }
        }
        Ok(review)
    })
    .await
}

/// Toggle bookmark/saved state for a paper in the local SQLite library.
#[tauri::command]
pub async fn toggle_save_paper(state: State<'_, AppState>, paper: Paper) -> IpcResult<bool> {
    let store = state.store.clone();
    run_store(move || store.toggle_saved(&paper)).await
}

/// Mark a paper as read or unread in the local SQLite library.
#[tauri::command]
pub async fn set_paper_read(
    state: State<'_, AppState>,
    paper: Paper,
    read: bool,
) -> IpcResult<()> {
    let store = state.store.clone();
    run_store(move || store.set_read(&paper, read)).await
}

/// Persist the last visited PDF page for a paper.
#[tauri::command]
pub async fn set_paper_progress(
    state: State<'_, AppState>,
    paper: Paper,
    page: usize,
) -> IpcResult<()> {
    let store = state.store.clone();
    run_store(move || store.set_last_page(&paper, page)).await
}

/// Return the last visited PDF page for a paper, if saved.
#[tauri::command]
pub async fn get_paper_progress(
    state: State<'_, AppState>,
    paper_id: String,
) -> IpcResult<Option<usize>> {
    let store = state.store.clone();
    run_store(move || store.get_last_page(&paper_id)).await
}

/// List all saved excerpts and notes for a paper, newest first.
#[tauri::command]
pub async fn list_paper_notes(
    state: State<'_, AppState>,
    paper_id: String,
) -> IpcResult<Vec<PaperNote>> {
    let store = state.store.clone();
    run_store(move || store.list_notes(&paper_id)).await
}

/// Add an excerpt or note to a paper in the local SQLite library.
#[tauri::command]
pub async fn add_paper_note(
    state: State<'_, AppState>,
    paper: Paper,
    page: Option<usize>,
    quote: String,
    note: String,
) -> IpcResult<PaperNote> {
    let store = state.store.clone();
    run_store(move || store.add_note(&paper, page, &quote, &note)).await
}

/// Delete a saved paper note by ID.
#[tauri::command]
pub async fn delete_paper_note(state: State<'_, AppState>, note_id: i64) -> IpcResult<()> {
    let store = state.store.clone();
    run_store(move || store.delete_note(note_id)).await
}

/// Permanently remove a paper and its notes/caches from the local library.
#[tauri::command]
pub async fn delete_library_paper(state: State<'_, AppState>, paper_id: String) -> IpcResult<()> {
    let store = state.store.clone();
    run_store(move || store.delete_paper(&paper_id)).await
}

/// Look up persisted saved/read flags for a list of paper IDs.
#[tauri::command]
pub async fn get_paper_states(
    state: State<'_, AppState>,
    ids: Vec<String>,
) -> IpcResult<Vec<PaperState>> {
    let store = state.store.clone();
    run_store(move || store.get_states(&ids)).await
}

/// Browse or search the local paper library (titles, abstracts, and notes).
#[tauri::command]
pub async fn list_library(
    state: State<'_, AppState>,
    filter: LibraryFilter,
    query: Option<String>,
    limit: Option<usize>,
) -> IpcResult<Vec<LibraryPaper>> {
    let store = state.store.clone();
    let limit = limit.unwrap_or(150);
    run_store(move || store.list_library(filter, query.as_deref(), limit)).await
}

/// Return a cached summary for the active model, output language, and prompt version.
#[tauri::command]
pub async fn get_cached_summary(
    state: State<'_, AppState>,
    paper_id: String,
    language: Option<OutputLanguage>,
) -> IpcResult<Option<Summary>> {
    let model = state
        .settings
        .shared()
        .read()
        .map(|config| config.cache_model_key())
        .unwrap_or_default();
    if model.trim().is_empty() {
        return Ok(None);
    }
    let prompt_version = Summary::prompt_version_for(language.unwrap_or_default());
    let store = state.store.clone();
    run_store(move || store.get_cached_summary(&paper_id, &model, prompt_version)).await
}

/// Return a cached complete review for the active model, context, language, and prompt version.
#[tauri::command]
pub async fn get_cached_review(
    state: State<'_, AppState>,
    paper_id: String,
    context: ReviewContext,
    language: Option<OutputLanguage>,
) -> IpcResult<Option<ReviewResult>> {
    let model = state
        .settings
        .shared()
        .read()
        .map(|config| config.cache_model_key())
        .unwrap_or_default();
    if model.trim().is_empty() {
        return Ok(None);
    }
    let prompt_version = ReviewResult::prompt_version_for(language.unwrap_or_default());
    let store = state.store.clone();
    run_store(move || store.get_cached_review(&paper_id, context, &model, prompt_version)).await
}

struct FixedConfigPageTranslator<'a> {
    client: &'a OpenAiCompatibleClient,
    config: LlmConfig,
}

impl PageTranslationProvider for FixedConfigPageTranslator<'_> {
    async fn translate_blocks_stream(
        &self,
        blocks: &[paperflow_core::TranslateBlockInput],
        language: TranslationLanguage,
        on_block: &mut (dyn FnMut(TranslatedBlock) + Send),
    ) -> paperflow_core::Result<(Vec<TranslatedBlock>, String)> {
        self.client
            .translate_blocks_stream_with_config(&self.config, blocks, language, on_block)
            .await
    }
}

fn page_translation_cache_model(
    state: &AppState,
    engine: PageTranslationEngine,
    provider_id: Option<&str>,
) -> String {
    match engine {
        PageTranslationEngine::Fast => PageTranslation::FAST_MODEL.to_string(),
        PageTranslationEngine::Llm => state
            .settings
            .config_for_provider(provider_id)
            .map(|config| config.cache_model_key())
            .unwrap_or_default(),
    }
}

/// Return all cached page translations for the selected engine, model, and target language.
#[tauri::command]
pub async fn get_cached_page_translations(
    state: State<'_, AppState>,
    paper_id: String,
    language: Option<TranslationLanguage>,
    engine: Option<PageTranslationEngine>,
    provider_id: Option<String>,
) -> IpcResult<Vec<PageTranslation>> {
    let engine = engine.unwrap_or_default();
    let model = page_translation_cache_model(&state, engine, provider_id.as_deref());
    if model.trim().is_empty() {
        return Ok(Vec::new());
    }
    let prompt_version = PageTranslation::prompt_version_for(language.unwrap_or_default(), engine);
    let store = state.store.clone();
    tokio::task::spawn_blocking(move || {
        store.list_cached_page_translations(&paper_id, &model, prompt_version)
    })
    .await
    .map_err(|e| format!("cache query task failed: {e}"))?
    .map_err(to_ipc)
}

/// Clear cached page translations for the selected engine, model, and target language.
#[tauri::command]
pub async fn clear_cached_page_translations(
    state: State<'_, AppState>,
    paper_id: String,
    language: Option<TranslationLanguage>,
    engine: Option<PageTranslationEngine>,
    provider_id: Option<String>,
) -> IpcResult<()> {
    let engine = engine.unwrap_or_default();
    let model = page_translation_cache_model(&state, engine, provider_id.as_deref());
    if model.trim().is_empty() {
        return Ok(());
    }
    let prompt_version = PageTranslation::prompt_version_for(language.unwrap_or_default(), engine);
    let store = state.store.clone();
    tokio::task::spawn_blocking(move || {
        store.clear_cached_page_translations(&paper_id, &model, prompt_version)
    })
    .await
    .map_err(|e| format!("cache clear task failed: {e}"))?
    .map_err(to_ipc)
}

/// Translate one PDF page's extracted text blocks in-place, streaming each
/// completed block over `on_block` and persisting the result in SQLite.
#[tauri::command]
pub async fn translate_pdf_page(
    state: State<'_, AppState>,
    request: TranslatePageRequest,
    on_block: tauri::ipc::Channel<TranslatedBlock>,
    request_id: Option<String>,
) -> IpcResult<PageTranslation> {
    let app = state.app.clone();
    let fast = state.fast_translator.clone();
    let store = state.store.clone();
    let channel = on_block.clone();
    let override_config = if request.engine == PageTranslationEngine::Llm {
        request
            .provider_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .and_then(|id| state.settings.config_for_provider(Some(id)))
    } else {
        None
    };

    run_cancellable(&state.tasks, request_id, async move {
        let on_block_cb = move |block: TranslatedBlock| {
            if let Err(error) = channel.send(block) {
                tracing::debug!(%error, "page translation block channel closed");
            }
        };
        let translated = match override_config {
            Some(config) => {
                let translator = FixedConfigPageTranslator {
                    client: &app.llm,
                    config,
                };
                paperflow_usecases::translate_page_stream_with(
                    fast.as_ref(),
                    &translator,
                    request,
                    on_block_cb,
                )
                .await
                .map_err(to_ipc)?
            }
            None => app
                .translate_page_stream(fast.as_ref(), request, on_block_cb)
                .await
                .map_err(to_ipc)?,
        };
        if !translated.blocks.is_empty() && !translated.model.trim().is_empty() {
            let for_cache = translated.clone();
            let cache_result =
                tokio::task::spawn_blocking(move || store.put_cached_page_translation(&for_cache))
                    .await;
            match cache_result {
                Ok(Ok(())) => {}
                Ok(Err(error)) => {
                    tracing::warn!(%error, page = translated.page, "failed to cache page translation");
                }
                Err(error) => {
                    tracing::warn!(%error, page = translated.page, "page translation cache task panicked");
                }
            }
        }
        Ok(translated)
    })
    .await
}

/// Download a PDF and return raw bytes (`ArrayBuffer` in the frontend).
#[tauri::command]
pub async fn download_pdf(
    state: State<'_, AppState>,
    url: String,
    request_id: Option<String>,
) -> IpcResult<tauri::ipc::Response> {
    let pdf = state.pdf.clone();
    let bytes = run_cancellable(&state.tasks, request_id, async move {
        pdf.fetch(&url).await.map_err(to_ipc)
    })
    .await?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Read current LLM settings (API keys are redacted).
#[tauri::command]
pub fn get_llm_settings(state: State<'_, AppState>) -> IpcResult<LlmSettingsView> {
    Ok(state.settings.current_view())
}

/// Persist LLM settings. API keys are written only to the local credentials
/// store and are never logged or returned via IPC.
#[tauri::command]
pub fn save_llm_settings(
    state: State<'_, AppState>,
    settings: LlmSettingsInput,
) -> IpcResult<LlmSettingsView> {
    let saved = state.settings.save(&settings)?;
    tracing::info!(
        providers = saved.providers.len(),
        active_id = %saved.active_id,
        "LLM settings updated"
    );
    Ok(saved)
}

/// Built-in provider preset catalog.
#[tauri::command]
pub fn get_llm_provider_catalog() -> Vec<ProviderProfileInfo> {
    provider_catalog()
}

fn missing_config(message: String) -> LlmEndpointError {
    LlmEndpointError {
        kind: LlmErrorKind::MissingConfig,
        message,
        status: None,
        request_id: None,
        provider_message: None,
    }
}

/// Fetch available models for a provider; blank key reuses the saved key only
/// when `base_url` matches the persisted endpoint. Does not require a model ID.
#[tauri::command]
pub async fn fetch_llm_models(
    state: State<'_, AppState>,
    input: LlmProbeInput,
) -> std::result::Result<LlmModelList, LlmEndpointError> {
    let config = state
        .settings
        .resolve_probe(&input, false)
        .map_err(missing_config)?;

    state.app.llm.fetch_models(&config).await
}

/// Test a provider connection (endpoint + auth + model).
#[tauri::command]
pub async fn test_llm_connection(
    state: State<'_, AppState>,
    input: LlmProbeInput,
) -> std::result::Result<ConnectionTestResult, LlmEndpointError> {
    let config = state
        .settings
        .resolve_probe(&input, true)
        .map_err(missing_config)?;

    state.app.llm.test_connection(&config).await
}

/// Health check so the frontend can verify Tauri IPC connectivity.
#[tauri::command]
pub fn health() -> String {
    tracing::info!("frontend connected — IPC ready");
    format!("paperflow {} 就绪", env!("CARGO_PKG_VERSION"))
}
