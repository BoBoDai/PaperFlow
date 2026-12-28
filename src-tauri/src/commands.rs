//! IPC commands: the frontend's sole entry point into Rust.
//!
//! Every command stays thin: parse inputs -> delegate to `paperflow-usecases`
//! or `AppState` -> return result. Errors are never masked with empty values.

use std::future::Future;

use crate::AppState;
use crate::settings::{LlmProbeInput, LlmSettingsInput, LlmSettingsView};
use crate::tasks::TaskRegistry;
use paperflow_adapters::{
    ConnectionTestResult, LlmEndpointError, LlmErrorKind, LlmModelList, ProviderProfileInfo,
    provider_catalog,
};
use paperflow_core::{
    FeedPage, FinalizeRequest, OpinionBatch, Paper, PersonaAnswer, PersonaChatRequest, QaRequest,
    QaResponse, ReviewRequest, ReviewResult, SearchResponse, Source, Summary, TranslateRequest,
    Translation,
};
use tauri::State;

type IpcResult<T> = std::result::Result<T, String>;

fn to_ipc(e: paperflow_core::Error) -> String {
    tracing::error!(error = %e, "usecase 失败");
    e.to_string()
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
    tasks.register(id.clone(), handle.abort_handle());
    let outcome = handle.await;
    tasks.remove(&id);

    match outcome {
        Ok(result) => result,
        Err(join_error) if join_error.is_cancelled() => Err("请求已取消".into()),
        Err(join_error) => Err(format!("任务异常终止: {join_error}")),
    }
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

/// Summarize a paper (non-streaming).
#[tauri::command]
pub async fn summarize_paper(state: State<'_, AppState>, paper: Paper) -> IpcResult<Summary> {
    state.app.summarize(&paper).await.map_err(to_ipc)
}

/// Streaming paper summary: deltas via Channel, structured summary as return.
#[tauri::command]
pub async fn summarize_paper_stream(
    state: State<'_, AppState>,
    paper: Paper,
    on_event: tauri::ipc::Channel<String>,
    request_id: Option<String>,
) -> IpcResult<Summary> {
    let app = state.app.clone();
    let channel = on_event.clone();

    run_cancellable(&state.tasks, request_id, async move {
        app.summarize_stream(&paper, move |delta| {
            if let Err(error) = channel.send(delta) {
                tracing::debug!(%error, "summary stream channel closed");
            }
        })
        .await
        .map_err(to_ipc)
    })
    .await
}

/// Answer a question over PDF context (non-streaming).
#[tauri::command]
pub async fn ask_paper(state: State<'_, AppState>, request: QaRequest) -> IpcResult<QaResponse> {
    state.app.ask_paper(request).await.map_err(to_ipc)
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

/// Translate a text selection into Simplified Chinese.
#[tauri::command]
pub async fn translate_text(
    state: State<'_, AppState>,
    request: TranslateRequest,
) -> IpcResult<Translation> {
    state.app.translate_text(request).await.map_err(to_ipc)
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

/// Round-table review: three personas review independently and return
/// structured results plus an aggregate verdict.
#[tauri::command]
pub async fn review_paper(
    state: State<'_, AppState>,
    request: ReviewRequest,
    request_id: Option<String>,
) -> IpcResult<ReviewResult> {
    let app = state.app.clone();
    run_cancellable(&state.tasks, request_id, async move {
        app.review_paper(request).await.map_err(to_ipc)
    })
    .await
}

/// Round-table group chat: streaming answer from one persona.
#[tauri::command]
pub async fn persona_chat_stream(
    state: State<'_, AppState>,
    request: PersonaChatRequest,
    on_event: tauri::ipc::Channel<String>,
    request_id: Option<String>,
) -> IpcResult<PersonaAnswer> {
    let app = state.app.clone();
    let channel = on_event.clone();

    run_cancellable(&state.tasks, request_id, async move {
        app.persona_chat_stream(request, move |delta| {
            if let Err(error) = channel.send(delta) {
                tracing::debug!(%error, "persona chat channel closed");
            }
        })
        .await
        .map_err(to_ipc)
    })
    .await
}

/// Collect three independent final opinions and aggregate them.
#[tauri::command]
pub async fn finalize_opinions(
    state: State<'_, AppState>,
    request: FinalizeRequest,
    request_id: Option<String>,
) -> IpcResult<OpinionBatch> {
    let app = state.app.clone();
    run_cancellable(&state.tasks, request_id, async move {
        app.finalize_opinions(request).await.map_err(to_ipc)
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
/// when `base_url` matches the persisted endpoint.
#[tauri::command]
pub async fn fetch_llm_models(
    state: State<'_, AppState>,
    input: LlmProbeInput,
) -> std::result::Result<LlmModelList, LlmEndpointError> {
    let config = state
        .settings
        .resolve_probe(&input)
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
        .resolve_probe(&input)
        .map_err(missing_config)?;

    state.app.llm.test_connection(&config).await
}

/// Health check so the frontend can verify Tauri IPC connectivity.
#[tauri::command]
pub fn health() -> String {
    tracing::info!("frontend connected — IPC ready");
    format!("paperflow {} 就绪", env!("CARGO_PKG_VERSION"))
}
