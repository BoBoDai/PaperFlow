//! Interest feed usecases.

use futures_util::future::try_join_all;
use paperflow_adapters::{LlmProvider, PaperSearch};
use paperflow_core::{Error, FeedPage, Paper, Result, Source};

use super::{App, FEED_MAX_LIMIT, MAX_FEED_INTERESTS, dedupe};

impl<A: PaperSearch, L: LlmProvider, O: PaperSearch> App<A, L, O> {
    /// Interest-based feed returning one page of newest papers.
    ///
    /// arXiv is the primary source; when page 1 is empty or fails, OpenAlex is
    /// used as fallback. `has_more` is computed before deduplication so
    /// duplicate titles do not look like end-of-feed.
    pub async fn browse_feed(
        &self,
        interests: &[String],
        offset: usize,
        limit: usize,
    ) -> Result<FeedPage> {
        self.browse_feed_with_source(interests, offset, limit, None)
            .await
    }

    /// Paginated interest feed pinned to `source` when provided by the previous
    /// [`FeedPage::source`], so OpenAlex fallback feeds can paginate past page
    /// 1 and arXiv feeds do not switch sources mid-pagination.
    pub async fn browse_feed_with_source(
        &self,
        interests: &[String],
        offset: usize,
        limit: usize,
        source: Option<Source>,
    ) -> Result<FeedPage> {
        let interests = normalize_interests(interests);
        if interests.is_empty() {
            return Ok(FeedPage {
                papers: Vec::new(),
                has_more: false,
                source: None,
            });
        }

        let interests = self.translate_interests(&interests).await?;
        let interests = normalize_interests(&interests);
        if interests.is_empty() {
            return Ok(FeedPage {
                papers: Vec::new(),
                has_more: false,
                source: None,
            });
        }

        let limit = limit.clamp(1, FEED_MAX_LIMIT);
        let offset = (offset / limit) * limit;

        let page = match source {
            Some(Source::OpenAlex) => {
                let papers = self.openalex.feed(&interests, offset, limit).await?;
                feed_page(papers, limit, Source::OpenAlex)
            }
            Some(Source::Arxiv) if offset > 0 => {
                let papers = self.arxiv.feed(&interests, offset, limit).await?;
                feed_page(papers, limit, Source::Arxiv)
            }
            _ => match self.arxiv.feed(&interests, offset, limit).await {
                Ok(papers) if !papers.is_empty() => feed_page(papers, limit, Source::Arxiv),
                // An empty page past the first one without a pinned OpenAlex
                // source means the feed is exhausted.
                Ok(_) if offset > 0 => FeedPage {
                    papers: Vec::new(),
                    has_more: false,
                    source: Some(Source::Arxiv),
                },
                Ok(_) => match self.openalex.feed(&interests, offset, limit).await {
                    Ok(papers) => feed_page(papers, limit, Source::OpenAlex),
                    Err(openalex_error) => {
                        return Err(Error::Sources(format!(
                            "arXiv returned no results; OpenAlex: {openalex_error}"
                        )));
                    }
                },
                Err(arxiv_error) => {
                    tracing::warn!(
                        error = %arxiv_error,
                        offset,
                        "arXiv feed failed; falling back to OpenAlex"
                    );

                    match self.openalex.feed(&interests, offset, limit).await {
                        Ok(papers) => feed_page(papers, limit, Source::OpenAlex),
                        Err(openalex_error) => {
                            return Err(Error::Sources(format!(
                                "arXiv: {arxiv_error}; OpenAlex: {openalex_error}"
                            )));
                        }
                    }
                }
            },
        };

        tracing::debug!(
            papers = page.papers.len(),
            has_more = page.has_more,
            source = ?page.source,
            "feed page ready"
        );

        Ok(page)
    }

    async fn translate_interests(&self, interests: &[String]) -> Result<Vec<String>> {
        try_join_all(interests.iter().map(|interest| async move {
            let trimmed = interest.trim();
            let lower = trimmed.to_ascii_lowercase();
            // Keep structured arXiv category / author prefixes intact.
            if lower.starts_with("cat:") {
                return Ok(trimmed.to_string());
            }
            if lower.starts_with("author:") {
                let name = trimmed[7..].trim();
                let translated = self.effective_query(name).await?;
                return Ok(format!("author:{translated}"));
            }
            if lower.starts_with("au:") {
                let name = trimmed[3..].trim();
                let translated = self.effective_query(name).await?;
                return Ok(format!("author:{translated}"));
            }
            self.effective_query(trimmed).await
        }))
        .await
    }
}

pub(crate) fn normalize_interests(interests: &[String]) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();

    interests
        .iter()
        .map(|interest| interest.trim())
        .filter(|interest| !interest.is_empty())
        .filter(|interest| seen.insert(interest.to_lowercase()))
        .take(MAX_FEED_INTERESTS)
        .map(|interest| interest.to_string())
        .collect()
}

fn feed_page(raw: Vec<Paper>, limit: usize, source: Source) -> FeedPage {
    // Compute before dedupe so duplicate titles do not make a full page look
    // like the end of the feed.
    let has_more = raw.len() >= limit;
    FeedPage {
        papers: dedupe(raw),
        has_more,
        source: Some(source),
    }
}
