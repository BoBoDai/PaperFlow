//! Translation domain types.

use serde::{Deserialize, Serialize};

/// Target language for PDF page translation and selection translation.
///
/// Kept distinct from [`crate::OutputLanguage`] so non-English users (Japanese,
/// Korean, German, French, Spanish, Traditional Chinese, etc.) can keep an
/// English or Chinese UI while translating papers into their native language.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum TranslationLanguage {
    /// Simplified Chinese (`"zh-CN"`; also accepts legacy `"zh"`).
    #[default]
    #[serde(rename = "zh-CN", alias = "zh")]
    ZhCn,
    /// Traditional Chinese (`"zh-TW"`).
    #[serde(rename = "zh-TW")]
    ZhTw,
    /// English (`"en"`).
    #[serde(rename = "en")]
    En,
    /// Japanese (`"ja"`).
    #[serde(rename = "ja")]
    Ja,
    /// Korean (`"ko"`).
    #[serde(rename = "ko")]
    Ko,
    /// German (`"de"`).
    #[serde(rename = "de")]
    De,
    /// French (`"fr"`).
    #[serde(rename = "fr")]
    Fr,
    /// Spanish (`"es"`).
    #[serde(rename = "es")]
    Es,
}

impl TranslationLanguage {
    /// BCP-47 target code accepted by Google's fast neural translation endpoints.
    pub const fn google_code(self) -> &'static str {
        match self {
            Self::ZhCn => "zh-CN",
            Self::ZhTw => "zh-TW",
            Self::En => "en",
            Self::Ja => "ja",
            Self::Ko => "ko",
            Self::De => "de",
            Self::Fr => "fr",
            Self::Es => "es",
        }
    }

    /// Source|target pair for MyMemory fallback.
    pub const fn mymemory_langpair(self) -> &'static str {
        match self {
            Self::ZhCn => "en|zh-CN",
            Self::ZhTw => "en|zh-TW",
            Self::En => "zh-CN|en",
            Self::Ja => "en|ja",
            Self::Ko => "en|ko",
            Self::De => "en|de",
            Self::Fr => "en|fr",
            Self::Es => "en|es",
        }
    }

    /// Human-readable English name injected into LLM translation system prompts.
    pub const fn prompt_name(self) -> &'static str {
        match self {
            Self::ZhCn => "Simplified Chinese",
            Self::ZhTw => "Traditional Chinese",
            Self::En => "English",
            Self::Ja => "Japanese",
            Self::Ko => "Korean",
            Self::De => "German",
            Self::Fr => "French",
            Self::Es => "Spanish",
        }
    }
}

/// Request to translate a piece of text into the target translation language.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TranslateRequest {
    pub text: String,
    #[serde(default)]
    pub language: TranslationLanguage,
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
    pub language: TranslationLanguage,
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
    pub const PROMPT_VERSION: &'static str = "v4";
    pub const FAST_MODEL: &'static str = "google-gtx";

    /// Language- and engine-isolated prompt version used for SQLite cache keying.
    pub fn prompt_version_for(
        language: TranslationLanguage,
        engine: PageTranslationEngine,
    ) -> &'static str {
        match (engine, language) {
            (PageTranslationEngine::Fast, TranslationLanguage::ZhCn) => "fast-v3",
            (PageTranslationEngine::Fast, TranslationLanguage::ZhTw) => "fast-v3-zh-tw",
            (PageTranslationEngine::Fast, TranslationLanguage::En) => "fast-v3-en",
            (PageTranslationEngine::Fast, TranslationLanguage::Ja) => "fast-v3-ja",
            (PageTranslationEngine::Fast, TranslationLanguage::Ko) => "fast-v3-ko",
            (PageTranslationEngine::Fast, TranslationLanguage::De) => "fast-v3-de",
            (PageTranslationEngine::Fast, TranslationLanguage::Fr) => "fast-v3-fr",
            (PageTranslationEngine::Fast, TranslationLanguage::Es) => "fast-v3-es",
            (PageTranslationEngine::Llm, TranslationLanguage::ZhCn) => Self::PROMPT_VERSION,
            (PageTranslationEngine::Llm, TranslationLanguage::ZhTw) => "v4-zh-tw",
            (PageTranslationEngine::Llm, TranslationLanguage::En) => "v4-en",
            (PageTranslationEngine::Llm, TranslationLanguage::Ja) => "v4-ja",
            (PageTranslationEngine::Llm, TranslationLanguage::Ko) => "v4-ko",
            (PageTranslationEngine::Llm, TranslationLanguage::De) => "v4-de",
            (PageTranslationEngine::Llm, TranslationLanguage::Fr) => "v4-fr",
            (PageTranslationEngine::Llm, TranslationLanguage::Es) => "v4-es",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn translation_language_serializes_bcp47_and_accepts_legacy_zh() {
        assert_eq!(
            serde_json::to_string(&TranslationLanguage::ZhCn).unwrap(),
            "\"zh-CN\""
        );
        assert_eq!(
            serde_json::from_str::<TranslationLanguage>("\"zh\"").unwrap(),
            TranslationLanguage::ZhCn
        );
        assert_eq!(
            serde_json::from_str::<TranslationLanguage>("\"ja\"").unwrap(),
            TranslationLanguage::Ja
        );
        assert_eq!(
            PageTranslation::prompt_version_for(
                TranslationLanguage::ZhCn,
                PageTranslationEngine::Fast
            ),
            "fast-v3"
        );
        assert_eq!(
            PageTranslation::prompt_version_for(
                TranslationLanguage::Ja,
                PageTranslationEngine::Llm
            ),
            "v4-ja"
        );
    }
}
