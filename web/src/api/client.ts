import type {
  ApiError,
  BlockRole,
  DocCategory,
  QuotaStatus,
  TtsLanguageCode,
  VoiceTier,
} from '@reader/shared';

const PASSCODE_STORAGE_KEY = 'reader_passcode';
const API_BASE = (
  (import.meta.env as Record<string, string | undefined>).VITE_API_BASE_URL ?? ''
).replace(/\/+$/, '');

export class ApiClientError extends Error {
  readonly code: ApiError['code'];
  readonly status: number;

  constructor(status: number, error: ApiError) {
    super(error.message);
    this.name = 'ApiClientError';
    this.code = error.code;
    this.status = status;
  }
}

export interface VoiceOption {
  name: string;
  languageCode: TtsLanguageCode;
  ssmlGender: string;
  tier: VoiceTier;
}

export interface VoicesResponse {
  voices: VoiceOption[];
  source: 'gcp' | 'fallback';
}

export interface FetchUrlResponse {
  finalUrl: string;
  sourceFormat: 'gdoc' | 'url';
  contentType: string;
  html: string;
}

export interface TtsRequest {
  inputType: 'ssml' | 'text';
  content: string;
  voiceName: string;
  languageCode: TtsLanguageCode;
  tier: VoiceTier;
}

export interface TtsResponse {
  blob: Blob;
  mimeType: string;
  charsCharged: number;
  tierRemaining: number;
}

export interface AiCleanBlockInput {
  id: string;
  preview: string;
  charCount: number;
  pageNumber?: number;
  prevTail?: string;
}

export interface AiCleanDecision {
  id: string;
  role: BlockRole | 'none';
  confidence?: number;
}

let unauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn;
}

export function getStoredPasscode(): string {
  return localStorage.getItem(PASSCODE_STORAGE_KEY) ?? '';
}

export function setStoredPasscode(passcode: string): void {
  localStorage.setItem(PASSCODE_STORAGE_KEY, passcode);
}

export function clearStoredPasscode(): void {
  localStorage.removeItem(PASSCODE_STORAGE_KEY);
}

async function parseErrorResponse(res: Response): Promise<ApiClientError> {
  const ct = res.headers.get('content-type') ?? '';
  if (ct.includes('application/json')) {
    const body = (await res.json()) as { error?: ApiError };
    if (body.error?.code && body.error.message) {
      return new ApiClientError(res.status, body.error);
    }
  }
  return new ApiClientError(res.status, {
    code: 'UPSTREAM_ERROR',
    message: `請求失敗（HTTP ${res.status}）`,
  });
}

async function apiFetch(
  path: string,
  init: RequestInit = {},
  passcodeOverride?: string,
  suppressUnauthorizedCallback = false,
): Promise<Response> {
  const headers = new Headers(init.headers);
  const passcode = passcodeOverride ?? getStoredPasscode();
  if (passcode) {
    headers.set('X-App-Passcode', passcode);
  }
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(`${API_BASE}${path}`, { ...init, headers });
  if (!res.ok) {
    const err = await parseErrorResponse(res);
    if (res.status === 401 && err.code === 'UNAUTHORIZED' && !suppressUnauthorizedCallback) {
      unauthorizedHandler?.();
    }
    throw err;
  }
  return res;
}

export async function verifyPasscode(passcode: string): Promise<void> {
  await apiFetch('/api/auth/verify', { method: 'POST' }, passcode, true);
  setStoredPasscode(passcode);
}

export async function getQuota(): Promise<QuotaStatus> {
  const res = await apiFetch('/api/quota');
  return (await res.json()) as QuotaStatus;
}

export async function getVoices(): Promise<VoiceOption[]> {
  const res = await apiFetch('/api/voices');
  const data = (await res.json()) as VoicesResponse;
  return data.voices;
}

export async function fetchUrl(url: string): Promise<FetchUrlResponse> {
  const res = await apiFetch('/api/fetch-url', {
    method: 'POST',
    body: JSON.stringify({ url }),
  });
  return (await res.json()) as FetchUrlResponse;
}

export async function synthesizeTts(
  req: TtsRequest,
  signal?: AbortSignal,
): Promise<TtsResponse> {
  const res = await apiFetch('/api/tts', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
  const blob = await res.blob();
  const mimeType = res.headers.get('content-type') || 'audio/mpeg';
  const charsCharged = Number(res.headers.get('x-tts-chars-charged') ?? 0);
  const tierRemaining = Number(res.headers.get('x-tts-tier-remaining') ?? 0);
  return { blob, mimeType, charsCharged, tierRemaining };
}

export type AiHierarchyKind = 'heading' | 'numbered';

export interface AiHierarchyItemInput {
  id: string;
  text: string;
  prefix?: string;
  pageNumber?: number;
  styleHint?: string;
  groupId?: string;
  groupCount?: number;
}

export interface AiHierarchyDecision {
  id: string;
  level: number | 'none';
  confidence?: number;
}

async function postJsonWithRateLimitRetry<T>(
  path: string,
  payload: string,
  batchNo: number,
  totalBatches: number,
  onStatus?: (message: string) => void,
): Promise<T> {
  const RETRY_DELAY_MS = 15_000;
  try {
    const res = await apiFetch(path, { method: 'POST', body: payload });
    return (await res.json()) as T;
  } catch (err) {
    if (err instanceof ApiClientError && err.code === 'RATE_LIMITED') {
      onStatus?.(`AI 速率限制中，15 秒後自動重試第 ${batchNo}/${totalBatches} 批…`);
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      const retryRes = await apiFetch(path, { method: 'POST', body: payload });
      return (await retryRes.json()) as T;
    }
    throw err;
  }
}

export async function aiClean(
  blocks: AiCleanBlockInput[],
  onStatus?: (message: string) => void,
): Promise<AiCleanDecision[]> {
  const BATCH_SIZE = 60;
  const MAX_PREVIEW_CHARS = 50;
  const MAX_PREV_TAIL_CHARS = 25;
  const totalBatches = Math.ceil(blocks.length / BATCH_SIZE);
  const allDecisions: AiCleanDecision[] = [];

  for (let i = 0; i < blocks.length; i += BATCH_SIZE) {
    const batchNo = Math.floor(i / BATCH_SIZE) + 1;
    const chunk = blocks.slice(i, i + BATCH_SIZE).map((b) => ({
      ...b,
      preview: b.preview.slice(0, MAX_PREVIEW_CHARS),
      ...(b.prevTail !== undefined ? { prevTail: b.prevTail.slice(-MAX_PREV_TAIL_CHARS) } : {}),
    }));
    const data = await postJsonWithRateLimitRetry<{ decisions: AiCleanDecision[] }>(
      '/api/ai-clean',
      JSON.stringify({ blocks: chunk }),
      batchNo,
      totalBatches,
      onStatus,
    );
    allDecisions.push(...data.decisions);
  }
  return allDecisions;
}

export async function aiHierarchy(
  kind: AiHierarchyKind,
  items: AiHierarchyItemInput[],
  onStatus?: (message: string) => void,
): Promise<AiHierarchyDecision[]> {
  const BATCH_SIZE = 80;
  const totalBatches = Math.ceil(items.length / BATCH_SIZE);
  const allDecisions: AiHierarchyDecision[] = [];

  for (let i = 0; i < items.length; i += BATCH_SIZE) {
    const batchNo = Math.floor(i / BATCH_SIZE) + 1;
    const chunk = items.slice(i, i + BATCH_SIZE).map((item) => ({
      ...item,
      text: item.text.slice(0, 50),
      ...(item.prefix !== undefined ? { prefix: item.prefix.slice(0, 16) } : {}),
      ...(item.styleHint !== undefined ? { styleHint: item.styleHint.slice(0, 40) } : {}),
    }));
    const data = await postJsonWithRateLimitRetry<{ decisions: AiHierarchyDecision[] }>(
      '/api/ai-hierarchy',
      JSON.stringify({ kind, items: chunk }),
      batchNo,
      totalBatches,
      onStatus,
    );
    allDecisions.push(...data.decisions);
  }
  return allDecisions;
}

export async function classifyDocument(sample: {
  sampleText: string;
  imageBase64?: string;
  imageMimeType?: 'image/jpeg' | 'image/png';
}): Promise<{ category: DocCategory; confidence: number }> {
  const res = await apiFetch('/api/ai-classify', {
    method: 'POST',
    body: JSON.stringify(sample),
  });
  return (await res.json()) as { category: DocCategory; confidence: number };
}

export async function classifyDocumentPages(
  pages: { pageNumber: number; sampleText: string }[]
): Promise<{ categories: Record<number, DocCategory>; confidences: Record<number, number> }> {
  const BATCH_SIZE = 40;
  const categories: Record<number, DocCategory> = {};
  const confidences: Record<number, number> = {};
  for (let i = 0; i < pages.length; i += BATCH_SIZE) {
    const chunk = pages.slice(i, i + BATCH_SIZE);
    const res = await apiFetch('/api/ai-classify-pages', {
      method: 'POST',
      body: JSON.stringify({ pages: chunk }),
    });
    const data = (await res.json()) as {
      pages: { pageNumber: number; category: DocCategory; confidence: number }[];
    };
    for (const item of data.pages) {
      categories[item.pageNumber] = item.category;
      confidences[item.pageNumber] = item.confidence;
    }
  }
  return { categories, confidences };
}
