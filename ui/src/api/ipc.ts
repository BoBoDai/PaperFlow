/**
 * IPC wrapper: the frontend's sole channel into Rust.
 *
 * Components call these typed wrappers instead of importing `@tauri-apps/api`
 * directly.
 */

import { Channel, invoke } from '@tauri-apps/api/core';
import type {
  CitationGraph,
  ConnectionTestResult,
  FeedPage,
  LibraryFilter,
  LibraryPaper,
  LlmModelList,
  LlmProbeInput,
  LlmSettingsInput,
  LlmSettingsView,
  OutputLanguage,
  PageTranslation,
  PageTranslationEngine,
  Paper,
  PaperNote,
  PaperState,
  ProviderProfileInfo,
  QaRequest,
  QaResponse,
  ReviewContext,
  ReviewRequest,
  ReviewResult,
  SearchResponse,
  Source,
  Summary,
  TranslatePageRequest,
  TranslateRequest,
  TranslatedBlock,
  Translation,
  TranslationLanguage,
  TrendingPeriod,
  TrendingResponse,
  TrendingSource,
} from '../types';

let requestCounter = 0;

export function nextRequestId(prefix: string): string {
  requestCounter += 1;
  return `${prefix}-${Date.now()}-${requestCounter}`;
}

export async function cancelRequest(requestId: string): Promise<boolean> {
  if (!requestId) return false;
  try {
    return await invoke<boolean>('cancel_request', { requestId });
  } catch {
    return false;
  }
}

/** True when running inside the Tauri desktop shell (false in a plain browser). */
export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export async function health(): Promise<string> {
  return invoke<string>('health');
}

export async function searchPapers(
  query: string,
  limit = 10,
): Promise<SearchResponse> {
  return invoke<SearchResponse>('search_papers', { query, limit });
}

export async function browseFeed(
  interests: string[],
  offset = 0,
  limit = 12,
  source: Source | null = null,
): Promise<FeedPage> {
  return invoke<FeedPage>('browse_feed', { interests, offset, limit, source });
}

export async function fetchTrendingPapers(
  source: TrendingSource,
  period: TrendingPeriod,
  limit = 30,
): Promise<TrendingResponse> {
  return invoke<TrendingResponse>('fetch_trending_papers', {
    source,
    period,
    limit,
  });
}

export async function fetchPaperCitations(
  paper: Paper,
  limit = 15,
): Promise<CitationGraph> {
  return invoke<CitationGraph>('fetch_paper_citations', { paper, limit });
}

export async function summarizePaperStream(
  paper: Paper,
  onDelta: (delta: string) => void,
  requestId?: string,
  language: OutputLanguage = 'zh',
): Promise<Summary> {
  const channel = new Channel<string>();
  channel.onmessage = onDelta;

  return invoke<Summary>('summarize_paper_stream', {
    paper,
    onEvent: channel,
    requestId: requestId ?? null,
    language,
  });
}

export async function getLlmSettings(): Promise<LlmSettingsView> {
  return invoke<LlmSettingsView>('get_llm_settings');
}

export async function saveLlmSettings(
  settings: LlmSettingsInput,
): Promise<LlmSettingsView> {
  return invoke<LlmSettingsView>('save_llm_settings', { settings });
}

export async function getLlmProviderCatalog(): Promise<ProviderProfileInfo[]> {
  return invoke<ProviderProfileInfo[]>('get_llm_provider_catalog');
}

/** Route arXiv/OpenAlex around the system proxy. Persisted in settings.json. */
export async function setAcademicDirect(direct: boolean): Promise<void> {
  return invoke<void>('set_academic_direct', { direct });
}

export async function fetchLlmModels(
  input: LlmProbeInput,
): Promise<LlmModelList> {
  return invoke<LlmModelList>('fetch_llm_models', { input });
}

export async function testLlmConnection(
  input: LlmProbeInput,
): Promise<ConnectionTestResult> {
  return invoke<ConnectionTestResult>('test_llm_connection', { input });
}

export async function askPaperStream(
  request: QaRequest,
  onDelta: (delta: string) => void,
  requestId?: string,
): Promise<QaResponse> {
  const channel = new Channel<string>();
  channel.onmessage = onDelta;

  return invoke<QaResponse>('ask_paper_stream', {
    request,
    onEvent: channel,
    requestId: requestId ?? null,
  });
}

export async function translateTextStream(
  request: TranslateRequest,
  onDelta: (delta: string) => void,
  requestId?: string,
): Promise<Translation> {
  const channel = new Channel<string>();
  channel.onmessage = onDelta;

  return invoke<Translation>('translate_text_stream', {
    request,
    onEvent: channel,
    requestId: requestId ?? null,
  });
}

export async function reviewPaper(
  request: ReviewRequest,
  requestId?: string,
): Promise<ReviewResult> {
  return invoke<ReviewResult>('review_paper', {
    request,
    requestId: requestId ?? null,
  });
}

const pdfRequests = new Map<string, Promise<ArrayBuffer>>();

/**
 * Download a PDF via Rust.
 *
 * When `requestId` is supplied, the download runs as an independently
 * cancellable task (so closing the reader aborts the HTTP stream) and returns
 * the fresh ArrayBuffer directly without an extra copy. Without `requestId`,
 * concurrent downloads of the same URL share one in-flight request and each
 * caller receives an independent `slice(0)` copy.
 */
export async function downloadPdf(
  url: string,
  requestId?: string,
): Promise<ArrayBuffer> {
  if (requestId) {
    return invoke<ArrayBuffer>('download_pdf', {
      url,
      requestId,
    });
  }

  let shared = pdfRequests.get(url);
  if (!shared) {
    shared = invoke<ArrayBuffer>('download_pdf', {
      url,
      requestId: null,
    }).finally(() => {
      pdfRequests.delete(url);
    });
    pdfRequests.set(url, shared);
  }

  const buffer = await shared;
  return buffer.slice(0);
}

export async function toggleSavePaper(paper: Paper): Promise<boolean> {
  return invoke<boolean>('toggle_save_paper', { paper });
}

export async function setPaperRead(paper: Paper, read: boolean): Promise<void> {
  return invoke<void>('set_paper_read', { paper, read });
}

export async function setPaperProgress(
  paper: Paper,
  page: number,
): Promise<void> {
  return invoke<void>('set_paper_progress', { paper, page });
}

export async function getPaperProgress(
  paperId: string,
): Promise<number | null> {
  return invoke<number | null>('get_paper_progress', { paperId });
}

export async function listPaperNotes(paperId: string): Promise<PaperNote[]> {
  return invoke<PaperNote[]>('list_paper_notes', { paperId });
}

export async function addPaperNote(
  paper: Paper,
  page: number | null,
  quote: string,
  note: string,
): Promise<PaperNote> {
  return invoke<PaperNote>('add_paper_note', { paper, page, quote, note });
}

export async function deletePaperNote(noteId: number): Promise<void> {
  return invoke<void>('delete_paper_note', { noteId });
}

export async function getPaperStates(ids: string[]): Promise<PaperState[]> {
  if (ids.length === 0) return [];
  return invoke<PaperState[]>('get_paper_states', { ids });
}

export async function listLibrary(
  filter: LibraryFilter,
  query: string | null = null,
  limit = 100,
): Promise<LibraryPaper[]> {
  return invoke<LibraryPaper[]>('list_library', { filter, query, limit });
}

export async function deleteLibraryPaper(paperId: string): Promise<void> {
  return invoke<void>('delete_library_paper', { paperId });
}

export async function getCachedSummary(
  paperId: string,
  language: OutputLanguage = 'zh',
): Promise<Summary | null> {
  return invoke<Summary | null>('get_cached_summary', { paperId, language });
}

export async function getCachedReview(
  paperId: string,
  context: ReviewContext,
  language: OutputLanguage = 'zh',
): Promise<ReviewResult | null> {
  return invoke<ReviewResult | null>('get_cached_review', {
    paperId,
    context,
    language,
  });
}

export async function getCachedPageTranslations(
  paperId: string,
  language: TranslationLanguage = 'zh-CN',
  engine: PageTranslationEngine = 'fast',
  providerId: string | null = null,
): Promise<PageTranslation[]> {
  return invoke<PageTranslation[]>('get_cached_page_translations', {
    paperId,
    language,
    engine,
    providerId,
  });
}

export async function clearCachedPageTranslations(
  paperId: string,
  language: TranslationLanguage = 'zh-CN',
  engine: PageTranslationEngine = 'fast',
  providerId: string | null = null,
): Promise<void> {
  return invoke<void>('clear_cached_page_translations', {
    paperId,
    language,
    engine,
    providerId,
  });
}

export async function translatePdfPage(
  request: TranslatePageRequest,
  onBlock: (block: TranslatedBlock) => void,
  requestId?: string,
): Promise<PageTranslation> {
  const channel = new Channel<TranslatedBlock>();
  channel.onmessage = onBlock;

  return invoke<PageTranslation>('translate_pdf_page', {
    request,
    onBlock: channel,
    requestId: requestId ?? null,
  });
}
