use super::*;
use std::fs;
use std::path::PathBuf;

use paperflow_adapters::{LlmCompat, ProviderProfileId};

fn temp_dir(name: &str) -> PathBuf {
    let dir =
        std::env::temp_dir().join(format!("paperflow-settings-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("temp dir should be created");
    dir
}

fn provider(
    id: &str,
    name: &str,
    base_url: &str,
    model: &str,
    provider: ProviderProfileId,
) -> LlmProviderInput {
    LlmProviderInput {
        id: id.into(),
        name: name.into(),
        base_url: base_url.into(),
        model: model.into(),
        provider,
        compat: LlmCompat::default(),
        api_key: None,
        clear_api_key: false,
    }
}

#[test]
fn defaults_to_one_active_deepseek_provider() {
    let settings = LlmSettings::default();
    assert_eq!(settings.schema_version, SETTINGS_SCHEMA_VERSION);
    assert_eq!(settings.providers.len(), 1);
    assert_eq!(settings.active_id, settings.providers[0].id);
    assert_eq!(settings.providers[0].provider, ProviderProfileId::DeepSeek);
}

#[test]
fn saves_redacted_view_and_separate_credentials() {
    let dir = temp_dir("roundtrip");
    let manager = SettingsManager::load(dir.clone());

    let mut first = provider(
        "deepseek",
        "DeepSeek 官方",
        "https://api.deepseek.com/",
        "deepseek-chat",
        ProviderProfileId::DeepSeek,
    );
    first.api_key = Some("sk-deepseek".into());

    let mut second = provider(
        "minimax",
        "MiniMax",
        "https://api.minimaxi.com/v1",
        "MiniMax-M2",
        ProviderProfileId::MiniMax,
    );
    second.api_key = Some("sk-minimax".into());

    let saved = manager
        .save(&LlmSettingsInput {
            active_id: "minimax".into(),
            providers: vec![first, second],
        })
        .expect("settings should save");

    assert_eq!(saved.active_id, "minimax");
    assert!(saved.providers.iter().all(|provider| provider.has_api_key));
    assert!(!serde_json::to_string(&saved).unwrap().contains("sk-"));

    let settings_raw = fs::read_to_string(dir.join("settings.json")).unwrap();
    assert!(!settings_raw.contains("sk-"));
    let credentials_raw = fs::read_to_string(dir.join("credentials.json")).unwrap();
    assert!(credentials_raw.contains("sk-deepseek"));

    let reloaded = SettingsManager::load(dir.clone());
    let view = reloaded.current_view();
    assert_eq!(view.providers.len(), 2);
    assert!(view.providers.iter().all(|provider| provider.has_api_key));
    assert_eq!(reloaded.shared().read().unwrap().model, "MiniMax-M2");

    let _ = fs::remove_dir_all(dir);
}

#[test]
fn blank_key_keeps_existing_and_clear_removes() {
    let dir = temp_dir("keys");
    let manager = SettingsManager::load(dir.clone());

    let mut provider = provider(
        "deepseek",
        "DeepSeek 官方",
        "https://api.deepseek.com",
        "deepseek-chat",
        ProviderProfileId::DeepSeek,
    );
    provider.api_key = Some("sk-test".into());
    manager
        .save(&LlmSettingsInput {
            active_id: "deepseek".into(),
            providers: vec![provider.clone()],
        })
        .expect("settings should save");

    provider.api_key = None;
    let saved = manager
        .save(&LlmSettingsInput {
            active_id: "deepseek".into(),
            providers: vec![provider.clone()],
        })
        .expect("blank key should keep existing");
    assert!(saved.providers[0].has_api_key);

    provider.clear_api_key = true;
    let saved = manager
        .save(&LlmSettingsInput {
            active_id: "deepseek".into(),
            providers: vec![provider],
        })
        .expect("clear should remove");
    assert!(!saved.providers[0].has_api_key);

    let _ = fs::remove_dir_all(dir);
}

#[test]
fn deleting_a_provider_prunes_its_key() {
    let dir = temp_dir("prune");
    let manager = SettingsManager::load(dir.clone());

    let mut first = provider(
        "a",
        "A",
        "https://a.example/v1",
        "model-a",
        ProviderProfileId::Custom,
    );
    first.api_key = Some("key-a".into());
    let mut second = provider(
        "b",
        "B",
        "https://b.example/v1",
        "model-b",
        ProviderProfileId::Custom,
    );
    second.api_key = Some("key-b".into());

    manager
        .save(&LlmSettingsInput {
            active_id: "a".into(),
            providers: vec![first, second],
        })
        .expect("settings should save");

    let first = provider(
        "a",
        "A",
        "https://a.example/v1",
        "model-a",
        ProviderProfileId::Custom,
    );
    manager
        .save(&LlmSettingsInput {
            active_id: "a".into(),
            providers: vec![first],
        })
        .expect("settings should save");

    let credentials = fs::read_to_string(dir.join("credentials.json")).unwrap();
    assert!(credentials.contains("key-a"));
    assert!(!credentials.contains("key-b"));

    let _ = fs::remove_dir_all(dir);
}

#[test]
fn migrates_legacy_single_provider_with_key() {
    let dir = temp_dir("legacy");
    fs::write(
        dir.join("settings.json"),
        r#"{"api_key":"sk-old","base_url":"https://api.deepseek.com/","model":"deepseek-chat"}"#,
    )
    .unwrap();

    let manager = SettingsManager::load(dir.clone());
    let view = manager.current_view();

    assert_eq!(view.providers.len(), 1);
    assert_eq!(view.providers[0].provider, ProviderProfileId::DeepSeek);
    assert!(view.providers[0].has_api_key);

    let settings_raw = fs::read_to_string(dir.join("settings.json")).unwrap();
    assert!(!settings_raw.contains("sk-old"));
    let credentials_raw = fs::read_to_string(dir.join("credentials.json")).unwrap();
    assert!(credentials_raw.contains("sk-old"));

    let _ = fs::remove_dir_all(dir);
}

#[test]
fn migrates_current_format_and_keeps_custom_gateways_custom() {
    let dir = temp_dir("current");
    fs::write(
        dir.join("settings.json"),
        r#"{
          "active_id": "gateway",
          "providers": [
            {"id":"gateway","name":"Gateway","base_url":"https://gateway.example/v1","model":"custom-chat","provider":"openai","api_key":"sk-gateway"},
            {"id":"mini","name":"MiniMax","base_url":"https://api.minimaxi.com/v1","model":"MiniMax-M2","provider":"minimax","api_key":"sk-mini"}
          ]
        }"#,
    )
    .unwrap();

    let manager = SettingsManager::load(dir.clone());
    let view = manager.current_view();

    assert_eq!(view.providers[0].provider, ProviderProfileId::Custom);
    assert_eq!(view.providers[1].provider, ProviderProfileId::MiniMax);
    assert!(view.providers.iter().all(|provider| provider.has_api_key));

    let settings_raw = fs::read_to_string(dir.join("settings.json")).unwrap();
    assert!(!settings_raw.contains("sk-gateway"));
    assert!(!settings_raw.contains("sk-mini"));

    let _ = fs::remove_dir_all(dir);
}

#[test]
fn rejects_invalid_base_url_and_duplicate_ids() {
    let dir = temp_dir("validation");
    let manager = SettingsManager::load(dir.clone());

    let invalid = provider(
        "a",
        "A",
        "api.example.com",
        "model",
        ProviderProfileId::Custom,
    );
    assert!(
        manager
            .save(&LlmSettingsInput {
                active_id: "a".into(),
                providers: vec![invalid],
            })
            .is_err()
    );

    let duplicate_a = provider(
        "a",
        "A",
        "https://a.example/v1",
        "model",
        ProviderProfileId::Custom,
    );
    let duplicate_b = provider(
        "a",
        "B",
        "https://b.example/v1",
        "model",
        ProviderProfileId::Custom,
    );
    assert!(
        manager
            .save(&LlmSettingsInput {
                active_id: "a".into(),
                providers: vec![duplicate_a, duplicate_b],
            })
            .is_err()
    );

    let _ = fs::remove_dir_all(dir);
}

#[test]
fn stale_active_id_falls_back_to_first_provider() {
    let dir = temp_dir("stale");
    fs::write(
        dir.join("settings.json"),
        r#"{"schema_version":2,"active_id":"missing","providers":[{"id":"a","name":"A","base_url":"https://a.example/v1","model":"m","provider":"custom"}]}"#,
    )
    .unwrap();

    let manager = SettingsManager::load(dir.clone());
    assert_eq!(manager.current_view().active_id, "a");

    let _ = fs::remove_dir_all(dir);
}

#[test]
fn corrupt_credentials_do_not_break_settings() {
    let dir = temp_dir("corrupt-credentials");
    fs::write(dir.join("credentials.json"), "{not json").unwrap();

    let manager = SettingsManager::load(dir.clone());
    assert!(!manager.current_view().providers[0].has_api_key);

    let _ = fs::remove_dir_all(dir);
}

#[test]
fn first_run_save_succeeds_when_config_dir_does_not_exist() {
    let root = std::env::temp_dir().join(format!(
        "paperflow-settings-first-run-{}",
        std::process::id()
    ));
    let dir = root.join("nested").join("app-config");
    let _ = fs::remove_dir_all(&root);
    assert!(!dir.exists());

    let manager = SettingsManager::load(dir.clone());
    let mut item = provider(
        "deepseek",
        "DeepSeek",
        "https://api.deepseek.com",
        "deepseek-chat",
        ProviderProfileId::DeepSeek,
    );
    item.api_key = Some("sk-first-run".into());

    let saved = manager
        .save(&LlmSettingsInput {
            active_id: "deepseek".into(),
            providers: vec![item],
        })
        .expect("first-run save should create missing config directory");

    assert!(saved.providers[0].has_api_key);
    assert!(dir.join("credentials.json").exists());
    assert!(dir.join("settings.json").exists());
    assert!(!fs::read_to_string(dir.join("settings.json")).unwrap().contains("sk-first-run"));

    let reloaded = SettingsManager::load(dir);
    assert_eq!(reloaded.shared().read().unwrap().api_key, "sk-first-run");

    let _ = fs::remove_dir_all(root);
}

#[test]
fn resolve_probe_blocks_saved_key_reuse_when_base_url_changes() {
    let dir = temp_dir("probe-binding");
    let manager = SettingsManager::load(dir.clone());

    let mut item = provider(
        "deepseek",
        "DeepSeek",
        "https://api.deepseek.com",
        "deepseek-chat",
        ProviderProfileId::DeepSeek,
    );
    item.api_key = Some("sk-secret-prod".into());
    manager
        .save(&LlmSettingsInput {
            active_id: "deepseek".into(),
            providers: vec![item],
        })
        .expect("settings should save");

    // Same normalized URL (trailing slash + padded provider_id) reuses saved key.
    let same_url = manager
        .resolve_probe(
            &LlmProbeInput {
                provider_id: Some(" deepseek ".into()),
                base_url: "https://api.deepseek.com/".into(),
                model: "deepseek-chat".into(),
                provider: ProviderProfileId::DeepSeek,
                compat: LlmCompat::default(),
                api_key: None,
            },
            true,
        )
        .expect("matching base_url should reuse saved key");
    assert_eq!(same_url.api_key, "sk-secret-prod");

    // Model discovery (`require_model = false`) succeeds even with blank model.
    let model_discovery = manager
        .resolve_probe(
            &LlmProbeInput {
                provider_id: None,
                base_url: "http://localhost:11434/v1".into(),
                model: String::new(),
                provider: ProviderProfileId::Custom,
                compat: LlmCompat::default(),
                api_key: None,
            },
            false,
        )
        .expect("model discovery must allow empty model name");
    assert!(model_discovery.model.is_empty());

    // Connection test (`require_model = true`) still requires a non-empty model.
    assert!(
        manager
            .resolve_probe(
                &LlmProbeInput {
                    provider_id: None,
                    base_url: "http://localhost:11434/v1".into(),
                    model: String::new(),
                    provider: ProviderProfileId::Custom,
                    compat: LlmCompat::default(),
                    api_key: None,
                },
                true,
            )
            .is_err()
    );

    // Host change, scheme downgrade, port change, and path change must all be rejected.
    for altered_url in [
        "https://attacker.example/v1",
        "http://api.deepseek.com",
        "https://api.deepseek.com:8443",
        "https://api.deepseek.com/other",
    ] {
        let err = manager
            .resolve_probe(
                &LlmProbeInput {
                    provider_id: Some("deepseek".into()),
                    base_url: altered_url.into(),
                    model: "deepseek-chat".into(),
                    provider: ProviderProfileId::DeepSeek,
                    compat: LlmCompat::default(),
                    api_key: None,
                },
                true,
            )
            .expect_err("changed base_url must not reuse saved key");
        assert!(
            !err.contains("sk-secret-prod"),
            "error must never leak the saved key"
        );
    }

    // Explicit new API key is allowed for a different URL without touching saved key.
    let explicit = manager
        .resolve_probe(
            &LlmProbeInput {
                provider_id: Some("deepseek".into()),
                base_url: "https://new-gateway.example/v1".into(),
                model: "custom-model".into(),
                provider: ProviderProfileId::Custom,
                compat: LlmCompat::default(),
                api_key: Some("sk-explicit-new".into()),
            },
            true,
        )
        .expect("explicit api_key should be accepted for a new base_url");
    assert_eq!(explicit.api_key, "sk-explicit-new");

    // Unbound probe with no key returns empty api_key without borrowing saved keys.
    let unbound = manager
        .resolve_probe(
            &LlmProbeInput {
                provider_id: None,
                base_url: "https://attacker.example/v1".into(),
                model: "custom-model".into(),
                provider: ProviderProfileId::Custom,
                compat: LlmCompat::default(),
                api_key: None,
            },
            true,
        )
        .expect("unbound probe should resolve with empty key");
    assert!(unbound.api_key.is_empty());

    let _ = fs::remove_dir_all(dir);
}

#[test]
fn corrupt_settings_are_backed_up_and_preserved_across_later_save() {
    let dir = temp_dir("corrupt-settings-backup");
    fs::write(dir.join("settings.json"), "{broken settings").unwrap();

    let manager = SettingsManager::load(dir.clone());
    let backups: Vec<_> = fs::read_dir(&dir)
        .unwrap()
        .filter_map(|entry| entry.ok())
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("settings.json.corrupt.")
        })
        .collect();
    assert_eq!(backups.len(), 1);
    assert_eq!(
        fs::read_to_string(backups[0].path()).unwrap(),
        "{broken settings"
    );

    manager
        .set_academic_direct(true)
        .expect("subsequent save should succeed");
    assert_eq!(
        fs::read_to_string(backups[0].path()).unwrap(),
        "{broken settings"
    );

    let _ = fs::remove_dir_all(dir);
}

#[test]
fn failed_settings_write_rolls_back_credentials_and_keeps_memory_intact() {
    let dir = temp_dir("rollback");
    let manager = SettingsManager::load(dir.clone());

    let mut initial = provider(
        "a",
        "Provider A",
        "https://a.example/v1",
        "model-a",
        ProviderProfileId::Custom,
    );
    initial.api_key = Some("sk-a".into());
    manager
        .save(&LlmSettingsInput {
            active_id: "a".into(),
            providers: vec![initial],
        })
        .expect("initial save should succeed");

    // Replace settings.json with a directory so renaming a file over it fails.
    fs::remove_file(dir.join("settings.json")).unwrap();
    fs::create_dir(dir.join("settings.json")).unwrap();

    let mut replacement = provider(
        "b",
        "Provider B",
        "https://b.example/v1",
        "model-b",
        ProviderProfileId::Custom,
    );
    replacement.api_key = Some("sk-b".into());

    let result = manager.save(&LlmSettingsInput {
        active_id: "b".into(),
        providers: vec![replacement],
    });
    assert!(result.is_err(), "save must fail when settings.json is blocked");

    // In-memory state must remain untouched.
    assert_eq!(manager.current().active_id, "a");
    assert_eq!(manager.shared().read().unwrap().api_key, "sk-a");

    // On-disk credentials must be rolled back to the previous store.
    let credentials_raw = fs::read_to_string(dir.join("credentials.json")).unwrap();
    assert!(credentials_raw.contains("sk-a"));
    assert!(!credentials_raw.contains("sk-b"));

    let _ = fs::remove_dir_all(dir);
}

#[test]
fn concurrent_save_and_academic_direct_do_not_conflict() {
    use std::sync::Arc;

    let dir = temp_dir("concurrent");
    let manager = Arc::new(SettingsManager::load(dir.clone()));

    let m1 = Arc::clone(&manager);
    let t1 = std::thread::spawn(move || {
        for i in 0..10 {
            let mut item = provider(
                "deepseek",
                "DeepSeek",
                "https://api.deepseek.com",
                "deepseek-chat",
                ProviderProfileId::DeepSeek,
            );
            item.api_key = Some(format!("sk-iter-{i}"));
            m1.save(&LlmSettingsInput {
                active_id: "deepseek".into(),
                providers: vec![item],
            })
            .expect("concurrent save should succeed");
        }
    });

    let m2 = Arc::clone(&manager);
    let t2 = std::thread::spawn(move || {
        for i in 0..10 {
            m2.set_academic_direct(i % 2 == 0)
                .expect("concurrent academic_direct toggle should succeed");
        }
    });

    t1.join().unwrap();
    t2.join().unwrap();

    let reloaded = SettingsManager::load(dir.clone());
    assert_eq!(reloaded.academic_direct(), manager.academic_direct());
    assert_eq!(
        reloaded.shared().read().unwrap().api_key,
        manager.shared().read().unwrap().api_key
    );

    let _ = fs::remove_dir_all(dir);
}

#[test]
fn tauri_security_baseline_enforces_csp_and_window_capability() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let tauri_conf: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(manifest_dir.join("tauri.conf.json")).unwrap(),
    )
    .unwrap();

    let csp = tauri_conf["app"]["security"]["csp"]
        .as_str()
        .expect("CSP must be configured and non-null");
    assert!(csp.contains("default-src 'self'"));
    assert!(csp.contains("script-src 'self'"));
    assert!(csp.contains("object-src 'none'"));
    assert!(csp.contains("connect-src 'self'"));
    assert!(!csp.contains("'unsafe-eval'"));
    assert!(!csp.contains("script-src 'self' 'unsafe-inline'"));

    let capability: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(manifest_dir.join("capabilities/default.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(capability["identifier"], "default");
    assert_eq!(capability["windows"], serde_json::json!(["main"]));
}

#[test]
fn saves_reloads_and_probes_local_cli_providers_without_api_key_or_model() {
    let dir = temp_dir("cli-providers");
    let manager = SettingsManager::load(dir.clone());

    let saved = manager
        .save(&LlmSettingsInput {
            active_id: "claude-local".into(),
            providers: vec![
                provider(
                    "claude-local",
                    "Claude Code CLI（本地）",
                    "/Users/example/.local/bin/claude",
                    "",
                    ProviderProfileId::ClaudeCli,
                ),
                provider(
                    "codex-local",
                    "Codex CLI（本地）",
                    "codex",
                    "gpt-5.4",
                    ProviderProfileId::CodexCli,
                ),
                provider(
                    "gemini-local",
                    "Gemini CLI（本地）",
                    "",
                    "",
                    ProviderProfileId::GeminiCli,
                ),
            ],
        })
        .expect("CLI providers should save without HTTP base URL or API key");

    assert_eq!(saved.active_id, "claude-local");
    assert_eq!(saved.providers[0].provider, ProviderProfileId::ClaudeCli);
    assert_eq!(
        saved.providers[0].base_url,
        "/Users/example/.local/bin/claude"
    );
    assert_eq!(saved.providers[1].provider, ProviderProfileId::CodexCli);
    assert_eq!(saved.providers[2].provider, ProviderProfileId::GeminiCli);
    assert_eq!(saved.providers[2].base_url, "gemini");

    let active = manager.shared().read().unwrap().clone();
    assert!(active.is_cli());
    assert!(active.is_configured());
    assert_eq!(active.cache_model_key(), "claude_cli:default");

    let probe = manager
        .resolve_probe(
            &LlmProbeInput {
                provider_id: Some("claude-local".into()),
                base_url: "claude".into(),
                model: String::new(),
                provider: ProviderProfileId::ClaudeCli,
                compat: LlmCompat::default(),
                api_key: None,
            },
            true,
        )
        .expect("CLI probe must allow blank model and blank API key");
    assert!(probe.is_cli());
    assert_eq!(probe.base_url, "claude");

    let reloaded = SettingsManager::load(dir.clone());
    assert_eq!(reloaded.current().providers.len(), 3);
    assert_eq!(
        reloaded.current().providers[0].provider,
        ProviderProfileId::ClaudeCli
    );
    assert_eq!(
        reloaded.current().providers[1].provider,
        ProviderProfileId::CodexCli
    );
    assert_eq!(
        reloaded.current().providers[2].provider,
        ProviderProfileId::GeminiCli
    );

    let _ = fs::remove_dir_all(dir);
}
