/**
 * 与 Rust 侧领域模型对应的类型。
 *
 * ⚠️ 目前是手写的镜像。Rust 那边改字段，这里不会自动跟进。
 * 下一步应该用 ts-rs 从 `paperflow-core` 直接生成，消掉这份重复。
 * 在那之前：Rust 是唯一真相来源，这里只做镜像。
 */

export type Source = 'arxiv' | 'openalex' | 'local';

/** 对应 `paperflow_core::Paper` */
export interface Paper {
  id: string;
  title: string;
  authors: string[];
  abstract_text: string;
  categories: string[];
  /** RFC3339 */
  published: string;
  pdf_url: string;
  source: Source;
  venue: string | null;
}

/** 对应 `paperflow_core::Summary` */
export interface Summary {
  short: string;
  detailed: string;
  key_points: string[];
  model: string;
  prompt_version: string;
}

/** 对应 `paperflow_core::SearchResponse` */
export interface SearchResponse {
  papers: Paper[];
  query: string;
}

/** 对应 `paperflow_core::FeedPage` */
export interface FeedPage {
  papers: Paper[];
  has_more: boolean;
  source?: Source | null;
}

export type LibraryFilter = 'all' | 'saved' | 'read';

/** 对应 `paperflow_core::PaperState` */
export interface PaperState {
  id: string;
  is_saved: boolean;
  is_read: boolean;
  last_page?: number | null;
}

/** 对应 `paperflow_core::PaperNote` */
export interface PaperNote {
  id: number;
  paper_id: string;
  page?: number | null;
  quote: string;
  note: string;
  /** RFC3339 */
  created_at: string;
}

/** 对应 `paperflow_core::LibraryPaper` */
export interface LibraryPaper {
  paper: Paper;
  is_saved: boolean;
  is_read: boolean;
  last_page?: number | null;
  /** RFC3339 */
  updated_at: string;
}

export type TrendingPeriod = 'day' | 'week' | 'month';
export type TrendingSource = 'hugging_face' | 'open_alex';

/** 对应 `paperflow_core::TrendingPaper` */
export interface TrendingPaper {
  paper: Paper;
  upvotes?: number | null;
  github_repo?: string | null;
  github_stars?: number | null;
  cited_by_count?: number | null;
  highlight?: string | null;
}

/** 对应 `paperflow_core::TrendingResponse` */
export interface TrendingResponse {
  source: TrendingSource;
  period: TrendingPeriod;
  window_label: string;
  papers: TrendingPaper[];
}

/** 对应 `paperflow_core::RelatedPaper` */
export interface RelatedPaper {
  paper: Paper;
  cited_by_count?: number | null;
}

/** 对应 `paperflow_core::CitationGraph` */
export interface CitationGraph {
  openalex_id?: string | null;
  cited_by_count?: number | null;
  references_total: number;
  references: RelatedPaper[];
  citations: RelatedPaper[];
}

export type ProviderProfileId =
  | 'deepseek'
  | 'openai'
  | 'minimax'
  | 'claude_cli'
  | 'codex_cli'
  | 'gemini_cli'
  | 'custom';
export type MaxTokensField = 'max_tokens' | 'max_completion_tokens';
export type ThinkingFormat = 'thinking' | 'enable_thinking';
export type ThinkingMode = 'default' | 'disabled' | 'adaptive';

export interface LlmCompat {
  json_mode?: boolean | null;
  max_tokens_field?: MaxTokensField | null;
  thinking_mode?: ThinkingMode | null;
  thinking_format?: ThinkingFormat | null;
  send_temperature?: boolean | null;
}

export interface EffectiveCapabilities {
  json_mode: boolean;
  max_tokens_field: MaxTokensField;
  thinking_mode: ThinkingMode;
  thinking_format: ThinkingFormat;
  send_temperature: boolean;
}

/** 对应 `paperflow_adapters::ProviderProfileInfo` */
export interface ProviderProfileInfo {
  id: ProviderProfileId;
  label: string;
  default_base_url: string;
  default_model: string;
  capabilities: EffectiveCapabilities;
  protocol: string;
}

/** 对应 `src-tauri::settings::LlmProviderView`（不含 key） */
export interface LlmProviderView {
  id: string;
  name: string;
  base_url: string;
  model: string;
  provider: ProviderProfileId;
  compat: LlmCompat;
  has_api_key: boolean;
}

/** 对应 `src-tauri::settings::LlmSettingsView` */
export interface LlmSettingsView {
  schema_version: number;
  providers: LlmProviderView[];
  active_id: string;
  academic_direct: boolean;
}

/** 对应 `src-tauri::settings::LlmProviderInput` */
export interface LlmProviderInput {
  id: string;
  name: string;
  base_url: string;
  model: string;
  provider: ProviderProfileId;
  compat: LlmCompat;
  api_key?: string | null;
  clear_api_key?: boolean;
}

export interface LlmSettingsInput {
  providers: LlmProviderInput[];
  active_id: string;
}

export interface LlmProbeInput {
  provider_id: string | null;
  base_url: string;
  model: string;
  provider: ProviderProfileId;
  compat: LlmCompat;
  api_key?: string | null;
}

export type LlmErrorKind =
  | 'missing_config'
  | 'bad_request'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'rate_limited'
  | 'server'
  | 'timeout'
  | 'network'
  | 'unknown_model'
  | 'invalid_response';

export interface LlmEndpointError {
  kind: LlmErrorKind;
  message: string;
  status: number | null;
  request_id: string | null;
  provider_message: string | null;
}

export interface LlmModelList {
  models: string[];
  request_id: string | null;
}

export interface ConnectionTestResult {
  ok: boolean;
  latency_ms: number;
  model: string;
  request_id: string | null;
}

export type OutputLanguage = 'zh' | 'en';
export type TranslationLanguage =
  | 'zh-CN'
  | 'zh-TW'
  | 'en'
  | 'ja'
  | 'ko'
  | 'de'
  | 'fr'
  | 'es';

export type QaScope = 'selection' | 'current_page' | 'full_paper';
export type QaRole = 'user' | 'assistant';

/** 对应 `paperflow_core::QaTurn` */
export interface QaTurn {
  role: QaRole;
  content: string;
}

/** 对应 `paperflow_core::QaRequest` */
export interface QaRequest {
  paper: Paper;
  question: string;
  scope: QaScope;
  context: string;
  page: number | null;
  history: QaTurn[];
  language?: OutputLanguage;
}

/** 对应 `paperflow_core::QaResponse` */
export interface QaResponse {
  answer: string;
  model: string;
  prompt_version: string;
  scope: QaScope;
  page: number | null;
  context_truncated: boolean;
  context_chars: number;
}

/** 对应 `paperflow_core::TranslateRequest` */
export interface TranslateRequest {
  text: string;
  language?: TranslationLanguage;
}

/** 对应 `paperflow_core::Translation` */
export interface Translation {
  text: string;
  model: string;
  prompt_version: string;
  truncated: boolean;
}

/** 对应 `paperflow_core::TranslateBlockInput` */
export interface TranslateBlockInput {
  id: number;
  text: string;
}

/** 对应 `paperflow_core::TranslatedBlock` */
export interface TranslatedBlock {
  id: number;
  text: string;
}

export type PageTranslationEngine = 'fast' | 'llm';

/** 对应 `paperflow_core::TranslatePageRequest` */
export interface TranslatePageRequest {
  paper_id: string;
  page: number;
  blocks: TranslateBlockInput[];
  language?: TranslationLanguage;
  engine?: PageTranslationEngine;
  provider_id?: string | null;
}

/** 对应 `paperflow_core::PageTranslation` */
export interface PageTranslation {
  paper_id: string;
  page: number;
  blocks: TranslatedBlock[];
  model: string;
  prompt_version: string;
}

export type PersonaId = 'rigor' | 'repro' | 'insight';
export type Stance = 'support' | 'borderline' | 'oppose';
export type ReviewContext = 'abstract' | 'full_text';

/** 对应 `paperflow_core::PersonaReview` */
export interface PersonaReview {
  persona: PersonaId;
  stance: Stance;
  /** 0-100 */
  confidence: number;
  summary: string;
  strengths: string[];
  concerns: string[];
  riskiest_claim: string;
  would_change_mind: string;
  model: string;
}

/** 对应 `paperflow_core::PersonaOutcome`（serde 内部标签 `status`） */
export type PersonaOutcome =
  | { status: 'ok'; review: PersonaReview }
  | { status: 'failed'; persona: PersonaId; message: string };

/** 对应 `paperflow_core::ReviewVerdict`（serde 内部标签 `kind`） */
export type ReviewVerdict =
  | { kind: 'consensus'; stance: Stance }
  | { kind: 'majority'; stance: Stance }
  | { kind: 'split' }
  | { kind: 'incomplete' };

/** 对应 `paperflow_core::ReviewResult` */
export interface ReviewResult {
  paper_id: string;
  outcomes: PersonaOutcome[];
  verdict: ReviewVerdict;
  context: ReviewContext;
  model: string;
  prompt_version: string;
}

/** 对应 `paperflow_core::ReviewRequest` */
export interface ReviewRequest {
  paper: Paper;
  context?: string | null;
  language?: OutputLanguage;
}
