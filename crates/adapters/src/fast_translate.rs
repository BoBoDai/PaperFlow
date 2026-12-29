//! High-speed batched neural machine translation adapter for in-place PDF rendering.
//!
//! Batches up to 10 blocks (<= 3,200 chars) into a single HTTP request against
//! Chrome's `clients5.google.com/translate_a/t` endpoint to cut request volume
//! by ~10-25x and avoid per-block HTTP 429 rate-limiting, with automatic
//! fallback to `translate.googleapis.com` and direct `mymemory.translated.net`.

use std::future::Future;
use std::time::{Duration, Instant};

use paperflow_core::{
    Error, OutputLanguage, PageTranslation, Result, TranslateBlockInput, TranslatedBlock,
};
use tokio::sync::Mutex;

use crate::search::{MAX_API_RESPONSE_BYTES, read_bounded_text, request_error};

const CLIENTS5_ENDPOINT: &str = "https://clients5.google.com/translate_a/t";
const GTX_ENDPOINT: &str = "https://translate.googleapis.com/translate_a/single";
const MYMEMORY_ENDPOINT: &str = "https://api.mymemory.translated.net/get";

/// Keep batch sizes comfortably under endpoint POST/form limits while minimizing
/// total HTTP requests per page (1-2 requests for a typical academic page).
const MAX_BLOCKS_PER_BATCH: usize = 10;
const MAX_CHARS_PER_BATCH: usize = 3_200;
/// Gentle pacing between batches prevents burst HTTP 429s during Translate All.
const MIN_BATCH_INTERVAL: Duration = Duration::from_millis(250);

/// Abstraction for high-speed block-level streaming translation.
pub trait FastBlockTranslator: Send + Sync {
    fn translate_blocks_stream<F>(
        &self,
        blocks: &[TranslateBlockInput],
        language: OutputLanguage,
        on_block: F,
    ) -> impl Future<Output = Result<(Vec<TranslatedBlock>, String)>> + Send
    where
        F: FnMut(TranslatedBlock) + Send;
}

/// Batched, paced fast translator with multi-endpoint fallback.
pub struct GoogleFastTranslator {
    proxied: reqwest::Client,
    direct: reqwest::Client,
    clients5_endpoint: String,
    gtx_endpoint: String,
    mymemory_endpoint: String,
    last_request: Mutex<Option<Instant>>,
}

impl GoogleFastTranslator {
    pub fn new() -> Result<Self> {
        let builder = || {
            reqwest::Client::builder()
                .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36")
                .connect_timeout(Duration::from_secs(10))
                .timeout(Duration::from_secs(15))
        };

        let proxied = builder()
            .build()
            .map_err(|e| Error::Network(format!("failed to build fast translator client: {e}")))?;
        let direct = builder()
            .no_proxy()
            .build()
            .map_err(|e| Error::Network(format!("failed to build direct translator client: {e}")))?;

        Ok(Self {
            proxied,
            direct,
            clients5_endpoint: CLIENTS5_ENDPOINT.into(),
            gtx_endpoint: GTX_ENDPOINT.into(),
            mymemory_endpoint: MYMEMORY_ENDPOINT.into(),
            last_request: Mutex::new(None),
        })
    }

    async fn throttle(&self) {
        let mut guard = self.last_request.lock().await;
        if let Some(previous) = *guard {
            let elapsed = previous.elapsed();
            if elapsed < MIN_BATCH_INTERVAL {
                tokio::time::sleep(MIN_BATCH_INTERVAL - elapsed).await;
            }
        }
        *guard = Some(Instant::now());
    }

    /// Translate an entire batch of blocks in ONE HTTP POST request via
    /// Chrome's `clients5.google.com/translate_a/t?client=dict-chrome-ex`.
    async fn send_clients5_batch(
        &self,
        blocks: &[TranslateBlockInput],
        target_lang: &str,
    ) -> Result<Vec<String>> {
        self.throttle().await;

        let body = blocks
            .iter()
            .map(|block| format!("q={}", percent_encode_form(&block.text)))
            .collect::<Vec<_>>()
            .join("&");

        let response = self
            .proxied
            .post(&self.clients5_endpoint)
            .query(&[
                ("client", "dict-chrome-ex"),
                ("sl", "auto"),
                ("tl", target_lang),
            ])
            .header(
                reqwest::header::CONTENT_TYPE,
                "application/x-www-form-urlencoded; charset=utf-8",
            )
            .body(body)
            .send()
            .await
            .map_err(|e| request_error("fast batch translation request failed", e))?;

        if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
            return Err(Error::Network(
                "极速翻译接口限流（HTTP 429），正在尝试备用通道或可切换为高速 AI 模型".into(),
            ));
        }

        let response = response
            .error_for_status()
            .map_err(|e| request_error("fast batch translation returned an error status", e))?;

        let raw = read_bounded_text(
            response,
            MAX_API_RESPONSE_BYTES,
            "failed to read fast batch translation response",
        )
        .await?;

        parse_clients5_batch_response(&raw, blocks.len())
    }

    async fn send_gtx_single(&self, text: &str, target_lang: &str) -> Result<String> {
        self.throttle().await;

        let body = format!("q={}", percent_encode_form(text));
        let response = self
            .proxied
            .post(&self.gtx_endpoint)
            .query(&[
                ("client", "gtx"),
                ("sl", "auto"),
                ("tl", target_lang),
                ("dt", "t"),
            ])
            .header(
                reqwest::header::CONTENT_TYPE,
                "application/x-www-form-urlencoded; charset=utf-8",
            )
            .body(body)
            .send()
            .await
            .map_err(|e| request_error("GTX translation request failed", e))?;

        if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
            return Err(Error::Network("GTX 限流（HTTP 429）".into()));
        }

        let response = response
            .error_for_status()
            .map_err(|e| request_error("GTX translation returned an error status", e))?;

        let raw = read_bounded_text(
            response,
            MAX_API_RESPONSE_BYTES,
            "failed to read GTX translation response",
        )
        .await?;

        parse_gtx_response(&raw)
    }

    async fn send_mymemory_single(&self, text: &str, language: OutputLanguage) -> Result<String> {
        self.throttle().await;

        // MyMemory caps single queries at ~500 bytes; split long paragraphs by sentence cleanly.
        let langpair = match language {
            OutputLanguage::Zh => "en|zh-CN",
            OutputLanguage::En => "zh-CN|en",
        };
        let chunks = split_short_chunks(text, 420);
        let mut parts = Vec::with_capacity(chunks.len());

        for chunk in chunks {
            let response = self
                .direct
                .get(&self.mymemory_endpoint)
                .query(&[("q", chunk.as_str()), ("langpair", langpair)])
                .send()
                .await
                .map_err(|e| request_error("MyMemory translation request failed", e))?;

            let response = response
                .error_for_status()
                .map_err(|e| request_error("MyMemory returned an error status", e))?;

            let raw = read_bounded_text(
                response,
                MAX_API_RESPONSE_BYTES,
                "failed to read MyMemory translation response",
            )
            .await?;

            parts.push(parse_mymemory_response(&raw)?);
        }

        Ok(parts.join(""))
    }

    async fn translate_batch(
        &self,
        batch: &[TranslateBlockInput],
        language: OutputLanguage,
    ) -> Result<Vec<TranslatedBlock>> {
        let target_lang = match language {
            OutputLanguage::Zh => "zh-CN",
            OutputLanguage::En => "en",
        };

        // Tier 1: Single batched request on Chrome's `clients5` endpoint (1 req for 10 blocks!).
        match self.send_clients5_batch(batch, target_lang).await {
            Ok(texts) => {
                return Ok(batch
                    .iter()
                    .zip(texts)
                    .map(|(block, text)| TranslatedBlock { id: block.id, text })
                    .collect());
            }
            Err(primary_err) => {
                tracing::warn!(
                    error = %primary_err,
                    blocks = batch.len(),
                    "clients5 batch failed; falling back to secondary fast translators"
                );
            }
        }

        // Tier 2 & 3: Paced per-block fallback (GTX -> direct MyMemory).
        let mut out = Vec::with_capacity(batch.len());
        let mut first_error: Option<Error> = None;

        for block in batch {
            let translated = match self.send_gtx_single(&block.text, target_lang).await {
                Ok(text) => Ok(text),
                Err(gtx_err) => {
                    tracing::debug!(error = %gtx_err, id = block.id, "GTX fallback failed; trying direct MyMemory");
                    self.send_mymemory_single(&block.text, language)
                        .await
                        .map_err(|_| gtx_err)
                }
            };

            match translated {
                Ok(text) if !text.trim().is_empty() => out.push(TranslatedBlock {
                    id: block.id,
                    text: text.trim().to_string(),
                }),
                Ok(_) => {}
                Err(err) => {
                    if first_error.is_none() {
                        first_error = Some(err);
                    }
                }
            }
        }

        if out.is_empty() {
            return Err(first_error.unwrap_or_else(|| {
                Error::Network(
                    "极速翻译接口暂时限流或不可用，请在工具栏切换为你已配置的 AI 模型（如 MiniMax）".into(),
                )
            }));
        }

        Ok(out)
    }
}

impl FastBlockTranslator for GoogleFastTranslator {
    async fn translate_blocks_stream<F>(
        &self,
        blocks: &[TranslateBlockInput],
        language: OutputLanguage,
        mut on_block: F,
    ) -> Result<(Vec<TranslatedBlock>, String)>
    where
        F: FnMut(TranslatedBlock) + Send,
    {
        if blocks.is_empty() {
            return Ok((Vec::new(), PageTranslation::FAST_MODEL.into()));
        }

        let batches = chunk_fast_batches(blocks, MAX_BLOCKS_PER_BATCH, MAX_CHARS_PER_BATCH);
        let mut all_translated = Vec::with_capacity(blocks.len());

        for batch in batches {
            let translated = self.translate_batch(&batch, language).await?;
            for item in translated {
                on_block(item.clone());
                all_translated.push(item);
            }
        }

        Ok((all_translated, PageTranslation::FAST_MODEL.into()))
    }
}

fn chunk_fast_batches(
    blocks: &[TranslateBlockInput],
    max_blocks: usize,
    max_chars: usize,
) -> Vec<Vec<TranslateBlockInput>> {
    let mut batches: Vec<Vec<TranslateBlockInput>> = Vec::new();
    let mut current: Vec<TranslateBlockInput> = Vec::new();
    let mut chars = 0usize;

    for block in blocks {
        let len = block.text.chars().count();
        if !current.is_empty() && (current.len() >= max_blocks || chars + len > max_chars) {
            batches.push(std::mem::take(&mut current));
            chars = 0;
        }
        chars += len;
        current.push(block.clone());
    }
    if !current.is_empty() {
        batches.push(current);
    }
    batches
}

fn split_short_chunks(text: &str, max_chars: usize) -> Vec<String> {
    if text.chars().count() <= max_chars {
        return vec![text.to_string()];
    }
    let mut chunks = Vec::new();
    let mut current = String::new();
    for word in text.split_whitespace() {
        let next_len = current.chars().count() + word.chars().count() + usize::from(!current.is_empty());
        if !current.is_empty() && next_len > max_chars {
            chunks.push(std::mem::take(&mut current));
        }
        if !current.is_empty() {
            current.push(' ');
        }
        current.push_str(word);
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

/// Parse Chrome's `clients5.google.com/translate_a/t` JSON response.
///
/// Accepts both `["t1", "t2"]` (explicit source language) and
/// `[["t1", "en"], ["t2", "en"]]` (`sl=auto`).
pub fn parse_clients5_batch_response(body: &str, expected_len: usize) -> Result<Vec<String>> {
    let value: serde_json::Value = serde_json::from_str(body)
        .map_err(|e| Error::Parse(format!("invalid clients5 translation response: {e}")))?;

    let array = value
        .as_array()
        .ok_or_else(|| Error::Parse("clients5 payload is not an array".into()))?;

    // Single-block `sl=auto` can return `[["translated", "en"]]` or `["translated", "en"]`.
    if expected_len == 1
        && array.len() == 2
        && array[0].is_string()
        && array[1].is_string()
    {
        let text = array[0].as_str().unwrap_or_default().trim().to_string();
        if text.is_empty() {
            return Err(Error::Parse("clients5 translation was empty".into()));
        }
        return Ok(vec![text]);
    }

    let mut texts = Vec::with_capacity(array.len());
    for item in array {
        let text = if let Some(s) = item.as_str() {
            s.trim().to_string()
        } else if let Some(pair) = item.as_array() {
            pair.first()
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .trim()
                .to_string()
        } else {
            String::new()
        };
        texts.push(text);
    }

    if texts.len() != expected_len || texts.iter().any(|t| t.is_empty()) {
        return Err(Error::Parse(format!(
            "clients5 returned {} valid items, expected {expected_len}",
            texts.iter().filter(|t| !t.is_empty()).count()
        )));
    }

    Ok(texts)
}

/// Extract concatenated translated segments from a Google GTX JSON payload.
pub fn parse_gtx_response(body: &str) -> Result<String> {
    let value: serde_json::Value = serde_json::from_str(body)
        .map_err(|e| Error::Parse(format!("invalid fast translation response: {e}")))?;

    let segments = value
        .as_array()
        .and_then(|root| root.first())
        .and_then(|first| first.as_array())
        .ok_or_else(|| Error::Parse("fast translation payload missing sentence array".into()))?;

    let mut out = String::new();
    for segment in segments {
        if let Some(piece) = segment
            .as_array()
            .and_then(|parts| parts.first())
            .and_then(|text| text.as_str())
        {
            out.push_str(piece);
        }
    }

    let trimmed = out.trim().to_string();
    if trimmed.is_empty() {
        return Err(Error::Parse("fast translation response was empty".into()));
    }
    Ok(trimmed)
}

/// Extract translated text from a MyMemory JSON payload.
pub fn parse_mymemory_response(body: &str) -> Result<String> {
    let value: serde_json::Value = serde_json::from_str(body)
        .map_err(|e| Error::Parse(format!("invalid MyMemory response: {e}")))?;
    if value.get("quotaFinished").and_then(|v| v.as_bool()) == Some(true) {
        return Err(Error::Network("MyMemory daily quota reached".into()));
    }
    let text = value
        .get("responseData")
        .and_then(|data| data.get("translatedText"))
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .trim()
        .to_string();
    if text.is_empty() {
        return Err(Error::Parse("MyMemory translation was empty".into()));
    }
    Ok(text)
}

/// Percent-encode a UTF-8 string for `application/x-www-form-urlencoded`.
fn percent_encode_form(input: &str) -> String {
    let mut encoded = String::with_capacity(input.len() + 16);
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'*' => {
                encoded.push(byte as char);
            }
            b' ' => encoded.push('+'),
            other => {
                const HEX: &[u8; 16] = b"0123456789ABCDEF";
                encoded.push('%');
                encoded.push(HEX[(other >> 4) as usize] as char);
                encoded.push(HEX[(other & 0x0F) as usize] as char);
            }
        }
    }
    encoded
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_clients5_both_string_and_pair_shapes() {
        let pairs = r#"[["你好世界","en"],["视觉编码器。","en"]]"#;
        assert_eq!(
            parse_clients5_batch_response(pairs, 2).unwrap(),
            vec!["你好世界", "视觉编码器。"]
        );

        let strings = r#"["一、简介","正文。"]"#;
        assert_eq!(
            parse_clients5_batch_response(strings, 2).unwrap(),
            vec!["一、简介", "正文。"]
        );

        let single_pair = r#"["你好世界","en"]"#;
        assert_eq!(
            parse_clients5_batch_response(single_pair, 1).unwrap(),
            vec!["你好世界"]
        );

        assert!(matches!(
            parse_clients5_batch_response(r#"[["ok","en"],[""]]"#, 2),
            Err(Error::Parse(_))
        ));
    }

    #[test]
    fn parses_multi_segment_gtx_and_mymemory_payloads() {
        let json = r#"[[["第一句。", "First sentence.", null, null, 10], ["第二句。", "Second sentence.", null, null, 10]], null, "en"]"#;
        assert_eq!(parse_gtx_response(json).unwrap(), "第一句。第二句。");

        let mm = r#"{"responseData":{"translatedText":"测试译文"},"quotaFinished":false}"#;
        assert_eq!(parse_mymemory_response(mm).unwrap(), "测试译文");
        assert!(matches!(
            parse_mymemory_response(r#"{"responseData":{"translatedText":""},"quotaFinished":true}"#),
            Err(Error::Network(_))
        ));
    }

    #[test]
    fn rejects_invalid_or_empty_gtx_payload() {
        assert!(matches!(parse_gtx_response("not json"), Err(Error::Parse(_))));
        assert!(matches!(parse_gtx_response("[[]]"), Err(Error::Parse(_))));
    }

    #[tokio::test]
    #[ignore = "hits the live fast translation endpoints"]
    async fn live_fast_translate_streams_academic_blocks_quickly() {
        let client = GoogleFastTranslator::new().expect("client should build");
        let blocks = vec![
            TranslateBlockInput {
                id: 1,
                text: "1. Introduction".into(),
            },
            TranslateBlockInput {
                id: 2,
                text: "Visual representation learning has progressed rapidly across benchmarks."
                    .into(),
            },
            TranslateBlockInput {
                id: 3,
                text: "We propose a unified latent prediction objective for panoramic vision."
                    .into(),
            },
        ];
        let start = std::time::Instant::now();
        let mut streamed_ids = Vec::new();
        let (translated, model) = client
            .translate_blocks_stream(&blocks, OutputLanguage::Zh, |block| {
                streamed_ids.push(block.id);
            })
            .await
            .expect("live fast translation should succeed");
        eprintln!(
            "live batched fast translation finished {} blocks in {:?} (model={})",
            translated.len(),
            start.elapsed(),
            model
        );
        assert_eq!(translated.len(), 3);
        assert_eq!(streamed_ids.len(), 3);
    }
}
