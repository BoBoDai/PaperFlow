//! Translation domain types.

use serde::{Deserialize, Serialize};

use crate::OutputLanguage;

/// Request to translate a piece of text into the target output language.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TranslateRequest {
    pub text: String,
    #[serde(default)]
    pub language: OutputLanguage,
}

/// Structurally validated translation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Translation {
    pub text: String,
    pub model: String,
    pub prompt_version: String,
    #[serde(default)]
    pub truncated: bool,
}

impl Translation {
    pub const PROMPT_VERSION: &'static str = "v1";
}

/// One extracted PDF text block sent for in-place page translation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranslateBlockInput {
    pub id: usize,
    pub text: String,
}

/// One translated block corresponding to a [`TranslateBlockInput::id`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranslatedBlock {
    pub id: usize,
    pub text: String,
}

/// Engine used for in-place PDF page translation.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PageTranslationEngine {
    /// High-speed neural machine translation (zero API key, sub-second blocks).
    #[default]
    Fast,
    /// Active LLM provider for higher-precision terminology translation.
    Llm,
}

/// Request to translate all extracted blocks of a single PDF page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranslatePageRequest {
    pub paper_id: String,
    pub page: usize,
    pub blocks: Vec<TranslateBlockInput>,
    #[serde(default)]
    pub language: OutputLanguage,
    #[serde(default)]
    pub engine: PageTranslationEngine,
    /// Optional provider ID overriding the active LLM when `engine == Llm`
    /// (e.g., use a fast HTTP API like MiniMax-Flash for PDF translation while
    /// keeping a local CLI active for Q&A and Critical Review).
    #[serde(default)]
    pub provider_id: Option<String>,
}

/// Cached or freshly computed in-place translation for one PDF page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PageTranslation {
    pub paper_id: String,
    pub page: usize,
    pub blocks: Vec<TranslatedBlock>,
    pub model: String,
    pub prompt_version: String,
}

impl PageTranslation {
    pub const PROMPT_VERSION: &'static str = "v3";
    pub const FAST_MODEL: &'static str = "google-gtx";

    /// Language- and engine-isolated prompt version used for SQLite cache keying.
    pub fn prompt_version_for(
        language: OutputLanguage,
        engine: PageTranslationEngine,
    ) -> &'static str {
        match (engine, language) {
            (PageTranslationEngine::Fast, OutputLanguage::Zh) => "fast-v2",
            (PageTranslationEngine::Fast, OutputLanguage::En) => "fast-v2-en",
            (PageTranslationEngine::Llm, OutputLanguage::Zh) => Self::PROMPT_VERSION,
            (PageTranslationEngine::Llm, OutputLanguage::En) => "v3-en",
        }
    }
}
