//! # paperflow-usecases
//!
//! Transport-agnostic orchestration layer. Neither `tauri::` nor `axum::` is
//! permitted in this crate; IPC commands remain thin wrappers over `App`.

mod budget;
mod citations;
mod feed;
mod qa;
mod review;
mod search;
mod translate;
mod trending;

#[cfg(test)]
mod tests;

pub use citations::{CITATIONS_DEFAULT_LIMIT, CITATIONS_MAX_LIMIT, fetch_paper_citations};
pub use translate::translate_page_stream_with;
pub use trending::{TRENDING_DEFAULT_LIMIT, TRENDING_MAX_LIMIT, fetch_trending_papers};

use paperflow_adapters::{LlmProvider, PaperSearch};
use paperflow_core::{OutputLanguage, Paper, Result, Summary};

/// Default page size for the interest feed.
pub const FEED_DEFAULT_LIMIT: usize = 12;
/// Upper bound accepted from IPC callers.
pub const FEED_MAX_LIMIT: usize = 50;
/// Keep the generated source query short enough for a GET URL.
pub const MAX_FEED_INTERESTS: usize = 8;

/// Character budget for the full-paper Q&A context.
pub const QA_CONTEXT_BUDGET: usize = 40_000;
pub const QA_SELECTION_BUDGET: usize = 8_000;
pub const QA_QUESTION_BUDGET: usize = 2_000;
/// Maximum number of recent history messages (3 user+assistant rounds).
pub const QA_HISTORY_TURNS: usize = 6;
pub const QA_HISTORY_BUDGET: usize = 12_000;

/// Character budget for a single translation request.
pub const TRANSLATE_TEXT_BUDGET: usize = 8_000;

/// Abstract-only reviews may not claim more certainty than this.
pub const REVIEW_ABSTRACT_CONFIDENCE_CAP: u8 = 70;

/// Application context with injected adapters.
///
/// Uses generics for static dispatch and to avoid `dyn` + `async fn`
/// object-safety overhead.
pub struct App<A, L, O> {
    pub arxiv: A,
    pub llm: L,
    pub openalex: O,
}

impl<A: PaperSearch, L: LlmProvider, O: PaperSearch> App<A, L, O> {
    pub fn new(arxiv: A, llm: L, openalex: O) -> Self {
        Self {
            arxiv,
            llm,
            openalex,
        }
    }

    /// Generate a structured paper summary in the default language (Chinese).
    pub async fn summarize(&self, paper: &Paper) -> Result<Summary> {
        self.summarize_with_language(paper, OutputLanguage::Zh).await
    }

    /// Generate a structured paper summary in `language`.
    pub async fn summarize_with_language(
        &self,
        paper: &Paper,
        language: OutputLanguage,
    ) -> Result<Summary> {
        self.llm.summarize(paper, language).await
    }

    /// Stream a paper summary in the default language (Chinese).
    pub async fn summarize_stream<F>(&self, paper: &Paper, on_delta: F) -> Result<Summary>
    where
        F: FnMut(String) + Send,
    {
        self.summarize_stream_with_language(paper, OutputLanguage::Zh, on_delta)
            .await
    }

    /// Stream a paper summary in `language`: deltas via `on_delta`, structured summary on completion.
    pub async fn summarize_stream_with_language<F>(
        &self,
        paper: &Paper,
        language: OutputLanguage,
        mut on_delta: F,
    ) -> Result<Summary>
    where
        F: FnMut(String) + Send,
    {
        self.llm
            .summarize_stream(paper, language, &mut on_delta)
            .await
    }
}

/// Deduplicate papers across sources by normalized title.
pub fn dedupe(papers: Vec<Paper>) -> Vec<Paper> {
    let mut seen = std::collections::HashSet::new();
    papers
        .into_iter()
        .filter(|p| seen.insert(p.dedup_key()))
        .collect()
}
