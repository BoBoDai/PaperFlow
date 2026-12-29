//! PaperFlow desktop shell.
//!
//! Wires adapters into `AppState`, configures logging, and registers IPC
//! commands. Domain logic lives in `paperflow-usecases`.

mod commands;
mod credentials;
mod settings;
mod tasks;

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};

use paperflow_adapters::{
    ArxivHttpClient, GoogleFastTranslator, HuggingFaceDailyClient, OpenAiCompatibleClient,
    OpenAlexHttpClient, PaperStore, PdfFetcher, SqlitePaperStore,
};
use paperflow_usecases::App;
use settings::SettingsManager;
use tasks::TaskRegistry;
use tauri::Manager;

const MAX_LOG_FILE_BYTES: u64 = 5 * 1024 * 1024;
static LOG_FILE: OnceLock<Mutex<File>> = OnceLock::new();

/// Shared IPC application state.
pub struct AppState {
    pub app: Arc<App<ArxivHttpClient, OpenAiCompatibleClient, OpenAlexHttpClient>>,
    pub huggingface: Arc<HuggingFaceDailyClient>,
    pub fast_translator: Arc<GoogleFastTranslator>,
    pub settings: SettingsManager,
    pub pdf: Arc<PdfFetcher>,
    pub store: Arc<dyn PaperStore>,
    pub tasks: Arc<TaskRegistry>,
}

/// Writes tracing output to stderr and, once initialized in `setup`, also to
/// the platform log file so GUI launches on macOS/Windows/Linux retain
/// warnings and errors.
struct TeeWriter;

impl Write for TeeWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let _ = io::stderr().write_all(buf);
        if let Some(lock) = LOG_FILE.get()
            && let Ok(mut file) = lock.lock()
        {
            let _ = file.write_all(buf);
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        let _ = io::stderr().flush();
        if let Some(lock) = LOG_FILE.get()
            && let Ok(mut file) = lock.lock()
        {
            let _ = file.flush();
        }
        Ok(())
    }
}

fn init_file_logging(log_dir: &Path) {
    if fs::create_dir_all(log_dir).is_err() {
        return;
    }

    let log_path = log_dir.join("paperflow.log");
    if let Ok(meta) = fs::metadata(&log_path)
        && meta.len() >= MAX_LOG_FILE_BYTES
    {
        let rotated = log_dir.join("paperflow.log.1");
        let _ = fs::rename(&log_path, rotated);
    }

    let mut options = OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }

    if let Ok(file) = options.open(&log_path) {
        let _ = LOG_FILE.set(Mutex::new(file));
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tracing_subscriber::fmt()
        .with_ansi(false)
        .with_writer(|| TeeWriter)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "paperflow=debug,tauri=info".into()),
        )
        .init();

    tauri::Builder::default()
        .setup(|app| {
            if let Ok(log_dir) = app.path().app_log_dir() {
                init_file_logging(&log_dir);
            }

            let config_dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
            let settings = SettingsManager::load(config_dir.clone());

            let arxiv = ArxivHttpClient::new().map_err(|e| e.to_string())?;
            let openalex = OpenAlexHttpClient::new().map_err(|e| e.to_string())?;
            let huggingface = HuggingFaceDailyClient::new().map_err(|e| e.to_string())?;
            let fast_translator = GoogleFastTranslator::new().map_err(|e| e.to_string())?;
            arxiv.set_direct(settings.academic_direct());
            openalex.set_direct(settings.academic_direct());

            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| config_dir.clone());
            let store = Arc::new(
                SqlitePaperStore::open(data_dir.join("paperflow.db"))
                    .map_err(|e| e.to_string())?,
            );

            let pdf_cache_dir = app
                .path()
                .app_cache_dir()
                .map_err(|e| e.to_string())?
                .join("pdfs");
            let pdf = Arc::new(PdfFetcher::new(pdf_cache_dir).map_err(|e| e.to_string())?);
            let llm = OpenAiCompatibleClient::new(settings.shared()).map_err(|e| e.to_string())?;

            app.manage(AppState {
                app: Arc::new(App::new(arxiv, llm, openalex)),
                huggingface: Arc::new(huggingface),
                fast_translator: Arc::new(fast_translator),
                settings,
                pdf,
                store,
                tasks: Arc::new(TaskRegistry::default()),
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::search_papers,
            commands::browse_feed,
            commands::fetch_trending_papers,
            commands::fetch_paper_citations,
            commands::summarize_paper_stream,
            commands::health,
            commands::get_llm_settings,
            commands::save_llm_settings,
            commands::get_llm_provider_catalog,
            commands::fetch_llm_models,
            commands::test_llm_connection,
            commands::set_academic_direct,
            commands::ask_paper_stream,
            commands::translate_text_stream,
            commands::review_paper,
            commands::download_pdf,
            commands::cancel_request,
            commands::toggle_save_paper,
            commands::set_paper_read,
            commands::set_paper_progress,
            commands::get_paper_progress,
            commands::list_paper_notes,
            commands::add_paper_note,
            commands::delete_paper_note,
            commands::delete_library_paper,
            commands::get_paper_states,
            commands::list_library,
            commands::get_cached_summary,
            commands::get_cached_review,
            commands::get_cached_page_translations,
            commands::clear_cached_page_translations,
            commands::translate_pdf_page,
        ])
        .run(tauri::generate_context!())
        .expect("PaperFlow 启动失败");
}
