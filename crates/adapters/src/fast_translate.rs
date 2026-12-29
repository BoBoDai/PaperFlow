//! High-speed neural machine translation adapter for in-place PDF rendering.
//!
//! Uses Google Translate's zero-auth GTX endpoint over a single HTTP/2 pooled
//! `reqwest::Client` with bounded block-level concurrency so each paragraph
//! streams back to the UI in ~300–600ms without requiring LLM tokens.

use std::collections::HashMap;
use std::future::Future;
use std::time::Duration;

use futures_util::stream::{self, StreamExt};
use paperflow_core::{
    Error, OutputLanguage, PageTranslation, Result, TranslateBlockInput, TranslatedBlock,
};

use crate::search::{MAX_API_RESPONSE_BYTES, read_bounded_text, request_error};

const GOOGLE_GTX_ENDPOINT: &str = "https://translate.googleapis.com/translate_a/single";
const BLOCK_CONCURRENCY: usize = 8;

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

/// HTTP/2 pooled client backed by the public Google Translate GTX endpoint.
pub struct GoogleFastTranslator {
    http: reqwest::Client,
    endpoint: String,
}

impl GoogleFastTranslator {
    pub fn new() -> Result<Self> {
        Self::with_endpoint(GOOGLE_GTX_ENDPOINT)
    }

    pub fn with_endpoint(endpoint: impl Into<String>) -> Result<Self> {
        let http = reqwest::Client::builder()
            .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36")
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(|e| Error::Network(format!("failed to build fast translator client: {e}")))?;

        Ok(Self {
            http,
            endpoint: endpoint.into(),
        })
    }

    async fn translate_one(&self, text: &str, target_lang: &str) -> Result<String> {
        match self.send_one(text, target_lang).await {
            Ok(translated) => Ok(translated),
            Err(first_err) => {
                // One fast retry covers transient HTTP/2 resets.
                tokio::time::sleep(Duration::from_millis(200)).await;
                self.send_one(text, target_lang).await.map_err(|_| first_err)
            }
        }
    }

    async fn send_one(&self, text: &str, target_lang: &str) -> Result<String> {
        let body = format!("q={}", percent_encode_form(text));
        let response = self
            .http
            .post(&self.endpoint)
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
            .map_err(|e| request_error("fast translation request failed", e))?;

        if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
            return Err(Error::Network(
                "极速翻译接口限流（HTTP 429），可稍后重试或切换为「AI 精翻」".into(),
            ));
        }

        let response = response
            .error_for_status()
            .map_err(|e| request_error("fast translation returned an error status", e))?;

        let body = read_bounded_text(
            response,
            MAX_API_RESPONSE_BYTES,
            "failed to read fast translation response",
        )
        .await?;

        parse_gtx_response(&body)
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

        let target_lang = match language {
            OutputLanguage::Zh => "zh-CN",
            OutputLanguage::En => "en",
        };

        let mut results_by_id: HashMap<usize, String> = HashMap::with_capacity(blocks.len());
        let mut first_error: Option<Error> = None;

        let mut in_flight = stream::iter(blocks.iter().cloned())
            .map(|block| async move {
                let outcome = self.translate_one(&block.text, target_lang).await;
                (block.id, outcome)
            })
            .buffer_unordered(BLOCK_CONCURRENCY);

        while let Some((id, outcome)) = in_flight.next().await {
            match outcome {
                Ok(text) if !text.is_empty() => {
                    on_block(TranslatedBlock {
                        id,
                        text: text.clone(),
                    });
                    results_by_id.insert(id, text);
                }
                Ok(_) => {}
                Err(error) => {
                    tracing::warn!(id, %error, "fast translation block failed");
                    if first_error.is_none() {
                        first_error = Some(error);
                    }
                }
            }
        }

        if results_by_id.is_empty() {
            return Err(first_error.unwrap_or_else(|| {
                Error::Network("fast translation returned no translated blocks".into())
            }));
        }

        let ordered = blocks
            .iter()
            .filter_map(|block| {
                results_by_id
                    .remove(&block.id)
                    .map(|text| TranslatedBlock { id: block.id, text })
            })
            .collect();

        Ok((ordered, PageTranslation::FAST_MODEL.into()))
    }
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
    fn parses_multi_segment_gtx_payload() {
        let json = r#"[[["第一句。", "First sentence.", null, null, 10], ["第二句。", "Second sentence.", null, null, 10]], null, "en"]"#;
        assert_eq!(parse_gtx_response(json).unwrap(), "第一句。第二句。");
    }

    #[test]
    fn rejects_invalid_or_empty_gtx_payload() {
        assert!(matches!(parse_gtx_response("not json"), Err(Error::Parse(_))));
        assert!(matches!(parse_gtx_response("[[]]"), Err(Error::Parse(_))));
    }

    #[tokio::test]
    #[ignore = "hits the live Google Translate GTX endpoint"]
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
            "live fast translation finished {} blocks in {:?} (model={})",
            translated.len(),
            start.elapsed(),
            model
        );
        assert_eq!(translated.len(), 3);
        assert_eq!(streamed_ids.len(), 3);
    }
}
