//! Trending / best-papers orchestration.

use std::collections::HashSet;

use paperflow_adapters::TrendingFeed;
use paperflow_core::{Result, TrendingPeriod, TrendingResponse, TrendingSource};

/// Default number of ranked papers returned per trending board view.
pub const TRENDING_DEFAULT_LIMIT: usize = 30;
/// Upper bound accepted from IPC callers.
pub const TRENDING_MAX_LIMIT: usize = 50;

/// Fetch a daily, weekly, or monthly trending paper board from the selected
/// ranking source, clamping limits and deduplicating by normalized title.
pub async fn fetch_trending_papers<H, O>(
    huggingface: &H,
    openalex: &O,
    source: TrendingSource,
    period: TrendingPeriod,
    limit: usize,
) -> Result<TrendingResponse>
where
    H: TrendingFeed,
    O: TrendingFeed,
{
    let limit = if limit == 0 {
        TRENDING_DEFAULT_LIMIT
    } else {
        limit.min(TRENDING_MAX_LIMIT)
    };

    let mut response = match source {
        TrendingSource::HuggingFace => huggingface.fetch_trending(period, limit).await?,
        TrendingSource::OpenAlex => openalex.fetch_trending(period, limit).await?,
    };

    let mut seen = HashSet::new();
    response
        .papers
        .retain(|item| seen.insert(item.paper.dedup_key()));
    response.papers.truncate(limit);

    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use paperflow_core::{Paper, Source, TrendingPaper};
    use std::sync::Mutex;

    struct FakeTrending {
        source: TrendingSource,
        items: Vec<TrendingPaper>,
        recorded_limits: Mutex<Vec<usize>>,
    }

    impl TrendingFeed for FakeTrending {
        async fn fetch_trending(
            &self,
            period: TrendingPeriod,
            limit: usize,
        ) -> Result<TrendingResponse> {
            self.recorded_limits.lock().unwrap().push(limit);
            Ok(TrendingResponse {
                source: self.source,
                period,
                window_label: "2026-W52".into(),
                papers: self.items.clone(),
            })
        }
    }

    fn mk_trending(id: &str, title: &str, upvotes: u32) -> TrendingPaper {
        TrendingPaper {
            paper: Paper {
                id: id.into(),
                title: title.into(),
                authors: vec!["Alice".into()],
                abstract_text: "Abstract".into(),
                categories: vec![],
                published: Utc::now(),
                pdf_url: format!("https://arxiv.org/pdf/{id}"),
                source: Source::Arxiv,
                venue: None,
            },
            upvotes: Some(upvotes),
            github_repo: None,
            github_stars: None,
            cited_by_count: None,
            highlight: None,
        }
    }

    #[tokio::test]
    async fn routes_by_source_clamps_limit_and_dedupes_titles() {
        let hf = FakeTrending {
            source: TrendingSource::HuggingFace,
            items: vec![
                mk_trending("1", "Self-Supervised Vision", 120),
                mk_trending("2", "Self Supervised Vision!", 90),
                mk_trending("3", "Second Paper", 80),
            ],
            recorded_limits: Mutex::new(Vec::new()),
        };
        let oa = FakeTrending {
            source: TrendingSource::OpenAlex,
            items: vec![mk_trending("W1", "OpenAlex Top", 0)],
            recorded_limits: Mutex::new(Vec::new()),
        };

        let hf_res =
            fetch_trending_papers(&hf, &oa, TrendingSource::HuggingFace, TrendingPeriod::Week, 999)
                .await
                .unwrap();
        assert_eq!(hf_res.source, TrendingSource::HuggingFace);
        assert_eq!(hf_res.papers.len(), 2);
        assert_eq!(*hf.recorded_limits.lock().unwrap(), vec![TRENDING_MAX_LIMIT]);
        assert!(oa.recorded_limits.lock().unwrap().is_empty());

        let oa_res =
            fetch_trending_papers(&hf, &oa, TrendingSource::OpenAlex, TrendingPeriod::Month, 0)
                .await
                .unwrap();
        assert_eq!(oa_res.source, TrendingSource::OpenAlex);
        assert_eq!(oa_res.papers.len(), 1);
        assert_eq!(
            *oa.recorded_limits.lock().unwrap(),
            vec![TRENDING_DEFAULT_LIMIT]
        );
    }
}
