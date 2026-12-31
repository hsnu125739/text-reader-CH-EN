import {
  parseRetryAfterSec,
  type ApiError,
  type BlockRole,
  type DocCategory,
  type PuaGlyphSuggestion,
  type QuotaStatus,
  type TtsLanguageCode,
  type VoiceTier,
} from '@reader/shared';

const PASSCODE_STORAGE_KEY = 'reader_passcode';
const API_BASE = (
  (import.meta.env as Record<string, string | undefined>).VITE_API_BASE_URL ?? ''
).replace(/\/+$/, '');

export class ApiClientError extends Error {
  readonly code: ApiError['code'];
  readonly status: number;
  readonly retryAfterSec?: number;

  constructor(status: number, error: ApiError, retryAfterSec?: number) {
    super(error.message);
    this.name = 'ApiClientError';
    this.code = error.code;
    this.status = status;
    if (retryAfterSec !== undefined) this.retryAfterSec = retryAfterSec;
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

export interface AiMergePairInput {
  id: string;
  prevTail: string;
  nextHead: string;
  pageNumber?: number;
}

export interface AiMergeDecision {
  id: string;
  merge: boolean;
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
  const retryAfterSec =
    res.status === 429 ? parseRetryAfterSec(res.headers.get('retry-after')) : undefined;
  const ct = res.headers.get('content-type') ?? '';
  if (ct.includes('application/json')) {
    const body = (await res.json()) as { error?: ApiError };
    if (body.error?.code && body.error.message) {
      return new ApiClientError(res.status, body.error, retryAfterSec);
    }
  }
  return new ApiClientError(
    res.status,
    {
      code: 'UPSTREAM_ERROR',
      message: `請求失敗（HTTP ${res.status}）`,
    },
    retryAfterSec,
  );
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

// Gemini Decisions API free tier TPM 為 50K：以 40K TPM 留 20% 餘裕，跨端點全域序列化 pacing
const AI_TARGET_TPM = 40_000;
const AI_MIN_PACING_MS = 2_000;
const AI_BATCH_MAX_TOKENS = 4_500;
const AI_CLEAN_MAX_ITEMS = 40;
const AI_MERGE_MAX_ITEMS = 40;
const AI_HIERARCHY_MAX_ITEMS = 40;
const AI_PAGES_MAX_ITEMS = 12;
const AI_RETRY_DELAYS_MS = [15_000, 30_000] as const;

let aiQueueTail: Promise<void> = Promise.resolve();
let lastAiEndAt = 0;
let lastAiTokens = 0;

function estimateTextTokens(text: string): number {
  let cjk = 0;
  let ascii = 0;
  for (const ch of text) {
    if (ch.charCodeAt(0) > 127) cjk++;
    else ascii++;
  }
  return Math.ceil(cjk * 1.8 + ascii * 0.4);
}

function packByTokenBudget<T>(
  items: T[],
  estimateItemTokens: (item: T) => number,
  maxItems: number,
  baseTokens: number,
): { items: T[]; estimatedTokens: number }[] {
  const batches: { items: T[]; estimatedTokens: number }[] = [];
  let current: T[] = [];
  let currentTokens = baseTokens;
  for (const item of items) {
    const t = estimateItemTokens(item);
    if (
      current.length > 0 &&
      (current.length >= maxItems || currentTokens + t > AI_BATCH_MAX_TOKENS)
    ) {
      batches.push({ items: current, estimatedTokens: currentTokens });
      current = [];
      currentTokens = baseTokens;
    }
    current.push(item);
    currentTokens += t;
  }
  if (current.length > 0) {
    batches.push({ items: current, estimatedTokens: currentTokens });
  }
  return batches;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function enqueueAiRequest<T>(
  estimatedTokens: number,
  task: () => Promise<T>,
): Promise<T> {
  const run = async (): Promise<T> => {
    if (lastAiEndAt > 0) {
      const requiredWaitMs = Math.max(
        AI_MIN_PACING_MS,
        Math.ceil((lastAiTokens / AI_TARGET_TPM) * 60_000),
      );
      const waitMs = requiredWaitMs - (Date.now() - lastAiEndAt);
      if (waitMs > 0) await sleep(waitMs);
    }
    try {
      return await task();
    } finally {
      lastAiEndAt = Date.now();
      lastAiTokens = estimatedTokens;
    }
  };
  const next = aiQueueTail.then(run, run);
  aiQueueTail = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function postJsonWithRateLimitRetry<T>(
  path: string,
  payload: string,
  estimatedTokens: number,
  batchNo: number,
  totalBatches: number,
  onStatus?: (message: string) => void,
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await enqueueAiRequest(estimatedTokens, async () => {
        const res = await apiFetch(path, { method: 'POST', body: payload });
        return (await res.json()) as T;
      });
    } catch (err) {
      if (
        err instanceof ApiClientError &&
        err.code === 'RATE_LIMITED' &&
        attempt < AI_RETRY_DELAYS_MS.length
      ) {
        const baseDelay = AI_RETRY_DELAYS_MS[attempt];
        const headerDelay = err.retryAfterSec ? err.retryAfterSec * 1000 : 0;
        const delayMs = Math.max(baseDelay, headerDelay);
        attempt++;
        onStatus?.(
          `AI 速率限制中，${Math.ceil(delayMs / 1000)} 秒後重試第 ${batchNo}/${totalBatches} 批…`,
        );
        await sleep(delayMs);
        continue;
      }
      throw err;
    }
  }
}

export async function aiClean(
  blocks: AiCleanBlockInput[],
  onStatus?: (message: string) => void,
  onBatchDone?: (decisions: AiCleanDecision[]) => Promise<void> | void,
): Promise<AiCleanDecision[]> {
  const MAX_PREVIEW_CHARS = 50;
  const MAX_PREV_TAIL_CHARS = 25;
  const normalized = blocks.map((b) => ({
    ...b,
    preview: b.preview.slice(0, MAX_PREVIEW_CHARS),
    ...(b.prevTail !== undefined ? { prevTail: b.prevTail.slice(-MAX_PREV_TAIL_CHARS) } : {}),
  }));
  const batches = packByTokenBudget(
    normalized,
    (b) => estimateTextTokens(`${b.preview}${b.prevTail ?? ''}`) + 55,
    AI_CLEAN_MAX_ITEMS,
    180,
  );
  const allDecisions: AiCleanDecision[] = [];

  for (let i = 0; i < batches.length; i++) {
    const data = await postJsonWithRateLimitRetry<{ decisions: AiCleanDecision[] }>(
      '/api/ai-clean',
      JSON.stringify({ blocks: batches[i].items }),
      batches[i].estimatedTokens,
      i + 1,
      batches.length,
      onStatus,
    );
    allDecisions.push(...data.decisions);
    if (onBatchDone) await onBatchDone(data.decisions);
  }
  return allDecisions;
}

export async function aiMergePairs(
  pairs: AiMergePairInput[],
  onStatus?: (message: string) => void,
): Promise<AiMergeDecision[]> {
  const normalized = pairs.map((p) => ({
    ...p,
    prevTail: p.prevTail.slice(-60),
    nextHead: p.nextHead.slice(0, 60),
  }));
  const batches = packByTokenBudget(
    normalized,
    (p) => estimateTextTokens(`${p.prevTail}${p.nextHead}`) + 45,
    AI_MERGE_MAX_ITEMS,
    180,
  );
  const allDecisions: AiMergeDecision[] = [];

  for (let i = 0; i < batches.length; i++) {
    const data = await postJsonWithRateLimitRetry<{ decisions: AiMergeDecision[] }>(
      '/api/ai-merge-pairs',
      JSON.stringify({ pairs: batches[i].items }),
      batches[i].estimatedTokens,
      i + 1,
      batches.length,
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
  const normalized = items.map((item) => ({
    ...item,
    text: item.text.slice(0, 50),
    ...(item.prefix !== undefined ? { prefix: item.prefix.slice(0, 16) } : {}),
    ...(item.styleHint !== undefined ? { styleHint: item.styleHint.slice(0, 40) } : {}),
  }));
  const batches = packByTokenBudget(
    normalized,
    (it) => estimateTextTokens(`${it.text}${it.prefix ?? ''}${it.styleHint ?? ''}`) + 60,
    AI_HIERARCHY_MAX_ITEMS,
    180,
  );
  const allDecisions: AiHierarchyDecision[] = [];

  for (let i = 0; i < batches.length; i++) {
    const data = await postJsonWithRateLimitRetry<{ decisions: AiHierarchyDecision[] }>(
      '/api/ai-hierarchy',
      JSON.stringify({ kind, items: batches[i].items }),
      batches[i].estimatedTokens,
      i + 1,
      batches.length,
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
  const estimatedTokens =
    estimateTextTokens(sample.sampleText) + (sample.imageBase64 ? 300 : 0) + 280;
  return postJsonWithRateLimitRetry<{ category: DocCategory; confidence: number }>(
    '/api/ai-classify',
    JSON.stringify(sample),
    estimatedTokens,
    1,
    1,
  );
}

export async function classifyDocumentPages(
  pages: { pageNumber: number; sampleText: string }[],
  onStatus?: (message: string) => void,
): Promise<{ categories: Record<number, DocCategory>; confidences: Record<number, number> }> {
  const batches = packByTokenBudget(
    pages,
    (p) => estimateTextTokens(p.sampleText.slice(0, 500)) + 45,
    AI_PAGES_MAX_ITEMS,
    280,
  );
  const categories: Record<number, DocCategory> = {};
  const confidences: Record<number, number> = {};
  for (let i = 0; i < batches.length; i++) {
    const data = await postJsonWithRateLimitRetry<{
      pages: { pageNumber: number; category: DocCategory; confidence: number }[];
    }>(
      '/api/ai-classify-pages',
      JSON.stringify({ pages: batches[i].items }),
      batches[i].estimatedTokens,
      i + 1,
      batches.length,
      onStatus,
    );
    for (const item of data.pages) {
      categories[item.pageNumber] = item.category;
      confidences[item.pageNumber] = item.confidence;
    }
  }
  return { categories, confidences };
}

/**
 * 呼叫獨立視覺模型辨識 PUA 造字編號拼圖（不共用 gemini-decision-2 TPM 佇列）。
 */
export async function recognizePuaGlyphs(req: {
  imageBase64: string;
  imageMimeType: 'image/png' | 'image/jpeg';
  items: Array<{ num: number; samples: string[] }>;
}): Promise<{ results: Record<string, PuaGlyphSuggestion>; modelUsed: string }> {
  const res = await apiFetch('/api/ai-ocr-glyphs', {
    method: 'POST',
    body: JSON.stringify(req),
  });
  return (await res.json()) as {
    results: Record<string, PuaGlyphSuggestion>;
    modelUsed: string;
  };
}
