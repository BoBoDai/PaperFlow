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

/// Request to translate all extracted blocks of a single PDF page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranslatePageRequest {
    pub paper_id: String,
    pub page: usize,
    pub blocks: Vec<TranslateBlockInput>,
    #[serde(default)]
    pub language: OutputLanguage,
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
    pub const PROMPT_VERSION: &'static str = "v1";

    /// Language-isolated prompt version used for SQLite cache keying.
    pub fn prompt_version_for(language: OutputLanguage) -> &'static str {
        match language {
            OutputLanguage::Zh => Self::PROMPT_VERSION,
            OutputLanguage::En => "v1-en",
        }
    }
}
