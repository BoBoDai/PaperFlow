//! Local CLI LLM backend (`claude`, `codex`, `agy`).
//!
//! Spawns non-interactive CLI subprocesses inside an isolated empty sandbox
//! directory with tool execution disabled or restricted so untrusted paper
//! text cannot trigger shell commands or file modifications via prompt
//! injection.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use paperflow_core::{Error, Result};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

use super::config::{LlmConfig, normalize_cli_command};
use super::error::{ConnectionTestResult, LlmEndpointError, LlmErrorKind, LlmModelList, truncate};
use super::profiles::ProviderProfileId;

const MAX_CLI_STDOUT_BYTES: usize = 8 * 1024 * 1024;
const MAX_CLI_STDERR_BYTES: usize = 64 * 1024;

const AGY_SAFE_SETTINGS_JSON: &str =
    r#"{"agentMode":"default","permissions":{"deny":["command(*)","write_file(*)"]}}"#;

const CLI_PURE_TEXT_GUARD: &str = "Important: Do not call any tools, shell commands, web requests, or file operations. Reply directly with text only.";

pub(crate) struct CliOutput {
    pub content: String,
    pub model: String,
}

/// Resolve a configured CLI command name or path to an executable file.
///
/// macOS GUI `.app` bundles launch with a minimal `PATH` (`/usr/bin:/bin`), so
/// bare command names also scan common Homebrew, npm, Volta, nvm, Cargo, and
/// `~/.local/bin` directories.
pub(crate) fn resolve_cli_binary(
    raw_command: &str,
    provider: ProviderProfileId,
) -> std::result::Result<PathBuf, String> {
    let command = normalize_cli_command(raw_command, provider)?;
    let expanded = expand_tilde(&command);

    if command.contains('/') || command.contains('\\') {
        if is_executable_file(&expanded) {
            return Ok(expanded);
        }
        return Err(format!(
            "找不到可执行文件「{}」，请检查 CLI 是否已安装或填写绝对路径",
            expanded.display()
        ));
    }

    for dir in candidate_bin_dirs() {
        let candidate = dir.join(&command);
        if is_executable_file(&candidate) {
            return Ok(candidate);
        }
        #[cfg(windows)]
        {
            for ext in ["exe", "cmd", "bat"] {
                let with_ext = dir.join(format!("{command}.{ext}"));
                if is_executable_file(&with_ext) {
                    return Ok(with_ext);
                }
            }
        }
    }

    Err(format!(
        "在 PATH 及常见目录中未找到 `{command}`，请先安装该 CLI 或在设置中填写绝对路径（如 ~/.local/bin/{command}）"
    ))
}

/// Discover or list available models for each local CLI profile.
pub(crate) async fn cli_suggested_models(
    config: &LlmConfig,
) -> std::result::Result<LlmModelList, LlmEndpointError> {
    let binary = resolve_cli_binary(&config.base_url, config.provider)
        .map_err(|message| cli_endpoint_error(LlmErrorKind::MissingConfig, message))?;

    let models: Vec<String> = match config.provider {
        ProviderProfileId::ClaudeCli => vec!["sonnet".into(), "opus".into(), "haiku".into()],
        ProviderProfileId::CodexCli => {
            vec!["gpt-5.4".into(), "gpt-5.3-codex".into(), "o3".into()]
        }
        ProviderProfileId::GeminiCli => {
            let discovered = fetch_agy_models(&binary).await;
            if discovered.is_empty() {
                vec![
                    "gemini-4-neon-high".into(),
                    "gemini-4-carbon-high".into(),
                    "gemini-helium-high".into(),
                    "gemini-helium-low".into(),
                ]
            } else {
                discovered
            }
        }
        _ => Vec::new(),
    };

    Ok(LlmModelList {
        models,
        request_id: None,
    })
}

async fn fetch_agy_models(binary: &Path) -> Vec<String> {
    let mut command = Command::new(binary);
    command
        .arg("models")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .env("PATH", enriched_path(binary))
        .env("NO_COLOR", "1");

    let Ok(output) = tokio::time::timeout(Duration::from_secs(15), command.output()).await else {
        return Vec::new();
    };
    let Ok(output) = output else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }

    parse_agy_models_output(&String::from_utf8_lossy(&output.stdout))
}

pub(crate) fn parse_agy_models_output(raw: &str) -> Vec<String> {
    let mut models = Vec::new();
    let mut seen = HashSet::new();

    for line in raw.lines() {
        // Spinner frames use `\r` on the first line before the first model entry.
        let segment = line.rsplit('\r').next().unwrap_or(line).trim();
        let Some(token) = segment.split_whitespace().next() else {
            continue;
        };
        // Model IDs are lowercase ASCII slugs such as `gemini-4-neon-high`.
        if token.len() < 3
            || !token
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_' | b'.'))
            || !token.contains('-')
        {
            continue;
        }
        if seen.insert(token.to_string()) {
            models.push(token.to_string());
        }
    }

    models
}

/// Probe a local CLI provider end-to-end (binary resolution + auth + model).
pub(crate) async fn cli_test_connection(
    config: &LlmConfig,
) -> std::result::Result<ConnectionTestResult, LlmEndpointError> {
    let started = Instant::now();
    let messages = vec![
        serde_json::json!({
            "role": "system",
            "content": "You are a connectivity test. Reply briefly with plain text."
        }),
        serde_json::json!({
            "role": "user",
            "content": "Reply with exactly: ok"
        }),
    ];

    let output = run_cli_prompt(config, &messages, Duration::from_secs(45), None)
        .await
        .map_err(|error| {
            let msg = error.to_string();
            let kind = if msg.contains("超时") {
                LlmErrorKind::Timeout
            } else if msg.contains("未找到") || msg.contains("找不到") {
                LlmErrorKind::MissingConfig
            } else {
                LlmErrorKind::Server
            };
            cli_endpoint_error(kind, msg)
        })?;

    if output.content.trim().is_empty() {
        return Err(cli_endpoint_error(
            LlmErrorKind::InvalidResponse,
            "本地 CLI 返回了空响应".into(),
        ));
    }

    Ok(ConnectionTestResult {
        ok: true,
        model: output.model,
        latency_ms: started.elapsed().as_millis() as u64,
        request_id: None,
    })
}

/// Run a prompt against the configured local CLI, optionally streaming text
/// deltas via `on_delta`.
pub(crate) async fn run_cli_prompt(
    config: &LlmConfig,
    messages: &[serde_json::Value],
    timeout: Duration,
    mut on_delta: Option<&mut (dyn FnMut(String) + Send)>,
) -> Result<CliOutput> {
    let binary = resolve_cli_binary(&config.base_url, config.provider).map_err(Error::Llm)?;
    let sandbox_dir = ensure_cli_sandbox(config.provider)?;
    let (system_prompt, stdin_prompt) = format_messages_for_cli(config.provider, messages);
    let args = build_cli_args(
        config.provider,
        config.model.trim(),
        &system_prompt,
        &sandbox_dir,
    );

    tracing::info!(
        provider = config.provider.as_str(),
        binary = %binary.display(),
        model = %config.cache_model_key(),
        "invoking local CLI LLM"
    );

    let mut command = Command::new(&binary);
    command
        .args(&args)
        .current_dir(&sandbox_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .env("PATH", enriched_path(&binary))
        .env("NO_COLOR", "1");

    let mut child = command.spawn().map_err(|error| {
        Error::Llm(format!(
            "无法启动本地 CLI「{}」: {error}",
            binary.display()
        ))
    })?;

    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| Error::Llm("无法打开 CLI stdin".into()))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| Error::Llm("无法打开 CLI stdout".into()))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| Error::Llm("无法打开 CLI stderr".into()))?;

    let run = async {
        // Write prompt on a spawned task so large prompts never deadlock if
        // the child writes stdout/stderr before finishing stdin.
        let write_task = tokio::spawn(async move {
            let write_result = stdin.write_all(stdin_prompt.as_bytes()).await;
            let _ = stdin.shutdown().await;
            write_result
        });

        let stderr_task = tokio::spawn(async move { read_bounded_stderr(stderr).await });

        let mut parser = CliStreamParser::new(config.provider);
        let mut reader = BufReader::new(stdout);
        let mut line_buf = Vec::new();
        let mut total_stdout_bytes = 0usize;

        loop {
            line_buf.clear();
            let read = reader
                .read_until(b'\n', &mut line_buf)
                .await
                .map_err(|error| Error::Llm(format!("读取 CLI 输出失败: {error}")))?;
            if read == 0 {
                break;
            }

            total_stdout_bytes = total_stdout_bytes.saturating_add(read);
            if total_stdout_bytes > MAX_CLI_STDOUT_BYTES {
                return Err(Error::Llm(format!(
                    "本地 CLI 输出超过 {} MiB 上限",
                    MAX_CLI_STDOUT_BYTES / (1024 * 1024)
                )));
            }

            let line = String::from_utf8_lossy(&line_buf);
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                parser.feed_line(trimmed, &mut |delta| {
                    if let Some(callback) = on_delta.as_deref_mut() {
                        callback(delta);
                    }
                });
            }
        }

        let _ = write_task.await;
        let status = child
            .wait()
            .await
            .map_err(|error| Error::Llm(format!("等待 CLI 进程结束失败: {error}")))?;
        let stderr_text = stderr_task.await.unwrap_or_default();

        if let Some(err_msg) = parser.error {
            return Err(Error::Llm(format!(
                "{} 调用失败: {}",
                config.provider.defaults().label,
                truncate(err_msg.trim(), 400)
            )));
        }

        if !status.success() {
            let detail = stderr_text.trim();
            let summary = if detail.is_empty() {
                format!("退出码 {}", status.code().unwrap_or(-1))
            } else {
                truncate(detail, 400)
            };
            return Err(Error::Llm(format!(
                "{} 执行失败: {summary}",
                config.provider.defaults().label
            )));
        }

        let observed_model = parser.observed_model.clone();
        let content = parser.finish(&mut |delta| {
            if let Some(callback) = on_delta.as_deref_mut() {
                callback(delta);
            }
        });
        if content.trim().is_empty() {
            let detail = stderr_text.trim();
            let suffix = if detail.is_empty() {
                String::new()
            } else {
                format!("（stderr: {}）", truncate(detail, 240))
            };
            return Err(Error::InvalidLlmOutput(format!(
                "本地 CLI 返回了空内容{suffix}"
            )));
        }

        let model = if !config.model.trim().is_empty() {
            config.model.trim().to_string()
        } else {
            observed_model
                .filter(|m| !m.trim().is_empty())
                .unwrap_or_else(|| config.cache_model_key())
        };

        Ok(CliOutput { content, model })
    };

    match tokio::time::timeout(timeout, run).await {
        Ok(result) => result,
        Err(_) => Err(Error::Llm(format!(
            "本地 CLI 请求超时（{} 秒）",
            timeout.as_secs()
        ))),
    }
}

async fn read_bounded_stderr<R: tokio::io::AsyncRead + Unpin>(mut reader: R) -> String {
    let mut out = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        match reader.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if out.len() < MAX_CLI_STDERR_BYTES {
                    let take = (MAX_CLI_STDERR_BYTES - out.len()).min(n);
                    out.extend_from_slice(&buf[..take]);
                }
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub(crate) fn build_cli_args(
    provider: ProviderProfileId,
    model: &str,
    system_prompt: &str,
    sandbox_dir: &Path,
) -> Vec<String> {
    let mut args = Vec::new();

    match provider {
        ProviderProfileId::ClaudeCli => {
            args.extend([
                "-p".to_string(),
                "--output-format".to_string(),
                "stream-json".to_string(),
                "--verbose".to_string(),
                "--include-partial-messages".to_string(),
                "--no-session-persistence".to_string(),
                "--tools".to_string(),
                String::new(),
                "--disable-slash-commands".to_string(),
            ]);
            if !system_prompt.is_empty() {
                args.push("--system-prompt".to_string());
                args.push(system_prompt.to_string());
            }
            if !model.is_empty() {
                args.push("--model".to_string());
                args.push(model.to_string());
            }
        }
        ProviderProfileId::CodexCli => {
            args.extend([
                "exec".to_string(),
                "--json".to_string(),
                "--ephemeral".to_string(),
                "--skip-git-repo-check".to_string(),
                "--sandbox".to_string(),
                "read-only".to_string(),
                "--color".to_string(),
                "never".to_string(),
                "-C".to_string(),
                sandbox_dir.to_string_lossy().into_owned(),
            ]);
            if !model.is_empty() {
                args.push("--model".to_string());
                args.push(model.to_string());
            }
            // Read the prompt from stdin.
            args.push("-".to_string());
        }
        ProviderProfileId::GeminiCli => {
            args.extend([
                "--input-format".to_string(),
                "stream-json".to_string(),
                "--output-format".to_string(),
                "stream-json".to_string(),
                "--disable-slash-commands".to_string(),
                "--sandbox".to_string(),
                "--settings".to_string(),
                AGY_SAFE_SETTINGS_JSON.to_string(),
            ]);
            if !model.is_empty() {
                args.push("--model".to_string());
                args.push(model.to_string());
            }
        }
        _ => {}
    }

    args
}

/// Convert OpenAI-style chat messages into `(system_prompt, stdin_prompt)` for
/// local CLI execution.
pub(crate) fn format_messages_for_cli(
    provider: ProviderProfileId,
    messages: &[serde_json::Value],
) -> (String, String) {
    let mut systems = Vec::new();
    let mut turns: Vec<(&str, &str)> = Vec::new();

    for message in messages {
        let role = message
            .get("role")
            .and_then(|value| value.as_str())
            .unwrap_or("user");
        let content = message
            .get("content")
            .and_then(|value| value.as_str())
            .unwrap_or("")
            .trim();
        if content.is_empty() {
            continue;
        }
        if role == "system" {
            systems.push(content);
        } else {
            turns.push((role, content));
        }
    }

    let mut system_prompt = systems.join("\n\n");
    if !system_prompt.is_empty() {
        system_prompt.push_str("\n\n");
    }
    system_prompt.push_str(CLI_PURE_TEXT_GUARD);

    let conversation = if turns.len() == 1 && turns[0].0 == "user" {
        turns[0].1.to_string()
    } else {
        turns
            .iter()
            .map(|(role, content)| {
                let label = if *role == "assistant" {
                    "Assistant"
                } else {
                    "User"
                };
                format!("[{label}]\n{content}")
            })
            .collect::<Vec<_>>()
            .join("\n\n")
    };

    match provider {
        ProviderProfileId::ClaudeCli => (system_prompt, conversation),
        ProviderProfileId::GeminiCli => {
            let combined = format!(
                "<system_instructions>\n{system_prompt}\n</system_instructions>\n\n{conversation}"
            );
            let mut envelope = serde_json::json!({
                "event": "user",
                "message": { "content": combined }
            })
            .to_string();
            envelope.push('\n');
            (String::new(), envelope)
        }
        // Codex receives system instructions inline over stdin.
        _ => {
            let combined = format!(
                "<system_instructions>\n{system_prompt}\n</system_instructions>\n\n{conversation}"
            );
            (String::new(), combined)
        }
    }
}

/// Incremental JSONL stream parser for Claude Code, Codex CLI, and Gemini CLI.
pub(crate) struct CliStreamParser {
    provider: ProviderProfileId,
    saw_json: bool,
    emitted_any_delta: bool,
    accumulated: String,
    assistant_fallback: String,
    plain_lines: Vec<String>,
    codex_items: HashMap<String, String>,
    pub(crate) observed_model: Option<String>,
    pub(crate) error: Option<String>,
}

impl CliStreamParser {
    pub(crate) fn new(provider: ProviderProfileId) -> Self {
        Self {
            provider,
            saw_json: false,
            emitted_any_delta: false,
            accumulated: String::new(),
            assistant_fallback: String::new(),
            plain_lines: Vec::new(),
            codex_items: HashMap::new(),
            observed_model: None,
            error: None,
        }
    }

    pub(crate) fn feed_line(&mut self, line: &str, on_delta: &mut dyn FnMut(String)) {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            self.plain_lines.push(line.to_string());
            return;
        };

        self.saw_json = true;
        match self.provider {
            ProviderProfileId::ClaudeCli => self.feed_claude(&value, on_delta),
            ProviderProfileId::CodexCli => self.feed_codex(&value, on_delta),
            ProviderProfileId::GeminiCli => self.feed_gemini(&value, on_delta),
            _ => {}
        }
    }

    fn emit(&mut self, text: &str, on_delta: &mut dyn FnMut(String)) {
        if text.is_empty() {
            return;
        }
        self.accumulated.push_str(text);
        self.emitted_any_delta = true;
        on_delta(text.to_string());
    }

    fn feed_claude(&mut self, value: &serde_json::Value, on_delta: &mut dyn FnMut(String)) {
        let kind = value.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match kind {
            "system" => {
                if let Some(model) = value.get("model").and_then(|v| v.as_str()) {
                    self.observed_model = Some(model.to_string());
                }
            }
            "stream_event" => {
                if let Some(event) = value.get("event") {
                    let event_type = event.get("type").and_then(|v| v.as_str()).unwrap_or("");
                    if event_type == "content_block_delta"
                        && event
                            .pointer("/delta/type")
                            .and_then(|v| v.as_str())
                            == Some("text_delta")
                        && let Some(text) = event.pointer("/delta/text").and_then(|v| v.as_str())
                    {
                        self.emit(text, on_delta);
                    }
                }
            }
            "assistant" => {
                if let Some(model) = value.pointer("/message/model").and_then(|v| v.as_str()) {
                    self.observed_model = Some(model.to_string());
                }
                if let Some(blocks) = value
                    .pointer("/message/content")
                    .and_then(|v| v.as_array())
                {
                    let mut text = String::new();
                    for block in blocks {
                        if block.get("type").and_then(|v| v.as_str()) == Some("text")
                            && let Some(part) = block.get("text").and_then(|v| v.as_str())
                        {
                            text.push_str(part);
                        }
                    }
                    if !text.is_empty() {
                        self.assistant_fallback = text;
                    }
                }
            }
            "result" => {
                if value.get("is_error").and_then(|v| v.as_bool()) == Some(true) {
                    let message = value
                        .get("result")
                        .and_then(|v| v.as_str())
                        .or_else(|| value.get("error").and_then(|v| v.as_str()))
                        .unwrap_or("Claude CLI 返回错误");
                    self.error = Some(message.to_string());
                    return;
                }
                if let Some(result_text) = value.get("result").and_then(|v| v.as_str())
                    && self.accumulated.is_empty()
                    && !result_text.is_empty()
                {
                    self.emit(result_text, on_delta);
                }
            }
            "error" => {
                let message = value
                    .pointer("/error/message")
                    .and_then(|v| v.as_str())
                    .or_else(|| value.get("message").and_then(|v| v.as_str()))
                    .unwrap_or("Claude CLI 返回错误");
                self.error = Some(message.to_string());
            }
            _ => {}
        }
    }

    fn feed_codex(&mut self, value: &serde_json::Value, on_delta: &mut dyn FnMut(String)) {
        let kind = value.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match kind {
            "item.agent_message.delta" | "response.output_text.delta" => {
                if let Some(delta) = value.get("delta").and_then(|v| v.as_str()) {
                    self.emit(delta, on_delta);
                }
            }
            "item.updated" | "item.completed" => {
                let Some(item) = value.get("item") else {
                    return;
                };
                if item.get("type").and_then(|v| v.as_str()) != Some("agent_message") {
                    return;
                }
                let Some(text) = item.get("text").and_then(|v| v.as_str()) else {
                    return;
                };
                let id = item
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("default")
                    .to_string();

                let previous = self.codex_items.get(&id).cloned().unwrap_or_default();
                if let Some(suffix) = text.strip_prefix(&previous) {
                    if !suffix.is_empty() {
                        if previous.is_empty() && !self.accumulated.is_empty() {
                            self.emit("\n", on_delta);
                        }
                        self.codex_items.insert(id, text.to_string());
                        self.emit(suffix, on_delta);
                    }
                } else if text != previous {
                    self.codex_items.insert(id, text.to_string());
                    if !self.accumulated.is_empty() && !self.emitted_any_delta {
                        self.accumulated.clear();
                    }
                    self.emit(text, on_delta);
                }
            }
            "error" => {
                let message = value
                    .get("message")
                    .and_then(|v| v.as_str())
                    .or_else(|| value.pointer("/error/message").and_then(|v| v.as_str()))
                    .unwrap_or("Codex CLI 返回错误");
                self.error = Some(message.to_string());
            }
            "turn.failed" => {
                let message = value
                    .pointer("/error/message")
                    .and_then(|v| v.as_str())
                    .or_else(|| value.get("message").and_then(|v| v.as_str()))
                    .unwrap_or("Codex CLI 回合执行失败");
                self.error = Some(message.to_string());
            }
            _ => {}
        }
    }

    fn feed_gemini(&mut self, value: &serde_json::Value, on_delta: &mut dyn FnMut(String)) {
        // Antigravity CLI (`agy --output-format stream-json`) emits `{ "event": ... }`.
        if let Some(event) = value.get("event").and_then(|v| v.as_str()) {
            match event {
                "init" => {
                    if let Some(model) = value.pointer("/init/model").and_then(|v| v.as_str()) {
                        self.observed_model = Some(model.to_string());
                    }
                }
                "step_update" => {
                    if value
                        .pointer("/step_update/step_type")
                        .and_then(|v| v.as_str())
                        == Some("agent_response")
                        && let Some(delta) = value
                            .pointer("/step_update/text_delta")
                            .and_then(|v| v.as_str())
                    {
                        self.emit(delta, on_delta);
                    }
                }
                "result" => {
                    let status = value
                        .pointer("/result/status")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    if !status.is_empty() && !status.eq_ignore_ascii_case("SUCCESS") {
                        let message = value
                            .pointer("/result/error")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or("Antigravity CLI 返回错误");
                        self.error = Some(message.to_string());
                        return;
                    }
                    if self.accumulated.is_empty()
                        && let Some(response) = value
                            .pointer("/result/response")
                            .and_then(|v| v.as_str())
                        && !response.is_empty()
                    {
                        self.emit(response, on_delta);
                    }
                }
                _ => {}
            }
            return;
        }

        // Also tolerate `@google/gemini-cli` JSONL format when invoked explicitly.
        let kind = value.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match kind {
            "init" => {
                if let Some(model) = value.get("model").and_then(|v| v.as_str()) {
                    self.observed_model = Some(model.to_string());
                }
            }
            "message" => {
                let role = value.get("role").and_then(|v| v.as_str()).unwrap_or("");
                if role != "assistant" && role != "model" {
                    return;
                }
                let Some(content) = value.get("content").and_then(|v| v.as_str()) else {
                    return;
                };
                if value.get("delta").and_then(|v| v.as_bool()) == Some(true) {
                    self.emit(content, on_delta);
                } else if let Some(suffix) = content.strip_prefix(&self.accumulated) {
                    self.emit(suffix, on_delta);
                } else if !content.is_empty() {
                    self.assistant_fallback = content.to_string();
                }
            }
            "result" => {
                if value.get("status").and_then(|v| v.as_str()) == Some("error") {
                    let message = value
                        .pointer("/error/message")
                        .and_then(|v| v.as_str())
                        .or_else(|| value.get("message").and_then(|v| v.as_str()))
                        .unwrap_or("Gemini CLI 返回错误");
                    self.error = Some(message.to_string());
                    return;
                }
                if self.accumulated.is_empty()
                    && let Some(text) = value
                        .get("response")
                        .or_else(|| value.get("result"))
                        .or_else(|| value.get("text"))
                        .and_then(|v| v.as_str())
                    && !text.is_empty()
                {
                    self.emit(text, on_delta);
                }
            }
            "error" => {
                let message = value
                    .pointer("/error/message")
                    .and_then(|v| v.as_str())
                    .or_else(|| value.get("message").and_then(|v| v.as_str()))
                    .unwrap_or("Gemini CLI 返回错误");
                self.error = Some(message.to_string());
            }
            _ => {}
        }
    }

    pub(crate) fn finish(mut self, on_delta: &mut dyn FnMut(String)) -> String {
        if !self.accumulated.is_empty() {
            return self.accumulated;
        }
        if !self.assistant_fallback.is_empty() {
            let fallback = std::mem::take(&mut self.assistant_fallback);
            on_delta(fallback.clone());
            return fallback;
        }
        if !self.saw_json && !self.plain_lines.is_empty() {
            let fallback = self.plain_lines.join("\n");
            on_delta(fallback.clone());
            return fallback;
        }
        String::new()
    }
}

fn ensure_cli_sandbox(_provider: ProviderProfileId) -> Result<PathBuf> {
    let dir = std::env::temp_dir().join("paperflow-cli-sandbox");
    fs::create_dir_all(&dir)
        .map_err(|error| Error::Llm(format!("无法创建 CLI 隔离目录: {error}")))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    }

    Ok(dir)
}

fn expand_tilde(raw: &str) -> PathBuf {
    if let Some(rest) = raw.strip_prefix("~/")
        && let Some(home) = home_dir()
    {
        return home.join(rest);
    }
    PathBuf::from(raw)
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

fn candidate_bin_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();

    let mut push = |dir: PathBuf| {
        if !dir.as_os_str().is_empty() && seen.insert(dir.clone()) {
            dirs.push(dir);
        }
    };

    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            push(dir);
        }
    }

    if let Some(home) = home_dir() {
        push(home.join(".local").join("bin"));
        push(home.join(".volta").join("bin"));
        push(home.join(".bun").join("bin"));
        push(home.join(".npm-global").join("bin"));
        push(home.join(".asdf").join("shims"));
        push(home.join(".cargo").join("bin"));

        // Include newest nvm node bin directory when present.
        let nvm_versions = home.join(".nvm").join("versions").join("node");
        if let Ok(entries) = fs::read_dir(&nvm_versions) {
            let mut versions: Vec<PathBuf> = entries
                .filter_map(|entry| entry.ok().map(|e| e.path().join("bin")))
                .filter(|path| path.is_dir())
                .collect();
            versions.sort();
            for dir in versions.into_iter().rev() {
                push(dir);
            }
        }
    }

    #[cfg(unix)]
    {
        push(PathBuf::from("/opt/homebrew/bin"));
        push(PathBuf::from("/opt/homebrew/sbin"));
        push(PathBuf::from("/usr/local/bin"));
        push(PathBuf::from("/usr/bin"));
        push(PathBuf::from("/bin"));
    }

    dirs
}

fn enriched_path(resolved_binary: &Path) -> OsString {
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();

    if let Some(parent) = resolved_binary.parent()
        && !parent.as_os_str().is_empty()
        && seen.insert(parent.to_path_buf())
    {
        dirs.push(parent.to_path_buf());
    }

    for dir in candidate_bin_dirs() {
        if seen.insert(dir.clone()) {
            dirs.push(dir);
        }
    }

    std::env::join_paths(dirs).unwrap_or_else(|_| std::env::var_os("PATH").unwrap_or_default())
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn cli_endpoint_error(kind: LlmErrorKind, message: String) -> LlmEndpointError {
    LlmEndpointError {
        kind,
        message,
        status: None,
        request_id: None,
        provider_message: None,
    }
}
