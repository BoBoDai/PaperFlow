//! Hugging Face Daily Papers client.
//!
//! Fetches community-curated daily, weekly, and monthly best AI/ML papers from
//! the public, zero-auth Hugging Face Daily Papers endpoint:
//! <https://huggingface.co/api/daily_papers>.

use std::future::Future;
use std::time::Duration;

use chrono::{DateTime, Datelike, Duration as ChronoDuration, NaiveDate, Utc};
use paperflow_core::{
    Error, Paper, Result, Source, TrendingPaper, TrendingPeriod, TrendingResponse, TrendingSource,
};
use serde::Deserialize;

use crate::search::{MAX_API_RESPONSE_BYTES, read_bounded_text, request_error};

const HF_DAILY_PAPERS_API: &str = "https://huggingface.co/api/daily_papers";
const HF_MIRROR_DAILY_PAPERS_API: &str = "https://hf-mirror.com/api/daily_papers";
const MAX_LIMIT: usize = 50;

/// Abstraction for fetching top/trending papers by time window.
pub trait TrendingFeed: Send + Sync {
    fn fetch_trending(
        &self,
        period: TrendingPeriod,
        limit: usize,
    ) -> impl Future<Output = Result<TrendingResponse>> + Send;
}

/// HTTP-backed client for Hugging Face Daily Papers.
///
/// Always follows the system proxy for the primary `huggingface.co` endpoint
/// (never bypassed by `academic_direct`, which only applies to arXiv/OpenAlex),
/// and falls back to `hf-mirror.com` on direct connection failures.
pub struct HuggingFaceDailyClient {
    proxied: reqwest::Client,
    direct: reqwest::Client,
    endpoint: String,
    fallback_endpoint: Option<String>,
}

impl HuggingFaceDailyClient {
    pub fn new() -> Result<Self> {
        Self::build(HF_DAILY_PAPERS_API, Some(HF_MIRROR_DAILY_PAPERS_API.into()))
    }

    pub fn with_endpoint(endpoint: impl Into<String>) -> Result<Self> {
        Self::build(endpoint, None)
    }

    fn build(endpoint: impl Into<String>, fallback_endpoint: Option<String>) -> Result<Self> {
        let builder = || {
            reqwest::Client::builder()
                .user_agent(concat!("PaperFlow/", env!("CARGO_PKG_VERSION")))
                .timeout(Duration::from_secs(15))
        };

        let proxied = builder()
            .build()
            .map_err(|e| Error::Network(format!("failed to build HTTP client: {e}")))?;
        let direct = builder()
            .no_proxy()
            .build()
            .map_err(|e| Error::Network(format!("failed to build HTTP client: {e}")))?;

        Ok(Self {
            proxied,
            direct,
            endpoint: endpoint.into(),
            fallback_endpoint,
        })
    }

    async fn fetch_from(
        client: &reqwest::Client,
        endpoint: &str,
        params: &[(&str, String)],
    ) -> Result<Vec<TrendingPaper>> {
        let response = client
            .get(endpoint)
            .query(params)
            .send()
            .await
            .map_err(|e| request_error("Hugging Face Daily Papers request failed", e))?;

        if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
            return Err(Error::Network(
                "Hugging Face 限流（HTTP 429），请稍后重试".into(),
            ));
        }

        let response = response
            .error_for_status()
            .map_err(|e| request_error("Hugging Face Daily Papers returned an error status", e))?;

        let body = read_bounded_text(
            response,
            MAX_API_RESPONSE_BYTES,
            "failed to read Hugging Face Daily Papers response",
        )
        .await?;

        parse_daily_papers(&body)
    }

    async fn fetch_raw(&self, params: Vec<(&str, String)>) -> Result<Vec<TrendingPaper>> {
        match Self::fetch_from(&self.proxied, &self.endpoint, &params).await {
            Ok(papers) => Ok(papers),
            Err(primary_err @ Error::Network(_)) => {
                let Some(mirror) = self.fallback_endpoint.as_deref() else {
                    return Err(primary_err);
                };
                tracing::warn!(
                    error = %primary_err,
                    mirror,
                    "primary Hugging Face Daily Papers endpoint failed; trying mirror"
                );
                match Self::fetch_from(&self.direct, mirror, &params).await {
                    Ok(papers) => Ok(papers),
                    Err(mirror_err) => {
                        tracing::warn!(error = %mirror_err, "Hugging Face mirror fallback also failed");
                        Err(primary_err)
                    }
                }
            }
            Err(other) => Err(other),
        }
    }

    async fn fetch_for_period(
        &self,
        period: TrendingPeriod,
        limit: usize,
        today: NaiveDate,
    ) -> Result<TrendingResponse> {
        let limit = limit.clamp(1, MAX_LIMIT);
        let limit_str = limit.to_string();

        match period {
            TrendingPeriod::Day => {
                // Omitting `date` returns the most recent active Daily Papers issue
                // even on weekends or holidays when arXiv has no new submissions.
                let mut papers = self.fetch_raw(vec![("limit", limit_str)]).await?;
                sort_by_popularity(&mut papers);
                let window_label = papers
                    .first()
                    .map(|item| item.paper.published.format("%Y-%m-%d").to_string())
                    .unwrap_or_else(|| today.format("%Y-%m-%d").to_string());
                papers.truncate(limit);
                Ok(TrendingResponse {
                    source: TrendingSource::HuggingFace,
                    period,
                    window_label,
                    papers,
                })
            }
            TrendingPeriod::Week => {
                let current_week = format_iso_week(today);
                let mut window_label = current_week.clone();
                // Some years have an ISO week 53 that Hugging Face rejects with HTTP 400,
                // and early Monday UTC can return empty before the week starts.
                let mut papers = match self
                    .fetch_raw(vec![
                        ("week", current_week),
                        ("sort", "trending".into()),
                        ("limit", limit_str.clone()),
                    ])
                    .await
                {
                    Ok(list) if !list.is_empty() => list,
                    Ok(_) | Err(Error::Network(_)) => {
                        let prev_week = format_iso_week(today - ChronoDuration::days(7));
                        window_label = prev_week.clone();
                        self.fetch_raw(vec![
                            ("week", prev_week),
                            ("sort", "trending".into()),
                            ("limit", limit_str),
                        ])
                        .await?
                    }
                    Err(other) => return Err(other),
                };
                sort_by_popularity(&mut papers);
                papers.truncate(limit);
                Ok(TrendingResponse {
                    source: TrendingSource::HuggingFace,
                    period,
                    window_label,
                    papers,
                })
            }
            TrendingPeriod::Month => {
                let current_month = format_year_month(today);
                let mut window_label = current_month.clone();
                let mut papers = match self
                    .fetch_raw(vec![
                        ("month", current_month),
                        ("sort", "trending".into()),
                        ("limit", limit_str.clone()),
                    ])
                    .await
                {
                    Ok(list) if !list.is_empty() => list,
                    Ok(_) | Err(Error::Network(_)) => {
                        let prev_month = format_year_month(previous_month_date(today));
                        window_label = prev_month.clone();
                        self.fetch_raw(vec![
                            ("month", prev_month),
                            ("sort", "trending".into()),
                            ("limit", limit_str),
                        ])
                        .await?
                    }
                    Err(other) => return Err(other),
                };
                sort_by_popularity(&mut papers);
                papers.truncate(limit);
                Ok(TrendingResponse {
                    source: TrendingSource::HuggingFace,
                    period,
                    window_label,
                    papers,
                })
            }
        }
    }
}

impl TrendingFeed for HuggingFaceDailyClient {
    async fn fetch_trending(
        &self,
        period: TrendingPeriod,
        limit: usize,
    ) -> Result<TrendingResponse> {
        self.fetch_for_period(period, limit, Utc::now().date_naive())
            .await
    }
}

fn format_iso_week(date: NaiveDate) -> String {
    let iso = date.iso_week();
    format!("{:04}-W{:02}", iso.year(), iso.week())
}

fn format_year_month(date: NaiveDate) -> String {
    format!("{:04}-{:02}", date.year(), date.month())
}

fn previous_month_date(date: NaiveDate) -> NaiveDate {
    let (year, month) = if date.month() == 1 {
        (date.year() - 1, 12)
    } else {
        (date.year(), date.month() - 1)
    };
    NaiveDate::from_ymd_opt(year, month, 1).unwrap_or(date - ChronoDuration::days(30))
}

fn sort_by_popularity(papers: &mut [TrendingPaper]) {
    papers.sort_by(|a, b| {
        b.upvotes
            .unwrap_or(0)
            .cmp(&a.upvotes.unwrap_or(0))
            .then_with(|| b.github_stars.unwrap_or(0).cmp(&a.github_stars.unwrap_or(0)))
            .then_with(|| b.paper.published.cmp(&a.paper.published))
            .then_with(|| a.paper.id.cmp(&b.paper.id))
    });
}

/// Parse a Hugging Face Daily Papers JSON array into [`TrendingPaper`] entries.
pub fn parse_daily_papers(json: &str) -> Result<Vec<TrendingPaper>> {
    let entries: Vec<HfDailyEntry> = serde_json::from_str(json)
        .map_err(|e| Error::Parse(format!("invalid Hugging Face Daily Papers response: {e}")))?;

    let total = entries.len();
    let mut papers = Vec::with_capacity(total);
    let mut first_error: Option<String> = None;

    for entry in entries {
        match entry_to_trending_paper(entry) {
            Ok(item) => papers.push(item),
            Err(reason) => {
                tracing::warn!(reason, "skipping unusable Hugging Face daily paper");
                if first_error.is_none() {
                    first_error = Some(reason);
                }
            }
        }
    }

    if total > 0 && papers.is_empty() {
        return Err(Error::Parse(format!(
            "all {total} Hugging Face daily papers failed to parse: {}",
            first_error.unwrap_or_default()
        )));
    }

    Ok(papers)
}

fn entry_to_trending_paper(entry: HfDailyEntry) -> std::result::Result<TrendingPaper, String> {
    let raw = entry.paper;
    let id = raw.id.trim().to_string();
    if id.is_empty() {
        return Err("Hugging Face paper has no id".into());
    }

    let title = normalize(
        raw.title
            .as_deref()
            .or(entry.title.as_deref())
            .unwrap_or_default(),
    );
    if title.is_empty() {
        return Err(format!("Hugging Face paper {id} has no title"));
    }

    let abstract_text = normalize(
        raw.summary
            .as_deref()
            .or(entry.summary.as_deref())
            .unwrap_or_default(),
    );

    let published_raw = raw
        .published_at
        .as_deref()
        .or(entry.published_at.as_deref())
        .or(raw.submitted_on_daily_at.as_deref())
        .ok_or_else(|| format!("Hugging Face paper {id} has no publication date"))?;
    let published = DateTime::parse_from_rfc3339(published_raw.trim())
        .map_err(|e| format!("Hugging Face paper {id} has invalid date: {e}"))?
        .with_timezone(&Utc);

    let authors = raw
        .authors
        .into_iter()
        .filter(|author| !author.hidden)
        .filter_map(|author| author.name)
        .map(|name| normalize(&name))
        .filter(|name| !name.is_empty())
        .collect();

    let categories = raw
        .ai_keywords
        .unwrap_or_default()
        .into_iter()
        .map(|kw| normalize(&kw))
        .filter(|kw| !kw.is_empty())
        .take(4)
        .collect();

    let venue = raw
        .organization
        .or(entry.organization)
        .and_then(|org| org.fullname.or(org.name))
        .map(|name| normalize(&name))
        .filter(|name| !name.is_empty());

    let github_repo = raw
        .github_repo
        .map(|url| url.trim().to_string())
        .filter(|url| url.starts_with("https://") || url.starts_with("http://"));

    let highlight = raw
        .ai_summary
        .map(|text| normalize(&text))
        .filter(|text| !text.is_empty());

    Ok(TrendingPaper {
        paper: Paper {
            pdf_url: format!("https://arxiv.org/pdf/{id}"),
            id,
            title,
            authors,
            abstract_text,
            categories,
            published,
            source: Source::Arxiv,
            venue,
        },
        upvotes: raw.upvotes,
        github_repo,
        github_stars: raw.github_stars,
        cited_by_count: None,
        highlight,
    })
}

fn normalize(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HfDailyEntry {
    paper: HfPaper,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    organization: Option<HfOrganization>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HfPaper {
    id: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    submitted_on_daily_at: Option<String>,
    #[serde(default)]
    authors: Vec<HfAuthor>,
    #[serde(default)]
    upvotes: Option<u32>,
    #[serde(default)]
    github_repo: Option<String>,
    #[serde(default)]
    github_stars: Option<u32>,
    #[serde(default, rename = "ai_keywords")]
    ai_keywords: Option<Vec<String>>,
    #[serde(default, rename = "ai_summary")]
    ai_summary: Option<String>,
    #[serde(default)]
    organization: Option<HfOrganization>,
}

#[derive(Debug, Deserialize)]
struct HfAuthor {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    hidden: bool,
}

#[derive(Debug, Deserialize)]
struct HfOrganization {
    #[serde(default)]
    fullname: Option<String>,
    #[serde(default)]
    name: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_JSON: &str = r#"[
      {
        "title": "Fallback Title",
        "publishedAt": "2026-12-20T00:00:00.000Z",
        "paper": {
          "id": "2612.22573",
          "title": "360-JEPA: Latent Prediction Is All You Need",
          "summary": "A latent prediction objective for panoramic vision.",
          "publishedAt": "2026-12-14T00:00:00.000Z",
          "authors": [
            {"name": "Alice Smith", "hidden": false},
            {"name": "Hidden Bot", "hidden": true}
          ],
          "upvotes": 290,
          "githubRepo": "https://github.com/example/360-JEPA",
          "githubStars": 1302,
          "ai_keywords": ["visual encoders", "latent prediction", "360", "JEPA", "extra"],
          "ai_summary": "Adapts frozen visual encoders to 360 panoramas.",
          "organization": {"fullname": "DeepCybo Lab"}
        }
      },
      {
        "paper": {
          "id": "2612.99999",
          "title": "Higher Upvoted Paper",
          "summary": "Abstract.",
          "publishedAt": "2026-12-15T00:00:00.000Z",
          "authors": [{"name": "Bob Lee"}],
          "upvotes": 410
        }
      }
    ]"#;

    #[test]
    fn parses_daily_papers_and_sorts_by_upvotes() {
        let mut parsed = parse_daily_papers(SAMPLE_JSON).expect("sample should parse");
        assert_eq!(parsed.len(), 2);

        sort_by_popularity(&mut parsed);
        assert_eq!(parsed[0].paper.id, "2612.99999");
        assert_eq!(parsed[0].upvotes, Some(410));

        let second = &parsed[1];
        assert_eq!(second.paper.id, "2612.22573");
        assert_eq!(second.paper.pdf_url, "https://arxiv.org/pdf/2612.22573");
        assert_eq!(second.paper.source, Source::Arxiv);
        assert_eq!(second.paper.authors, vec!["Alice Smith"]);
        assert_eq!(second.paper.categories.len(), 4);
        assert_eq!(second.paper.venue.as_deref(), Some("DeepCybo Lab"));
        assert_eq!(
            second.github_repo.as_deref(),
            Some("https://github.com/example/360-JEPA")
        );
        assert_eq!(second.github_stars, Some(1302));
        assert_eq!(
            second.highlight.as_deref(),
            Some("Adapts frozen visual encoders to 360 panoramas.")
        );
    }

    #[test]
    fn formats_iso_week_and_previous_month_cleanly() {
        let jan = NaiveDate::from_ymd_opt(2026, 1, 1).unwrap();
        assert_eq!(format_year_month(previous_month_date(jan)), "2025-12");

        let mar = NaiveDate::from_ymd_opt(2026, 3, 15).unwrap();
        assert_eq!(format_year_month(previous_month_date(mar)), "2026-02");
        assert_eq!(format_iso_week(mar), "2026-W11");
    }

    #[test]
    fn rejects_invalid_json_or_all_broken_entries() {
        assert!(matches!(parse_daily_papers("not json"), Err(Error::Parse(_))));
        assert!(matches!(
            parse_daily_papers(r#"[{"paper": {"id": ""}}]"#),
            Err(Error::Parse(_))
        ));
    }

    #[test]
    fn serializes_trending_enums_matching_frontend_contract() {
        assert_eq!(
            serde_json::to_string(&TrendingSource::HuggingFace).unwrap(),
            "\"hugging_face\""
        );
        assert_eq!(
            serde_json::to_string(&TrendingSource::OpenAlex).unwrap(),
            "\"open_alex\""
        );
        assert_eq!(
            serde_json::to_string(&TrendingPeriod::Day).unwrap(),
            "\"day\""
        );
    }

    #[test]
    fn default_client_configures_mirror_fallback_and_custom_endpoint_disables_it() {
        let default_client = HuggingFaceDailyClient::new().expect("default client should build");
        assert_eq!(default_client.endpoint, HF_DAILY_PAPERS_API);
        assert_eq!(
            default_client.fallback_endpoint.as_deref(),
            Some(HF_MIRROR_DAILY_PAPERS_API)
        );

        let custom = HuggingFaceDailyClient::with_endpoint("http://127.0.0.1:9/api")
            .expect("custom client should build");
        assert!(custom.fallback_endpoint.is_none());
    }

    #[tokio::test]
    #[ignore = "hits the live Hugging Face Daily Papers API (or mirror fallback)"]
    async fn live_fetch_trending_succeeds_even_without_proxy_env() {
        let client = HuggingFaceDailyClient::new().expect("client should build");
        let response = client
            .fetch_trending(TrendingPeriod::Day, 5)
            .await
            .expect("live trending fetch should succeed");
        assert!(!response.papers.is_empty());
    }
}
