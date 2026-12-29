//! OpenAI-compatible HTTP client.

use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use paperflow_core::{
    Answer, Error, OutputLanguage, Paper, PersonaId, PersonaReview, QaRequest, Result, Summary,
    TranslateBlockInput, TranslatedBlock, Translation, TranslationLanguage,
};

use super::cli::{cli_suggested_models, cli_test_connection, run_cli_prompt};
use super::config::{LlmConfig, normalize_base_url};
use super::error::{
    ConnectionTestResult, LlmEndpointError, LlmErrorKind, LlmModelList, map_http_error,
    request_id_from_headers, transport_error,
};
use super::parsing::{
    PageBlockStreamParser, parse_answer, parse_chat_content, parse_keywords, parse_models_response,
    parse_persona_review, parse_summary_text_for, parse_translated_blocks, parse_translation,
};
use super::profiles::{ThinkingFormat, ThinkingMode};
use super::prompts::{
    KEYWORDS_SYSTEM_PROMPT, build_qa_messages, persona_review_messages, summary_messages,
    translate_blocks_messages, translate_messages,
};
use super::streaming::{AnswerStream, StreamChunk, Utf8StreamDecoder, next_sse_event};
use super::{LlmProvider, PageTranslationProvider, ReviewProvider};

use crate::search::read_bounded_text;

const MAX_LLM_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const MAX_LLM_ERROR_BODY_BYTES: usize = 64 * 1024;

pub struct OpenAiCompatibleClient {
    http: reqwest::Client,
    config: Arc<RwLock<LlmConfig>>,
}

impl OpenAiCompatibleClient {
    pub fn new(config: Arc<RwLock<LlmConfig>>) -> Result<Self> {
        let http = reqwest::Client::builder()
            .user_agent(concat!("PaperFlow/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(180))
            .build()
            .map_err(|e| Error::Config(format!("failed to build LLM HTTP client: {e}")))?;

        Ok(Self { http, config })
    }

    fn current_config(&self) -> Result<LlmConfig> {
        self.config
            .read()
            .map(|config| config.clone())
            .map_err(|_| Error::Config("LLM 配置不可用".into()))
    }

    async fn chat(
        &self,
        config: &LlmConfig,
        messages: Vec<serde_json::Value>,
        max_tokens: u32,
        timeout: Duration,
        json_mode: bool,
        temperature: f64,
    ) -> Result<String> {
        if config.is_cli() {
            return Ok(run_cli_prompt(config, &messages, timeout, None)
                .await?
                .content);
        }

        if !config.has_usable_auth() {
            return Err(Error::Config("请先在设置中填写 API key".into()));
        }

        let base_url = normalize_base_url(&config.base_url).map_err(Error::Config)?;
        if config.model.trim().is_empty() {
            return Err(Error::Config("LLM 模型名不能为空".into()));
        }

        let body = build_chat_body(config, messages, max_tokens, json_mode, false, temperature);

        let response = apply_auth(
            self.http.post(format!("{base_url}/chat/completions")),
            &config.api_key,
        )
        .timeout(timeout)
        .json(&body)
        .send()
        .await
        .map_err(|e| Error::Llm(transport_error("LLM request failed", e).to_string()))?;

        if !response.status().is_success() {
            let status = response.status();
            let headers = response.headers().clone();
            let body = read_bounded_text(
                response,
                MAX_LLM_ERROR_BODY_BYTES,
                "failed to read LLM error response",
            )
            .await
            .unwrap_or_default();
            return Err(Error::Llm(
                map_http_error(status, &headers, &body).to_string(),
            ));
        }

        let body = read_bounded_text(response, MAX_LLM_RESPONSE_BYTES, "failed to read LLM response")
            .await
            .map_err(|e| Error::Llm(e.to_string()))?;

        parse_chat_content(&body)
    }

    /// Fetch model IDs from `{base_url}/models`.
    pub async fn fetch_models(
        &self,
        config: &LlmConfig,
    ) -> std::result::Result<LlmModelList, LlmEndpointError> {
        if config.is_cli() {
            return cli_suggested_models(config).await;
        }

        let base_url = normalize_base_url(&config.base_url).map_err(LlmEndpointError::missing)?;
        if !config.has_usable_auth() {
            return Err(LlmEndpointError::missing("请先填写或保存 API Key"));
        }

        let response = apply_auth(
            self.http.get(format!("{base_url}/models")),
            &config.api_key,
        )
        .header("Accept", "application/json")
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| transport_error("model list request failed", e))?;

        let request_id = request_id_from_headers(response.headers());

        if !response.status().is_success() {
            let status = response.status();
            let headers = response.headers().clone();
            let body = read_bounded_text(
                response,
                MAX_LLM_ERROR_BODY_BYTES,
                "failed to read model list error",
            )
            .await
            .unwrap_or_default();
            let mut error = map_http_error(status, &headers, &body);
            if status == reqwest::StatusCode::NOT_FOUND {
                error.message =
                    "该端点可能不支持 /models，请手动输入模型 ID，或检查 Base URL".into();
                error.kind = LlmErrorKind::NotFound;
            }
            return Err(error);
        }

        let body = read_bounded_text(response, MAX_LLM_RESPONSE_BYTES, "failed to read model list")
            .await
            .map_err(|e| LlmEndpointError::invalid_response(e.to_string()))?;

        let models = parse_models_response(&body)?;
        Ok(LlmModelList { models, request_id })
    }

    /// Send a tiny chat request to verify endpoint, auth, and model.
    pub async fn test_connection(
        &self,
        config: &LlmConfig,
    ) -> std::result::Result<ConnectionTestResult, LlmEndpointError> {
        if config.is_cli() {
            return cli_test_connection(config).await;
        }

        let base_url = normalize_base_url(&config.base_url).map_err(LlmEndpointError::missing)?;
        if config.model.trim().is_empty() {
            return Err(LlmEndpointError::missing("请填写模型名"));
        }
        if !config.has_usable_auth() {
            return Err(LlmEndpointError::missing("请先填写或保存 API Key"));
        }

        let messages = vec![serde_json::json!({
            "role": "user",
            "content": "ping",
        })];
        let body = build_chat_body(config, messages, 16, false, false, 0.2);

        let started = Instant::now();
        let response = apply_auth(
            self.http.post(format!("{base_url}/chat/completions")),
            &config.api_key,
        )
        .timeout(Duration::from_secs(30))
        .json(&body)
        .send()
        .await
        .map_err(|e| transport_error("connection test failed", e))?;

        let latency_ms = started.elapsed().as_millis() as u64;
        let request_id = request_id_from_headers(response.headers());

        if !response.status().is_success() {
            let status = response.status();
            let headers = response.headers().clone();
            let body = read_bounded_text(
                response,
                MAX_LLM_ERROR_BODY_BYTES,
                "failed to read connection test error",
            )
            .await
            .unwrap_or_default();
            return Err(map_http_error(status, &headers, &body));
        }

        // Validate that the HTTP 200 payload is an actual chat completion JSON
        // (and not a proxy HTML page or JSON error envelope).
        let response_body = read_bounded_text(
            response,
            MAX_LLM_RESPONSE_BYTES,
            "failed to read connection test response",
        )
        .await
        .map_err(|e| LlmEndpointError::invalid_response(e.to_string()))?;
        let parsed: serde_json::Value = serde_json::from_str(&response_body).map_err(|_| {
            LlmEndpointError::invalid_response("端点返回了非 JSON 响应，请检查 Base URL")
        })?;
        if let Some(error_obj) = parsed.get("error") {
            let provider_msg = error_obj
                .get("message")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            return Err(LlmEndpointError {
                kind: LlmErrorKind::InvalidResponse,
                message: provider_msg
                    .clone()
                    .unwrap_or_else(|| "端点返回了错误响应".into()),
                status: Some(200),
                request_id,
                provider_message: provider_msg,
            });
        }
        if parsed.get("choices").and_then(|v| v.as_array()).is_none() {
            return Err(LlmEndpointError::invalid_response(
                "端点响应缺少 OpenAI 兼容的 choices 字段",
            ));
        }

        Ok(ConnectionTestResult {
            ok: true,
            latency_ms,
            model: config.model.trim().to_string(),
            request_id,
        })
    }

    /// Send a streaming chat request and return the accumulated answer text.
    async fn stream_chat(
        &self,
        config: &LlmConfig,
        messages: Vec<serde_json::Value>,
        max_tokens: u32,
        timeout: Duration,
        on_delta: &mut (dyn FnMut(String) + Send),
        temperature: f64,
    ) -> Result<String> {
        if config.is_cli() {
            return Ok(run_cli_prompt(config, &messages, timeout, Some(on_delta))
                .await?
                .content);
        }

        if !config.has_usable_auth() {
            return Err(Error::Config("请先在设置中填写 API key".into()));
        }
        let base_url = normalize_base_url(&config.base_url).map_err(Error::Config)?;
        if config.model.trim().is_empty() {
            return Err(Error::Config("LLM 模型名不能为空".into()));
        }

        let body = build_chat_body(config, messages, max_tokens, false, true, temperature);

        let response = apply_auth(
            self.http.post(format!("{base_url}/chat/completions")),
            &config.api_key,
        )
        .timeout(timeout)
        .json(&body)
        .send()
        .await
        .map_err(|e| Error::Llm(transport_error("LLM stream failed", e).to_string()))?;

        if !response.status().is_success() {
            let status = response.status();
            let headers = response.headers().clone();
            let body = read_bounded_text(
                response,
                MAX_LLM_ERROR_BODY_BYTES,
                "failed to read LLM stream error",
            )
            .await
            .unwrap_or_default();
            return Err(Error::Llm(
                map_http_error(status, &headers, &body).to_string(),
            ));
        }

        let mut stream = response.bytes_stream();
        let mut decoder = Utf8StreamDecoder::default();
        let mut buffer = String::new();
        let mut full_body = String::new();
        let mut answer_stream = AnswerStream::default();
        let mut saw_event = false;
        let mut total_bytes = 0usize;

        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| {
                Error::Llm(transport_error("failed to read LLM stream", e).to_string())
            })?;
            total_bytes = total_bytes.saturating_add(chunk.len());
            if total_bytes > MAX_LLM_RESPONSE_BYTES {
                return Err(Error::Llm(format!(
                    "LLM stream exceeds {} MiB limit",
                    MAX_LLM_RESPONSE_BYTES / (1024 * 1024)
                )));
            }
            let text = decoder.push(&chunk);
            if !saw_event {
                full_body.push_str(&text);
            }
            buffer.push_str(&text);

            while let Some((index, length)) = next_sse_event(&buffer) {
                let event: String = buffer.drain(..index + length).collect();
                process_sse_event(&event, &mut saw_event, &mut answer_stream, on_delta)?;
            }
        }

        let trailing = decoder.finish();
        if !trailing.is_empty() {
            if !saw_event {
                full_body.push_str(&trailing);
            }
            buffer.push_str(&trailing);
        }

        // Process a trailing SSE event even when the gateway omitted the final
        // blank line before closing the connection.
        if !buffer.trim().is_empty() {
            let remaining = std::mem::take(&mut buffer);
            process_sse_event(&remaining, &mut saw_event, &mut answer_stream, on_delta)?;
        }

        if !saw_event {
            // Some gateways ignore stream=true and return a normal completion.
            let content = parse_chat_content(&full_body)?;
            on_delta(content.clone());
            return Ok(content);
        }

        let flushed = answer_stream.flush();
        if !flushed.is_empty() {
            on_delta(flushed);
        }

        let answer = answer_stream.finish();
        if answer.is_empty() {
            return Err(Error::InvalidLlmOutput(
                "LLM returned an empty response".into(),
            ));
        }

        Ok(answer)
    }
}

impl LlmProvider for OpenAiCompatibleClient {
    fn is_configured(&self) -> bool {
        self.current_config()
            .map(|config| config.is_configured())
            .unwrap_or(false)
    }

    async fn summarize(&self, paper: &Paper, language: OutputLanguage) -> Result<Summary> {
        let config = self.current_config()?;
        tracing::info!(id = %paper.id, model = %config.cache_model_key(), "requesting paper summary");

        let content = self
            .chat(
                &config,
                summary_messages(paper, language),
                8192,
                Duration::from_secs(120),
                false,
                0.2,
            )
            .await?;

        parse_summary_text_for(&content, &config.cache_model_key(), language)
    }

    async fn summarize_stream(
        &self,
        paper: &Paper,
        language: OutputLanguage,
        on_delta: &mut (dyn FnMut(String) + Send),
    ) -> Result<Summary> {
        let config = self.current_config()?;
        tracing::info!(id = %paper.id, model = %config.cache_model_key(), "streaming paper summary");

        let content = self
            .stream_chat(
                &config,
                summary_messages(paper, language),
                8192,
                Duration::from_secs(300),
                on_delta,
                0.2,
            )
            .await?;

        parse_summary_text_for(&content, &config.cache_model_key(), language)
    }

    async fn to_english_keywords(&self, chinese_query: &str) -> Result<String> {
        let config = self.current_config()?;
        tracing::info!(query = chinese_query, model = %config.cache_model_key(), "translating query");

        let messages = vec![
            serde_json::json!({ "role": "system", "content": KEYWORDS_SYSTEM_PROMPT }),
            serde_json::json!({ "role": "user", "content": chinese_query }),
        ];

        let content = self
            .chat(&config, messages, 1_024, Duration::from_secs(45), true, 0.2)
            .await?;

        parse_keywords(&content)
    }

    async fn ask_paper(&self, request: &QaRequest) -> Result<Answer> {
        let config = self.current_config()?;
        tracing::info!(
            id = %request.paper.id,
            scope = ?request.scope,
            model = %config.cache_model_key(),
            "answering paper question"
        );

        let messages = build_qa_messages(request);
        let content = self
            .chat(
                &config,
                messages,
                8192,
                Duration::from_secs(180),
                false,
                0.2,
            )
            .await?;

        parse_answer(&content, &config.cache_model_key())
    }

    async fn ask_paper_stream(
        &self,
        request: &QaRequest,
        on_delta: &mut (dyn FnMut(String) + Send),
    ) -> Result<Answer> {
        let config = self.current_config()?;
        tracing::info!(
            id = %request.paper.id,
            scope = ?request.scope,
            model = %config.cache_model_key(),
            "streaming paper answer"
        );

        let content = self
            .stream_chat(
                &config,
                build_qa_messages(request),
                8192,
                Duration::from_secs(300),
                on_delta,
                0.2,
            )
            .await?;

        parse_answer(&content, &config.cache_model_key())
    }

    async fn translate_text(&self, text: &str, language: TranslationLanguage) -> Result<Translation> {
        let config = self.current_config()?;
        tracing::info!(
            chars = text.chars().count(),
            model = %config.cache_model_key(),
            "translating text"
        );

        let content = self
            .chat(
                &config,
                translate_messages(text, language),
                8192,
                Duration::from_secs(180),
                false,
                0.2,
            )
            .await?;

        parse_translation(&content, &config.cache_model_key())
    }

    async fn translate_text_stream(
        &self,
        text: &str,
        language: TranslationLanguage,
        on_delta: &mut (dyn FnMut(String) + Send),
    ) -> Result<Translation> {
        let config = self.current_config()?;
        tracing::info!(
            chars = text.chars().count(),
            model = %config.cache_model_key(),
            "streaming translation"
        );

        let content = self
            .stream_chat(
                &config,
                translate_messages(text, language),
                8192,
                Duration::from_secs(300),
                on_delta,
                0.2,
            )
            .await?;

        parse_translation(&content, &config.cache_model_key())
    }
}

impl ReviewProvider for OpenAiCompatibleClient {
    async fn review_persona(
        &self,
        paper: &Paper,
        persona: PersonaId,
        context: Option<&str>,
        language: OutputLanguage,
    ) -> Result<PersonaReview> {
        let config = self.current_config()?;
        tracing::info!(
            id = %paper.id,
            persona = persona.as_str(),
            model = %config.cache_model_key(),
            "reviewing paper"
        );

        let content = self
            .chat(
                &config,
                persona_review_messages(paper, persona, context, language),
                16_384,
                Duration::from_secs(180),
                true,
                persona.temperature(),
            )
            .await?;

        parse_persona_review(&content, persona, &config.cache_model_key())
    }
}

impl OpenAiCompatibleClient {
    /// Stream translated PDF page blocks using an explicit [`LlmConfig`]
    /// override (instead of the currently active provider).
    pub async fn translate_blocks_stream_with_config(
        &self,
        config: &LlmConfig,
        blocks: &[TranslateBlockInput],
        language: TranslationLanguage,
        on_block: &mut (dyn FnMut(TranslatedBlock) + Send),
    ) -> Result<(Vec<TranslatedBlock>, String)> {
        let model = config.cache_model_key();
        let expected_ids: Vec<usize> = blocks.iter().map(|block| block.id).collect();
        tracing::info!(
            blocks = blocks.len(),
            model = %model,
            "streaming PDF page block translation"
        );

        let mut parser = PageBlockStreamParser::new(&expected_ids);
        let mut emitted = std::collections::HashSet::new();
        let content = {
            let mut on_delta = |delta: String| {
                parser.push(&delta, &mut |block| {
                    emitted.insert(block.id);
                    on_block(block);
                });
            };
            self.stream_chat(
                config,
                translate_blocks_messages(blocks, language),
                8192,
                Duration::from_secs(180),
                &mut on_delta,
                0.2,
            )
            .await?
        };
        parser.finish(&mut |block| {
            emitted.insert(block.id);
            on_block(block);
        });

        let translated = parse_translated_blocks(&content, &expected_ids)?;
        for block in &translated {
            if emitted.insert(block.id) {
                on_block(block.clone());
            }
        }
        Ok((translated, model))
    }
}

impl PageTranslationProvider for OpenAiCompatibleClient {
    async fn translate_blocks_stream(
        &self,
        blocks: &[TranslateBlockInput],
        language: TranslationLanguage,
        on_block: &mut (dyn FnMut(TranslatedBlock) + Send),
    ) -> Result<(Vec<TranslatedBlock>, String)> {
        let config = self.current_config()?;
        self.translate_blocks_stream_with_config(&config, blocks, language, on_block)
            .await
    }
}

pub(crate) fn build_chat_body(
    config: &LlmConfig,
    messages: Vec<serde_json::Value>,
    max_tokens: u32,
    json_mode: bool,
    stream: bool,
    temperature: f64,
) -> serde_json::Value {
    let capabilities = config.capabilities();
    let model = config.model.trim();

    let mut body = serde_json::json!({
        "model": model,
        "messages": messages,
        "stream": stream,
    });

    let should_send_temperature = match config.compat.send_temperature {
        Some(explicit) => explicit,
        None => capabilities.send_temperature && !is_temperature_restricted_model(model),
    };
    if should_send_temperature {
        body["temperature"] = serde_json::json!(temperature);
    }

    let max_tokens = max_tokens.min(config.provider.max_output_tokens());
    body[capabilities.max_tokens_field.as_str()] = serde_json::json!(max_tokens);

    if json_mode && capabilities.json_mode {
        body["response_format"] = serde_json::json!({ "type": "json_object" });
    }

    match (capabilities.thinking_mode, capabilities.thinking_format) {
        (ThinkingMode::Default, _) => {}
        (ThinkingMode::Disabled, ThinkingFormat::Thinking) => {
            body["thinking"] = serde_json::json!({ "type": "disabled" });
        }
        (ThinkingMode::Disabled, ThinkingFormat::EnableThinking) => {
            body["enable_thinking"] = serde_json::json!(false);
        }
        (ThinkingMode::Adaptive, ThinkingFormat::Thinking) => {
            body["thinking"] = serde_json::json!({ "type": "adaptive" });
        }
        (ThinkingMode::Adaptive, ThinkingFormat::EnableThinking) => {
            body["enable_thinking"] = serde_json::json!(true);
        }
    }

    body
}

fn apply_auth(request: reqwest::RequestBuilder, api_key: &str) -> reqwest::RequestBuilder {
    let trimmed = api_key.trim();
    if trimmed.is_empty() {
        request
    } else {
        request.bearer_auth(trimmed)
    }
}

/// OpenAI reasoning families reject non-default `temperature` values unless
/// explicitly overridden by the user.
fn is_temperature_restricted_model(model: &str) -> bool {
    let lower = model.trim().to_ascii_lowercase();
    lower == "o1"
        || lower.starts_with("o1-")
        || lower == "o3"
        || lower.starts_with("o3-")
        || lower == "o4"
        || lower.starts_with("o4-")
        || lower == "gpt-5"
        || lower.starts_with("gpt-5-")
}

fn process_sse_event(
    event: &str,
    saw_event: &mut bool,
    answer_stream: &mut AnswerStream,
    on_delta: &mut (dyn FnMut(String) + Send),
) -> Result<()> {
    for line in event.lines() {
        let Some(data) = line.strip_prefix("data:") else {
            continue;
        };
        let data = data.trim();
        if data.is_empty() {
            continue;
        }

        *saw_event = true;
        if data == "[DONE]" {
            continue;
        }

        if let Ok(raw_value) = serde_json::from_str::<serde_json::Value>(data)
            && let Some(error_obj) = raw_value.get("error")
        {
            let message = error_obj
                .get("message")
                .and_then(|value| value.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| error_obj.to_string());
            return Err(Error::Llm(format!("LLM stream error: {message}")));
        }

        match serde_json::from_str::<StreamChunk>(data) {
            Ok(parsed) => {
                if let Some(content) = parsed
                    .choices
                    .into_iter()
                    .next()
                    .and_then(|choice| choice.delta.content)
                {
                    let out = answer_stream.push(&content);
                    if !out.is_empty() {
                        on_delta(out);
                    }
                }
            }
            Err(error) => {
                tracing::warn!(%error, data, "ignoring malformed SSE chunk");
            }
        }
    }

    Ok(())
}
