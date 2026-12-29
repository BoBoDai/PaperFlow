import type {
  LibraryFilter,
  PersonaId,
  ProviderProfileId,
  ReviewVerdict,
  Source,
  Stance,
  ThinkingMode,
  TranslationLanguage,
  TrendingPeriod,
  TrendingSource,
} from '../types';
import type { ThemeMode } from './theme';

export type Locale = 'zh' | 'en';

export const LOCALE_KEY = 'paperflow.locale.v1';
export const TRANSLATION_LANG_KEY = 'paperflow.translationLang.v1';

export const TRANSLATION_LANGUAGES: readonly TranslationLanguage[] = [
  'zh-CN',
  'zh-TW',
  'en',
  'ja',
  'ko',
  'de',
  'fr',
  'es',
];

export function detectSystemLocale(lang?: string | null): Locale {
  if (!lang) return 'zh';
  return /^zh\b/i.test(lang) ? 'zh' : 'en';
}

export function detectSystemTranslationLanguage(
  lang?: string | null,
): TranslationLanguage {
  if (!lang) return 'zh-CN';
  const normalized = lang.trim().toLowerCase();
  if (/^zh[-_](hant|tw|hk|mo)\b/.test(normalized)) return 'zh-TW';
  if (/^zh\b/.test(normalized)) return 'zh-CN';
  if (/^ja\b/.test(normalized)) return 'ja';
  if (/^ko\b/.test(normalized)) return 'ko';
  if (/^de\b/.test(normalized)) return 'de';
  if (/^fr\b/.test(normalized)) return 'fr';
  if (/^es\b/.test(normalized)) return 'es';
  return 'en';
}

export function loadLocale(): Locale {
  try {
    const raw = localStorage.getItem(LOCALE_KEY);
    if (raw === 'en' || raw === 'zh') return raw;
  } catch {
    // Storage may be unavailable; fall back to system language detection.
  }
  const navLang =
    typeof navigator !== 'undefined' ? navigator.language : undefined;
  return detectSystemLocale(navLang);
}

export function saveLocale(locale: Locale): void {
  try {
    localStorage.setItem(LOCALE_KEY, locale);
  } catch {
    // Ignore storage failures.
  }
}

export function loadTranslationLanguage(): TranslationLanguage {
  try {
    const raw = localStorage.getItem(TRANSLATION_LANG_KEY);
    if (
      raw &&
      (TRANSLATION_LANGUAGES as readonly string[]).includes(raw)
    ) {
      return raw as TranslationLanguage;
    }
  } catch {
    // Storage may be unavailable; fall back to system language detection.
  }
  const navLang =
    typeof navigator !== 'undefined' ? navigator.language : undefined;
  return detectSystemTranslationLanguage(navLang);
}

export function saveTranslationLanguage(lang: TranslationLanguage): void {
  try {
    localStorage.setItem(TRANSLATION_LANG_KEY, lang);
  } catch {
    // Ignore storage failures.
  }
}

export function formatHealthMessage(raw: string, locale: Locale): string {
  if (locale === 'zh') return raw;
  const match = raw.match(/paperflow\s+([\w.-]+)/i);
  if (match?.[1]) {
    return `PaperFlow ${match[1]} ready`;
  }
  return raw.replace(/就绪/g, 'ready');
}

export interface Messages {
  // Header & navigation
  checking: string;
  notInTauri: string;
  unconfiguredModel: string;
  currentModelTooltip: string;
  settings: string;
  switchLanguageTooltip: string;
  navFeed: string;
  navTrending: string;
  navSearch: string;
  navLibrary: string;
  interestsHeading: string;
  allInterests: string;
  removeInterestAria: (interest: string) => string;
  addInterestPlaceholder: string;
  addInterestHint: string;
  maxInterestsHint: (max: number) => string;
  openLocalPdf: string;
  localPdfTooLarge: string;
  localPdfInvalid: string;
  localPdfFallbackTitle: string;
  localPdfCategory: string;

  // Search, library, and feed headers/lists
  searchPlaceholder: string;
  searching: string;
  searchAction: string;
  translatedQueryPrefix: string;
  cjkWithoutLlmHint: string;
  searchEmpty: string;
  loadingMore: string;
  loadMoreResults: string;
  libraryFilterLabel: (filter: LibraryFilter) => string;
  librarySearchPlaceholder: string;
  libraryLoading: string;
  libraryEmptyMatch: string;
  libraryEmptyDefault: string;
  feedNoInterestsHint: string;
  feedSubtitle: (
    count: number,
    source: string | null,
    updatedAt: string | null,
  ) => string;
  unreadOnly: string;
  refresh: string;
  retry: string;
  feedEmptyNoInterests: string;
  feedEmptyAllRead: string;
  feedEmptyNoMatches: string;
  feedLoading: string;
  loadMore: string;
  noMoreItems: string;

  // Trending board & citation graph
  trendingPeriodLabel: (period: TrendingPeriod) => string;
  trendingSourceLabel: (source: TrendingSource) => string;
  trendingSubtitle: (count: number, windowLabel: string | null) => string;
  trendingLoading: string;
  trendingEmpty: string;
  trendingUpvotesTitle: string;
  trendingStarsTitle: string;
  trendingCitationsTitle: string;
  citationsHeading: string;
  loadCitations: string;
  loadingCitations: string;
  citationsSummaryMeta: (
    citedBy: number | null | undefined,
    refsTotal: number,
  ) => string;
  citingPapersTab: (count: number) => string;
  referencedPapersTab: (count: number) => string;
  citationsNotIndexed: string;
  citationsEmptyList: string;
  citationsIdleHint: string;
  backToPreviousPaper: string;

  // Paper card & detail panel
  savedBadge: string;
  etAl: string;
  readBadge: string;
  selectPaperPrompt: string;
  sourceDisplayName: (source: Source) => string;
  sourceLabel: (source: string) => string;
  startReading: string;
  reviewPerspective: string;
  savedAction: string;
  saveAction: string;
  markUnread: string;
  markRead: string;
  copiedLink: string;
  copyLink: string;
  copiedBibtex: string;
  copyBibtex: string;
  copiedMarkdown: string;
  exportMarkdown: string;
  saveMarkdownFile: string;
  savedMarkdownFile: string;
  mdPreviewTitle: string;
  mdPreviewRenderedTab: string;
  mdPreviewSourceTab: string;
  mdPreviewFrontmatter: string;
  mdPreviewFilenameLabel: string;
  mdPreviewStats: (chars: number, lines: number) => string;
  mdPreviewCopyBtn: string;
  mdPreviewDownloadBtn: string;
  copyFailed: string;
  removeFromLibrary: string;
  notesSectionHeading: string;
  lastReadPage: (page: number) => string;
  mdSummaryHeading: string;
  mdDetailedHeading: string;
  mdKeyPointsHeading: string;
  mdReviewHeading: string;
  mdNotesHeading: string;
  mdBibtexHeading: string;
  mdPageLabel: (page: number) => string;
  noPdfAvailable: string;
  localPdfNoAbstractHint: string;
  abstractHeading: string;
  llmAnalysisHeading: string;
  stop: string;
  reanalyze: string;
  generateSummary: string;
  analyzing: string;
  openSettings: string;
  summaryMeta: (model: string, promptVersion: string) => string;

  // Reader & PDF pane
  readerAriaLabel: string;
  outline: string;
  localPdfTag: string;
  pageProgress: (page: number, total: number) => string;
  closeReaderAria: string;
  parsingLocalPdf: string;
  downloadingPdf: string;
  noPdfUrlError: string;
  pdfNotLoadedError: string;
  noPdfReaderNotice: string;
  resizeAiPanelAria: string;
  prevPage: string;
  nextPage: string;
  pageNumberAria: string;
  findAction: string;
  findTooltip: string;
  zoomOutAria: string;
  resetZoomTitle: string;
  zoomInAria: string;
  fitWidth: string;
  fitWidthTitle: string;
  pdfSearchPlaceholder: string;
  pdfSearching: string;
  pdfSearchMatches: (current: number, pages: number, total: number) => string;
  pdfSearchNoMatches: string;
  prevMatchAria: string;
  nextMatchAria: string;
  closeFindAria: string;
  rendering: string;
  pdfCanvasError: string;
  pdfModeOriginal: string;
  pdfModeOverlay: string;
  pdfModeBilingual: string;
  translateAllPages: string;
  translateAllProgress: (done: number, total: number) => string;
  translatedPagesBadge: (done: number, total: number) => string;
  translatingPageNotice: (page: number) => string;
  retranslatePageBtn: string;
  clearPageTranslationsBtn: string;
  pdfPageBadge: (page: number) => string;
  translateEngineFast: string;
  translateEngineLlm: string;
  translateEngineFastTitle: string;
  translateEngineLlmTitle: string;
  translateEngineAria: string;
  translateEngineProviderOption: (name: string) => string;

  // AI Panel
  tabChat: string;
  tabSummary: string;
  tabReview: string;
  tabNotes: string;
  saveExcerpt: string;
  notesExportBtn: string;
  notesCount: (count: number) => string;
  notesQuoteLabel: string;
  notesClearQuote: string;
  notesPlaceholder: string;
  notesSaveBtn: string;
  notesSavingBtn: string;
  notesAttachPage: (page: number) => string;
  notesEmpty: string;
  notesJumpToPage: (page: number) => string;
  notesJumpToPageTitle: (page: number) => string;
  notesDeleteBtn: string;
  notesLoading: string;
  retrySummary: string;
  noSummaryYet: string;
  scopeCurrentPage: string;
  scopeFullPaper: string;
  scopePageIndicator: (page: number) => string;
  scopeFullIndicator: string;
  clearChat: string;
  chatEmptyHint: string;
  translationLabel: string;
  translationTruncated: string;
  copied: string;
  copy: string;
  modelLabel: (model: string) => string;
  thinking: string;
  contextTruncatedNotice: (chars: number | undefined) => string;
  selectionCount: (chars: number) => string;
  translating: string;
  translate: string;
  explainSelection: string;
  extractingFullText: (done: number, total: number) => string;
  askCurrentPagePlaceholder: string;
  askFullPaperPlaceholder: string;
  pdfLoadingQaDisabled: string;
  sendProviderNotice: string;
  send: string;
  stoppedGeneration: string;
  stoppedTranslation: string;
  noPdfTextError: string;
  explainSelectionPrompt: string;

  // Review Tab
  personaMeta: (persona: PersonaId) => { label: string; subtitle: string };
  stanceLabel: (stance: Stance) => string;
  verdictLabel: (verdict: ReviewVerdict) => string;
  reviewScopeFull: string;
  reviewScopeAbstract: string;
  reviewIntroTagline: string;
  rerunFullReview: string;
  upgradeFullReview: string;
  startFullReview: string;
  rerunAbstractReview: string;
  abstractOnlyReview: string;
  copyReport: string;
  reviewRunningParallel: string;
  reviewEmptyPdfReady: string;
  reviewEmptyPdfLoading: string;
  reviewEmptyNoPdf: string;
  reviewNoPdfTextError: string;
  failedBadge: string;
  riskiestClaim: string;
  verifyInQa: string;
  verifyClaimPrompt: (claim: string) => string;
  concernsHeading: string;
  strengthsHeading: string;
  wouldChangeMindLabel: string;
  reviewReportTitle: (title: string) => string;
  reviewReportVerdict: string;
  reviewReportScope: string;
  reviewReportModel: string;
  reviewReportNoResult: string;
  reviewReportFailed: (message: string) => string;
  reviewReportStanceLine: (stance: string, confidence: number) => string;
  reviewReportSummary: string;

  // Settings Panel
  settingsSubtitle: string;
  close: string;
  modelServices: string;
  dragToReorder: string;
  dragHandleTitle: string;
  unnamedProvider: string;
  cliDefaultModel: string;
  modelUnset: string;
  localCliBadge: string;
  configuredBadge: string;
  unconfiguredBadge: string;
  activeBadge: string;
  addProvider: string;
  newProviderName: string;
  otherSection: string;
  generalTitle: string;
  languageCardTitle: string;
  languageCardDesc: string;
  interfaceLanguageLabel: string;
  interfaceLanguageDesc: string;
  translationLanguageLabel: string;
  translationLanguageDesc: string;
  translationLanguageName: (lang: TranslationLanguage) => string;
  languageZhOption: string;
  languageEnOption: string;
  appearanceCardTitle: string;
  appearanceCardDesc: string;
  themeModeLabel: (mode: ThemeMode) => string;
  switchThemeTooltip: (currentLabel: string) => string;
  generalFooterHint: string;
  networkTitle: string;
  academicDirectLabel: string;
  systemProxyLabel: string;
  academicSourceCardTitle: string;
  academicSourceCardDesc: string;
  academicDirectOptionDesc: string;
  directOption: string;
  whenDirectTitle: string;
  whenDirectDesc: string;
  whenDirectBody: string;
  loading: string;
  selectOrAddProvider: string;
  activeNowPill: string;
  activeProviderDesc: string;
  inactiveProviderDesc: string;
  setActivePrimaryBtn: string;
  providerCardTitle: string;
  providerCardDesc: string;
  providerPresetLabel: string;
  providerPresetName: (id: ProviderProfileId, fallback: string) => string;
  nameLabel: string;
  namePlaceholder: string;
  cliCardTitle: string;
  cliCardDesc: string;
  connectionCardTitle: string;
  connectionCardDesc: string;
  cliCommandLabel: string;
  baseUrlLabel: string;
  apiKeyLabel: string;
  apiKeySavedPlaceholder: string;
  apiKeyPastePlaceholder: string;
  hide: string;
  show: string;
  cancelClearKey: string;
  clearSavedKey: string;
  clearKeyHint: string;
  modelCardTitle: string;
  modelCardDescCli: string;
  modelCardDescHttp: string;
  modelFieldCli: string;
  modelFieldHttp: string;
  modelPlaceholderCli: string;
  modelPlaceholderHttp: string;
  fetchingModels: string;
  commonModelsBtn: string;
  fetchModelsBtn: string;
  testConnectionBtn: string;
  fetchedModelsCount: (count: number) => string;
  testingConnection: string;
  connectionOk: (latencyMs: number, model: string) => string;
  advancedCompat: string;
  jsonModeLabel: string;
  followPreset: (detail: string) => string;
  enabled: string;
  disabled: string;
  maxTokensFieldLabel: string;
  thinkingModeLabel: string;
  thinkingModeValue: (mode: ThinkingMode) => string;
  thinkingFormatLabel: string;
  temperatureLabel: string;
  temperatureAuto: string;
  temperatureAlways: string;
  temperatureNever: string;
  deleteProviderBtn: string;
  networkFooterHint: string;
  savedNotice: string;
  unsavedBadge: string;
  unsavedChangesConfirm: string;
  discardAndClose: string;
  keepEditing: string;
  cliFooterHint: string;
  httpFooterHint: string;
  saving: string;
  save: string;
}

const zh: Messages = {
  checking: '检查中…',
  notInTauri: '未在 Tauri 中运行 —— 请用 pnpm app:dev 启动',
  unconfiguredModel: '未配置模型',
  currentModelTooltip: '当前模型服务',
  settings: '设置',
  switchLanguageTooltip: 'Switch to English',
  navFeed: '推荐',
  navTrending: '热榜',
  navSearch: '搜索',
  navLibrary: '论文库',
  interestsHeading: '兴趣',
  allInterests: '全部兴趣',
  removeInterestAria: (interest) => `删除兴趣 ${interest}`,
  addInterestPlaceholder: '主题 / cat:cs.CV / author:…',
  addInterestHint: '支持关键词、cat:cs.CV、author:作者名',
  maxInterestsHint: (max) => `最多 ${max} 个兴趣`,
  openLocalPdf: '打开本地 PDF',
  localPdfTooLarge: '本地 PDF 超过 32 MiB 上限，无法打开。',
  localPdfInvalid: '所选文件不是有效的 PDF 文件。',
  localPdfFallbackTitle: '本地 PDF',
  localPdfCategory: '本地文件',

  searchPlaceholder: '搜索论文…（例如：diffusion models）',
  searching: '查询中',
  searchAction: '搜索',
  translatedQueryPrefix: '已按英文关键词搜索：',
  cjkWithoutLlmHint: '未配置 LLM，已按中文原文检索，结果可能较少。',
  searchEmpty: '还没有结果。输入关键词回车。',
  loadingMore: '加载中…',
  loadMoreResults: '加载更多结果',
  libraryFilterLabel: (filter) =>
    filter === 'all' ? '全部' : filter === 'saved' ? '收藏' : '已读',
  librarySearchPlaceholder: '全文检索本地论文库…',
  libraryLoading: '正在加载论文库…',
  libraryEmptyMatch: '本地论文库中没有匹配的论文。',
  libraryEmptyDefault: '还没有记录。点击论文阅读或收藏后会自动归档到这里。',
  feedNoInterestsHint: '先在左侧添加兴趣',
  feedSubtitle: (count, source, updatedAt) =>
    `按最新发表排序 · ${count} 个兴趣${source ? ` · ${source}` : ''}${
      updatedAt ? ` · 更新于 ${updatedAt}` : ''
    }`,
  unreadOnly: '仅看未读',
  refresh: '刷新',
  retry: '重试',
  feedEmptyNoInterests: '还没有兴趣。在左侧添加一个主题。',
  feedEmptyAllRead: '当前已加载的论文均已阅读，可点击下方加载更多。',
  feedEmptyNoMatches: '最近没有匹配的论文。',
  feedLoading: '正在加载推荐…',
  loadMore: '加载更多',
  noMoreItems: '没有更多了',

  trendingPeriodLabel: (period) =>
    period === 'day' ? '今日最佳' : period === 'week' ? '本周最佳' : '本月最佳',
  trendingSourceLabel: (source) =>
    source === 'hugging_face' ? 'HF 社区热榜' : 'OpenAlex 高引',
  trendingSubtitle: (count, windowLabel) =>
    `${count} 篇热门论文${windowLabel ? ` · ${windowLabel}` : ''}`,
  trendingLoading: '正在加载热门论文…',
  trendingEmpty: '该时间窗口暂无热门论文，可切换周期或来源。',
  trendingUpvotesTitle: 'Hugging Face 社区点赞',
  trendingStarsTitle: 'GitHub Star 数',
  trendingCitationsTitle: 'OpenAlex 被引次数',
  citationsHeading: '引用脉络',
  loadCitations: '加载引用脉络',
  loadingCitations: '正在检索引用关系…',
  citationsSummaryMeta: (citedBy, refsTotal) =>
    `被引 ${citedBy ?? 0} 次 · 参考文献 ${refsTotal} 篇`,
  citingPapersTab: (count) => `施引文献 (${count})`,
  referencedPapersTab: (count) => `参考文献 (${count})`,
  citationsNotIndexed:
    'OpenAlex 尚未收录该论文的引用信息（新发表论文通常需要数天索引）。',
  citationsEmptyList: '暂无该方向的关联文献。',
  citationsIdleHint:
    '按需从 OpenAlex 拉取该论文的前置参考文献与后续高引施引文献。',
  backToPreviousPaper: '← 返回上一篇',

  savedBadge: '已收藏',
  etAl: ' 等',
  readBadge: '已读',
  selectPaperPrompt: '选一篇论文查看分析。',
  sourceDisplayName: (source) =>
    source === 'arxiv' ? 'arXiv' : source === 'openalex' ? 'OpenAlex' : '本地 PDF',
  sourceLabel: (source) => `来源 ${source}`,
  startReading: '开始阅读',
  reviewPerspective: '审稿视角',
  savedAction: '已收藏 ★',
  saveAction: '收藏',
  markUnread: '标记未读',
  markRead: '标记已读',
  copiedLink: '已复制链接',
  copyLink: '复制链接',
  copiedBibtex: '已复制 BibTeX',
  copyBibtex: '复制 BibTeX',
  copiedMarkdown: '已复制 MD',
  exportMarkdown: '导出 MD',
  saveMarkdownFile: '下载 .md',
  savedMarkdownFile: '已导出 .md',
  mdPreviewTitle: '导出 Markdown 预览',
  mdPreviewRenderedTab: '渲染预览',
  mdPreviewSourceTab: 'Markdown 源码',
  mdPreviewFrontmatter: 'Frontmatter',
  mdPreviewFilenameLabel: '文件名',
  mdPreviewStats: (chars, lines) => `${lines} 行 · ${chars} 字符`,
  mdPreviewCopyBtn: '复制 Markdown',
  mdPreviewDownloadBtn: '下载 .md 文件',
  copyFailed: '复制失败，请手动选中复制',
  removeFromLibrary: '从论文库移除',
  notesSectionHeading: '摘录与笔记',
  lastReadPage: (page) => `上次读到第 ${page} 页`,
  mdSummaryHeading: '核心摘要',
  mdDetailedHeading: '详细分析',
  mdKeyPointsHeading: '核心要点',
  mdReviewHeading: '三视角审稿',
  mdNotesHeading: '摘录与笔记',
  mdBibtexHeading: 'BibTeX 引用',
  mdPageLabel: (page) => `第 ${page} 页`,
  noPdfAvailable: '该论文没有可用的 PDF 链接。',
  localPdfNoAbstractHint:
    '本地 PDF 无元数据摘要，可直接打开阅读器进行全文问答、三视角审稿或原版翻译。',
  abstractHeading: '摘要',
  llmAnalysisHeading: 'LLM 分析',
  stop: '停止',
  reanalyze: '重新分析',
  generateSummary: '生成分析',
  analyzing: '分析中…',
  openSettings: '去设置',
  summaryMeta: (model, promptVersion) => `模型 ${model} · prompt ${promptVersion}`,

  readerAriaLabel: '论文阅读器',
  outline: '目录',
  localPdfTag: '本地 PDF',
  pageProgress: (page, total) => `第 ${page} / ${total} 页`,
  closeReaderAria: '关闭阅读器',
  parsingLocalPdf: '正在解析本地 PDF…',
  downloadingPdf: '正在下载并解析 PDF…',
  noPdfUrlError: '这篇论文没有可用的 PDF 链接',
  pdfNotLoadedError: 'PDF 尚未加载',
  noPdfReaderNotice:
    '该论文暂无可用的 PDF 链接，可在右侧查看摘要或进行基于摘要的审稿。',
  resizeAiPanelAria: '调整 AI 面板宽度（双击恢复默认）',
  prevPage: '上一页',
  nextPage: '下一页',
  pageNumberAria: '页码',
  findAction: '查找',
  findTooltip: '文内搜索（Cmd/Ctrl+F）',
  zoomOutAria: '缩小',
  resetZoomTitle: '重置缩放',
  zoomInAria: '放大',
  fitWidth: '适宽',
  fitWidthTitle: '适应窗口宽度',
  pdfSearchPlaceholder:
    '在 PDF 内搜索关键词…（Enter 查找 / 下一个，Shift+Enter 上一个）',
  pdfSearching: '搜索中…',
  pdfSearchMatches: (current, pages, total) =>
    `${current}/${pages} 页（共 ${total} 处）`,
  pdfSearchNoMatches: '无匹配',
  prevMatchAria: '上一个匹配页',
  nextMatchAria: '下一个匹配页',
  closeFindAria: '关闭查找',
  rendering: '渲染中…',
  pdfCanvasError: '无法创建 PDF 画布',
  pdfModeOriginal: '原文',
  pdfModeOverlay: '原版译文',
  pdfModeBilingual: '双语对照',
  translateAllPages: '翻译全文',
  translateAllProgress: (done, total) => `翻译中 ${done}/${total}`,
  translatedPagesBadge: (done, total) => `已译 ${done}/${total} 页`,
  translatingPageNotice: (page) => `正在翻译第 ${page} 页…`,
  retranslatePageBtn: '重译本页',
  clearPageTranslationsBtn: '清除译文缓存',
  pdfPageBadge: (page) => `第 ${page} 页`,
  translateEngineFast: '极速（免 Key）',
  translateEngineLlm: 'AI 精翻',
  translateEngineFastTitle: '批量极速神经翻译（每页 1-2 次请求防限流，自动多源兜底）',
  translateEngineLlmTitle: '使用指定大模型逐段流式精翻（可单独选高速模型如 MiniMax）',
  translateEngineAria: '选择 PDF 翻译引擎',
  translateEngineProviderOption: (name) => `AI · ${name}`,

  tabChat: '问答',
  tabSummary: '分析',
  tabReview: '审稿',
  tabNotes: '笔记',
  saveExcerpt: '摘录笔记',
  notesExportBtn: '导出精读 MD',
  notesCount: (count) => `${count} 条笔记`,
  notesQuoteLabel: '摘录原文',
  notesClearQuote: '清除摘录',
  notesPlaceholder: '写下批注、公式理解或复现要点…（Cmd/Ctrl+Enter 保存）',
  notesSaveBtn: '保存笔记',
  notesSavingBtn: '保存中…',
  notesAttachPage: (page) => `关联第 ${page} 页`,
  notesEmpty: '还没有笔记。选中 PDF 文字后可点击「摘录笔记」，或在上方直接记录。',
  notesJumpToPage: (page) => `第 ${page} 页`,
  notesJumpToPageTitle: (page) => `跳转到第 ${page} 页`,
  notesDeleteBtn: '删除',
  notesLoading: '正在加载笔记…',
  retrySummary: '重试分析',
  noSummaryYet: '尚未生成分析。',
  scopeCurrentPage: '当前页',
  scopeFullPaper: '全文',
  scopePageIndicator: (page) => `第 ${page} 页`,
  scopeFullIndicator: '全文（超长时截断）',
  clearChat: '清空',
  chatEmptyHint: '基于 PDF 内容提问。选中文字后可以让 AI 解释或翻译。',
  translationLabel: '译文',
  translationTruncated: '原文过长，已截断',
  copied: '已复制',
  copy: '复制',
  modelLabel: (model) => `模型 ${model}`,
  thinking: '思考中…',
  contextTruncatedNotice: (chars) =>
    `上下文较长，已省略中间部分（发送 ${chars ?? 0} 字符）`,
  selectionCount: (chars) => `已选中 ${chars} 字符`,
  translating: '翻译中…',
  translate: '翻译',
  explainSelection: '解释选中内容',
  extractingFullText: (done, total) => `正在提取全文… ${done}/${total} 页`,
  askCurrentPagePlaceholder: '基于当前页提问…（Enter 发送）',
  askFullPaperPlaceholder: '基于全文提问…（Enter 发送）',
  pdfLoadingQaDisabled: 'PDF 加载中，问答暂不可用',
  sendProviderNotice: '内容会发送到当前模型服务商',
  send: '发送',
  stoppedGeneration: '已停止生成',
  stoppedTranslation: '已停止翻译',
  noPdfTextError:
    '没有可用的 PDF 文本。该 PDF 可能是扫描版，或文本尚未提取完成。',
  explainSelectionPrompt: '请解释这段选中内容的含义和在论文中的作用。',

  personaMeta: (persona) => {
    switch (persona) {
      case 'rigor':
        return { label: '严谨性', subtitle: '方法、消融与证据匹配' };
      case 'repro':
        return { label: '可复现性', subtitle: '数据、代码与实验细节' };
      case 'insight':
        return { label: '洞察力', subtitle: '创新性、差异化与价值' };
    }
  },
  stanceLabel: (stance) => {
    switch (stance) {
      case 'support':
        return '支持';
      case 'borderline':
        return '中立';
      case 'oppose':
        return '反对';
    }
  },
  verdictLabel: (verdict) => {
    const s = (stance: Stance) => zh.stanceLabel(stance);
    switch (verdict.kind) {
      case 'consensus':
        return `共识 · ${s(verdict.stance)}`;
      case 'majority':
        return `多数 · ${s(verdict.stance)}`;
      case 'split':
        return '存在分歧';
      case 'incomplete':
        return '评审不完整';
    }
  },
  reviewScopeFull: '全文审稿',
  reviewScopeAbstract: '仅摘要预审 · 置信度 ≤ 70',
  reviewIntroTagline: '从严谨性 / 可复现性 / 洞察力挑刺并核对原文',
  rerunFullReview: '重新全文审稿',
  upgradeFullReview: '升级为全文重审',
  startFullReview: '开始全文审稿',
  rerunAbstractReview: '重审摘要',
  abstractOnlyReview: '仅凭摘要预审',
  copyReport: '复制报告',
  reviewRunningParallel: '正在从严谨性、可复现性、洞察力三个视角并行审稿…',
  reviewEmptyPdfReady:
    'PDF 已就绪，点击右上角「开始全文审稿」即可并排对照原文检查最脆弱主张、方法漏洞与复现风险。',
  reviewEmptyPdfLoading:
    'PDF 正在加载，完成后可一键全文审稿；也可以先点击「仅凭摘要预审」。',
  reviewEmptyNoPdf:
    '当前无可用 PDF，可点击「仅凭摘要预审」快速评估摘要层面的风险与疑点。',
  reviewNoPdfTextError:
    'PDF 中未提取到可用文本（可能是扫描版），请改用「仅凭摘要预审」。',
  failedBadge: '失败',
  riskiestClaim: '最脆弱主张',
  verifyInQa: '去问答核实',
  verifyClaimPrompt: (claim) =>
    `请结合全文核实这一审稿质疑，并指出原文证据是否充分：「${claim}」`,
  concernsHeading: '核心疑虑',
  strengthsHeading: '主要优点',
  wouldChangeMindLabel: '何种证据会改变判断：',
  reviewReportTitle: (title) => `# 审稿报告：${title}`,
  reviewReportVerdict: '结论',
  reviewReportScope: '审稿范围',
  reviewReportModel: '模型',
  reviewReportNoResult: '无结果',
  reviewReportFailed: (message) => `失败：${message}`,
  reviewReportStanceLine: (stance, confidence) =>
    `- **立场**：${stance}（置信度 ${confidence}%）`,
  reviewReportSummary: '总评',

  settingsSubtitle: '模型服务、网络与检索源配置。',
  close: '关闭',
  modelServices: '模型服务',
  dragToReorder: '可拖拽排序',
  dragHandleTitle: '按住拖拽调整顺序',
  unnamedProvider: '未命名服务商',
  cliDefaultModel: 'CLI 默认模型',
  modelUnset: '未设置模型',
  localCliBadge: '本地 CLI',
  configuredBadge: '已配置',
  unconfiguredBadge: '未配置',
  activeBadge: '当前',
  addProvider: '＋ 新增服务商',
  newProviderName: '新服务商',
  otherSection: '其他',
  generalTitle: '通用',
  languageCardTitle: '界面语言',
  languageCardDesc: '切换应用界面显示语言，修改后立即生效。',
  interfaceLanguageLabel: '显示语言',
  interfaceLanguageDesc: '控制导航、阅读器工具栏、摘要与审稿面板的显示语言。',
  translationLanguageLabel: '翻译目标语言',
  translationLanguageDesc:
    '控制 PDF 原版全文翻译与划词翻译的目标语言，首次启动自动感应系统语言。',
  translationLanguageName: (lang) => {
    switch (lang) {
      case 'zh-CN':
        return '简体中文';
      case 'zh-TW':
        return '繁體中文';
      case 'en':
        return 'English';
      case 'ja':
        return '日本語';
      case 'ko':
        return '한국어';
      case 'de':
        return 'Deutsch';
      case 'fr':
        return 'Français';
      case 'es':
        return 'Español';
    }
  },
  languageZhOption: '简体中文',
  languageEnOption: 'English',
  appearanceCardTitle: '界面样式',
  appearanceCardDesc: '在浅色、深色、护眼纸感或跟随系统之间切换，立即生效。',
  themeModeLabel: (mode) => {
    switch (mode) {
      case 'light':
        return '浅色';
      case 'dark':
        return '深色';
      case 'paper':
        return '护眼纸感';
      default:
        return '跟随系统';
    }
  },
  switchThemeTooltip: (currentLabel) => `切换界面样式（当前：${currentLabel}）`,
  generalFooterHint: '语言与界面样式修改后立即生效。',
  networkTitle: '网络',
  academicDirectLabel: '学术源直连',
  systemProxyLabel: '跟随系统代理',
  academicSourceCardTitle: '学术检索源',
  academicSourceCardDesc: '控制 arXiv 与 OpenAlex 请求是否绕过系统代理。',
  academicDirectOptionDesc:
    'arXiv / OpenAlex 绕过系统代理直连；模型请求与 PDF 下载仍走代理。',
  directOption: '直连',
  whenDirectTitle: '什么时候需要直连',
  whenDirectDesc: '仅影响学术检索源，不改变模型与 PDF 下载的网络路径。',
  whenDirectBody:
    '代理出口被 arXiv 或 OpenAlex 限流（HTTP 429）时可切换为直连；修改立即生效并写入 settings.json。若你的网络必须依赖代理才能访问学术源，请保持「跟随系统代理」。',
  loading: '加载中…',
  selectOrAddProvider: '选择或新增一个服务商。',
  activeNowPill: '✓ 当前使用中',
  activeProviderDesc: '摘要、问答、翻译与审稿均将使用此服务。',
  inactiveProviderDesc: '点击右侧按钮切换为此服务，保存后生效。',
  setActivePrimaryBtn: '★ 设为当前服务',
  providerCardTitle: '服务商',
  providerCardDesc: '选择预设或自定义，名称仅用于本地区分。',
  providerPresetLabel: 'Provider 预设',
  providerPresetName: (_id, fallback) => fallback,
  nameLabel: '名称',
  namePlaceholder: '例如：MiniMax',
  cliCardTitle: '本地 CLI',
  cliCardDesc:
    '直接调用本机已登录的 CLI。默认禁用工具调用并在隔离空目录运行，防止 PDF 提示词注入。',
  connectionCardTitle: '连接',
  connectionCardDesc: 'Base URL 指向 OpenAI 兼容端点；API Key 只写不读。',
  cliCommandLabel: 'CLI 命令或绝对路径',
  baseUrlLabel: 'Base URL',
  apiKeyLabel: 'API Key',
  apiKeySavedPlaceholder: '已保存，留空则不修改',
  apiKeyPastePlaceholder: '粘贴 API Key',
  hide: '隐藏',
  show: '显示',
  cancelClearKey: '取消清除已保存的 Key',
  clearSavedKey: '清除已保存的 Key',
  clearKeyHint: '保存后将删除该服务商的 key',
  modelCardTitle: '模型',
  modelCardDescCli:
    '可选覆盖模型名，留空则使用该 CLI 的默认模型。点击「测试连接」验证本机 CLI 与登录态。',
  modelCardDescHttp: '选择服务商提供的模型，或手动填写模型 ID。',
  modelFieldCli: '模型（可选）',
  modelFieldHttp: '模型',
  modelPlaceholderCli: '留空则使用 CLI 默认模型',
  modelPlaceholderHttp: '手动输入模型 ID',
  fetchingModels: '拉取中…',
  commonModelsBtn: '常用模型',
  fetchModelsBtn: '拉取模型',
  testConnectionBtn: '测试连接',
  fetchedModelsCount: (count) =>
    `已获取 ${count} 个模型，可直接选择或手动输入`,
  testingConnection: '正在测试连接…',
  connectionOk: (latencyMs, model) => `连接成功 · ${latencyMs} ms · ${model}`,
  advancedCompat: '高级兼容性',
  jsonModeLabel: 'JSON 模式',
  followPreset: (detail) => `跟随预设（${detail}）`,
  enabled: '开启',
  disabled: '关闭',
  maxTokensFieldLabel: 'max tokens 字段',
  thinkingModeLabel: 'Thinking 模式',
  thinkingModeValue: (mode) => {
    switch (mode) {
      case 'disabled':
        return '禁用';
      case 'adaptive':
        return '自适应';
      default:
        return '默认（不发送）';
    }
  },
  thinkingFormatLabel: 'Thinking 参数格式',
  temperatureLabel: 'Temperature 参数',
  temperatureAuto: '自动（推理模型默认省略）',
  temperatureAlways: '始终发送',
  temperatureNever: '不发送',
  deleteProviderBtn: '删除此服务商',
  networkFooterHint: '网络设置修改后立即生效。',
  savedNotice: '已保存',
  unsavedBadge: '未保存',
  unsavedChangesConfirm: '有尚未保存的配置更改，确定放弃并关闭吗？',
  discardAndClose: '放弃并关闭',
  keepEditing: '继续编辑',
  cliFooterHint: '本地 CLI 复用本机登录态，默认禁用工具调用。',
  httpFooterHint: 'API key 保存在本机 credentials.json，不会写入日志。',
  saving: '保存中',
  save: '保存',
};

const en: Messages = {
  checking: 'Checking…',
  notInTauri: 'Not running inside Tauri — launch with pnpm app:dev',
  unconfiguredModel: 'No model configured',
  currentModelTooltip: 'Active model provider',
  settings: 'Settings',
  switchLanguageTooltip: '切换为中文',
  navFeed: 'Feed',
  navTrending: 'Top',
  navSearch: 'Search',
  navLibrary: 'Library',
  interestsHeading: 'Interests',
  allInterests: 'All interests',
  removeInterestAria: (interest) => `Remove interest ${interest}`,
  addInterestPlaceholder: 'Topic / cat:cs.CV / author:…',
  addInterestHint: 'Supports topics, cat:cs.CV, author:Name',
  maxInterestsHint: (max) => `Up to ${max} topics`,
  openLocalPdf: 'Open local PDF',
  localPdfTooLarge: 'Local PDF exceeds the 32 MiB limit.',
  localPdfInvalid: 'The selected file is not a valid PDF.',
  localPdfFallbackTitle: 'Local PDF',
  localPdfCategory: 'Local file',

  searchPlaceholder: 'Search papers… (e.g. diffusion models)',
  searching: 'Searching',
  searchAction: 'Search',
  translatedQueryPrefix: 'Searched with English keywords: ',
  cjkWithoutLlmHint:
    'No LLM configured; searched with the original CJK query (results may be sparse).',
  searchEmpty: 'No results yet. Enter keywords and press Enter.',
  loadingMore: 'Loading…',
  loadMoreResults: 'Load more results',
  libraryFilterLabel: (filter) =>
    filter === 'all' ? 'All' : filter === 'saved' ? 'Saved' : 'Read',
  librarySearchPlaceholder: 'Full-text search local library…',
  libraryLoading: 'Loading library…',
  libraryEmptyMatch: 'No matching papers in your local library.',
  libraryEmptyDefault:
    'No papers yet. Opened or bookmarked papers are archived here automatically.',
  feedNoInterestsHint: 'Add an interest on the left to get started',
  feedSubtitle: (count, source, updatedAt) =>
    `Latest first · ${count} ${count === 1 ? 'topic' : 'topics'}${
      source ? ` · ${source}` : ''
    }${updatedAt ? ` · updated ${updatedAt}` : ''}`,
  unreadOnly: 'Unread only',
  refresh: 'Refresh',
  retry: 'Retry',
  feedEmptyNoInterests: 'No interests yet. Add a topic on the left.',
  feedEmptyAllRead:
    'All loaded papers have been read. Load more below to continue.',
  feedEmptyNoMatches: 'No recent matching papers found.',
  feedLoading: 'Loading feed…',
  loadMore: 'Load more',
  noMoreItems: 'No more papers',

  trendingPeriodLabel: (period) =>
    period === 'day' ? 'Daily' : period === 'week' ? 'Weekly' : 'Monthly',
  trendingSourceLabel: (source) =>
    source === 'hugging_face' ? 'HF Daily' : 'OpenAlex Cited',
  trendingSubtitle: (count, windowLabel) =>
    `${count} top papers${windowLabel ? ` · ${windowLabel}` : ''}`,
  trendingLoading: 'Loading top papers…',
  trendingEmpty: 'No trending papers in this window. Try another period or source.',
  trendingUpvotesTitle: 'Hugging Face upvotes',
  trendingStarsTitle: 'GitHub stars',
  trendingCitationsTitle: 'OpenAlex citations',
  citationsHeading: 'Citation Graph',
  loadCitations: 'Load citations',
  loadingCitations: 'Fetching citations…',
  citationsSummaryMeta: (citedBy, refsTotal) =>
    `${citedBy ?? 0} citations · ${refsTotal} references`,
  citingPapersTab: (count) => `Cited by (${count})`,
  referencedPapersTab: (count) => `References (${count})`,
  citationsNotIndexed:
    'OpenAlex has not indexed citation data for this paper yet (very recent papers may take a few days).',
  citationsEmptyList: 'No related papers found in this direction.',
  citationsIdleHint:
    'Fetch foundational references and follow-up citing papers on demand from OpenAlex.',
  backToPreviousPaper: '← Back to previous paper',

  savedBadge: 'Saved',
  etAl: ' et al.',
  readBadge: 'Read',
  selectPaperPrompt: 'Select a paper to inspect its analysis.',
  sourceDisplayName: (source) =>
    source === 'arxiv' ? 'arXiv' : source === 'openalex' ? 'OpenAlex' : 'Local PDF',
  sourceLabel: (source) => `Source: ${source}`,
  startReading: 'Read PDF',
  reviewPerspective: 'Critical Review',
  savedAction: 'Saved ★',
  saveAction: 'Save',
  markUnread: 'Mark unread',
  markRead: 'Mark read',
  copiedLink: 'Link copied',
  copyLink: 'Copy link',
  copiedBibtex: 'BibTeX copied',
  copyBibtex: 'Copy BibTeX',
  copiedMarkdown: 'MD copied',
  exportMarkdown: 'Export MD',
  saveMarkdownFile: 'Save .md',
  savedMarkdownFile: 'Saved .md',
  mdPreviewTitle: 'Markdown Export Preview',
  mdPreviewRenderedTab: 'Preview',
  mdPreviewSourceTab: 'Source',
  mdPreviewFrontmatter: 'Frontmatter',
  mdPreviewFilenameLabel: 'Filename',
  mdPreviewStats: (chars, lines) => `${lines} lines · ${chars} chars`,
  mdPreviewCopyBtn: 'Copy Markdown',
  mdPreviewDownloadBtn: 'Download .md',
  copyFailed: 'Copy failed — select text manually',
  removeFromLibrary: 'Remove from library',
  notesSectionHeading: 'Excerpts & Notes',
  lastReadPage: (page) => `Last read p. ${page}`,
  mdSummaryHeading: 'Summary',
  mdDetailedHeading: 'Detailed Analysis',
  mdKeyPointsHeading: 'Key Points',
  mdReviewHeading: 'Critical Review',
  mdNotesHeading: 'Excerpts & Notes',
  mdBibtexHeading: 'BibTeX',
  mdPageLabel: (page) => `Page ${page}`,
  noPdfAvailable: 'No PDF link is available for this paper.',
  localPdfNoAbstractHint:
    'Local PDFs have no metadata abstract. Open the reader for full-text Q&A, review, or translation.',
  abstractHeading: 'Abstract',
  llmAnalysisHeading: 'LLM Analysis',
  stop: 'Stop',
  reanalyze: 'Re-analyze',
  generateSummary: 'Generate summary',
  analyzing: 'Analyzing…',
  openSettings: 'Settings',
  summaryMeta: (model, promptVersion) => `Model ${model} · prompt ${promptVersion}`,

  readerAriaLabel: 'Paper reader',
  outline: 'Outline',
  localPdfTag: 'Local PDF',
  pageProgress: (page, total) => `Page ${page} / ${total}`,
  closeReaderAria: 'Close reader',
  parsingLocalPdf: 'Parsing local PDF…',
  downloadingPdf: 'Downloading & parsing PDF…',
  noPdfUrlError: 'No PDF link is available for this paper',
  pdfNotLoadedError: 'PDF is not loaded yet',
  noPdfReaderNotice:
    'No PDF link is available for this paper. You can still view the summary or run an abstract-only review on the right.',
  resizeAiPanelAria: 'Resize AI panel (double-click to reset)',
  prevPage: 'Prev',
  nextPage: 'Next',
  pageNumberAria: 'Page number',
  findAction: 'Find',
  findTooltip: 'Find in PDF (Cmd/Ctrl+F)',
  zoomOutAria: 'Zoom out',
  resetZoomTitle: 'Reset zoom',
  zoomInAria: 'Zoom in',
  fitWidth: 'Fit width',
  fitWidthTitle: 'Fit to window width',
  pdfSearchPlaceholder:
    'Find in PDF… (Enter for next, Shift+Enter for previous)',
  pdfSearching: 'Searching…',
  pdfSearchMatches: (current, pages, total) =>
    `${current}/${pages} pages (${total} matches)`,
  pdfSearchNoMatches: 'No matches',
  prevMatchAria: 'Previous matching page',
  nextMatchAria: 'Next matching page',
  closeFindAria: 'Close find bar',
  rendering: 'Rendering…',
  pdfCanvasError: 'Failed to initialize PDF canvas',
  pdfModeOriginal: 'Original',
  pdfModeOverlay: 'Translated',
  pdfModeBilingual: 'Bilingual',
  translateAllPages: 'Translate all',
  translateAllProgress: (done, total) => `Translating ${done}/${total}`,
  translatedPagesBadge: (done, total) => `${done}/${total} translated`,
  translatingPageNotice: (page) => `Translating p. ${page}…`,
  retranslatePageBtn: 'Retranslate page',
  clearPageTranslationsBtn: 'Clear translation cache',
  pdfPageBadge: (page) => `Page ${page}`,
  translateEngineFast: 'Fast (Free)',
  translateEngineLlm: 'AI',
  translateEngineFastTitle:
    'Batched neural translation (1-2 requests/page with automatic fallback)',
  translateEngineLlmTitle:
    'Streaming translation via a chosen LLM provider (fast HTTP API recommended)',
  translateEngineAria: 'Select PDF translation engine',
  translateEngineProviderOption: (name) => `AI · ${name}`,

  tabChat: 'Q&A',
  tabSummary: 'Summary',
  tabReview: 'Review',
  tabNotes: 'Notes',
  saveExcerpt: 'Save excerpt',
  notesExportBtn: 'Export MD',
  notesCount: (count) => `${count} ${count === 1 ? 'note' : 'notes'}`,
  notesQuoteLabel: 'Quoted excerpt',
  notesClearQuote: 'Clear excerpt',
  notesPlaceholder: 'Write annotations, derivations, or takeaways… (Cmd/Ctrl+Enter to save)',
  notesSaveBtn: 'Save note',
  notesSavingBtn: 'Saving…',
  notesAttachPage: (page) => `Attach p. ${page}`,
  notesEmpty:
    'No notes yet. Select text in the PDF and click "Save excerpt", or write a note above.',
  notesJumpToPage: (page) => `p. ${page}`,
  notesJumpToPageTitle: (page) => `Jump to page ${page}`,
  notesDeleteBtn: 'Delete',
  notesLoading: 'Loading notes…',
  retrySummary: 'Retry analysis',
  noSummaryYet: 'No analysis generated yet.',
  scopeCurrentPage: 'Current page',
  scopeFullPaper: 'Full paper',
  scopePageIndicator: (page) => `Page ${page}`,
  scopeFullIndicator: 'Full text (truncated if long)',
  clearChat: 'Clear',
  chatEmptyHint:
    'Ask grounded questions about this PDF. Select text to explain or translate.',
  translationLabel: 'Translation',
  translationTruncated: 'Source text was long and truncated',
  copied: 'Copied',
  copy: 'Copy',
  modelLabel: (model) => `Model ${model}`,
  thinking: 'Thinking…',
  contextTruncatedNotice: (chars) =>
    `Context was long; middle omitted (${chars ?? 0} chars sent)`,
  selectionCount: (chars) => `${chars} chars selected`,
  translating: 'Translating…',
  translate: 'Translate',
  explainSelection: 'Explain selection',
  extractingFullText: (done, total) =>
    `Extracting full text… ${done}/${total} pages`,
  askCurrentPagePlaceholder: 'Ask about this page… (Enter to send)',
  askFullPaperPlaceholder: 'Ask about the full paper… (Enter to send)',
  pdfLoadingQaDisabled: 'Q&A unavailable while PDF is loading',
  sendProviderNotice: 'Sent to your active model provider',
  send: 'Send',
  stoppedGeneration: 'Generation stopped',
  stoppedTranslation: 'Translation stopped',
  noPdfTextError:
    'No extractable PDF text found. This PDF may be scanned or still loading.',
  explainSelectionPrompt:
    'Explain the meaning of this selected excerpt and its role in the paper.',

  personaMeta: (persona) => {
    switch (persona) {
      case 'rigor':
        return { label: 'Rigor', subtitle: 'Methods, ablations & evidence' };
      case 'repro':
        return {
          label: 'Reproducibility',
          subtitle: 'Data, code & experimental detail',
        };
      case 'insight':
        return {
          label: 'Insight',
          subtitle: 'Novelty, differentiation & value',
        };
    }
  },
  stanceLabel: (stance) => {
    switch (stance) {
      case 'support':
        return 'Support';
      case 'borderline':
        return 'Borderline';
      case 'oppose':
        return 'Oppose';
    }
  },
  verdictLabel: (verdict) => {
    const s = (stance: Stance) => en.stanceLabel(stance);
    switch (verdict.kind) {
      case 'consensus':
        return `Consensus · ${s(verdict.stance)}`;
      case 'majority':
        return `Majority · ${s(verdict.stance)}`;
      case 'split':
        return 'Split';
      case 'incomplete':
        return 'Incomplete';
    }
  },
  reviewScopeFull: 'Full-text review',
  reviewScopeAbstract: 'Abstract-only · confidence <= 70',
  reviewIntroTagline:
    'Audit rigor, reproducibility & insight side by side with the PDF',
  rerunFullReview: 'Re-run full review',
  upgradeFullReview: 'Upgrade to full review',
  startFullReview: 'Start full review',
  rerunAbstractReview: 'Re-run abstract review',
  abstractOnlyReview: 'Abstract-only review',
  copyReport: 'Copy report',
  reviewRunningParallel:
    'Running parallel review across rigor, reproducibility, and insight…',
  reviewEmptyPdfReady:
    'PDF is ready. Click "Start full review" above to audit riskiest claims, methodological gaps, and reproducibility risks.',
  reviewEmptyPdfLoading:
    'PDF is loading. Wait for full-text review or start with "Abstract-only review".',
  reviewEmptyNoPdf:
    'No PDF available. Click "Abstract-only review" for a quick abstract-level risk check.',
  reviewNoPdfTextError:
    'No extractable text found in PDF (possibly scanned). Use "Abstract-only review" instead.',
  failedBadge: 'Failed',
  riskiestClaim: 'Riskiest claim',
  verifyInQa: 'Verify in Q&A',
  verifyClaimPrompt: (claim) =>
    `Verify this review concern against the full text and check whether the paper provides sufficient evidence: "${claim}"`,
  concernsHeading: 'Key concerns',
  strengthsHeading: 'Strengths',
  wouldChangeMindLabel: 'What would change this judgment: ',
  reviewReportTitle: (title) => `# Critical Review: ${title}`,
  reviewReportVerdict: 'Verdict',
  reviewReportScope: 'Scope',
  reviewReportModel: 'Model',
  reviewReportNoResult: 'No result',
  reviewReportFailed: (message) => `Failed: ${message}`,
  reviewReportStanceLine: (stance, confidence) =>
    `- **Stance**: ${stance} (confidence ${confidence}%)`,
  reviewReportSummary: 'Summary',

  settingsSubtitle: 'Model providers, network, and academic sources.',
  close: 'Close',
  modelServices: 'Providers',
  dragToReorder: 'Drag to reorder',
  dragHandleTitle: 'Drag to reorder providers',
  unnamedProvider: 'Unnamed provider',
  cliDefaultModel: 'CLI default model',
  modelUnset: 'No model set',
  localCliBadge: 'Local CLI',
  configuredBadge: 'Ready',
  unconfiguredBadge: 'No key',
  activeBadge: 'Active',
  addProvider: '+ Add provider',
  newProviderName: 'New provider',
  otherSection: 'Other',
  generalTitle: 'General',
  languageCardTitle: 'Language',
  languageCardDesc: 'Switch the interface language; changes apply immediately.',
  interfaceLanguageLabel: 'Display language',
  interfaceLanguageDesc:
    'Applies to navigation, PDF reader controls, summaries, reviews, and settings.',
  translationLanguageLabel: 'Translation language',
  translationLanguageDesc:
    'Target language for PDF page and selection translation (auto-detected on first launch).',
  translationLanguageName: (lang) => {
    switch (lang) {
      case 'zh-CN':
        return 'Simplified Chinese';
      case 'zh-TW':
        return 'Traditional Chinese';
      case 'en':
        return 'English';
      case 'ja':
        return 'Japanese';
      case 'ko':
        return 'Korean';
      case 'de':
        return 'German';
      case 'fr':
        return 'French';
      case 'es':
        return 'Spanish';
    }
  },
  languageZhOption: 'Simplified Chinese (简体中文)',
  languageEnOption: 'English',
  appearanceCardTitle: 'Appearance',
  appearanceCardDesc:
    'Choose System, Light, Dark, or Warm Paper; changes apply immediately.',
  themeModeLabel: (mode) => {
    switch (mode) {
      case 'light':
        return 'Light';
      case 'dark':
        return 'Dark';
      case 'paper':
        return 'Warm Paper';
      default:
        return 'System';
    }
  },
  switchThemeTooltip: (currentLabel) =>
    `Switch appearance (current: ${currentLabel})`,
  generalFooterHint: 'Language and appearance changes take effect immediately.',
  networkTitle: 'Network',
  academicDirectLabel: 'Direct academic access',
  systemProxyLabel: 'Follow system proxy',
  academicSourceCardTitle: 'Academic sources',
  academicSourceCardDesc:
    'Choose whether arXiv and OpenAlex bypass the system proxy.',
  academicDirectOptionDesc:
    'Connect directly to arXiv / OpenAlex; LLM calls and PDF downloads still follow the proxy.',
  directOption: 'Direct',
  whenDirectTitle: 'When to use direct mode',
  whenDirectDesc:
    'Only affects academic search sources, not LLM calls or PDF downloads.',
  whenDirectBody:
    'Switch to direct mode if your proxy exit IP is rate-limited (HTTP 429) by arXiv or OpenAlex. Changes apply immediately and persist to settings.json.',
  loading: 'Loading…',
  selectOrAddProvider: 'Select or add a provider.',
  activeNowPill: '✓ Active now',
  activeProviderDesc:
    'Summaries, Q&A, translations, and reviews will use this provider.',
  inactiveProviderDesc:
    'Click on the right to switch to this provider, then save.',
  setActivePrimaryBtn: '★ Set as active',
  providerCardTitle: 'Provider',
  providerCardDesc: 'Choose a preset or custom setup; name is local only.',
  providerPresetLabel: 'Provider preset',
  providerPresetName: (id, fallback) => {
    switch (id) {
      case 'deepseek':
        return 'DeepSeek';
      case 'openai':
        return 'OpenAI';
      case 'minimax':
        return 'MiniMax';
      case 'claude_cli':
        return 'Claude Code CLI (Local)';
      case 'codex_cli':
        return 'Codex CLI (Local)';
      case 'gemini_cli':
        return 'Antigravity CLI / agy (Local)';
      case 'custom':
        return 'Custom provider';
      default:
        return fallback;
    }
  },
  nameLabel: 'Name',
  namePlaceholder: 'e.g. MiniMax',
  cliCardTitle: 'Local CLI',
  cliCardDesc:
    'Invokes your locally signed-in CLI. Tools are disabled/restricted in an empty sandbox dir to guard against PDF prompt injection.',
  connectionCardTitle: 'Connection',
  connectionCardDesc:
    'OpenAI-compatible base URL; API keys are write-only and never returned.',
  cliCommandLabel: 'CLI command or path',
  baseUrlLabel: 'Base URL',
  apiKeyLabel: 'API Key',
  apiKeySavedPlaceholder: 'Saved — leave blank to keep unchanged',
  apiKeyPastePlaceholder: 'Paste API Key',
  hide: 'Hide',
  show: 'Show',
  cancelClearKey: 'Cancel clearing saved key',
  clearSavedKey: 'Clear saved key',
  clearKeyHint: 'Will delete the stored key upon saving',
  modelCardTitle: 'Model',
  modelCardDescCli:
    'Optional model override; leave blank for the CLI default. Click "Test connection" to verify the binary and login.',
  modelCardDescHttp: 'Pick a model exposed by the provider or enter a model ID.',
  modelFieldCli: 'Model (optional)',
  modelFieldHttp: 'Model',
  modelPlaceholderCli: 'Leave blank for CLI default',
  modelPlaceholderHttp: 'Enter model ID',
  fetchingModels: 'Fetching…',
  commonModelsBtn: 'Models',
  fetchModelsBtn: 'Fetch models',
  testConnectionBtn: 'Test connection',
  fetchedModelsCount: (count) =>
    `Loaded ${count} models — pick from the list or type manually`,
  testingConnection: 'Testing connection…',
  connectionOk: (latencyMs, model) => `Connected · ${latencyMs} ms · ${model}`,
  advancedCompat: 'Advanced compatibility',
  jsonModeLabel: 'JSON mode',
  followPreset: (detail) => `Preset (${detail})`,
  enabled: 'On',
  disabled: 'Off',
  maxTokensFieldLabel: 'max tokens field',
  thinkingModeLabel: 'Thinking mode',
  thinkingModeValue: (mode) => {
    switch (mode) {
      case 'disabled':
        return 'Disabled';
      case 'adaptive':
        return 'Adaptive';
      default:
        return 'Default (omitted)';
    }
  },
  thinkingFormatLabel: 'Thinking format',
  temperatureLabel: 'Temperature',
  temperatureAuto: 'Auto (omitted for reasoning models)',
  temperatureAlways: 'Always send',
  temperatureNever: 'Never send',
  deleteProviderBtn: 'Delete provider',
  networkFooterHint: 'Network changes take effect immediately.',
  savedNotice: 'Saved',
  unsavedBadge: 'Unsaved',
  unsavedChangesConfirm:
    'You have unsaved configuration changes. Discard them and close?',
  discardAndClose: 'Discard & close',
  keepEditing: 'Keep editing',
  cliFooterHint:
    'Local CLI reuses your local login with tool execution restricted.',
  httpFooterHint:
    'API keys are stored privately in credentials.json and never logged.',
  saving: 'Saving',
  save: 'Save',
};

export const messages: Record<Locale, Messages> = { zh, en };
