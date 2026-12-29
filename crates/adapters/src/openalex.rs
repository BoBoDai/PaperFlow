//! OpenAlex client.
//!
//! Used as the fallback search source when the arXiv API is rate-limited or
//! returns no results. OpenAlex is free and needs no API key:
//! <https://docs.openalex.org/api-entities/works/search-works>.
//!
//! Abstracts arrive as an inverted index (`word -> positions`) and are
//! reconstructed here.

use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use chrono::{DateTime, Duration as ChronoDuration, NaiveDate, Utc};
use paperflow_core::{
    CitationGraph, Error, Paper, RelatedPaper, Result, Source, TrendingPaper, TrendingPeriod,
    TrendingResponse, TrendingSource,
};
use serde::Deserialize;
use tokio::sync::Mutex;

use crate::huggingface::TrendingFeed;
use crate::search::{MAX_API_RESPONSE_BYTES, PaperSearch, read_bounded_text, request_error};

const OPENALEX_API: &str = "https://api.openalex.org/works";

const MAX_RESULTS: usize = 100;
const MAX_OFFSET: usize = 10_000;

/// OpenAlex rate-limits bursts; keep requests at least one second apart.
const MIN_REQUEST_INTERVAL: Duration = Duration::from_secs(1);

/// Keep the payload small; nested objects are still returned in full.
const SELECT_FIELDS: &str = "id,title,display_name,publication_date,publication_year,\
     authorships,abstract_inverted_index,primary_location,open_access,locations,primary_topic,\
     cited_by_count";

/// Minimal projection for resolving a paper's OpenAlex work ID and reference list.
const RESOLVE_FIELDS: &str = "id,title,display_name,cited_by_count,referenced_works";

/// Cap batch-fetched reference IDs to keep the GET URL comfortably short.
const MAX_REFERENCE_LOOKUP_IDS: usize = 40;

/// Abstraction for resolving a paper's referenced and citing works.
pub trait CitationLookup: Send + Sync {
    fn fetch_citations(
        &self,
        paper: &Paper,
        limit: usize,
    ) -> impl Future<Output = Result<CitationGraph>> + Send;
}

/// HTTP-backed client for the OpenAlex Works API.
pub struct OpenAlexHttpClient {
    proxied: reqwest::Client,
    direct: reqwest::Client,
    direct_mode: AtomicBool,
    endpoint: String,
    last_request: Mutex<Option<Instant>>,
}

impl OpenAlexHttpClient {
    pub fn new() -> Result<Self> {
        Self::with_endpoint(OPENALEX_API)
    }

    /// Build a client against a custom endpoint. Useful for tests or mirrors.
    pub fn with_endpoint(endpoint: impl Into<String>) -> Result<Self> {
        let build = || {
            reqwest::Client::builder()
                .user_agent(concat!("PaperFlow/", env!("CARGO_PKG_VERSION")))
                .timeout(Duration::from_secs(15))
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

    /// Route requests straight to OpenAlex instead of the system/env proxy.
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

    async fn send_raw(&self, params: Vec<(&str, String)>) -> Result<String> {
        self.throttle().await;

        let response = self
            .http()
            .get(&self.endpoint)
            .query(&params)
            .send()
            .await
            .map_err(|e| request_error("OpenAlex request failed", e))?;

        if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
            return Err(Error::Network(
                "OpenAlex 限流（HTTP 429），请稍后重试".into(),
            ));
        }

        let response = response
            .error_for_status()
            .map_err(|e| request_error("OpenAlex returned an error status", e))?;

        read_bounded_text(
            response,
            MAX_API_RESPONSE_BYTES,
            "failed to read OpenAlex response",
        )
        .await
    }

    async fn send(&self, params: Vec<(&str, String)>) -> Result<Vec<Paper>> {
        let body = self.send_raw(params).await?;
        parse_works(&body)
    }

    async fn send_related(&self, params: Vec<(&str, String)>) -> Result<Vec<RelatedPaper>> {
        let body = self.send_raw(params).await?;
        parse_related_works(&body)
    }

    async fn resolve_work(&self, paper: &Paper) -> Result<Option<ResolvedWork>> {
        if paper.source == Source::OpenAlex && is_openalex_work_id(&paper.id) {
            let body = self
                .send_raw(vec![
                    ("filter", format!("ids.openalex:{}", paper.id.trim())),
                    ("per-page", "1".to_string()),
                    ("select", RESOLVE_FIELDS.to_string()),
                ])
                .await?;
            if let Some(work) = parse_resolved_work(&body, None)? {
                return Ok(Some(work));
            }
        }

        if let Some(arxiv_id) = extract_arxiv_id(paper) {
            let body = self
                .send_raw(vec![
                    (
                        "filter",
                        format!("ids.arxiv:https://arxiv.org/abs/{arxiv_id}"),
                    ),
                    ("per-page", "1".to_string()),
                    ("select", RESOLVE_FIELDS.to_string()),
                ])
                .await?;
            if let Some(work) = parse_resolved_work(&body, None)? {
                return Ok(Some(work));
            }
        }

        let clean_title = paper.title.trim();
        if clean_title.is_empty() {
            return Ok(None);
        }

        let body = self
            .send_raw(vec![
                ("search", clean_title.to_string()),
                ("per-page", "3".to_string()),
                ("select", RESOLVE_FIELDS.to_string()),
            ])
            .await?;
        parse_resolved_work(&body, Some(&paper.dedup_key()))
    }
}

impl TrendingFeed for OpenAlexHttpClient {
    async fn fetch_trending(
        &self,
        period: TrendingPeriod,
        limit: usize,
    ) -> Result<TrendingResponse> {
        let limit_num = limit.clamp(1, 50);
        let today = Utc::now().date_naive();
        let (filter, window_label) = build_trending_filter(period, today);

        tracing::debug!(
            filter = %filter,
            limit = limit_num,
            "querying OpenAlex top cited papers"
        );

        let related = self
            .send_related(vec![
                ("filter", filter),
                ("sort", "cited_by_count:desc".to_string()),
                ("per-page", limit_num.to_string()),
                ("select", SELECT_FIELDS.to_string()),
            ])
            .await?;

        let papers = related
            .into_iter()
            .map(|item| TrendingPaper {
                paper: item.paper,
                upvotes: None,
                github_repo: None,
                github_stars: None,
                cited_by_count: item.cited_by_count,
                highlight: None,
            })
            .collect();

        Ok(TrendingResponse {
            source: TrendingSource::OpenAlex,
            period,
            window_label,
            papers,
        })
    }
}

impl CitationLookup for OpenAlexHttpClient {
    async fn fetch_citations(&self, paper: &Paper, limit: usize) -> Result<CitationGraph> {
        let limit_num = limit.clamp(1, 25);
        let Some(resolved) = self.resolve_work(paper).await? else {
            return Ok(CitationGraph {
                openalex_id: None,
                cited_by_count: None,
                references_total: 0,
                references: Vec::new(),
                citations: Vec::new(),
            });
        };

        let citations = self
            .send_related(vec![
                ("filter", format!("cites:{}", resolved.id)),
                ("sort", "cited_by_count:desc".to_string()),
                ("per-page", limit_num.to_string()),
                ("select", SELECT_FIELDS.to_string()),
            ])
            .await?;

        let ref_ids: Vec<String> = resolved
            .referenced_works
            .iter()
            .filter_map(|raw| openalex_short_id(raw))
            .take(MAX_REFERENCE_LOOKUP_IDS)
            .collect();

        let references = if ref_ids.is_empty() {
            Vec::new()
        } else {
            self.send_related(vec![
                ("filter", format!("ids.openalex:{}", ref_ids.join("|"))),
                ("sort", "cited_by_count:desc".to_string()),
                ("per-page", limit_num.to_string()),
                ("select", SELECT_FIELDS.to_string()),
            ])
            .await?
        };

        Ok(CitationGraph {
            openalex_id: Some(resolved.id),
            cited_by_count: resolved.cited_by_count,
            references_total: resolved.referenced_works.len(),
            references,
            citations,
        })
    }
}

impl PaperSearch for OpenAlexHttpClient {
    async fn search(&self, query: &str, limit: usize) -> Result<Vec<Paper>> {
        let query = query.trim();
        if query.is_empty() {
            return Ok(Vec::new());
        }

        let limit = limit.clamp(1, MAX_RESULTS).to_string();
        tracing::debug!(query, limit = %limit, "querying OpenAlex");

        self.send(vec![
            ("search", query.to_string()),
            ("per-page", limit),
            ("select", SELECT_FIELDS.to_string()),
        ])
        .await
    }

    async fn feed(&self, interests: &[String], offset: usize, limit: usize) -> Result<Vec<Paper>> {
        if offset >= MAX_OFFSET {
            tracing::debug!(offset, "OpenAlex feed offset past pagination cap");
            return Ok(Vec::new());
        }

        let limit_num = limit.clamp(1, MAX_RESULTS);
        let today = Utc::now().date_naive();
        let Some(filter) = build_feed_filter(interests, today) else {
            return Ok(Vec::new());
        };

        let page = (offset / limit_num + 1).to_string();
        tracing::debug!(
            filter = %filter,
            page = %page,
            limit = limit_num,
            "querying OpenAlex feed"
        );

        self.send(vec![
            ("filter", filter),
            ("sort", "publication_date:desc".to_string()),
            ("per-page", limit_num.to_string()),
            ("page", page),
            ("select", SELECT_FIELDS.to_string()),
        ])
        .await
    }
}

fn build_feed_filter(interests: &[String], today: NaiveDate) -> Option<String> {
    let terms: Vec<String> = interests
        .iter()
        .map(|interest| normalize_openalex_interest(interest))
        .map(|interest| sanitize_filter_term(&interest))
        .filter(|interest| !interest.is_empty())
        .collect();

    if terms.is_empty() {
        return None;
    }

    Some(format!(
        "title_and_abstract.search:{},to_publication_date:{}",
        terms.join("|"),
        today.format("%Y-%m-%d"),
    ))
}

/// Convert arXiv-style `cat:` / `author:` interest prefixes into clean search
/// terms so OpenAlex fallback produces valid queries instead of literal prefix
/// tokens.
fn normalize_openalex_interest(raw: &str) -> String {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();

    if let Some(rest) = lower.strip_prefix("cat:") {
        let cat = rest.trim();
        let mapped = match cat {
            "cs.cv" => "computer vision",
            "cs.cl" => "natural language processing",
            "cs.lg" | "stat.ml" => "machine learning",
            "cs.ai" => "artificial intelligence",
            "cs.ro" => "robotics",
            "cs.ir" => "information retrieval",
            "cs.cr" => "cryptography security",
            "cs.se" => "software engineering",
            "cs.dc" => "distributed computing",
            "cs.gr" => "computer graphics",
            "cs.hc" => "human computer interaction",
            "cs.ne" => "neural networks",
            _ => cat,
        };
        return mapped.to_string();
    }

    if lower.starts_with("author:") {
        return trimmed[7..].trim().to_string();
    }
    if lower.starts_with("au:") {
        return trimmed[3..].trim().to_string();
    }

    trimmed.to_string()
}

fn sanitize_filter_term(raw: &str) -> String {
    raw.chars()
        .map(|c| {
            if matches!(c, ',' | '|' | ':') || c.is_control() {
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

/// Build an OpenAlex filter for recently published high-citation papers.
///
/// Restricts to `article|preprint` with an abstract so whole journal issue
/// records are excluded.
fn build_trending_filter(period: TrendingPeriod, today: NaiveDate) -> (String, String) {
    let lookback_days = match period {
        TrendingPeriod::Day => 3,
        TrendingPeriod::Week => 7,
        TrendingPeriod::Month => 30,
    };
    let from = today - ChronoDuration::days(lookback_days);
    let from_str = from.format("%Y-%m-%d").to_string();
    let today_str = today.format("%Y-%m-%d").to_string();
    let filter = format!(
        "from_publication_date:{from_str},to_publication_date:{today_str},type:article|preprint,has_abstract:true"
    );
    let label = format!("{from_str} ~ {today_str}");
    (filter, label)
}

fn is_openalex_work_id(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed.starts_with('W')
        && trimmed.len() > 1
        && trimmed[1..].chars().all(|c| c.is_ascii_digit())
}

fn openalex_short_id(raw: &str) -> Option<String> {
    let id = raw.trim().rsplit('/').next().unwrap_or("").trim();
    if is_openalex_work_id(id) {
        Some(id.to_string())
    } else {
        None
    }
}

fn extract_arxiv_id(paper: &Paper) -> Option<String> {
    if paper.source == Source::Arxiv && !paper.id.trim().is_empty() {
        return Some(strip_arxiv_version(paper.id.trim()));
    }
    let url = paper.pdf_url.trim();
    for marker in ["arxiv.org/pdf/", "arxiv.org/abs/"] {
        if let Some((_, rest)) = url.split_once(marker) {
            let trimmed = rest.trim_end_matches(".pdf").split('?').next().unwrap_or("");
            if !trimmed.is_empty() {
                return Some(strip_arxiv_version(trimmed));
            }
        }
    }
    None
}

fn strip_arxiv_version(id: &str) -> String {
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

fn title_dedup_key(title: &str) -> String {
    title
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

#[derive(Debug, Clone, PartialEq, Eq)]
struct ResolvedWork {
    id: String,
    cited_by_count: Option<u32>,
    referenced_works: Vec<String>,
}

fn parse_resolved_work(
    json: &str,
    expected_title_key: Option<&str>,
) -> Result<Option<ResolvedWork>> {
    let response: ResolveWorksResponse = serde_json::from_str(json)
        .map_err(|e| Error::Parse(format!("invalid OpenAlex resolve response: {e}")))?;

    let matched = match expected_title_key {
        Some(expected) => response.results.into_iter().find(|work| {
            let title = work
                .title
                .as_deref()
                .or(work.display_name.as_deref())
                .unwrap_or_default();
            title_dedup_key(title) == expected
        }),
        None => response.results.into_iter().next(),
    };

    let Some(work) = matched else {
        return Ok(None);
    };

    let Some(id) = openalex_short_id(&work.id) else {
        return Ok(None);
    };

    Ok(Some(ResolvedWork {
        id,
        cited_by_count: work.cited_by_count,
        referenced_works: work.referenced_works,
    }))
}

/// Parse a Works API response into [`Paper`] values.
pub fn parse_works(json: &str) -> Result<Vec<Paper>> {
    Ok(parse_related_works(json)?
        .into_iter()
        .map(|item| item.paper)
        .collect())
}

/// Parse a Works API response into [`RelatedPaper`] values preserving citation counts.
pub fn parse_related_works(json: &str) -> Result<Vec<RelatedPaper>> {
    let response: WorksResponse = serde_json::from_str(json)
        .map_err(|e| Error::Parse(format!("invalid OpenAlex response: {e}")))?;

    let total = response.results.len();
    let mut papers = Vec::with_capacity(total);
    let mut first_error: Option<String> = None;

    for work in response.results {
        let cited_by_count = work.cited_by_count;
        match work_to_paper(work) {
            Ok(paper) => papers.push(RelatedPaper {
                paper,
                cited_by_count,
            }),
            Err(reason) => {
                tracing::warn!(reason, "skipping unusable OpenAlex work");
                if first_error.is_none() {
                    first_error = Some(reason);
                }
            }
        }
    }

    // Never mask a total schema mismatch as an empty page.
    if total > 0 && papers.is_empty() {
        return Err(Error::Parse(format!(
            "all {total} OpenAlex works failed to parse: {}",
            first_error.unwrap_or_default()
        )));
    }

    Ok(papers)
}

fn work_to_paper(work: Work) -> std::result::Result<Paper, String> {
    let id = work.id.rsplit('/').next().unwrap_or(&work.id).to_string();

    if id.is_empty() {
        return Err("OpenAlex work has no id".into());
    }

    let title = normalize(
        work.title
            .as_deref()
            .or(work.display_name.as_deref())
            .unwrap_or_default(),
    );

    if title.is_empty() {
        return Err(format!("OpenAlex work {id} has no title"));
    }

    let published = publication_date(&work, &id)?;
    let pdf_url = pdf_url(&work, &id);
    let categories = categories(work.primary_topic);

    Ok(Paper {
        id,
        title,
        authors: work
            .authorships
            .into_iter()
            .filter_map(|authorship| authorship.author.and_then(|author| author.display_name))
            .map(|name| normalize(&name))
            .filter(|name| !name.is_empty())
            .collect(),
        abstract_text: work
            .abstract_inverted_index
            .map(reconstruct_abstract)
            .unwrap_or_default(),
        categories,
        published,
        pdf_url,
        source: Source::OpenAlex,
        venue: work
            .primary_location
            .and_then(|location| location.source)
            .and_then(|source| source.display_name)
            .map(|name| normalize(&name))
            .filter(|name| !name.is_empty()),
    })
}

fn publication_date(work: &Work, id: &str) -> std::result::Result<DateTime<Utc>, String> {
    if let Some(raw) = &work.publication_date {
        if let Ok(date) = NaiveDate::parse_from_str(raw, "%Y-%m-%d") {
            return Ok(date.and_time(chrono::NaiveTime::MIN).and_utc());
        }

        tracing::warn!(raw, id, "unparseable OpenAlex publication_date");
    }

    if let Some(year) = work.publication_year
        && let Some(date) = NaiveDate::from_ymd_opt(year, 1, 1)
    {
        return Ok(date.and_time(chrono::NaiveTime::MIN).and_utc());
    }

    Err(format!("OpenAlex work {id} has no usable publication date"))
}

fn pdf_url(work: &Work, id: &str) -> String {
    work.primary_location
        .as_ref()
        .and_then(|location| location.pdf_url.clone())
        .or_else(|| {
            work.locations
                .iter()
                .find_map(|location| location.pdf_url.clone())
        })
        .or_else(|| {
            work.open_access
                .as_ref()
                .and_then(|access| access.oa_url.clone())
        })
        .or_else(|| {
            work.locations
                .iter()
                .find_map(|location| location.landing_page_url.clone())
        })
        .or_else(|| {
            work.primary_location
                .as_ref()
                .and_then(|location| location.landing_page_url.clone())
        })
        .unwrap_or_else(|| format!("https://openalex.org/{id}"))
}

fn categories(topic: Option<Topic>) -> Vec<String> {
    let Some(topic) = topic else {
        return Vec::new();
    };

    let names = [
        topic.display_name,
        topic.subfield.and_then(|subfield| subfield.display_name),
        topic.field.and_then(|field| field.display_name),
    ];

    let mut categories = Vec::new();
    for name in names.into_iter().flatten() {
        let name = normalize(&name);
        if !name.is_empty() && !categories.contains(&name) {
            categories.push(name);
        }
    }

    categories
}

/// OpenAlex stores abstracts as `word -> word positions`.
fn reconstruct_abstract(index: HashMap<String, Vec<usize>>) -> String {
    let mut words: Vec<(usize, String)> = Vec::new();

    for (word, positions) in index {
        for position in positions {
            words.push((position, word.clone()));
        }
    }

    words.sort_by_key(|(position, _)| *position);
    words
        .into_iter()
        .map(|(_, word)| word)
        .collect::<Vec<_>>()
        .join(" ")
}

fn normalize(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[derive(Debug, Deserialize)]
struct WorksResponse {
    #[serde(default)]
    results: Vec<Work>,
}

#[derive(Debug, Deserialize)]
struct Work {
    id: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    publication_date: Option<String>,
    #[serde(default)]
    publication_year: Option<i32>,
    #[serde(default)]
    authorships: Vec<Authorship>,
    #[serde(default)]
    abstract_inverted_index: Option<HashMap<String, Vec<usize>>>,
    #[serde(default)]
    primary_location: Option<Location>,
    #[serde(default)]
    open_access: Option<OpenAccess>,
    #[serde(default)]
    locations: Vec<Location>,
    #[serde(default)]
    primary_topic: Option<Topic>,
    #[serde(default)]
    cited_by_count: Option<u32>,
}

#[derive(Debug, Deserialize)]
struct ResolveWorksResponse {
    #[serde(default)]
    results: Vec<ResolveWork>,
}

#[derive(Debug, Deserialize)]
struct ResolveWork {
    id: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    cited_by_count: Option<u32>,
    #[serde(default)]
    referenced_works: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct Authorship {
    #[serde(default)]
    author: Option<Author>,
}

#[derive(Debug, Deserialize)]
struct Author {
    #[serde(default)]
    display_name: Option<String>,
}

#[derive(Debug, Deserialize)]
struct Location {
    #[serde(default)]
    landing_page_url: Option<String>,
    #[serde(default)]
    pdf_url: Option<String>,
    #[serde(default)]
    source: Option<SourceInfo>,
}

#[derive(Debug, Deserialize)]
struct SourceInfo {
    #[serde(default)]
    display_name: Option<String>,
}

#[derive(Debug, Deserialize)]
struct OpenAccess {
    #[serde(default)]
    oa_url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct Topic {
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    subfield: Option<TopicName>,
    #[serde(default)]
    field: Option<TopicName>,
}

#[derive(Debug, Deserialize)]
struct TopicName {
    #[serde(default)]
    display_name: Option<String>,
}

#[cfg(test)]
mod tests;
