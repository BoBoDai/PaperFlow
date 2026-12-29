use super::*;
use paperflow_core::{Error, PersonaId, QaRole, QaScope, QaTurn, Stance, Translation};

fn config(provider: ProviderProfileId) -> LlmConfig {
    let defaults = provider.defaults();
    LlmConfig {
        api_key: "sk-test".into(),
        base_url: defaults.base_url.into(),
        model: defaults.default_model.into(),
        provider,
        compat: LlmCompat::default(),
    }
}

#[test]
fn provider_capabilities_match_profiles() {
    let deepseek = ProviderProfileId::DeepSeek.capabilities();
    assert!(deepseek.json_mode);
    assert_eq!(deepseek.max_tokens_field, MaxTokensField::MaxTokens);

    let openai = ProviderProfileId::OpenAi.capabilities();
    assert_eq!(openai.max_tokens_field, MaxTokensField::MaxCompletionTokens);

    let minimax = ProviderProfileId::MiniMax.capabilities();
    assert!(!minimax.json_mode);
    assert_eq!(minimax.thinking_mode, ThinkingMode::Default);
}

#[test]
fn provider_profile_id_parses_leniently() {
    assert_eq!(
        ProviderProfileId::from_id("deepseek"),
        ProviderProfileId::DeepSeek
    );
    assert_eq!(
        ProviderProfileId::from_id(" OPENAI "),
        ProviderProfileId::OpenAi
    );
    assert_eq!(ProviderProfileId::from_id(""), ProviderProfileId::OpenAi);
    assert_eq!(
        ProviderProfileId::from_id("unknown"),
        ProviderProfileId::Custom
    );
}

#[test]
fn build_body_uses_profile_capabilities() {
    let deepseek = build_chat_body(
        &config(ProviderProfileId::DeepSeek),
        vec![],
        10,
        true,
        false,
        0.2,
    );
    assert_eq!(deepseek["response_format"]["type"], "json_object");
    assert_eq!(deepseek["max_tokens"].as_u64(), Some(10));
    assert!(deepseek.get("max_completion_tokens").is_none());

    let openai = build_chat_body(
        &config(ProviderProfileId::OpenAi),
        vec![],
        10,
        true,
        false,
        0.2,
    );
    assert_eq!(openai["max_completion_tokens"].as_u64(), Some(10));
    assert!(openai.get("max_tokens").is_none());

    let minimax = build_chat_body(
        &config(ProviderProfileId::MiniMax),
        vec![],
        10,
        true,
        false,
        0.2,
    );
    assert!(minimax.get("response_format").is_none());
    assert!(minimax.get("thinking").is_none());
    assert_eq!(minimax["max_completion_tokens"].as_u64(), Some(10));
    assert!(minimax.get("max_tokens").is_none());

    let mut minimax_disabled = config(ProviderProfileId::MiniMax);
    minimax_disabled.compat.thinking_mode = Some(ThinkingMode::Disabled);
    let body = build_chat_body(&minimax_disabled, vec![], 10, true, false, 0.2);
    assert_eq!(body["thinking"]["type"], "disabled");
}

#[test]
fn parses_translation_and_strips_thinking() {
    let translation = parse_translation("<think>plan</think>\n\n扩散模型", "test-model")
        .expect("valid translation");

    assert_eq!(translation.text, "扩散模型");
    assert_eq!(translation.model, "test-model");
    assert_eq!(translation.prompt_version, Translation::PROMPT_VERSION);
    assert!(!translation.truncated);
}

#[test]
fn rejects_translation_with_only_thinking() {
    let error = parse_translation("<think>plan</think>", "test-model")
        .expect_err("empty translation should fail");

    assert!(matches!(error, Error::InvalidLlmOutput(_)));
}

#[test]
fn completion_budget_is_clamped_to_profile_cap() {
    let deepseek = build_chat_body(
        &config(ProviderProfileId::DeepSeek),
        vec![],
        32_768,
        false,
        false,
        0.2,
    );
    assert_eq!(deepseek["max_tokens"].as_u64(), Some(8_192));

    let minimax = build_chat_body(
        &config(ProviderProfileId::MiniMax),
        vec![],
        32_768,
        false,
        false,
        0.2,
    );
    assert_eq!(minimax["max_completion_tokens"].as_u64(), Some(32_768));
}

#[test]
fn compat_overrides_take_precedence() {
    let mut config = config(ProviderProfileId::Custom);
    config.compat = LlmCompat {
        json_mode: Some(false),
        max_tokens_field: Some(MaxTokensField::MaxCompletionTokens),
        thinking_mode: Some(ThinkingMode::Disabled),
        thinking_format: Some(ThinkingFormat::EnableThinking),
        send_temperature: None,
    };

    let body = build_chat_body(&config, vec![], 10, true, false, 0.2);
    assert!(body.get("response_format").is_none());
    assert_eq!(body["max_completion_tokens"].as_u64(), Some(10));
    assert_eq!(body["enable_thinking"].as_bool(), Some(false));
}

#[test]
fn adaptive_thinking_is_sent_when_requested() {
    let mut config = config(ProviderProfileId::MiniMax);
    config.compat = LlmCompat {
        thinking_mode: Some(ThinkingMode::Adaptive),
        ..LlmCompat::default()
    };

    let body = build_chat_body(&config, vec![], 10, true, false, 0.2);
    assert_eq!(body["thinking"]["type"], "adaptive");
}

#[test]
fn normalizes_base_urls() {
    assert_eq!(
        normalize_base_url(" https://api.deepseek.com/ ").unwrap(),
        "https://api.deepseek.com"
    );
    assert_eq!(
        normalize_base_url("http://localhost:11434/v1").unwrap(),
        "http://localhost:11434/v1"
    );
    assert!(normalize_base_url("api.deepseek.com").is_err());
    assert!(normalize_base_url("https://api.openai.com/v1/chat/completions").is_err());
    assert!(normalize_base_url("https://user:pass@example.com/v1").is_err());
}

#[test]
fn parses_and_sorts_model_list() {
    let body = r#"{"data":[{"id":"b-model"},{"id":"A-model"},{"id":"a-model"},{"id":""}]}"#;
    let models = parse_models_response(body).expect("models should parse");

    assert_eq!(models, vec!["A-model".to_string(), "b-model".to_string()]);
}

#[test]
fn maps_unknown_model_errors() {
    let error = map_http_error(
        reqwest::StatusCode::BAD_REQUEST,
        &reqwest::header::HeaderMap::new(),
        r#"{"error":{"message":"unknown model 'foo'","type":"bad_request_error"},"request_id":"req-1"}"#,
    );

    assert_eq!(error.kind, LlmErrorKind::UnknownModel);
    assert_eq!(error.request_id.as_deref(), Some("req-1"));
    assert!(error.message.contains("模型不可用"));
}

#[test]
fn maps_auth_and_rate_limit_errors() {
    let headers = reqwest::header::HeaderMap::new();

    let unauthorized = map_http_error(reqwest::StatusCode::UNAUTHORIZED, &headers, "{}");
    assert_eq!(unauthorized.kind, LlmErrorKind::Unauthorized);

    let limited = map_http_error(reqwest::StatusCode::TOO_MANY_REQUESTS, &headers, "{}");
    assert_eq!(limited.kind, LlmErrorKind::RateLimited);
}

#[test]
fn debug_redacts_api_key() {
    let debug = format!("{:?}", config(ProviderProfileId::DeepSeek));
    assert!(!debug.contains("sk-test"));
    assert!(debug.contains("***"));
}

#[test]
fn parses_plain_text_summary() {
    let content =
        "一句话：这是概括。\n详细分析：\n分析与方法。\n更多分析。\n要点：\n- 要点一\n- 要点二";
    let summary = parse_summary_text(content, "deepseek-chat").expect("summary should parse");

    assert_eq!(summary.short, "这是概括。");
    assert_eq!(summary.detailed, "分析与方法。\n更多分析。");
    assert_eq!(summary.key_points, ["要点一", "要点二"]);
    assert_eq!(summary.model, "deepseek-chat");
    assert_eq!(summary.prompt_version, Summary::PROMPT_VERSION);
}

#[test]
fn parses_summary_without_headings() {
    let summary =
        parse_summary_text("这是第一行。\n这是第二行。", "m").expect("summary should parse");

    assert_eq!(summary.short, "这是第一行。");
    assert_eq!(summary.detailed, "这是第一行。\n这是第二行。");
    assert!(summary.key_points.is_empty());
}

#[test]
fn rejects_empty_summary() {
    assert!(matches!(
        parse_summary_text("   ", "m"),
        Err(Error::InvalidLlmOutput(_))
    ));
}

#[test]
fn parses_valid_keywords() {
    let keywords = parse_keywords(r#"{"keywords":"diffusion models image generation"}"#)
        .expect("keywords should parse");
    assert_eq!(keywords, "diffusion models image generation");
}

#[test]
fn rejects_chinese_keywords() {
    assert!(matches!(
        parse_keywords(r#"{"keywords":"扩散模型"}"#),
        Err(Error::InvalidLlmOutput(_))
    ));
}

#[test]
fn rejects_empty_chat_content() {
    let body = r#"{"choices":[{"message":{"content":""}}]}"#;
    assert!(matches!(
        parse_chat_content(body),
        Err(Error::InvalidLlmOutput(_))
    ));
}

#[test]
fn reports_truncated_empty_content() {
    let body = r#"{"choices":[{"message":{"content":""},"finish_reason":"length"}]}"#;
    let error = parse_chat_content(body).expect_err("empty content must fail");

    assert!(matches!(
        error,
        Error::InvalidLlmOutput(message) if message.contains("截断")
    ));
}

#[test]
fn strips_minimax_thinking_blocks() {
    let content = "<think>reasoning\nhere</think>\n{\"short\":\"x\",\"detailed\":\"y\",\"key_points\":[\"z\"]}";

    assert_eq!(
        strip_think_block(content),
        r#"{"short":"x","detailed":"y","key_points":["z"]}"#
    );
}

fn qa_request() -> QaRequest {
    QaRequest {
        paper: Paper {
            id: "2401.1".into(),
            title: "Test Paper".into(),
            authors: vec!["Alice".into(), "Bob".into()],
            abstract_text: "An abstract.".into(),
            categories: vec!["cs.CL".into()],
            published: chrono::Utc::now(),
            pdf_url: "https://example.com/secret.pdf?token=abc".into(),
            source: paperflow_core::Source::Arxiv,
            venue: None,
        },
        question: "核心贡献是什么？".into(),
        scope: QaScope::CurrentPage,
        context: "[第 3 页]\nThe method ...".into(),
        page: Some(3),
        history: vec![
            QaTurn {
                role: QaRole::User,
                content: "上一轮问题".into(),
            },
            QaTurn {
                role: QaRole::Assistant,
                content: "上一轮回答".into(),
            },
        ],
        language: paperflow_core::OutputLanguage::Zh,
    }
}

#[test]
fn builds_qa_messages_with_metadata_context_and_history() {
    let messages = build_qa_messages(&qa_request());
    let serialized = serde_json::to_string(&messages).expect("messages should serialize");

    assert!(serialized.contains("Test Paper"));
    assert!(serialized.contains("核心贡献"));
    assert!(serialized.contains("[第 3 页]"));
    assert!(serialized.contains("上一轮问题"));
    assert!(serialized.contains("上一轮回答"));
    assert_eq!(messages.len(), 4);
}

#[test]
fn qa_prompt_omits_pdf_url() {
    let serialized = serde_json::to_string(&build_qa_messages(&qa_request()))
        .expect("messages should serialize");

    assert!(!serialized.contains("secret.pdf"));
    assert!(!serialized.contains("token=abc"));
}

#[test]
fn parses_valid_answer() {
    let answer = parse_answer("这是解释", "model").expect("answer should parse");

    assert_eq!(answer.answer, "这是解释");
    assert_eq!(answer.model, "model");
    assert_eq!(answer.prompt_version, Answer::PROMPT_VERSION);
}

#[test]
fn rejects_empty_answer() {
    assert!(matches!(
        parse_answer("   ", "model"),
        Err(Error::InvalidLlmOutput(_))
    ));
}

#[test]
fn finds_sse_events_with_lf_and_crlf() {
    assert_eq!(next_sse_event("data: a\n\n"), Some((7, 2)));
    assert_eq!(next_sse_event("data: a\r\n\r\n"), Some((7, 4)));
    assert_eq!(next_sse_event("data: a"), None);
}

#[test]
fn streams_plain_text_immediately() {
    let mut stream = AnswerStream::default();

    assert_eq!(stream.push("Hello "), "Hello ");
    assert_eq!(stream.push("world"), "world");
    assert_eq!(stream.finish(), "Hello world");
}

#[test]
fn holds_back_partial_think_tags() {
    let mut stream = AnswerStream::default();

    assert_eq!(stream.push("<thi"), "");
    assert_eq!(stream.push("nk>reasoning"), "");
    assert_eq!(stream.push(" more</think>answer"), "answer");
    assert_eq!(stream.finish(), "answer");
}

#[test]
fn rejects_unclosed_think_block() {
    let mut stream = AnswerStream::default();

    assert_eq!(stream.push("<think>reasoning"), "");
    assert_eq!(stream.finish(), "");
}

#[test]
fn handles_single_chunk_think_block_and_trailing_partial_tag() {
    let mut single = AnswerStream::default();
    assert_eq!(single.push("<think>reasoning</think>结论"), "结论");
    assert_eq!(single.finish(), "结论");

    let mut trailing = AnswerStream::default();
    assert_eq!(trailing.push("条件 x <t"), "条件 x ");
    assert_eq!(trailing.flush(), "<t");
    assert_eq!(trailing.finish(), "条件 x <t");

    let mut multi = AnswerStream::default();
    assert_eq!(
        multi.push("<THINK>a</THINK>第一段<think>b</think>第二段"),
        "第一段第二段"
    );
    assert_eq!(multi.finish(), "第一段第二段");
}

#[test]
fn strip_think_block_rejects_unclosed_leading_think() {
    assert_eq!(strip_think_block("<think>truncated reasoning without close"), "");
    assert_eq!(strip_think_block("<think>ok</think>\n正文"), "正文");
}

#[test]
fn utf8_stream_decoder_preserves_multibyte_chinese_split_across_chunks() {
    let expected = "扩散模型与大语言模型 🚀 结论：x < t";
    let bytes = expected.as_bytes();

    // Feed 1 byte at a time to stress every possible multi-byte UTF-8 boundary.
    let mut decoder = Utf8StreamDecoder::default();
    let mut decoded = String::new();
    for byte in bytes {
        decoded.push_str(&decoder.push(&[*byte]));
    }
    decoded.push_str(&decoder.finish());

    assert_eq!(decoded, expected);
    assert!(!decoded.contains('\u{FFFD}'));
}

#[test]
fn local_endpoint_is_configured_without_api_key_while_cloud_requires_key() {
    let local = LlmConfig {
        api_key: String::new(),
        base_url: "http://localhost:11434/v1".into(),
        model: "qwen2.5:14b".into(),
        provider: ProviderProfileId::Custom,
        compat: LlmCompat::default(),
    };
    assert!(local.is_configured());
    assert!(local.allows_anonymous_access());

    let cloud_without_key = LlmConfig {
        api_key: String::new(),
        base_url: "https://api.deepseek.com".into(),
        model: "deepseek-chat".into(),
        provider: ProviderProfileId::DeepSeek,
        compat: LlmCompat::default(),
    };
    assert!(!cloud_without_key.is_configured());
    assert!(!cloud_without_key.allows_anonymous_access());
}

#[test]
fn reasoning_models_and_compat_override_omit_temperature() {
    let mut reasoning = config(ProviderProfileId::OpenAi);
    reasoning.model = "o3-mini".into();
    let body = build_chat_body(&reasoning, vec![], 64, false, false, 0.7);
    assert!(body.get("temperature").is_none());

    let mut disabled = config(ProviderProfileId::DeepSeek);
    disabled.compat.send_temperature = Some(false);
    let body = build_chat_body(&disabled, vec![], 64, false, false, 0.7);
    assert!(body.get("temperature").is_none());
}

#[test]
fn parse_keywords_accepts_fenced_json_and_strips_think() {
    let fenced = "<think>translate</think>\n```JSON\n{\"keywords\": \"diffusion models\"}\n```";
    assert_eq!(parse_keywords(fenced).unwrap(), "diffusion models");
}

#[test]
fn parse_summary_handles_markdown_decorated_section_headings() {
    let content = "\
**一句话：** 提出了一种更高效的注意力机制。

### 详细分析：
方法降低了二次复杂度，在长序列上优势明显。

- **关键要点：**
- 线性复杂度
- 显存占用减半
";

    let summary = parse_summary_text(content, "test-model").expect("summary should parse");
    assert_eq!(summary.short, "提出了一种更高效的注意力机制。");
    assert_eq!(
        summary.detailed,
        "方法降低了二次复杂度，在长序列上优势明显。"
    );
    assert_eq!(summary.key_points, vec!["线性复杂度", "显存占用减半"]);
}

#[test]
fn parses_persona_review_and_strips_fence() {
    let content = r#"```json
{"stance":"oppose","confidence":82,"summary":"评估不足","strengths":["问题重要","方法简洁"],"concerns":["样本太小"],"riskiest_claim":"可泛化","would_change_mind":"更大规模基准"}
```"#;

    let review = parse_persona_review(content, PersonaId::Rigor, "deepseek-chat")
        .expect("review should parse");

    assert_eq!(review.persona, PersonaId::Rigor);
    assert_eq!(review.stance, Stance::Oppose);
    assert_eq!(review.confidence, 82);
    assert_eq!(review.concerns, vec!["样本太小"]);
    assert_eq!(review.model, "deepseek-chat");
}

#[test]
fn rejects_review_confidence_out_of_range() {
    let content = r#"{"stance":"support","confidence":140,"summary":"ok","strengths":[],"concerns":[],"riskiest_claim":"x","would_change_mind":"y"}"#;

    assert!(matches!(
        parse_persona_review(content, PersonaId::Repro, "m"),
        Err(Error::InvalidLlmOutput(_))
    ));
}

#[test]
fn rejects_review_with_missing_fields() {
    let content = r#"{"stance":"support","confidence":50,"summary":"ok"}"#;

    assert!(matches!(
        parse_persona_review(content, PersonaId::Insight, "m"),
        Err(Error::InvalidLlmOutput(_))
    ));
}

#[test]
fn rejects_review_that_is_not_json() {
    assert!(matches!(
        parse_persona_review("我觉得还行", PersonaId::Rigor, "m"),
        Err(Error::InvalidLlmOutput(_))
    ));
}

#[test]
fn cli_args_disable_tools_and_enforce_sandbox_across_providers() {
    let sandbox = std::path::Path::new("/tmp/paperflow-sandbox");

    let claude_default = build_cli_args(
        ProviderProfileId::ClaudeCli,
        "",
        "You are an analyst.",
        sandbox,
    );
    assert!(claude_default.contains(&"-p".to_string()));
    assert!(claude_default.contains(&"--no-session-persistence".to_string()));
    assert!(claude_default.contains(&"--disable-slash-commands".to_string()));
    let tools_pos = claude_default
        .iter()
        .position(|arg| arg == "--tools")
        .expect("claude args must pass --tools");
    assert_eq!(claude_default.get(tools_pos + 1).map(String::as_str), Some(""));
    assert!(!claude_default.contains(&"--model".to_string()));
    assert!(!claude_default.contains(&"--dangerously-skip-permissions".to_string()));

    let claude_model = build_cli_args(
        ProviderProfileId::ClaudeCli,
        "sonnet",
        "sys",
        sandbox,
    );
    assert!(claude_model.windows(2).any(|w| w == ["--model", "sonnet"]));

    let codex = build_cli_args(ProviderProfileId::CodexCli, "gpt-5.4", "", sandbox);
    assert_eq!(codex.first().map(String::as_str), Some("exec"));
    assert!(codex.windows(2).any(|w| w == ["--sandbox", "read-only"]));
    assert!(codex.contains(&"--ephemeral".to_string()));
    assert!(codex.contains(&"--skip-git-repo-check".to_string()));
    assert_eq!(codex.last().map(String::as_str), Some("-"));
    assert!(!codex.contains(&"--dangerously-bypass-approvals-and-sandbox".to_string()));
    assert!(!codex.contains(&"workspace-write".to_string()));

    let agy = build_cli_args(
        ProviderProfileId::GeminiCli,
        "gemini-4-neon-high",
        "",
        sandbox,
    );
    assert!(agy.windows(2).any(|w| w == ["--input-format", "stream-json"]));
    assert!(agy.windows(2).any(|w| w == ["--output-format", "stream-json"]));
    assert!(agy.contains(&"--disable-slash-commands".to_string()));
    assert!(agy.contains(&"--sandbox".to_string()));
    assert!(agy.windows(2).any(|w| w == ["--model", "gemini-4-neon-high"]));
    assert!(!agy.contains(&"--dangerously-skip-permissions".to_string()));
    let settings_pos = agy
        .iter()
        .position(|arg| arg == "--settings")
        .expect("agy args must pass --settings");
    let settings_json = agy.get(settings_pos + 1).map(String::as_str).unwrap_or("");
    assert!(settings_json.contains("command(*)"));
    assert!(settings_json.contains("write_file(*)"));
    assert!(!settings_json.contains("agentMode"));
}

#[test]
fn cli_stream_parser_extracts_claude_deltas_and_errors() {
    let mut parser = CliStreamParser::new(ProviderProfileId::ClaudeCli);
    let mut deltas = Vec::new();
    let mut collect = |chunk: String| deltas.push(chunk);

    parser.feed_line(
        r#"{"type":"system","subtype":"init","model":"claude-sonnet-4-5"}"#,
        &mut collect,
    );
    parser.feed_line(
        r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"你好"}}}"#,
        &mut collect,
    );
    parser.feed_line(
        r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"世界"}}}"#,
        &mut collect,
    );
    // Final result must not duplicate text already streamed as deltas.
    parser.feed_line(
        r#"{"type":"result","subtype":"success","is_error":false,"result":"你好世界"}"#,
        &mut collect,
    );

    assert_eq!(parser.observed_model.as_deref(), Some("claude-sonnet-4-5"));
    assert!(parser.error.is_none());
    let final_text = parser.finish(&mut collect);
    assert_eq!(final_text, "你好世界");
    assert_eq!(deltas, vec!["你好", "世界"]);

    let mut err_parser = CliStreamParser::new(ProviderProfileId::ClaudeCli);
    err_parser.feed_line(
        r#"{"type":"result","is_error":true,"result":"Not logged in"}"#,
        &mut |_| {},
    );
    assert_eq!(err_parser.error.as_deref(), Some("Not logged in"));
}

#[test]
fn cli_stream_parser_extracts_codex_updates_without_duplication() {
    let mut parser = CliStreamParser::new(ProviderProfileId::CodexCli);
    let mut deltas = Vec::new();
    let mut collect = |chunk: String| deltas.push(chunk);

    parser.feed_line(
        r#"{"type":"item.updated","item":{"id":"item_1","type":"agent_message","text":"Hello"}}"#,
        &mut collect,
    );
    parser.feed_line(
        r#"{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"Hello world"}}"#,
        &mut collect,
    );
    // Non-agent items must be ignored.
    parser.feed_line(
        r#"{"type":"item.completed","item":{"id":"item_2","type":"reasoning","text":"secret thoughts"}}"#,
        &mut collect,
    );

    let final_text = parser.finish(&mut collect);
    assert_eq!(final_text, "Hello world");
    assert_eq!(deltas, vec!["Hello", " world"]);

    let mut failed = CliStreamParser::new(ProviderProfileId::CodexCli);
    failed.feed_line(
        r#"{"type":"turn.failed","error":{"message":"auth expired"}}"#,
        &mut |_| {},
    );
    assert_eq!(failed.error.as_deref(), Some("auth expired"));
}

#[test]
fn cli_stream_parser_extracts_agy_deltas_errors_and_model_list() {
    let mut parser = CliStreamParser::new(ProviderProfileId::GeminiCli);
    let mut deltas = Vec::new();
    let mut collect = |chunk: String| deltas.push(chunk);

    parser.feed_line(
        r#"{"event":"init","conversation_id":"c1","init":{"model":"gemini-helium-low","cwd":"/tmp"}}"#,
        &mut collect,
    );
    parser.feed_line(
        r#"{"event":"step_update","step_update":{"step_type":"agent_response","state":"ACTIVE","text_delta":"一句话："}}"#,
        &mut collect,
    );
    parser.feed_line(
        r#"{"event":"step_update","step_update":{"step_type":"agent_response","state":"DONE","text_delta":"测试摘要"}}"#,
        &mut collect,
    );
    parser.feed_line(
        r#"{"event":"result","result":{"status":"SUCCESS","response":"一句话：测试摘要"}}"#,
        &mut collect,
    );

    assert_eq!(parser.observed_model.as_deref(), Some("gemini-helium-low"));
    let final_text = parser.finish(&mut collect);
    assert_eq!(final_text, "一句话：测试摘要");
    assert_eq!(deltas, vec!["一句话：", "测试摘要"]);

    let mut failed = CliStreamParser::new(ProviderProfileId::GeminiCli);
    failed.feed_line(
        r#"{"event":"result","result":{"status":"ERROR","error":"authentication required"}}"#,
        &mut |_| {},
    );
    assert_eq!(failed.error.as_deref(), Some("authentication required"));

    let models = parse_agy_models_output(
        "\r⠋ Fetching...\rgemini-4-neon-high            Gemini Neon (High)\ngemini-helium-low             Gemini Helium (Low)\n",
    );
    assert_eq!(models, vec!["gemini-4-neon-high", "gemini-helium-low"]);
}

#[test]
fn cli_config_cache_model_key_and_prompt_formatting() {
    let config = LlmConfig {
        api_key: String::new(),
        base_url: "claude".into(),
        model: String::new(),
        provider: ProviderProfileId::ClaudeCli,
        compat: LlmCompat::default(),
    };
    assert!(config.is_cli());
    assert!(config.is_configured());
    assert_eq!(config.cache_model_key(), "claude_cli:default");

    let messages = vec![
        serde_json::json!({ "role": "system", "content": "Be brief." }),
        serde_json::json!({ "role": "user", "content": "Summarize." }),
    ];
    let (claude_sys, claude_stdin) =
        format_messages_for_cli(ProviderProfileId::ClaudeCli, &messages);
    assert!(claude_sys.contains("Be brief."));
    assert!(claude_sys.contains("Do not call any tools"));
    assert_eq!(claude_stdin, "Summarize.");

    let (codex_sys, codex_stdin) = format_messages_for_cli(ProviderProfileId::CodexCli, &messages);
    assert!(codex_sys.is_empty());
    assert!(codex_stdin.contains("<system_instructions>"));
    assert!(codex_stdin.contains("Be brief."));
    assert!(codex_stdin.contains("Summarize."));
}

#[test]
fn english_summary_prompt_and_parser_isolate_prompt_version() {
    let paper = qa_request().paper;

    let en_msgs = summary_messages(&paper, paperflow_core::OutputLanguage::En);
    let en_system = en_msgs[0]["content"].as_str().unwrap();
    assert!(en_system.contains("academic English"));
    assert!(en_system.contains("Summary:"));
    assert!(!en_system.contains("Simplified Chinese"));

    let en_output = "Summary: A fast diffusion sampler.\n\nAnalysis:\nThis paper introduces a cleaner schedule.\n\nKey Points:\n- 2x faster sampling\n- Matches FID baselines";
    let parsed = parse_summary_text_for(en_output, "gpt-4o-mini", paperflow_core::OutputLanguage::En)
        .expect("English summary should parse");
    assert_eq!(parsed.short, "A fast diffusion sampler.");
    assert_eq!(parsed.detailed, "This paper introduces a cleaner schedule.");
    assert_eq!(
        parsed.key_points,
        vec!["2x faster sampling", "Matches FID baselines"]
    );
    assert_eq!(parsed.prompt_version, "v1-en");

    let en_review_msgs = persona_review_messages(
        &paper,
        PersonaId::Rigor,
        None,
        paperflow_core::OutputLanguage::En,
    );
    assert!(
        en_review_msgs[0]["content"]
            .as_str()
            .unwrap()
            .contains("in English")
    );
    assert!(
        !en_review_msgs[0]["content"]
            .as_str()
            .unwrap()
            .contains("Simplified Chinese")
    );
}

#[test]
fn parses_translated_blocks_across_formats_and_rejects_invalid_output() {
    let wrapped = r#"<think>checking terms</think>
```json
{"blocks": [{"id": 2, "text": "第二段"}, {"id": 1, "text": "第一段"}, {"id": 99, "text": "ignored"}]}
```"#;
    let parsed = parse_translated_blocks(wrapped, &[1, 2]).expect("wrapped JSON should parse");
    assert_eq!(parsed.len(), 2);
    assert_eq!(parsed[0].id, 1);
    assert_eq!(parsed[0].text, "第一段");
    assert_eq!(parsed[1].id, 2);
    assert_eq!(parsed[1].text, "第二段");

    let bare = r#"[{"id": 1, "text": "Title translated"}]"#;
    let parsed_bare = parse_translated_blocks(bare, &[1]).expect("bare array should parse");
    assert_eq!(parsed_bare[0].text, "Title translated");

    let marked = "<think>drafting</think>\n[[1]]\n第一章 引言\n[[2]]\n这是第二段的译文。\n";
    let parsed_marked = parse_translated_blocks(marked, &[1, 2]).expect("marked output should parse");
    assert_eq!(parsed_marked.len(), 2);
    assert_eq!(parsed_marked[0].text, "第一章 引言");
    assert_eq!(parsed_marked[1].text, "这是第二段的译文。");

    assert!(matches!(
        parse_translated_blocks("not json", &[1]),
        Err(Error::InvalidLlmOutput(_))
    ));
    assert!(matches!(
        parse_translated_blocks(r#"{"blocks": [{"id": 9, "text": "mismatch"}]}"#, &[1]),
        Err(Error::InvalidLlmOutput(_))
    ));
}
