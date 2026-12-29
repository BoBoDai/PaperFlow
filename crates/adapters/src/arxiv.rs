//! arXiv client.
//!
//! Talks to the public arXiv Atom API:
//! <https://info.arxiv.org/help/api/user-manual.html>.
//!
//! This adapter stays thin: HTTP request in, Atom XML out, each `<entry>`
//! mapped to a [`Paper`]. A malformed or error response is surfaced as
//! [`Error::Parse`] rather than an empty result — the same
//! no-silent-degradation rule that applies to LLM output.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use paperflow_core::{Error, Paper, Result, Source};
use quick_xml::de::from_str;
use serde::Deserialize;
use tokio::sync::Mutex;

use crate::search::{MAX_API_RESPONSE_BYTES, PaperSearch, read_bounded_text, request_error};

const ARXIV_API: &str = "https://export.arxiv.org/api/query";

/// arXiv caps the result page size; stay well inside the API limit.
const MAX_RESULTS: usize = 100;

/// arXiv asks clients to make at most one request every three seconds.
const MIN_REQUEST_INTERVAL: Duration = Duration::from_secs(3);

/// HTTP-backed client for the arXiv Atom API.
pub struct ArxivHttpClient {
    proxied: reqwest::Client,
    direct: reqwest::Client,
    direct_mode: AtomicBool,
    endpoint: String,
    last_request: Mutex<Option<Instant>>,
}

impl ArxivHttpClient {
    pub fn new() -> Result<Self> {
        Self::with_endpoint(ARXIV_API)
    }

    /// Build a client against a custom endpoint. Useful for tests or mirrors.
    pub fn with_endpoint(endpoint: impl Into<String>) -> Result<Self> {
        let build = || {
            reqwest::Client::builder()
                .user_agent(concat!("PaperFlow/", env!("CARGO_PKG_VERSION")))
                // arXiv normally answers in under a second. Keep this short so
                // a dead route does not delay the OpenAlex fallback.
                .timeout(Duration::from_secs(10))
        };

        let proxied = build()
            .build()
            .map_err(|e| Error::Network(format!("failed to build HTTP client: {e}")))?;
        let direct = build()
            .no_proxy()
            .build()
            .map_err(|e| Error::Network(format!("failed to build HTTP client: {e}")))?;

        Ok(Self {
            proxied,
            direct,
            direct_mode: AtomicBool::new(false),
            endpoint: endpoint.into(),
            last_request: Mutex::new(None),
        })
    }

    /// Route requests straight to arXiv instead of the system/env proxy.
    pub fn set_direct(&self, direct: bool) {
        self.direct_mode.store(direct, Ordering::Relaxed);
    }

    fn http(&self) -> &reqwest::Client {
        if self.direct_mode.load(Ordering::Relaxed) {
            &self.direct
        } else {
            &self.proxied
        }
    }

    /// Space requests out; arXiv returns HTTP 429 if clients call it faster
    /// than once every three seconds.
    async fn throttle(&self) {
        let mut last_request = self.last_request.lock().await;

        if let Some(previous) = *last_request {
            let elapsed = previous.elapsed();
            if elapsed < MIN_REQUEST_INTERVAL {
                tokio::time::sleep(MIN_REQUEST_INTERVAL - elapsed).await;
            }
        }

        *last_request = Some(Instant::now());
    }
}

impl PaperSearch for ArxivHttpClient {
    async fn search(&self, query: &str, limit: usize) -> Result<Vec<Paper>> {
        let query = query.trim();
        if query.is_empty() {
            return Ok(Vec::new());
        }

        let Some(search_query) = format_arxiv_clause(query) else {
            return Ok(Vec::new());
        };
        self.fetch(&search_query, 0, limit, false).await
    }

    async fn feed(&self, interests: &[String], offset: usize, limit: usize) -> Result<Vec<Paper>> {
        let Some(search_query) = build_feed_query(interests) else {
            return Ok(Vec::new());
        };

        self.fetch(&search_query, offset, limit, true).await
    }
}

impl ArxivHttpClient {
    async fn fetch(
        &self,
        search_query: &str,
        offset: usize,
        limit: usize,
        newest_first: bool,
    ) -> Result<Vec<Paper>> {
        let limit_num = limit.clamp(1, MAX_RESULTS);

        tracing::debug!(
            search_query,
            offset,
            limit = limit_num,
            newest_first,
            "querying arXiv"
        );

        let mut params = vec![
            ("search_query", search_query.to_string()),
            ("start", offset.to_string()),
            ("max_results", limit_num.to_string()),
        ];

        if newest_first {
            params.push(("sortBy", "submittedDate".to_string()));
            params.push(("sortOrder", "descending".to_string()));
        }

        self.throttle().await;

        let response = self
            .http()
            .get(&self.endpoint)
            .query(&params)
            .send()
            .await
            .map_err(|e| request_error("arXiv request failed", e))?;

        if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
            return Err(Error::Network(
                "arXiv 限流（HTTP 429）：当前网络出口可能被 arXiv 限制，\
                 请稍后重试或切换代理节点"
                    .into(),
            ));
        }

        let response = response
            .error_for_status()
            .map_err(|e| request_error("arXiv returned an error status", e))?;

        let body = read_bounded_text(response, MAX_API_RESPONSE_BYTES, "failed to read arXiv response")
            .await?;

        parse_feed(&body)
    }
}

fn build_feed_query(interests: &[String]) -> Option<String> {
    let terms: Vec<String> = interests
        .iter()
        .filter_map(|interest| format_arxiv_clause(interest))
        .collect();

    match terms.len() {
        0 => None,
        1 => Some(terms[0].clone()),
        _ => Some(format!("({})", terms.join(" OR "))),
    }
}

/// Format an interest or search term into an arXiv query clause.
///
/// Supports explicit `cat:<category>` (e.g. `cat:cs.CV`) and `author:<name>` /
/// `au:<name>` prefixes in addition to quoted full-text phrases.
fn format_arxiv_clause(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    if let Some(rest) = strip_prefix_ci(trimmed, "cat:") {
        let cat: String = rest
            .trim()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
            .collect();
        return if cat.is_empty() {
            None
        } else {
            Some(format!("cat:{cat}"))
        };
    }

    if let Some(rest) = strip_prefix_ci(trimmed, "author:").or_else(|| strip_prefix_ci(trimmed, "au:")) {
        let author = sanitize_term(rest);
        return if author.is_empty() {
            None
        } else {
            Some(format!("au:\"{author}\""))
        };
    }

    let sanitized = sanitize_term(trimmed);
    if sanitized.is_empty() {
        None
    } else {
        Some(format!("all:\"{sanitized}\""))
    }
}

fn strip_prefix_ci<'a>(haystack: &'a str, prefix: &str) -> Option<&'a str> {
    if !haystack.is_char_boundary(prefix.len()) {
        return None;
    }
    if haystack[..prefix.len()].eq_ignore_ascii_case(prefix) {
        Some(&haystack[prefix.len()..])
    } else {
        None
    }
}

fn sanitize_term(raw: &str) -> String {
    raw.chars()
        .map(|c| {
            if matches!(c, '"' | '\\') || c.is_control() {
                ' '
            } else {
                c
            }
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Parse an Atom feed returned by the arXiv API.
pub fn parse_feed(xml: &str) -> Result<Vec<Paper>> {
    let feed: AtomFeed =
        from_str(xml).map_err(|e| Error::Parse(format!("invalid arXiv Atom feed: {e}")))?;

    // arXiv reports API-level failures as a normal HTTP 200 entry whose title
    // is "Error" and whose `<id>` points at `arxiv.org/api/errors` (or has no
    // valid arXiv `/abs/` id); checking `<id>` prevents false positives on a
    // legitimate paper titled "Error".
    if let Some(error) = feed.entries.iter().find(|entry| {
        normalize(&entry.title).eq_ignore_ascii_case("error")
            && (entry.id.contains("/api/errors") || !entry.id.contains("/abs/"))
    }) {
        return Err(Error::Parse(format!(
            "arXiv API error: {}",
            normalize(&error.summary)
        )));
    }

    feed.entries.into_iter().map(entry_to_paper).collect()
}

fn entry_to_paper(entry: AtomEntry) -> Result<Paper> {
    let id = arxiv_id(&entry.id);
    if id.is_empty() {
        return Err(Error::Parse("arXiv entry has no id".into()));
    }

    let title = normalize(&entry.title);
    if title.is_empty() {
        return Err(Error::Parse(format!("arXiv entry {id} has no title")));
    }

    let published = DateTime::parse_from_rfc3339(entry.published.trim())
        .map_err(|e| Error::Parse(format!("arXiv entry {id} has an invalid date: {e}")))?
        .with_timezone(&Utc);

    let pdf_url = entry
        .links
        .iter()
        .find(|link| link.title.as_deref() == Some("pdf") || link.href.contains("/pdf/"))
        .map(|link| normalize_arxiv_pdf_url(&link.href))
        .unwrap_or_else(|| format!("https://arxiv.org/pdf/{id}"));

    Ok(Paper {
        id,
        title,
        authors: entry
            .authors
            .into_iter()
            .map(|author| normalize(&author.name))
            .filter(|name| !name.is_empty())
            .collect(),
        abstract_text: normalize(&entry.summary),
        categories: entry
            .categories
            .into_iter()
            .map(|category| category.term)
            .collect(),
        published,
        pdf_url,
        source: Source::Arxiv,
        venue: None,
    })
}

/// Extract a stable arXiv id from an Atom `<id>` URL.
///
/// Drops the version suffix so the same paper keeps one id across revisions.
fn arxiv_id(raw: &str) -> String {
    let id = raw.split("/abs/").nth(1).unwrap_or(raw).trim();

    match id.rsplit_once('v') {
        Some((base, version))
            if !base.is_empty()
                && !version.is_empty()
                && version.chars().all(|c| c.is_ascii_digit()) =>
        {
            base.to_string()
        }
        _ => id.to_string(),
    }
}

/// Atom text nodes keep the line breaks used to wrap long titles/abstracts.
fn normalize(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Upgrade `http://arxiv.org/...` PDF links returned by the Atom feed to HTTPS
/// so `PdfFetcher`'s HTTPS-only policy accepts them.
fn normalize_arxiv_pdf_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("http://arxiv.org/") {
        format!("https://arxiv.org/{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("http://export.arxiv.org/") {
        format!("https://arxiv.org/{rest}")
    } else {
        trimmed.to_string()
    }
}

#[derive(Debug, Deserialize)]
struct AtomFeed {
    #[serde(rename = "entry", default)]
    entries: Vec<AtomEntry>,
}

#[derive(Debug, Deserialize)]
struct AtomEntry {
    id: String,
    title: String,
    summary: String,
    published: String,
    #[serde(rename = "author", default)]
    authors: Vec<AtomAuthor>,
    #[serde(rename = "category", default)]
    categories: Vec<AtomCategory>,
    #[serde(rename = "link", default)]
    links: Vec<AtomLink>,
}

#[derive(Debug, Deserialize)]
struct AtomAuthor {
    name: String,
}

#[derive(Debug, Deserialize)]
struct AtomCategory {
    #[serde(rename = "@term")]
    term: String,
}

#[derive(Debug, Deserialize)]
struct AtomLink {
    #[serde(rename = "@href")]
    href: String,
    #[serde(rename = "@title", default)]
    title: Option<String>,
}

#[cfg(test)]
mod tests;
