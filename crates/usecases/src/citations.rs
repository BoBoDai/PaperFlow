//! Citation graph orchestration.

use std::collections::HashSet;

use paperflow_adapters::CitationLookup;
use paperflow_core::{CitationGraph, Paper, RelatedPaper, Result};

/// Default number of references / citing papers to return per direction.
pub const CITATIONS_DEFAULT_LIMIT: usize = 15;
/// Upper bound accepted from IPC callers.
pub const CITATIONS_MAX_LIMIT: usize = 25;

/// Resolve a paper's referenced works and citing works, deduplicating each
/// list and filtering out accidental self-citations.
pub async fn fetch_paper_citations<C: CitationLookup>(
    client: &C,
    paper: &Paper,
    limit: usize,
) -> Result<CitationGraph> {
    let limit = if limit == 0 {
        CITATIONS_DEFAULT_LIMIT
    } else {
        limit.min(CITATIONS_MAX_LIMIT)
    };

    let mut graph = client.fetch_citations(paper, limit).await?;
    let self_key = paper.dedup_key();

    graph.references = clean_related(graph.references, &self_key, limit);
    graph.citations = clean_related(graph.citations, &self_key, limit);

    Ok(graph)
}

fn clean_related(items: Vec<RelatedPaper>, self_key: &str, limit: usize) -> Vec<RelatedPaper> {
    let mut seen = HashSet::new();
    items
        .into_iter()
        .filter(|item| {
            let key = item.paper.dedup_key();
            !key.is_empty() && key != self_key && seen.insert(key)
        })
        .take(limit)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use paperflow_core::Source;
    use std::sync::Mutex;

    struct FakeCitations {
        graph: CitationGraph,
        recorded_limits: Mutex<Vec<usize>>,
    }

    impl CitationLookup for FakeCitations {
        async fn fetch_citations(&self, _paper: &Paper, limit: usize) -> Result<CitationGraph> {
            self.recorded_limits.lock().unwrap().push(limit);
            Ok(self.graph.clone())
        }
    }

    fn mk_paper(id: &str, title: &str) -> Paper {
        Paper {
            id: id.into(),
            title: title.into(),
            authors: vec!["Alice".into()],
            abstract_text: "Abstract".into(),
            categories: vec![],
            published: Utc::now(),
            pdf_url: String::new(),
            source: Source::OpenAlex,
            venue: None,
        }
    }

    #[tokio::test]
    async fn filters_self_citations_dedupes_and_clamps_limit() {
        let target = mk_paper("W1", "Attention Is All You Need");
        let client = FakeCitations {
            graph: CitationGraph {
                openalex_id: Some("W1".into()),
                cited_by_count: Some(100),
                references_total: 3,
                references: vec![
                    RelatedPaper {
                        paper: mk_paper("W1", "Attention Is All You Need!"),
                        cited_by_count: Some(100),
                    },
                    RelatedPaper {
                        paper: mk_paper("W2", "End-To-End Memory Networks"),
                        cited_by_count: Some(50),
                    },
                    RelatedPaper {
                        paper: mk_paper("W3", "End To End Memory Networks"),
                        cited_by_count: Some(40),
                    },
                ],
                citations: vec![RelatedPaper {
                    paper: mk_paper("W4", "BERT"),
                    cited_by_count: Some(90),
                }],
            },
            recorded_limits: Mutex::new(Vec::new()),
        };

        let result = fetch_paper_citations(&client, &target, 100).await.unwrap();
        assert_eq!(result.references.len(), 1);
        assert_eq!(result.references[0].paper.id, "W2");
        assert_eq!(result.citations.len(), 1);
        assert_eq!(
            *client.recorded_limits.lock().unwrap(),
            vec![CITATIONS_MAX_LIMIT]
        );

        let _ = fetch_paper_citations(&client, &target, 0).await.unwrap();
        assert_eq!(
            *client.recorded_limits.lock().unwrap(),
            vec![CITATIONS_MAX_LIMIT, CITATIONS_DEFAULT_LIMIT]
        );
    }
}
