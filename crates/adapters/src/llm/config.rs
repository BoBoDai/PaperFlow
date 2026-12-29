//! Runtime LLM configuration and URL validation.

use std::net::IpAddr;

use serde::Deserialize;

use crate::pdf::is_public_ip;

use super::profiles::{EffectiveCapabilities, LlmCompat, ProviderProfileId};

/// Runtime LLM configuration. Debug is redacted and Serialize is intentionally
/// omitted so API keys cannot accidentally leak to logs or IPC responses.
#[derive(Clone, PartialEq, Deserialize)]
pub struct LlmConfig {
    pub api_key: String,
    pub base_url: String,
    pub model: String,
    #[serde(default)]
    pub provider: ProviderProfileId,
    #[serde(default)]
    pub compat: LlmCompat,
}

impl std::fmt::Debug for LlmConfig {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("LlmConfig")
            .field("api_key", &"***")
            .field("base_url", &self.base_url)
            .field("model", &self.model)
            .field("provider", &self.provider)
            .field("compat", &self.compat)
            .finish()
    }
}

impl Default for LlmConfig {
    fn default() -> Self {
        Self {
            api_key: String::new(),
            base_url: ProviderProfileId::DeepSeek.defaults().base_url.into(),
            model: ProviderProfileId::DeepSeek.defaults().default_model.into(),
            provider: ProviderProfileId::DeepSeek,
            compat: LlmCompat::default(),
        }
    }
}

impl LlmConfig {
    /// True when this config invokes a local CLI binary rather than an HTTP API.
    pub fn is_cli(&self) -> bool {
        self.provider.is_cli()
    }

    /// Stable non-empty model identifier used for SQLite summary/review cache
    /// keys and display metadata. For CLI providers with an empty model override
    /// this resolves to `<provider>:default` so cache lookups stay isolated.
    pub fn cache_model_key(&self) -> String {
        let trimmed = self.model.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
        if self.is_cli() {
            return format!("{}:default", self.provider.as_str());
        }
        String::new()
    }

    /// True when the provider has a valid endpoint and model, plus either an
    /// API key or a local/LAN endpoint (e.g. Ollama / LM Studio / vLLM) that
    /// does not require authentication. For local CLI profiles, requires a
    /// non-empty command name or executable path.
    pub fn is_configured(&self) -> bool {
        if self.is_cli() {
            return normalize_cli_command(&self.base_url, self.provider).is_ok();
        }
        if normalize_base_url(&self.base_url).is_err() || self.model.trim().is_empty() {
            return false;
        }
        self.has_usable_auth()
    }

    pub fn has_usable_auth(&self) -> bool {
        !self.api_key.trim().is_empty() || self.allows_anonymous_access()
    }

    /// True for loopback and private LAN hosts where local OpenAI-compatible
    /// servers typically accept requests without a Bearer token.
    pub fn allows_anonymous_access(&self) -> bool {
        let Some(host) = base_url_host(&self.base_url) else {
            return false;
        };
        let host = host.trim_matches(['[', ']']).trim_end_matches('.');
        if host == "localhost"
            || host.ends_with(".localhost")
            || host.ends_with(".local")
            || host.ends_with(".internal")
            || host.ends_with(".home.arpa")
        {
            return true;
        }
        host.parse::<IpAddr>().is_ok_and(|ip| !is_public_ip(ip))
    }

    pub fn capabilities(&self) -> EffectiveCapabilities {
        self.provider.capabilities().with_overrides(&self.compat)
    }
}

/// Normalize a base URL that will have `/chat/completions` or `/models`
/// appended.
pub fn base_url_host(raw: &str) -> Option<String> {
    reqwest::Url::parse(raw.trim())
        .ok()
        .and_then(|url| url.host_str().map(|host| host.to_ascii_lowercase()))
}

pub fn normalize_base_url(raw: &str) -> std::result::Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("Base URL 不能为空".into());
    }

    let url = reqwest::Url::parse(trimmed).map_err(|error| format!("Base URL 无效: {error}"))?;

    if !matches!(url.scheme(), "http" | "https") {
        return Err("Base URL 必须以 http:// 或 https:// 开头".into());
    }
    if url.host_str().is_none() {
        return Err("Base URL 缺少主机名".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Base URL 不能包含用户名或密码".into());
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err("Base URL 不能包含查询参数或片段".into());
    }

    let path = url.path().trim_end_matches('/');
    if path.ends_with("/chat/completions") || path.ends_with("/models") {
        return Err(
            "Base URL 请填写到版本路径为止（例如 .../v1），不要包含 /chat/completions 或 /models"
                .into(),
        );
    }

    Ok(trimmed.to_string())
}

/// Validate and normalize a local CLI command name or executable path.
///
/// Blank values fall back to the profile's default command (`claude`, `codex`,
/// or `gemini`). Control characters and NUL bytes are rejected.
pub fn normalize_cli_command(
    raw: &str,
    provider: ProviderProfileId,
) -> std::result::Result<String, String> {
    let trimmed = raw.trim();
    let command = if trimmed.is_empty() {
        provider.defaults().base_url
    } else {
        trimmed
    };

    if command.is_empty() {
        return Err("CLI 命令路径不能为空".into());
    }
    if command.chars().any(|c| c.is_control()) {
        return Err("CLI 命令路径不能包含控制字符".into());
    }

    Ok(command.to_string())
}
