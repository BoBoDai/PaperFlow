//! Paper domain models.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

/// Origin of a paper record.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    Arxiv,
    OpenAlex,
    Local,
}

impl Source {
    pub fn as_str(&self) -> &'static str {
        match self {
            Source::Arxiv => "arxiv",
            Source::OpenAlex => "openalex",
            Source::Local => "local",
        }
    }
}

/// A single academic paper.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Paper {
    pub id: String,
    pub title: String,
    pub authors: Vec<String>,
    pub abstract_text: String,
    pub categories: Vec<String>,
    pub published: DateTime<Utc>,
    pub pdf_url: String,
    pub source: Source,
    pub venue: Option<String>,
}

/// One page of the interest-based recent feed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FeedPage {
    pub papers: Vec<Paper>,
    /// True when the source returned a full page before deduplication.
    pub has_more: bool,
    /// The source that served this page, so subsequent pages stay pinned to
    /// the same source instead of switching mid-pagination.
    #[serde(default)]
    pub source: Option<Source>,
}

/// Search results plus the query that was actually sent to the sources.
///
/// For Chinese input this is the translated English query, so the UI can show
/// the user what was searched.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SearchResponse {
    pub papers: Vec<Paper>,
    pub query: String,
}

/// Filter for browsing the local paper library.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LibraryFilter {
    #[default]
    All,
    Saved,
    Read,
}

/// Persisted user state for a paper in the local store.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PaperState {
    pub id: String,
    pub is_saved: bool,
    pub is_read: bool,
    #[serde(default)]
    pub last_page: Option<usize>,
}

/// A saved PDF excerpt or user note attached to a paper.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PaperNote {
    pub id: i64,
    pub paper_id: String,
    #[serde(default)]
    pub page: Option<usize>,
    pub quote: String,
    pub note: String,
    pub created_at: DateTime<Utc>,
}

/// Paper paired with its persisted library flags.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LibraryPaper {
    pub paper: Paper,
    pub is_saved: bool,
    pub is_read: bool,
    pub updated_at: DateTime<Utc>,
}

impl Paper {
    /// Cross-source deduplication key based on normalized title.
    ///
    /// Punctuation and hyphens become word separators rather than being deleted
    /// so titles like `"Self-Supervised"` and `"Self Supervised"` match.
    pub fn dedup_key(&self) -> String {
        self.title
            .to_lowercase()
            .chars()
            .map(|c| {
                if c.is_alphanumeric() || c.is_whitespace() {
                    c
                } else {
                    ' '
                }
            })
            .collect::<String>()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dedup_key_ignores_case_and_punctuation() {
        let mk = |title: &str| Paper {
            id: "x".into(),
            title: title.into(),
            authors: vec![],
            abstract_text: String::new(),
            categories: vec![],
            published: Utc::now(),
            pdf_url: String::new(),
            source: Source::Arxiv,
            venue: None,
        };

        assert_eq!(
            mk("Attention Is All You Need!").dedup_key(),
            mk("attention   is all you need").dedup_key()
        );
        assert_eq!(
            mk("Self-Supervised Pre-Training").dedup_key(),
            mk("Self Supervised Pre Training").dedup_key()
        );
    }
}
