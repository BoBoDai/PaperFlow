# PaperFlow 架构

本文回答“系统现在怎么跑”。为什么这样选、否决了哪些方案，见 `docs/decisions.md`；
日常命令、纪律和任务路由见 `CLAUDE.md`。

## 1. 分层与依赖

```
ui/ (React + Vite)                         渲染层，只通过 IPC 交互
      │ Tauri IPC（无本地 HTTP、无 CORS）
src-tauri/ (Tauri 壳)                      装配适配器、注册 command、开窗口
      │
crates/usecases/                           编排层，传输无关
      │
crates/core/  ←  crates/adapters/
纯逻辑，零 IO       外部世界（arXiv / OpenAlex / LLM / PDF）
```

依赖方向只能向下。`core` 不包含任何 HTTP 客户端、数据库或 GUI/IPC 类型；
`usecases` 不包含 `tauri::` / `axum::`；`src-tauri` 只做参数转接和错误转 `String`。

## 2. 启动与装配

`src-tauri/src/lib.rs::run()`：

1. 初始化 `tracing_subscriber`（同时写入 stderr 与 `{app_log_dir}/paperflow.log`，5 MiB 启动轮转、Unix `0600` 权限，确保桌面端双击启动保留告警与错误日志）。
2. `SettingsManager::load(config_dir)` 读取 `settings.json` 和 `credentials.json`（损坏文件先私有备份为 `*.corrupt.*` 再回退默认），完成旧格式迁移，得到共享的 `Arc<RwLock<LlmConfig>>`。
3. 初始化 `ArxivHttpClient` / `OpenAlexHttpClient` 并同步持久化 `academic_direct` 开关；`PdfFetcher::new(app_cache_dir/pdfs)` 创建下载器。
4. `OpenAiCompatibleClient::new(settings.shared())` 注入同一个 `RwLock`。
5. `App::new(arxiv, llm, openalex)` 包装为 `Arc`，连同 `settings`、`pdf`、`tasks: Arc<TaskRegistry>` 放进 `AppState`。
6. `generate_handler!` 注册全部 command（含 `cancel_request`）；WebView 启用严格 CSP 并在 `src-tauri/capabilities/default.json` 声明最小权限。

`AppState` 是唯一的跨 IPC 上下文：

```rust
pub struct AppState {
    pub app: Arc<App<ArxivHttpClient, OpenAiCompatibleClient, OpenAlexHttpClient>>,
    pub settings: SettingsManager,
    pub pdf: Arc<PdfFetcher>,
    pub tasks: Arc<TaskRegistry>,
}
```

## 3. 搜索链路

`ui` → `ipc.searchPapers()` → `commands::search_papers` → `App::search_papers`（`crates/usecases/src/search.rs`）。

1. 查询 trim；空查询直接返回空 `SearchResponse`。
2. `effective_query`：
   - 不含 CJK → 原样使用。
   - 含 CJK 且 LLM 已配置 → `llm.to_english_keywords`；失败直接报错。
   - 含 CJK 且 LLM 未配置 → 记录 warning，按中文原文检索。
3. `arxiv.search`：
   - 成功且非空 → 去重后返回。
   - 成功但为空 → 调 `openalex.search`；OpenAlex 失败时记录 warning，返回空列表（arXiv 没有报错，不算双源失败）。
   - arXiv 报错 → 调 `openalex.search`；OpenAlex 也报错 → `Error::Sources`。
4. 结果按 `Paper::dedup_key` 去重；`SearchResponse.query` 返回实际发送给数据源的查询。

在线测试通过 `#[ignore]` 隔离，不进入默认 `cargo test`。

## 4. 兴趣信息流

`ui` → `commands::browse_feed` → `App::browse_feed`（`crates/usecases/src/feed.rs`）。

1. `normalize_interests`：trim、去空、忽略大小写去重、最多 `MAX_FEED_INTERESTS = 8` 个。
2. 所有中文兴趣经 `effective_query` 并发翻译（`try_join_all`）并二次去重；失败报错。
3. `limit` clamp 到 `1..=FEED_MAX_LIMIT`；`offset = (offset / limit) * limit`，按页对齐。
4. `FeedPage.source` 记录本页实际数据源，前端翻页回传 `source` 固定源：
   - 首页（`source == None`）优先 arXiv；首页为空或报错回退 OpenAlex，两者均失败返回 `Error::Sources`。
   - 后续页固定沿用首页数据源（OpenAlex 回退流可正常翻第 2+ 页，arXiv 流不中途切源）。
5. `feed_page`：`has_more = raw.len() >= limit`，在去重**之前**计算；随后 `dedupe`。

兴趣本身是前端偏好，存在 `localStorage` 的 `paperflow.interests.v1`，不写入后端配置。

## 5. 摘要与分析

- `App::summarize` 直接委托 `LlmProvider::summarize`。
- `App::summarize_stream` 委托 `summarize_stream`，增量通过回调推送；command 层把回调转成 `tauri::ipc::Channel<String>`。
- 摘要 prompt 要求简体中文、固定纯文本段：
  - `一句话：`
  - `详细分析：`
  - `要点：`（每条以 `- ` 开头）
- `parse_summary_text` 按固定段解析；模型省略标题时用首行 / 全文兜底并记录 warning；最终 `short` 为空才返回 `Error::InvalidLlmOutput`；`key_points` 允许为空。
- `Summary::PROMPT_VERSION` 是摘要缓存键的一部分；改 prompt 必须 bump。

## 6. PDF 阅读与问答

### 下载

`ui` → `ipc.downloadPdf()` → `commands::download_pdf` → `PdfFetcher::fetch`：

- 仅 HTTPS；拒绝 userinfo、单标签主机、localhost / `.local` / `.internal` / `.home.arpa`（含末尾点与 IPv6 过渡/保留段）。
- 自定义 `PublicOnlyResolver` 在建连时校验并绑定公网 IP（抗 DNS Rebinding）；关闭自动重定向，手动逐跳校验最多 5 跳。
- 流式读取，上限 32 MiB；读满前 1028 字节即快速校验 `%PDF-`。
- 缓存到 `{app_cache_dir}/pdfs/{fnv1a64(url_without_fragment)}.pdf`，唯一 `.part` 临时文件 + rename，缓存目录按 500 MiB LRU 自动清理旧文件。
- command 返回 `tauri::ipc::Response::new(bytes)`，前端收到 `ArrayBuffer`；`downloadPdf` 做 in-flight 去重并按调用方返回独立 `slice(0)` 避免 PDF.js Worker detach。

### 渲染

- `ui/src/lib/pdfjs.ts` 使用 legacy build + 自定义 `pdf.worker.ts`（与 `main.tsx` 均注入 `Promise.withResolvers` polyfill 兼容 macOS 13.3–14.3 WKWebView）；`cmaps`、`standard_fonts` 由 Vite 静态复制。
- `ReaderView` 持有 `PDFDocumentProxy`，`PdfPane` 负责 canvas 与文本层，选区通过 `window.getSelection()` 获取。
- 选中翻译走 `translate_text_stream`（8k 字符预算、流式输出、会话内缓存），由 `AiPanel` 渲染为独立卡片。
- PDF.js 的 `textLayer` 结构规则保留在 `styles.css`，其余样式用 Tailwind。

### 问答

`App::ask_paper(_stream)`（`crates/usecases/src/qa.rs`）先 `prepare_qa`：

- 问题 trim；空或超过 `QA_QUESTION_BUDGET = 2000` 字符 → `InvalidInput`。
- 上下文 trim；空 → 提示可能是扫描版或文本尚未提取。
- 预算：选区 `8000`；当前页 / 全文 `40000`。
- 全文超预算时取前 3/4 + 省略标记 + 后 1/4；返回 `context_truncated` 与 `context_chars`。
- 历史：单条 user ≤ 2000、assistant ≤ 4000；最多 6 轮；总计 ≤ 12000 字符。
- prompt 不包含 `pdf_url`。
- 流式：`ask_paper_stream` → `LlmProvider::ask_paper_stream` → SSE → `Channel<String>`；最终 `QaResponse` 作为 command 返回值。
- 答案为非空纯文本；空回答 → `Error::InvalidLlmOutput`。

## 7. LLM 适配器

`crates/adapters/src/llm/`：

| 文件 | 职责 |
|---|---|
| `profiles.rs` | `ProviderProfileId`（DeepSeek / OpenAI / MiniMax / Custom）、默认 endpoint/model、能力与 `LlmCompat` 覆盖 |
| `config.rs` | `LlmConfig`（Debug 隐藏 key）、base URL 校验 |
| `client.rs` | `OpenAiCompatibleClient`：chat、SSE stream、`GET /models`、连接测试 |
| `streaming.rs` | SSE 事件切分、`<think>` 过滤、跨 chunk 标签保持 |
| `prompts.rs` | 摘要 / 关键词 / 问答 prompt 构造 |
| `parsing.rs` | 严格解析摘要、关键词、问答、模型列表 |
| `error.rs` | HTTP 状态 / 错误体 / request id 到 `LlmErrorKind` 的映射 |

请求能力由 `EffectiveCapabilities` 决定：

- `json_mode`：是否发送 `response_format`。
- `max_tokens_field`：`max_tokens` 或 `max_completion_tokens`。
- `thinking_mode` / `thinking_format`：`thinking: {type: disabled|adaptive}` 或 `enable_thinking`。
- `send_temperature`：是否发送 `temperature`（默认自动对 OpenAI `o1`/`o3`/`o4`/`gpt-5` 推理模型省略，可在高级设置显式覆盖）。
- 本地回环/私网端点（如 Ollama / LM Studio / vLLM）允许无 API Key 运行；公网端点仍要求填写 Key。

SSE 处理：

- 使用增量 `Utf8StreamDecoder` 跨 TCP 分片无损拼接多字节 UTF-8；流式与非流式响应体均设 8 MiB 上限，配置 `connect_timeout(15s)` / `read_timeout(60s)`。
- 按 `\n\n` / `\r\n\r\n` 切事件（并在 EOF 处理无尾随空行的末条事件）；识别 HTTP 200 SSE `{"error": ...}`；只处理 `data:` 行；`[DONE]` 结束。
- 增量交给 `AnswerStream` 过滤 `<think>...</think>`（含同 chunk、大小写与末尾部分标签刷新），非流式未闭合 `<think>` 视为无效输出。
- 若整个响应没有 SSE 事件（部分网关忽略 `stream=true`），回退解析普通 completion。
- 空最终答案 → `InvalidLlmOutput`。

模型发现 / 连接测试：

- `fetch_models` 请求 `{base_url}/models`（不要求先填模型名），按模型 id 排序返回。
- `test_connection` 发送最小 chat 请求并校验 200 响应体包含合法 `choices`，返回延迟、模型名、request id。
- 未填写新 key 时，`resolve_probe` 仅在 `base_url` 与已保存服务商的规范化地址完全一致时才复用已保存的 key，防止跨地址外泄。

## 8. 设置与凭据

`src-tauri/src/settings/`：

- `types.rs`：持久化类型（`LlmProviderConfig`、`LlmSettings`）与 IPC 视图 / 输入。
- `manager.rs`：`SettingsManager::load/save/current_view/resolve_probe/set_academic_direct`，在单一 `RwLock<SettingsState>` 下暂存提交并在写失败时回滚，保存后更新共享 `RwLock<LlmConfig>`。
- `normalize.rs`：trim、ID 去重、base URL 校验、空字段回填默认值；`Load` 宽松、`Save` 严格。
- `migration.rs`：旧版单服务商 `{api_key, base_url, model}` 和未版本化多服务商格式迁移到 schema v2。
- `src-tauri/src/credentials.rs`：key 存 `credentials.json`，原子建目录并以唯一临时文件 + `sync_all` + 原子替换写入（Unix 建文件即 `0600`；Windows 使用当前用户级 DPAPI 加密 + `MoveFileExW`）；只提供 set/get/has/remove/retain，不经 IPC 返回。
- 网络设置 `academic_direct` 持久化在 `settings.json`，切换时即时更新 `ArxivHttpClient` / `OpenAlexHttpClient` 直连开关（绕过系统代理）。

保存语义：

- 非空 `api_key` 覆盖旧 key；空/缺省保持；`clear_api_key = true` 删除。
- 删除服务商时 `credentials.retain(provider_ids)` 清掉孤立 key。
- 配置损坏 / 迁移失败时保留原文件并 warning，不静默丢 key。

## 9. 错误模型与回退

`paperflow_core::Error`：

- `Network` / `Parse`：数据源
- `Llm` / `InvalidLlmOutput`：模型调用与输出校验
- `Storage` / `Config` / `Sources` / `InvalidInput`

原则：

- 适配器把外部错误翻译成 `Error`，并尽量保留 source 链。
- 多源失败返回 `Error::Sources("arXiv: ...; OpenAlex: ...")`，让用户看到两个原因。
- 不允许“失败返回空列表”伪装成功；唯一例外是搜索里 arXiv 为空 + OpenAlex 失败的语义（见第 3 节）。
- IPC 层只 `map_err(to_ipc)`，不重试、不降级。

## 10. 前端结构

- `App.tsx`：侧边栏、搜索 / 信息流列表、详情、摘要、阅读器 overlay；各区域独立 loading / error。
- `SettingsPanel.tsx`：多服务商列表、编辑、模型拉取、连接测试、高级兼容性。
- `ReaderView.tsx`：下载 PDF、持有 document、页码 / 缩放 / 选区、AI 面板。
- `PdfPane.tsx`：canvas + text layer；`AiPanel.tsx`：问答 / 分析 / 审稿三 tab、选区解释与翻译、流式停止；`ReviewTab.tsx`：阅读器内三维度审稿、Markdown 导出与一键跳转问答核实。
- `api/ipc.ts`：唯一调用 `invoke` 的地方；组件不直接 import `@tauri-apps/api`。
- `types.ts`：手写 Rust 类型镜像；Rust 字段改动必须同步。
- `styles.css`：Tailwind v4 入口，只有 `@theme` token、base 和 PDF.js `textLayer`。

## 11. 测试地图

| 范围 | 位置 | 类型 |
|---|---|---|
| 领域纯逻辑 | `crates/core/src/*.rs` | 单元测试 |
| arXiv / OpenAlex / PDF / LLM | `crates/adapters/src/*/tests.rs` | 单元测试；部分 `#[ignore]` 在线测试 |
| 搜索 / 信息流 / 问答 / 去重 | `crates/usecases/src/tests/` | `FakeSearch` + `FakeLlm` 单测；3 个在线测试 |
| 三脑评审 / 群聊 / 表决 | `crates/usecases/src/tests/{review,magi}.rs` | 聚合规则、失败槽位、预算、隔离性 |
| 设置 / 凭据 | `src-tauri/src/settings/tests.rs`、`credentials.rs` | 临时目录单测 |
| 前端 | 无单测 | `pnpm typecheck` + `pnpm build` + 手动冒烟 |

## 12. 审稿视角（三维度批判审稿）

入口在论文详情面板「开始阅读」旁的「审稿视角」，或在内置阅读器右侧 AI 面板直接切到「审稿」Tab，**与 PDF 并排展示**。

### 并行三维度审稿

- `App::review_paper`（`crates/usecases/src/review.rs`）用 `tokio::join!` 并行调用三个正交审稿视角：
  - `Rigor`（严谨性）：方法、统计、消融与 claim/实验匹配度。
  - `Repro`（可复现性）：数据 / 代码、超参、算力、评估协议。
  - `Insight`（洞察力）：新颖性、与已有工作的差异、实际价值。
- 每条走 `ReviewProvider::review_persona`，严格 JSON 解析（`parse_persona_review`）；缺字段、越界 confidence、非 JSON 一律 `InvalidLlmOutput`。
- 失败槽位保留为 `PersonaOutcome::Failed { persona, message }`，不丢弃；有失败时 verdict 为 `Incomplete`，前端始终保留「重新全文审稿 / 重审摘要」入口。
- 聚合规则（纯函数 `aggregate_review`）：任一失败 → `Incomplete`；3:0 非 borderline → `Consensus`；2:1 非 borderline → `Majority`；其余（含全 borderline）→ `Split`。
- 有 PDF 时优先复用 `ReaderView` 已提取的全文直接审稿；仅摘要预审时 confidence 上限 `MAGI_ABSTRACT_CONFIDENCE_CAP = 70`。
- 每条 `riskiest_claim` 支持一键「去问答核实」，直接跳到「问答」Tab 基于全文追问；顶部支持「停止」取消在途请求与「复制报告（Markdown）」。
- 后端 `crates/usecases/src/magi.rs` 的群聊与终局表决能力暂保留于用例层，当前桌面 UI 已收敛到阅读器内审稿 + 问答链路。

## 13. 当前边界

- `SqlitePaperStore` 已落地（`{app_data_dir}/paperflow.db`，WAL 模式 + Unix `0600`，支持收藏/已读、FTS5 本地全文搜、按 `(paper_id, model, prompt_version)` 缓存摘要与完整审稿）。
- 后台调度 / 系统通知未实现。
- ts-rs 未接入，类型镜像仍是手写。
- 全文问答是字符预算截断，不是 RAG；扫描版 PDF 无 OCR。
- 三平台 WebView 尚未逐一验证。
