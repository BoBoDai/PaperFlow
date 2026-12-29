//! LLM provider support.
//!
//! The adapter owns the OpenAI-compatible HTTP protocol, provider profiles,
//! prompt construction, and strict parsing of model output. Business rules
//! (budgets, fallbacks) stay in `paperflow-usecases`.

mod cli;
mod client;
mod config;
mod error;
mod parsing;
mod profiles;
mod prompts;
mod streaming;

#[cfg(test)]
mod tests;

use paperflow_core::{
    Answer, OutputLanguage, Paper, PersonaId, PersonaReview, QaRequest, Result, Summary,
    TranslateBlockInput, TranslatedBlock, Translation, TranslationLanguage,
};

pub use client::OpenAiCompatibleClient;
pub use config::{LlmConfig, base_url_host, normalize_base_url, normalize_cli_command};
pub use error::{ConnectionTestResult, LlmEndpointError, LlmErrorKind, LlmModelList};
pub use profiles::{
    EffectiveCapabilities, LlmCompat, MaxTokensField, ProviderDefaults, ProviderProfileId,
    ProviderProfileInfo, ThinkingFormat, ThinkingMode, provider_catalog,
};

// Re-export internals for the unit tests in `llm/tests.rs`.
#[cfg(test)]
pub(crate) use cli::{
    CliStreamParser, build_cli_args, format_messages_for_cli, parse_agy_models_output,
};
#[cfg(test)]
pub(crate) use client::build_chat_body;
#[cfg(test)]
pub(crate) use error::map_http_error;
#[cfg(test)]
pub(crate) use parsing::{
    parse_answer, parse_chat_content, parse_keywords, parse_models_response, parse_persona_review,
    parse_summary_text, parse_summary_text_for, parse_translated_blocks, parse_translation,
    strip_think_block,
};
#[cfg(test)]
pub(crate) use prompts::{build_qa_messages, persona_review_messages, summary_messages};
#[cfg(test)]
pub(crate) use streaming::{AnswerStream, Utf8StreamDecoder, next_sse_event};

/// The LLM operations the application needs.
///
/// Implementations must validate model output structurally and return
/// `paperflow_core::Error::InvalidLlmOutput` instead of silently falling back.
#[allow(async_fn_in_trait)]
pub trait LlmProvider {
    fn is_configured(&self) -> bool;
    async fn summarize(&self, paper: &Paper, language: OutputLanguage) -> Result<Summary>;
    async fn summarize_stream(
        &self,
        paper: &Paper,
        language: OutputLanguage,
        on_delta: &mut (dyn FnMut(String) + Send),
    ) -> Result<Summary>;
    async fn to_english_keywords(&self, chinese_query: &str) -> Result<String>;
    async fn ask_paper(&self, request: &QaRequest) -> Result<Answer>;
    async fn ask_paper_stream(
        &self,
        request: &QaRequest,
        on_delta: &mut (dyn FnMut(String) + Send),
    ) -> Result<Answer>;

    async fn translate_text(&self, text: &str, language: TranslationLanguage) -> Result<Translation>;
    async fn translate_text_stream(
        &self,
        text: &str,
        language: TranslationLanguage,
        on_delta: &mut (dyn FnMut(String) + Send),
    ) -> Result<Translation>;
}

/// Three-lens critical paper review operations.
///
/// Kept separate from [`LlmProvider`] so existing provider implementations and
/// test doubles do not grow unrelated methods.
#[allow(async_fn_in_trait)]
pub trait ReviewProvider {
    async fn review_persona(
        &self,
        paper: &Paper,
        persona: PersonaId,
        context: Option<&str>,
        language: OutputLanguage,
    ) -> Result<PersonaReview>;
}

/// Structured page-block translation for in-place PDF overlay rendering.
#[allow(async_fn_in_trait)]
pub trait PageTranslationProvider {
    async fn translate_blocks_stream(
        &self,
        blocks: &[TranslateBlockInput],
        language: TranslationLanguage,
        on_block: &mut (dyn FnMut(TranslatedBlock) + Send),
    ) -> Result<(Vec<TranslatedBlock>, String)>;
}
