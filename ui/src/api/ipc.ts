/**
 * IPC wrapper: the frontend's sole channel into Rust.
 *
 * Components call these typed wrappers instead of importing `@tauri-apps/api`
 * directly.
 */

import { Channel, invoke } from '@tauri-apps/api/core';
import type {
  ConnectionTestResult,
  FeedPage,
  FinalizeRequest,
  LlmModelList,
  LlmProbeInput,
  LlmSettingsInput,
  LlmSettingsView,
  OpinionBatch,
  Paper,
  PersonaAnswer,
  PersonaChatRequest,
  ProviderProfileInfo,
  QaRequest,
  QaResponse,
  ReviewRequest,
  ReviewResult,
  SearchResponse,
  Source,
  Summary,
  TranslateRequest,
  Translation,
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

export async function summarizePaper(paper: Paper): Promise<Summary> {
  return invoke<Summary>('summarize_paper', { paper });
}

export async function summarizePaperStream(
  paper: Paper,
  onDelta: (delta: string) => void,
  requestId?: string,
): Promise<Summary> {
  const channel = new Channel<string>();
  channel.onmessage = onDelta;

  return invoke<Summary>('summarize_paper_stream', {
    paper,
    onEvent: channel,
    requestId: requestId ?? null,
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

export async function askPaper(request: QaRequest): Promise<QaResponse> {
  return invoke<QaResponse>('ask_paper', { request });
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

export async function translateText(
  request: TranslateRequest,
): Promise<Translation> {
  return invoke<Translation>('translate_text', { request });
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

export async function personaChatStream(
  request: PersonaChatRequest,
  onDelta: (delta: string) => void,
  requestId?: string,
): Promise<PersonaAnswer> {
  const channel = new Channel<string>();
  channel.onmessage = onDelta;

  return invoke<PersonaAnswer>('persona_chat_stream', {
    request,
    onEvent: channel,
    requestId: requestId ?? null,
  });
}

export async function finalizeOpinions(
  request: FinalizeRequest,
  requestId?: string,
): Promise<OpinionBatch> {
  return invoke<OpinionBatch>('finalize_opinions', {
    request,
    requestId: requestId ?? null,
  });
}

const pdfRequests = new Map<string, Promise<ArrayBuffer>>();

/**
 * Download a PDF via Rust with in-flight deduplication.
 *
 * Each caller receives an independent copy (`slice(0)`) so transferring the
 * underlying ArrayBuffer to a PDF.js Web Worker cannot detach another
 * concurrent caller's buffer.
 */
export async function downloadPdf(url: string): Promise<ArrayBuffer> {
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
