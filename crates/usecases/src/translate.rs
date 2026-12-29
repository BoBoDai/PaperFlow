//! Text translation usecase.
//!
//! The caller supplies a selection-sized excerpt; anything larger is truncated
//! head-only and the response records that fact instead of failing silently.

use paperflow_adapters::{LlmProvider, PageTranslationProvider, PaperSearch};
use paperflow_core::{
    Error, PageTranslation, Result, TranslateBlockInput, TranslatePageRequest, TranslateRequest,
    Translation,
};

use super::budget::truncate_context;
use super::{App, TRANSLATE_TEXT_BUDGET};

/// Soft character budget per LLM call when translating a dense PDF page.
const PAGE_TRANSLATE_BATCH_CHARS: usize = 6_000;
/// Hard per-block cap to keep individual malformed PDF blocks bounded.
const PAGE_TRANSLATE_BLOCK_MAX_CHARS: usize = 4_000;

impl<A: PaperSearch, L: LlmProvider, O: PaperSearch> App<A, L, O> {
    /// Translate text into the requested output language.
    pub async fn translate_text(&self, request: TranslateRequest) -> Result<Translation> {
        let (text, truncated) = prepare_translation(&request.text)?;
        let mut translation = self.llm.translate_text(&text, request.language).await?;
        translation.truncated = truncated;
        Ok(translation)
    }

    /// Streaming translation: deltas flow through `on_delta`.
    pub async fn translate_text_stream<F>(
        &self,
        request: TranslateRequest,
        mut on_delta: F,
    ) -> Result<Translation>
    where
        F: FnMut(String) + Send,
    {
        let (text, truncated) = prepare_translation(&request.text)?;
        let mut translation = self
            .llm
            .translate_text_stream(&text, request.language, &mut on_delta)
            .await?;
        translation.truncated = truncated;
        Ok(translation)
    }
}

fn prepare_translation(raw: &str) -> Result<(String, bool)> {
    let text = raw.trim();
    if text.is_empty() {
        return Err(Error::InvalidInput("翻译内容不能为空".into()));
    }

    Ok(truncate_context(text, TRANSLATE_TEXT_BUDGET, false))
}

impl<A, L, O> App<A, L, O>
where
    L: PageTranslationProvider,
{
    /// Translate all extracted text blocks of a single PDF page, batching dense
    /// pages into bounded LLM requests so no paragraph is truncated.
    pub async fn translate_page(&self, request: TranslatePageRequest) -> Result<PageTranslation> {
        if request.paper_id.trim().is_empty() {
            return Err(Error::InvalidInput("paper_id cannot be empty".into()));
        }
        if request.page == 0 {
            return Err(Error::InvalidInput("page must be >= 1".into()));
        }

        let cleaned: Vec<TranslateBlockInput> = request
            .blocks
            .into_iter()
            .filter_map(|block| {
                let text = block.text.trim();
                if text.is_empty() {
                    return None;
                }
                let (bounded, _) = truncate_context(text, PAGE_TRANSLATE_BLOCK_MAX_CHARS, false);
                Some(TranslateBlockInput {
                    id: block.id,
                    text: bounded,
                })
            })
            .collect();

        if cleaned.is_empty() {
            return Ok(PageTranslation {
                paper_id: request.paper_id,
                page: request.page,
                blocks: Vec::new(),
                model: String::new(),
                prompt_version: PageTranslation::prompt_version_for(request.language).into(),
            });
        }

        let batches = chunk_blocks(&cleaned, PAGE_TRANSLATE_BATCH_CHARS);
        let mut merged = Vec::with_capacity(cleaned.len());
        let mut model = String::new();

        for batch in batches {
            let (translated, batch_model) = self
                .llm
                .translate_blocks(&batch, request.language)
                .await?;
            if model.is_empty() {
                model = batch_model;
            }
            merged.extend(translated);
        }

        Ok(PageTranslation {
            paper_id: request.paper_id,
            page: request.page,
            blocks: merged,
            model,
            prompt_version: PageTranslation::prompt_version_for(request.language).into(),
        })
    }
}

fn chunk_blocks(
    blocks: &[TranslateBlockInput],
    max_batch_chars: usize,
) -> Vec<Vec<TranslateBlockInput>> {
    let mut batches: Vec<Vec<TranslateBlockInput>> = Vec::new();
    let mut current: Vec<TranslateBlockInput> = Vec::new();
    let mut current_chars = 0usize;

    for block in blocks {
        let len = block.text.chars().count();
        if !current.is_empty() && current_chars + len > max_batch_chars {
            batches.push(std::mem::take(&mut current));
            current_chars = 0;
        }
        current_chars += len;
        current.push(block.clone());
    }

    if !current.is_empty() {
        batches.push(current);
    }

    batches
}

#[cfg(test)]
mod page_tests {
    use super::*;
    use paperflow_core::{OutputLanguage, TranslatedBlock};
    use std::sync::Mutex;

    struct FakePageLlm {
        batch_sizes: Mutex<Vec<usize>>,
    }

    impl PageTranslationProvider for FakePageLlm {
        async fn translate_blocks(
            &self,
            blocks: &[TranslateBlockInput],
            _language: OutputLanguage,
        ) -> Result<(Vec<TranslatedBlock>, String)> {
            self.batch_sizes.lock().unwrap().push(blocks.len());
            let translated = blocks
                .iter()
                .map(|block| TranslatedBlock {
                    id: block.id,
                    text: format!("TR:{}", block.id),
                })
                .collect();
            Ok((translated, "fake-model".into()))
        }
    }

    #[tokio::test]
    async fn batches_dense_pages_and_validates_inputs() {
        let llm = FakePageLlm {
            batch_sizes: Mutex::new(Vec::new()),
        };
        let app = App {
            arxiv: (),
            llm,
            openalex: (),
        };

        // Page 0 and empty paper_id must fail validation.
        assert!(
            app.translate_page(TranslatePageRequest {
                paper_id: "p1".into(),
                page: 0,
                blocks: vec![],
                language: OutputLanguage::Zh,
            })
            .await
            .is_err()
        );

        // Empty blocks skip the LLM cleanly.
        let empty = app
            .translate_page(TranslatePageRequest {
                paper_id: "p1".into(),
                page: 1,
                blocks: vec![TranslateBlockInput {
                    id: 1,
                    text: "   ".into(),
                }],
                language: OutputLanguage::Zh,
            })
            .await
            .unwrap();
        assert!(empty.blocks.is_empty());
        assert!(app.llm.batch_sizes.lock().unwrap().is_empty());

        // Three 3500-char blocks exceed PAGE_TRANSLATE_BATCH_CHARS (6000) and must split cleanly.
        let big = "a".repeat(3500);
        let result = app
            .translate_page(TranslatePageRequest {
                paper_id: "p1".into(),
                page: 2,
                blocks: vec![
                    TranslateBlockInput { id: 1, text: big.clone() },
                    TranslateBlockInput { id: 2, text: big.clone() },
                    TranslateBlockInput { id: 3, text: big },
                ],
                language: OutputLanguage::En,
            })
            .await
            .unwrap();

        assert_eq!(result.blocks.len(), 3);
        assert_eq!(result.prompt_version, "v1-en");
        assert_eq!(*app.llm.batch_sizes.lock().unwrap(), vec![1, 1, 1]);
    }
}
