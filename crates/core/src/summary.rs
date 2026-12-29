//! LLM-generated paper summary types.

use serde::{Deserialize, Serialize};

use crate::OutputLanguage;

/// Structured output of a paper summary call.
///
/// Always constructed from validated LLM output (see [`crate::Error::InvalidLlmOutput`]).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Summary {
    /// One-sentence takeaway.
    pub short: String,
    /// Detailed analysis.
    pub detailed: String,
    /// Key takeaways.
    pub key_points: Vec<String>,
    /// Model identifier used as part of the cache key.
    pub model: String,
    /// Prompt version (and language tag) used as part of the cache key.
    pub prompt_version: String,
}

impl Summary {
    /// Base prompt version; bump when changing prompt structure.
    pub const PROMPT_VERSION: &'static str = "v1";

    /// Language-isolated prompt version key for caching.
    pub const fn prompt_version_for(language: OutputLanguage) -> &'static str {
        match language {
            OutputLanguage::Zh => Self::PROMPT_VERSION,
            OutputLanguage::En => "v1-en",
        }
    }
}
