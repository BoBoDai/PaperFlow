//! Settings manager: load, save, and publish the active LLM config.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use paperflow_adapters::{LlmConfig, normalize_base_url, normalize_cli_command};

use crate::credentials::{CredentialStore, backup_corrupt_file, write_private_atomic};

use super::SETTINGS_SCHEMA_VERSION;
use super::migration::{RawSettings, migrate_raw};
use super::normalize::{NormalizeMode, normalize_settings};
use super::types::{
    LlmProbeInput, LlmProviderConfig, LlmProviderView, LlmSettings, LlmSettingsInput,
    LlmSettingsView,
};

struct SettingsState {
    settings: LlmSettings,
    credentials: CredentialStore,
}

pub struct SettingsManager {
    settings_path: PathBuf,
    state: RwLock<SettingsState>,
    active: Arc<RwLock<LlmConfig>>,
}

impl SettingsManager {
    /// Load provider settings and credentials, migrating older formats.
    pub fn load(config_dir: PathBuf) -> Self {
        let settings_path = config_dir.join("settings.json");
        let credentials_path = config_dir.join("credentials.json");

        let mut credentials = CredentialStore::load(credentials_path);

        let (settings, should_persist) = match fs::read_to_string(&settings_path) {
            Ok(raw) => match serde_json::from_str::<RawSettings>(&raw) {
                Ok(raw_settings) => {
                    let (settings, migrated_keys, should_persist) = migrate_raw(raw_settings);
                    for (id, key) in migrated_keys {
                        credentials.set(&id, key);
                    }
                    (settings, should_persist)
                }
                Err(error) => {
                    backup_corrupt_file(&settings_path);
                    tracing::warn!(
                        path = %settings_path.display(),
                        %error,
                        "invalid settings file; backed up and using defaults"
                    );
                    (LlmSettings::default(), false)
                }
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                (LlmSettings::default(), false)
            }
            Err(error) => {
                tracing::warn!(
                    path = %settings_path.display(),
                    %error,
                    "cannot read settings; using defaults"
                );
                (LlmSettings::default(), false)
            }
        };

        let settings = match normalize_settings(settings, NormalizeMode::Load) {
            Ok(settings) => settings,
            Err(error) => {
                tracing::warn!(%error, "cannot normalize settings; using defaults");
                LlmSettings::default()
            }
        };

        if should_persist {
            match credentials.persist() {
                Ok(()) => {
                    if let Err(error) = persist_settings(&settings_path, &settings) {
                        tracing::warn!(%error, "failed to persist migrated settings");
                    }
                }
                Err(error) => {
                    // Keep the plaintext settings file so a later launch can
                    // retry the migration instead of losing the keys.
                    tracing::warn!(
                        %error,
                        "failed to persist migrated credentials; keeping plaintext settings"
                    );
                }
            }
        }

        let active = Arc::new(RwLock::new(settings.active_config(&credentials)));

        Self {
            settings_path,
            state: RwLock::new(SettingsState {
                settings,
                credentials,
            }),
            active,
        }
    }

    pub fn shared(&self) -> Arc<RwLock<LlmConfig>> {
        self.active.clone()
    }

    #[cfg(test)]
    pub fn current(&self) -> LlmSettings {
        self.state
            .read()
            .map(|state| state.settings.clone())
            .unwrap_or_default()
    }

    pub fn current_view(&self) -> LlmSettingsView {
        let state = self.state.read().unwrap_or_else(|e| e.into_inner());
        view(&state.settings, &state.credentials)
    }

    /// Resolve a runtime [`LlmConfig`] for `provider_id` (or the active provider
    /// when `provider_id` is `None`/blank). Keys remain private inside Rust.
    pub fn config_for_provider(&self, provider_id: Option<&str>) -> Option<LlmConfig> {
        let state = self.state.read().unwrap_or_else(|e| e.into_inner());
        let id = provider_id.map(str::trim).filter(|v| !v.is_empty());
        let target = match id {
            Some(explicit) => state
                .settings
                .providers
                .iter()
                .find(|provider| provider.id == explicit)?,
            None => state
                .settings
                .providers
                .iter()
                .find(|provider| provider.id == state.settings.active_id)
                .or_else(|| state.settings.providers.first())?,
        };
        Some(LlmConfig {
            api_key: state.credentials.get(&target.id).unwrap_or_default(),
            base_url: target.base_url.clone(),
            model: target.model.clone(),
            provider: target.provider,
            compat: target.compat.clone(),
        })
    }

    /// Whether academic sources bypass the system proxy.
    pub fn academic_direct(&self) -> bool {
        self.state
            .read()
            .map(|state| state.settings.academic_direct)
            .unwrap_or(false)
    }

    /// Persist the network mode. Callers also update the live HTTP clients.
    pub fn set_academic_direct(&self, direct: bool) -> Result<(), String> {
        let mut state = self.state.write().unwrap_or_else(|e| e.into_inner());
        let mut next_settings = state.settings.clone();
        next_settings.academic_direct = direct;

        persist_settings(&self.settings_path, &next_settings)?;
        state.settings = next_settings;

        Ok(())
    }

    /// Validate, persist credentials and settings, then publish the new state.
    ///
    /// Mutations are staged on clones under a single write lock so a disk
    /// failure never leaves in-memory state torn and concurrent saves cannot
    /// overwrite each other.
    pub fn save(&self, input: &LlmSettingsInput) -> Result<LlmSettingsView, String> {
        let mut state = self.state.write().unwrap_or_else(|e| e.into_inner());

        let next_settings = LlmSettings {
            schema_version: SETTINGS_SCHEMA_VERSION,
            providers: input
                .providers
                .iter()
                .map(|provider| LlmProviderConfig {
                    id: provider.id.clone(),
                    name: provider.name.clone(),
                    base_url: provider.base_url.clone(),
                    model: provider.model.clone(),
                    provider: provider.provider,
                    compat: provider.compat.clone(),
                })
                .collect(),
            active_id: input.active_id.clone(),
            academic_direct: state.settings.academic_direct,
        };

        let next_settings = normalize_settings(next_settings, NormalizeMode::Save)?;
        let provider_ids: HashSet<String> = next_settings
            .providers
            .iter()
            .map(|provider| provider.id.clone())
            .collect();

        let mut next_credentials = state.credentials.clone();
        for provider in &input.providers {
            let id = provider.id.trim();

            if provider.clear_api_key {
                next_credentials.remove(id);
            } else if let Some(key) = provider.api_key.as_deref()
                && !key.trim().is_empty()
            {
                next_credentials.set(id, key.to_string());
            }
        }
        next_credentials.retain(&provider_ids);

        next_credentials.persist()?;

        if let Err(error) = persist_settings(&self.settings_path, &next_settings) {
            // Best-effort rollback so on-disk credentials match on-disk settings.
            if let Err(rollback_error) = state.credentials.persist() {
                tracing::error!(
                    %rollback_error,
                    "failed to roll back credentials after settings write error"
                );
            }
            return Err(error);
        }

        let next_active = next_settings.active_config(&next_credentials);
        state.settings = next_settings;
        state.credentials = next_credentials;

        let mut active = self.active.write().unwrap_or_else(|e| e.into_inner());
        *active = next_active;

        Ok(view(&state.settings, &state.credentials))
    }

    /// Resolve a form/probe input into a runtime config, using the saved key
    /// only when the incoming key is blank and `base_url` matches the persisted
    /// provider's normalized `base_url`.
    ///
    /// Pass `require_model = false` for `/models` discovery so users can fetch
    /// models on a fresh custom provider before selecting a model ID.
    pub fn resolve_probe(
        &self,
        input: &LlmProbeInput,
        require_model: bool,
    ) -> Result<LlmConfig, String> {
        if input.provider.is_cli() {
            let command = normalize_cli_command(&input.base_url, input.provider)?;
            return Ok(LlmConfig {
                api_key: String::new(),
                base_url: command,
                model: input.model.trim().to_string(),
                provider: input.provider,
                compat: input.compat.clone(),
            });
        }

        let base_url = normalize_base_url(&input.base_url)?;
        let model = input.model.trim().to_string();
        if require_model && model.is_empty() {
            return Err("请填写模型名".into());
        }

        let explicit_key = input
            .api_key
            .as_deref()
            .map(str::trim)
            .filter(|key| !key.is_empty())
            .map(str::to_string);

        let api_key = match explicit_key {
            Some(key) => key,
            None => {
                let provider_id = input
                    .provider_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|id| !id.is_empty());

                match provider_id {
                    Some(id) => {
                        let state = self.state.read().unwrap_or_else(|e| e.into_inner());
                        match state.credentials.get(id) {
                            Some(saved_key) => {
                                let saved_url_matches = state
                                    .settings
                                    .providers
                                    .iter()
                                    .find(|provider| provider.id == id)
                                    .and_then(|provider| normalize_base_url(&provider.base_url).ok())
                                    .is_some_and(|saved_url| saved_url == base_url);

                                if !saved_url_matches {
                                    return Err(
                                        "Base URL 已变更，为避免将已保存的 API Key 发送到新地址，请重新填写 API Key 或先保存配置"
                                            .into(),
                                    );
                                }

                                saved_key
                            }
                            None => String::new(),
                        }
                    }
                    None => String::new(),
                }
            }
        };

        Ok(LlmConfig {
            api_key,
            base_url,
            model,
            provider: input.provider,
            compat: input.compat.clone(),
        })
    }
}

fn view(settings: &LlmSettings, credentials: &CredentialStore) -> LlmSettingsView {
    LlmSettingsView {
        schema_version: settings.schema_version,
        active_id: settings.active_id.clone(),
        academic_direct: settings.academic_direct,
        providers: settings
            .providers
            .iter()
            .map(|provider| LlmProviderView {
                id: provider.id.clone(),
                name: provider.name.clone(),
                base_url: provider.base_url.clone(),
                model: provider.model.clone(),
                provider: provider.provider,
                compat: provider.compat.clone(),
                has_api_key: credentials.has(&provider.id),
            })
            .collect(),
    }
}

fn persist_settings(path: &Path, settings: &LlmSettings) -> Result<(), String> {
    let raw =
        serde_json::to_string_pretty(settings).map_err(|e| format!("序列化配置失败: {e}"))?;
    write_private_atomic(path, raw.as_bytes())
}
