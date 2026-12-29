//! Text translation usecase.
//!
//! The caller supplies a selection-sized excerpt; anything larger is truncated
//! head-only and the response records that fact instead of failing silently.

use paperflow_adapters::{
    FastBlockTranslator, LlmProvider, PageTranslationProvider, PaperSearch,
};
use paperflow_core::{
    Error, PageTranslation, PageTranslationEngine, Result, TranslateBlockInput,
    TranslatePageRequest, TranslateRequest, TranslatedBlock, Translation,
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
    /// Translate all extracted text blocks of a single PDF page, streaming each
    /// completed block through `on_block` so the UI paints progressively.
    pub async fn translate_page_stream<F, FT>(
        &self,
        fast: &FT,
        request: TranslatePageRequest,
        on_block: F,
    ) -> Result<PageTranslation>
    where
        F: FnMut(TranslatedBlock) + Send,
        FT: FastBlockTranslator,
    {
        translate_page_stream_with(fast, &self.llm, request, on_block).await
    }
}

/// Transport-agnostic page translation pipeline accepting an explicit LLM
/// implementation (allowing per-request provider overrides without mutating
/// the active global provider).
pub async fn translate_page_stream_with<F, FT, LP>(
    fast: &FT,
    llm: &LP,
    request: TranslatePageRequest,
    mut on_block: F,
) -> Result<PageTranslation>
where
    F: FnMut(TranslatedBlock) + Send,
    FT: FastBlockTranslator,
    LP: PageTranslationProvider,
{
    if request.paper_id.trim().is_empty() {
        return Err(Error::InvalidInput("paper_id cannot be empty".into()));
    }
    if request.page == 0 {
        return Err(Error::InvalidInput("page must be >= 1".into()));
    }

    let prompt_version =
        PageTranslation::prompt_version_for(request.language, request.engine).to_string();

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
            prompt_version,
        });
    }

    match request.engine {
        PageTranslationEngine::Fast => {
            let (blocks, model) = fast
                .translate_blocks_stream(&cleaned, request.language, &mut on_block)
                .await?;
            Ok(PageTranslation {
                paper_id: request.paper_id,
                page: request.page,
                blocks,
                model,
                prompt_version,
            })
        }
        PageTranslationEngine::Llm => {
            let batches = chunk_blocks(&cleaned, PAGE_TRANSLATE_BATCH_CHARS);
            let mut merged = Vec::with_capacity(cleaned.len());
            let mut model = String::new();

            for batch in batches {
                let (translated, batch_model) = llm
                    .translate_blocks_stream(&batch, request.language, &mut on_block)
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
                prompt_version,
            })
        }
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
    use paperflow_core::{PageTranslationEngine, TranslatedBlock, TranslationLanguage};
    use std::sync::Mutex;

    struct FakePageLlm {
        batch_sizes: Mutex<Vec<usize>>,
    }

    impl PageTranslationProvider for FakePageLlm {
        async fn translate_blocks_stream(
            &self,
            blocks: &[TranslateBlockInput],
            _language: TranslationLanguage,
            on_block: &mut (dyn FnMut(TranslatedBlock) + Send),
        ) -> Result<(Vec<TranslatedBlock>, String)> {
            self.batch_sizes.lock().unwrap().push(blocks.len());
            let mut translated = Vec::with_capacity(blocks.len());
            for block in blocks {
                let item = TranslatedBlock {
                    id: block.id,
                    text: format!("LLM:{}", block.id),
                };
                on_block(item.clone());
                translated.push(item);
            }
            Ok((translated, "fake-model".into()))
        }
    }

    struct FakeFastTranslator {
        calls: Mutex<usize>,
    }

    impl FastBlockTranslator for FakeFastTranslator {
        async fn translate_blocks_stream<F>(
            &self,
            blocks: &[TranslateBlockInput],
            _language: TranslationLanguage,
            mut on_block: F,
        ) -> Result<(Vec<TranslatedBlock>, String)>
        where
            F: FnMut(TranslatedBlock) + Send,
        {
            *self.calls.lock().unwrap() += 1;
            let mut translated = Vec::with_capacity(blocks.len());
            for block in blocks {
                let item = TranslatedBlock {
                    id: block.id,
                    text: format!("FAST:{}", block.id),
                };
                on_block(item.clone());
                translated.push(item);
            }
            Ok((translated, PageTranslation::FAST_MODEL.into()))
        }
    }

    #[tokio::test]
    async fn routes_fast_and_llm_engines_streams_blocks_and_validates_inputs() {
        let llm = FakePageLlm {
            batch_sizes: Mutex::new(Vec::new()),
        };
        let fast = FakeFastTranslator {
            calls: Mutex::new(0),
        };
        let app = App {
            arxiv: (),
            llm,
            openalex: (),
        };

        // Page 0 must fail validation.
        assert!(
            app.translate_page_stream(
                &fast,
                TranslatePageRequest {
                    paper_id: "p1".into(),
                    page: 0,
                    blocks: vec![],
                    language: TranslationLanguage::ZhCn,
                    engine: PageTranslationEngine::Fast,
                    provider_id: None,
                },
                |_| {},
            )
            .await
            .is_err()
        );

        // Empty blocks skip both engines cleanly.
        let empty = app
            .translate_page_stream(
                &fast,
                TranslatePageRequest {
                    paper_id: "p1".into(),
                    page: 1,
                    blocks: vec![TranslateBlockInput {
                        id: 1,
                        text: "   ".into(),
                    }],
                    language: TranslationLanguage::ZhCn,
                    engine: PageTranslationEngine::Fast,
                    provider_id: None,
                },
                |_| {},
            )
            .await
            .unwrap();
        assert!(empty.blocks.is_empty());
        assert_eq!(*fast.calls.lock().unwrap(), 0);
        assert!(app.llm.batch_sizes.lock().unwrap().is_empty());

        // Fast engine routes to FastBlockTranslator and streams every block.
        let mut streamed = Vec::new();
        let fast_res = app
            .translate_page_stream(
                &fast,
                TranslatePageRequest {
                    paper_id: "p1".into(),
                    page: 1,
                    blocks: vec![
                        TranslateBlockInput {
                            id: 1,
                            text: "Hello".into(),
                        },
                        TranslateBlockInput {
                            id: 2,
                            text: "World".into(),
                        },
                    ],
                    language: TranslationLanguage::ZhCn,
                    engine: PageTranslationEngine::Fast,
                    provider_id: None,
                },
                |b| streamed.push(b.id),
            )
            .await
            .unwrap();
        assert_eq!(streamed, vec![1, 2]);
        assert_eq!(fast_res.prompt_version, "fast-v3");
        assert_eq!(fast_res.model, PageTranslation::FAST_MODEL);
        assert_eq!(*fast.calls.lock().unwrap(), 1);

        // Dense LLM page splits across batches cleanly.
        let big = "a".repeat(3500);
        let llm_res = app
            .translate_page_stream(
                &fast,
                TranslatePageRequest {
                    paper_id: "p1".into(),
                    page: 2,
                    blocks: vec![
                        TranslateBlockInput {
                            id: 1,
                            text: big.clone(),
                        },
                        TranslateBlockInput {
                            id: 2,
                            text: big.clone(),
                        },
                        TranslateBlockInput { id: 3, text: big },
                    ],
                    language: TranslationLanguage::En,
                    engine: PageTranslationEngine::Llm,
                    provider_id: None,
                },
                |_| {},
            )
            .await
            .unwrap();

        assert_eq!(llm_res.blocks.len(), 3);
        assert_eq!(llm_res.prompt_version, "v4-en");
        assert_eq!(*app.llm.batch_sizes.lock().unwrap(), vec![1, 1, 1]);
    }
}
