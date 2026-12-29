//! Response parsing and structural validation.

use paperflow_core::{
    Answer, Error, OutputLanguage, PersonaId, PersonaReview, Result, Stance, Summary,
    TranslatedBlock, Translation, contains_cjk,
};
use serde::Deserialize;

use super::error::{LlmEndpointError, truncate};

pub(crate) fn parse_answer(content: &str, model: &str) -> Result<Answer> {
    let answer = strip_think_block(content).trim().to_string();
    if answer.is_empty() {
        return Err(Error::InvalidLlmOutput("answer is empty".into()));
    }

    Ok(Answer {
        answer,
        model: model.to_string(),
        prompt_version: Answer::PROMPT_VERSION.into(),
    })
}

pub(crate) fn parse_translation(content: &str, model: &str) -> Result<Translation> {
    let text = strip_think_block(content).trim().to_string();
    if text.is_empty() {
        return Err(Error::InvalidLlmOutput("translation is empty".into()));
    }

    Ok(Translation {
        text,
        model: model.to_string(),
        prompt_version: Translation::PROMPT_VERSION.into(),
        truncated: false,
    })
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum TranslatedBlocksPayload {
    Wrapped { blocks: Vec<TranslatedBlock> },
    Bare(Vec<TranslatedBlock>),
}

/// Incremental streaming parser for `[[id]]` block-marked translations.
///
/// Emits each completed block as soon as the next `[[id]]` line arrives, so
/// the PDF overlay paints paragraphs progressively instead of waiting for the
/// entire page to finish.
pub(crate) struct PageBlockStreamParser {
    expected: std::collections::HashSet<usize>,
    pending_line: String,
    current_id: Option<usize>,
    current_buf: String,
}

impl PageBlockStreamParser {
    pub(crate) fn new(expected_ids: &[usize]) -> Self {
        Self {
            expected: expected_ids.iter().copied().collect(),
            pending_line: String::new(),
            current_id: None,
            current_buf: String::new(),
        }
    }

    pub(crate) fn push(&mut self, delta: &str, on_block: &mut dyn FnMut(TranslatedBlock)) {
        self.pending_line.push_str(delta);
        while let Some(newline) = self.pending_line.find('\n') {
            let line = self.pending_line[..newline].trim_end_matches('\r').to_string();
            self.pending_line.drain(..=newline);
            self.process_line(&line, on_block);
        }
    }

    pub(crate) fn finish(&mut self, on_block: &mut dyn FnMut(TranslatedBlock)) {
        if !self.pending_line.is_empty() {
            let line = std::mem::take(&mut self.pending_line);
            self.process_line(line.trim_end_matches('\r'), on_block);
        }
        self.flush_current(on_block);
    }

    fn process_line(&mut self, line: &str, on_block: &mut dyn FnMut(TranslatedBlock)) {
        if let Some((id, remainder)) = parse_block_marker(line) {
            self.flush_current(on_block);
            if self.expected.contains(&id) {
                self.current_id = Some(id);
                if !remainder.is_empty() {
                    self.current_buf.push_str(remainder);
                }
            } else {
                self.current_id = None;
            }
            return;
        }

        if self.current_id.is_some() {
            if !self.current_buf.is_empty() && !line.trim().is_empty() {
                self.current_buf.push('\n');
            }
            self.current_buf.push_str(line.trim_end());
        }
    }

    fn flush_current(&mut self, on_block: &mut dyn FnMut(TranslatedBlock)) {
        if let Some(id) = self.current_id.take() {
            let text = std::mem::take(&mut self.current_buf).trim().to_string();
            if !text.is_empty() {
                on_block(TranslatedBlock { id, text });
            }
        } else {
            self.current_buf.clear();
        }
    }
}

fn parse_block_marker(line: &str) -> Option<(usize, &str)> {
    let trimmed = line.trim();
    let rest = trimmed.strip_prefix("[[")?;
    let close = rest.find("]]")?;
    let id = rest[..close].trim().parse::<usize>().ok()?;
    let remainder = rest[close + 2..].trim_start_matches([':', '：', ' ', '\t']);
    Some((id, remainder))
}

/// Parse and structurally validate block translations in either `[[id]]` marker
/// format or JSON (`{"blocks": [...]}` / `[...]`) returned by an LLM.
pub(crate) fn parse_translated_blocks(
    content: &str,
    expected_ids: &[usize],
) -> Result<Vec<TranslatedBlock>> {
    let stripped = strip_think_block(content).trim();
    let cleaned = strip_code_fence(stripped);
    if cleaned.is_empty() {
        return Err(Error::InvalidLlmOutput(
            "page block translation is empty".into(),
        ));
    }

    // Prefer streaming `[[id]]` marker format when present.
    let mut marked = Vec::new();
    let mut parser = PageBlockStreamParser::new(expected_ids);
    parser.push(cleaned, &mut |block| marked.push(block));
    parser.finish(&mut |block| marked.push(block));
    if !marked.is_empty() {
        let mut by_id = std::collections::HashMap::new();
        for block in marked {
            by_id.insert(block.id, block.text);
        }
        return Ok(order_blocks(expected_ids, by_id));
    }

    let parsed: TranslatedBlocksPayload = serde_json::from_str(cleaned).map_err(|e| {
        Error::InvalidLlmOutput(format!("invalid page block translation output: {e}"))
    })?;

    let raw_blocks = match parsed {
        TranslatedBlocksPayload::Wrapped { blocks } => blocks,
        TranslatedBlocksPayload::Bare(blocks) => blocks,
    };

    let expected_set: std::collections::HashSet<usize> = expected_ids.iter().copied().collect();
    let mut by_id = std::collections::HashMap::new();
    for block in raw_blocks {
        if !expected_set.contains(&block.id) {
            continue;
        }
        let text = block.text.trim().to_string();
        if !text.is_empty() {
            by_id.insert(block.id, text);
        }
    }

    if by_id.is_empty() {
        return Err(Error::InvalidLlmOutput(
            "page block translation returned no valid blocks".into(),
        ));
    }

    Ok(order_blocks(expected_ids, by_id))
}

fn order_blocks(
    expected_ids: &[usize],
    mut by_id: std::collections::HashMap<usize, String>,
) -> Vec<TranslatedBlock> {
    let mut ordered = Vec::with_capacity(by_id.len());
    for &id in expected_ids {
        if let Some(text) = by_id.remove(&id) {
            ordered.push(TranslatedBlock { id, text });
        }
    }
    ordered
}

fn strip_code_fence(text: &str) -> &str {
    let trimmed = text.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let after_lang = rest
            .find('\n')
            .map(|idx| &rest[idx + 1..])
            .unwrap_or(rest);
        if let Some(inner) = after_lang.strip_suffix("```") {
            return inner.trim();
        }
    }
    trimmed
}

#[derive(Debug, Deserialize)]
struct ChatResponse {
    #[serde(default)]
    choices: Vec<ChatChoice>,
}

#[derive(Debug, Deserialize)]
struct ChatChoice {
    message: ChatMessage,
    #[serde(default)]
    finish_reason: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ChatMessage {
    #[serde(default)]
    content: Option<String>,
}

pub(crate) fn parse_chat_content(body: &str) -> Result<String> {
    let response: ChatResponse = serde_json::from_str(body)
        .map_err(|e| Error::InvalidLlmOutput(format!("invalid chat completion response: {e}")))?;

    let choice = response.choices.into_iter().next();
    let finish_reason = choice
        .as_ref()
        .and_then(|choice| choice.finish_reason.clone());

    let content = choice
        .and_then(|choice| choice.message.content)
        .map(|content| strip_think_block(&content).to_string())
        .filter(|content| !content.is_empty());

    match content {
        Some(content) => Ok(content),
        None => {
            tracing::warn!(
                finish_reason = ?finish_reason,
                body = %truncate(body, 500),
                "LLM returned empty content"
            );

            let detail = if finish_reason.as_deref() == Some("length") {
                "（输出被 token 上限截断，请调大 max tokens 或降低 thinking）"
            } else {
                ""
            };

            Err(Error::InvalidLlmOutput(format!(
                "LLM returned an empty response{detail}"
            )))
        }
    }
}

pub(crate) fn strip_think_block(content: &str) -> &str {
    let trimmed = content.trim();
    if let Some(position) = trimmed.rfind("</think")
        && let Some(end) = trimmed[position..].find('>')
    {
        return trimmed[position + end + 1..].trim();
    }

    // If the response was truncated inside a leading `<think>` block, never
    // leak raw reasoning prose as the final output.
    if trimmed
        .get(..6)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("<think"))
    {
        return "";
    }

    trimmed
}

#[derive(Debug, Deserialize)]
struct ModelsResponse {
    #[serde(default)]
    data: Vec<ModelEntry>,
}

#[derive(Debug, Deserialize)]
struct ModelEntry {
    #[serde(default)]
    id: Option<String>,
}

pub(crate) fn parse_models_response(
    body: &str,
) -> std::result::Result<Vec<String>, LlmEndpointError> {
    let response: ModelsResponse = serde_json::from_str(body).map_err(|e| {
        LlmEndpointError::invalid_response(format!("invalid model list response: {e}"))
    })?;

    let mut models: Vec<String> = response
        .data
        .into_iter()
        .filter_map(|entry| entry.id)
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())
        .collect();

    models.sort_by_key(|id| id.to_ascii_lowercase());
    models.dedup_by(|left, right| left.eq_ignore_ascii_case(right));
    Ok(models)
}

#[cfg(test)]
pub(crate) fn parse_summary_text(content: &str, model: &str) -> Result<Summary> {
    parse_summary_text_for(content, model, OutputLanguage::Zh)
}

pub(crate) fn parse_summary_text_for(
    content: &str,
    model: &str,
    language: OutputLanguage,
) -> Result<Summary> {
    let text = strip_think_block(content).trim();
    if text.is_empty() {
        return Err(Error::InvalidLlmOutput("summary text is empty".into()));
    }

    let mut short = String::new();
    let mut detailed = String::new();
    let mut key_points = Vec::new();
    let mut section = 0_u8;

    for line in text.lines() {
        let trimmed = line.trim();

        if let Some(rest) = strip_label(
            trimmed,
            &[
                "一句话概括",
                "一句话",
                "one-sentence summary",
                "summary",
            ],
        ) {
            section = 1;
            if !rest.is_empty() {
                short = rest.to_string();
            }
            continue;
        }
        if let Some(rest) = strip_label(
            trimmed,
            &[
                "详细分析",
                "分析",
                "detailed analysis",
                "analysis",
            ],
        ) {
            section = 2;
            if !rest.is_empty() {
                detailed.push_str(rest);
                detailed.push('\n');
            }
            continue;
        }
        if let Some(rest) = strip_label(
            trimmed,
            &[
                "关键要点",
                "要点",
                "key points",
                "key takeaways",
                "points",
            ],
        ) {
            section = 3;
            let point = rest.trim_start_matches(['-', '•', '*']).trim();
            if !point.is_empty() {
                key_points.push(point.to_string());
            }
            continue;
        }

        match section {
            1 if !trimmed.is_empty() => {
                if !short.is_empty() {
                    short.push(' ');
                }
                short.push_str(trimmed);
            }
            2 => {
                detailed.push_str(line);
                detailed.push('\n');
            }
            3 => {
                let point = trimmed.trim_start_matches(['-', '•', '*']).trim();
                if !point.is_empty() {
                    key_points.push(point.to_string());
                }
            }
            _ => {}
        }
    }

    let detailed = detailed.trim().to_string();

    if short.trim().is_empty() || detailed.is_empty() {
        tracing::warn!("summary response did not follow the expected sections");
    }

    let short = if short.trim().is_empty() {
        first_line(text)
    } else {
        short.trim().to_string()
    };

    let detailed = if detailed.is_empty() {
        text.to_string()
    } else {
        detailed
    };

    if short.is_empty() {
        return Err(Error::InvalidLlmOutput("summary is empty".into()));
    }

    Ok(Summary {
        short,
        detailed,
        key_points,
        model: model.to_string(),
        prompt_version: Summary::prompt_version_for(language).into(),
    })
}

fn strip_prefix_case_insensitive<'a>(haystack: &'a str, prefix: &str) -> Option<&'a str> {
    if !haystack.is_char_boundary(prefix.len()) {
        return None;
    }
    if haystack[..prefix.len()].eq_ignore_ascii_case(prefix) {
        Some(&haystack[prefix.len()..])
    } else {
        None
    }
}

fn strip_label<'a>(line: &'a str, labels: &[&str]) -> Option<&'a str> {
    // Allow common Markdown heading/bold/bullet wrappers such as
    // `### 详细分析：` or `**Summary:**`.
    let cleaned = line.trim_start_matches(|c: char| {
        matches!(c, '#' | '*' | '_' | '-' | '•') || c.is_whitespace()
    });

    labels.iter().find_map(|label| {
        let rest = strip_prefix_case_insensitive(cleaned, label)?;
        let rest = rest.trim_start_matches(['*', '_']).trim_start();

        // Only treat the label as a section header when it stands alone or is
        // followed by a colon. Content lines may also start with these words.
        if !rest.is_empty() && !rest.starts_with([':', '：']) {
            return None;
        }

        Some(
            rest.trim_start_matches([':', '：'])
                .trim_start_matches(['*', '_'])
                .trim(),
        )
    })
}

fn first_line(text: &str) -> String {
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default()
        .chars()
        .take(200)
        .collect()
}

#[derive(Debug, Deserialize)]
struct KeywordsPayload {
    keywords: String,
}

/// Extract the JSON payload from a model response.
///
/// Thinking blocks are stripped first. A single fenced block is accepted as a
/// transport detail; anything else must be raw JSON. Missing required fields,
/// wrong types, and unknown enum values are schema failures, not fallbacks.
fn extract_json_payload(content: &str) -> Result<&str> {
    let text = strip_think_block(content).trim();
    if text.is_empty() {
        return Err(Error::InvalidLlmOutput("JSON payload is empty".into()));
    }

    if let Some(rest) = text.strip_prefix("```") {
        let rest = if rest
            .get(..4)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("json"))
        {
            &rest[4..]
        } else {
            rest
        };
        let rest = rest.trim_start();
        let end = rest.rfind("```").ok_or_else(|| {
            Error::InvalidLlmOutput("JSON payload has an unterminated code fence".into())
        })?;
        return Ok(rest[..end].trim());
    }

    Ok(text)
}

fn required_field(name: &str, value: &str) -> Result<String> {
    let value = value.trim().to_string();
    if value.is_empty() {
        return Err(Error::InvalidLlmOutput(format!("{name} is empty")));
    }
    Ok(value)
}

fn checked_confidence(confidence: u8) -> Result<u8> {
    if confidence > 100 {
        return Err(Error::InvalidLlmOutput(format!(
            "confidence {confidence} is out of range (0-100)"
        )));
    }
    Ok(confidence)
}

fn clean_bullets(items: Vec<String>) -> Vec<String> {
    items
        .into_iter()
        .map(|item| item.trim().to_string())
        .filter(|item| !item.is_empty())
        .collect()
}

#[derive(Debug, Deserialize)]
struct PersonaReviewPayload {
    stance: Stance,
    confidence: u8,
    summary: String,
    #[serde(default)]
    strengths: Vec<String>,
    #[serde(default)]
    concerns: Vec<String>,
    riskiest_claim: String,
    would_change_mind: String,
}

pub(crate) fn parse_persona_review(
    content: &str,
    persona: PersonaId,
    model: &str,
) -> Result<PersonaReview> {
    let payload: PersonaReviewPayload = serde_json::from_str(extract_json_payload(content)?)
        .map_err(|e| {
            Error::InvalidLlmOutput(format!("review JSON does not match the schema: {e}"))
        })?;

    Ok(PersonaReview {
        persona,
        stance: payload.stance,
        confidence: checked_confidence(payload.confidence)?,
        summary: required_field("summary", &payload.summary)?,
        strengths: clean_bullets(payload.strengths),
        concerns: clean_bullets(payload.concerns),
        riskiest_claim: required_field("riskiest_claim", &payload.riskiest_claim)?,
        would_change_mind: required_field("would_change_mind", &payload.would_change_mind)?,
        model: model.to_string(),
    })
}

pub(crate) fn parse_keywords(content: &str) -> Result<String> {
    let payload: KeywordsPayload =
        serde_json::from_str(extract_json_payload(content)?).map_err(|e| {
            Error::InvalidLlmOutput(format!("keywords JSON does not match the schema: {e}"))
        })?;

    let keywords = payload.keywords.trim().to_string();
    if keywords.is_empty() {
        return Err(Error::InvalidLlmOutput("keywords is empty".into()));
    }
    if contains_cjk(&keywords) {
        return Err(Error::InvalidLlmOutput(
            "keywords still contain Chinese characters".into(),
        ));
    }

    Ok(keywords)
}
