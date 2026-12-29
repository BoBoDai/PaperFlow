//! # paperflow-adapters
//!
//! External IO adapter layer. Each external dependency (arXiv, OpenAlex, LLM,
//! PDF fetching, SQLite storage) lives behind a trait or concrete adapter so
//! upper layers remain testable and transport-agnostic.

pub mod arxiv;
pub mod fast_translate;
pub mod huggingface;
pub mod llm;
pub mod openalex;
pub mod pdf;
pub mod search;
pub mod storage;

pub use arxiv::ArxivHttpClient;
pub use fast_translate::{FastBlockTranslator, GoogleFastTranslator};
pub use huggingface::{HuggingFaceDailyClient, TrendingFeed};
pub use pdf::PdfFetcher;
pub use llm::{
    base_url_host, normalize_base_url, normalize_cli_command, provider_catalog,
    ConnectionTestResult, EffectiveCapabilities, LlmCompat, LlmConfig, LlmEndpointError,
    LlmErrorKind, LlmModelList, LlmProvider, MaxTokensField, OpenAiCompatibleClient,
    PageTranslationProvider, ProviderProfileId, ProviderProfileInfo, ReviewProvider,
    ThinkingFormat, ThinkingMode,
};
pub use openalex::{CitationLookup, OpenAlexHttpClient};
pub use search::PaperSearch;
pub use storage::{PaperStore, SqlitePaperStore};
