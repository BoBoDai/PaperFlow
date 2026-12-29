//! # paperflow-core
//!
//! Pure domain layer with zero IO.
//!
//! Forbidden in this crate:
//! - HTTP clients (`reqwest`, `hyper`)
//! - Database engines (`sqlx`, `rusqlite`)
//! - GUI / IPC frameworks (`tauri`, `axum`)

pub mod error;
pub mod paper;
pub mod qa;
pub mod review;
pub mod summary;
pub mod translate;

pub use error::{Error, Result};
pub use paper::{
    CitationGraph, FeedPage, LibraryFilter, LibraryPaper, Paper, PaperNote, PaperState,
    RelatedPaper, SearchResponse, Source, TrendingPaper, TrendingPeriod, TrendingResponse,
    TrendingSource,
};
pub use qa::{Answer, QaRequest, QaResponse, QaRole, QaScope, QaTurn};
pub use review::{
    PersonaId, PersonaOutcome, PersonaReview, ReviewContext, ReviewRequest, ReviewResult,
    ReviewVerdict, Stance,
};
pub use summary::Summary;
pub use translate::{
    PageTranslation, PageTranslationEngine, TranslateBlockInput, TranslatePageRequest,
    TranslateRequest, TranslatedBlock, Translation, TranslationLanguage,
};

/// Target output language for LLM-generated summaries, Q&A, reviews, and translations.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutputLanguage {
    #[default]
    Zh,
    En,
}

/// True for Han characters in the CJK ranges we translate.
fn is_cjk_char(c: char) -> bool {
    matches!(c as u32, 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF)
}

/// True when the text contains Han characters.
///
/// Used to decide whether a search query needs translation before it is sent
/// to the English-language paper sources.
pub fn contains_cjk(text: &str) -> bool {
    text.chars().any(is_cjk_char)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_han_characters() {
        assert!(contains_cjk("扩散模型"));
        assert!(contains_cjk("diffusion 模型"));
        assert!(!contains_cjk("diffusion models"));
        assert!(!contains_cjk(""));
    }
}
