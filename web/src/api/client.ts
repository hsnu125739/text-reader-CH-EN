import {
  parseRetryAfterSec,
  type ApiError,
  type DocCategory,
  type QuotaStatus,
} from '@reader/shared';
import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  IDEMPOTENCY_KEY_HEADER,
  isAiCleanResponse,
  isAiClassifyPagesResponse,
  isAiClassifyResponse,
  isAiHierarchyResponse,
  isAiMergeResponse,
  isAiOcrGlyphsResponse,
  isApiErrorBody,
  isFetchUrlResponse,
  isQuotaStatus,
  isVoicesResponse,
  type AiCleanBlockInput,
  type AiCleanDecision,
  type AiClassifyRequest,
  type AiClassifyResponse,
  type AiHierarchyDecision,
  type AiHierarchyItemInput,
  type AiHierarchyKind,
  type AiMergeDecision,
  type AiMergePairInput,
  type AiOcrGlyphsRequest,
  type AiOcrGlyphsResponse,
  type FetchUrlResponse,
  type TtsRequest,
  type VoiceOption,
  type VoicesResponse,
} from '@reader/shared/contract';

export type {
  AiCleanBlockInput,
  AiCleanDecision,
  AiHierarchyDecision,
  AiHierarchyItemInput,
  AiHierarchyKind,
  AiMergeDecision,
  AiMergePairInput,
  AiOcrGlyphsRequest,
  AiOcrGlyphsResponse,
  FetchUrlResponse,
  TtsRequest,
  VoiceOption,
  VoicesResponse,
};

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

export interface TtsResponse {
  blob: Blob;
  mimeType: string;
  charsCharged: number;
  tierRemaining: number;
}

/** 回應形狀漂移在邊界爆發（contract guard），不以 as 斷言放行 */
function assertContract<T>(value: unknown, guard: (v: unknown) => v is T, what: string): T {
  if (!guard(value)) {
    throw new ApiClientError(502, {
      code: 'UPSTREAM_ERROR',
      message: `伺服器回應形狀不符契約（${what}）`,
    });
  }
  return value;
}

let unauthorizedHandler: (() => void) | null = null;
let contractMismatchHandler: ((serverVersion: number) => void) | null = null;
let notifiedMismatchVersion: number | null = null;

/**
 * 401 handler 注入（S4）：由 useUnlock 組裝時注入，client 不認識 UI 狀態。
 * 回傳 dispose 僅在 handler 仍為本次注入者時清除，避免舊組裝卸載誤清新 handler。
 */
export function configureApiClient(options: {
  onUnauthorized?: (() => void) | null;
  /** 契約版本不符提示（S9 handshake）：僅提示不硬擋，部署窗口容忍 */
  onContractMismatch?: ((serverVersion: number) => void) | null;
}): () => void {
  const handler = options.onUnauthorized ?? null;
  const mismatchHandler = options.onContractMismatch ?? null;
  unauthorizedHandler = handler;
  contractMismatchHandler = mismatchHandler;
  return () => {
    if (unauthorizedHandler === handler) unauthorizedHandler = null;
    if (contractMismatchHandler === mismatchHandler) contractMismatchHandler = null;
  };
}

/** 回應帶的契約版本與 client 不符時通知一次（同版本不重複吵；尚未註冊 handler 不鎖死） */
function noteContractVersion(res: Response): void {
  const raw = res.headers.get(CONTRACT_VERSION_HEADER);
  if (!raw) return; // 舊後端無 handshake header：容忍，不提示
  const serverVersion = Number(raw);
  if (!Number.isFinite(serverVersion) || serverVersion === CONTRACT_VERSION) return;
  if (!contractMismatchHandler) return;
  if (notifiedMismatchVersion === serverVersion) return;
  notifiedMismatchVersion = serverVersion;
  contractMismatchHandler(serverVersion);
}

/** 所有端點共用的請求選項：AbortSignal 真取消（排隊中亦取消，不耗額度）。 */
export interface ApiRequestOptions {
  signal?: AbortSignal;
}

export function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException('The operation was aborted.', 'AbortError');
  }
}

function safeLocalStorage(): Storage | null {
  try {
    if (
      typeof localStorage !== 'undefined' &&
      typeof localStorage.getItem === 'function' &&
      typeof localStorage.setItem === 'function' &&
      typeof localStorage.removeItem === 'function'
    ) {
      return localStorage;
    }
  } catch {
    // 隱私瀏覽或受限環境降級為無持久通行碼
  }
  return null;
}

export function getStoredPasscode(): string {
  return safeLocalStorage()?.getItem(PASSCODE_STORAGE_KEY) ?? '';
}

export function setStoredPasscode(passcode: string): void {
  safeLocalStorage()?.setItem(PASSCODE_STORAGE_KEY, passcode);
}

export function clearStoredPasscode(): void {
  safeLocalStorage()?.removeItem(PASSCODE_STORAGE_KEY);
}

async function parseErrorResponse(res: Response): Promise<ApiClientError> {
  const retryAfterSec =
    res.status === 429 ? parseRetryAfterSec(res.headers.get('retry-after')) : undefined;
  const ct = res.headers.get('content-type') ?? '';
  if (ct.includes('application/json')) {
    const body: unknown = await res.json().catch(() => null);
    if (isApiErrorBody(body)) {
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
  headers.set(CONTRACT_VERSION_HEADER, String(CONTRACT_VERSION));
  const passcode = passcodeOverride ?? getStoredPasscode();
  if (passcode) {
    headers.set('X-App-Passcode', passcode);
  }
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  throwIfAborted(init.signal ?? undefined);
  const res = await fetch(`${API_BASE}${path}`, { ...init, headers });
  noteContractVersion(res);
  if (!res.ok) {
    const err = await parseErrorResponse(res);
    if (res.status === 401 && err.code === 'UNAUTHORIZED' && !suppressUnauthorizedCallback) {
      unauthorizedHandler?.();
    }
    throw err;
  }
  return res;
}

export async function verifyPasscode(passcode: string, options?: ApiRequestOptions): Promise<void> {
  await apiFetch('/api/auth/verify', { method: 'POST', signal: options?.signal }, passcode, true);
  setStoredPasscode(passcode);
}

export async function getQuota(options?: ApiRequestOptions): Promise<QuotaStatus> {
  const res = await apiFetch('/api/quota', { signal: options?.signal });
  return assertContract(await res.json(), isQuotaStatus, 'quota');
}

export async function getVoices(options?: ApiRequestOptions): Promise<VoiceOption[]> {
  const res = await apiFetch('/api/voices', { signal: options?.signal });
  const data = assertContract(await res.json(), isVoicesResponse, 'voices');
  return data.voices;
}

export async function fetchUrl(url: string, options?: ApiRequestOptions): Promise<FetchUrlResponse> {
  const res = await apiFetch('/api/fetch-url', {
    method: 'POST',
    body: JSON.stringify({ url }),
    signal: options?.signal,
  });
  return assertContract(await res.json(), isFetchUrlResponse, 'fetch-url');
}

/**
 * TTS 防重送（O1/D-16）：帶冪等鍵（音訊快取鍵）時，同鍵並發呼叫在
 * client 邊界共用同一 in-flight 請求（第一道防線），並以
 * X-Idempotency-Key 讓後端 60 秒窗口去重（第二道，防跨分頁/重送）。
 * 取消語意與 synthesis 門面一致：單一等待者中止只退出自身，
 * 最後一位等待者離開才中止底層請求。未帶鍵維持原行為。
 */
interface InFlightTts {
  promise: Promise<TtsResponse>;
  controller: AbortController;
  waiters: number;
}

const ttsInFlight = new Map<string, InFlightTts>();

async function fetchTts(
  req: TtsRequest,
  signal: AbortSignal | undefined,
  idempotencyKey: string | undefined,
): Promise<TtsResponse> {
  const res = await apiFetch('/api/tts', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
    headers: idempotencyKey ? { [IDEMPOTENCY_KEY_HEADER]: idempotencyKey } : undefined,
  });
  const blob = await res.blob();
  const mimeType = res.headers.get('content-type') || 'audio/mpeg';
  const charsCharged = Number(res.headers.get('x-tts-chars-charged') ?? 0);
  const tierRemaining = Number(res.headers.get('x-tts-tier-remaining') ?? 0);
  return { blob, mimeType, charsCharged, tierRemaining };
}

export async function synthesizeTts(
  req: TtsRequest,
  signal?: AbortSignal,
  idempotencyKey?: string,
): Promise<TtsResponse> {
  throwIfAborted(signal);
  if (!idempotencyKey) return fetchTts(req, signal, undefined);

  let entry = ttsInFlight.get(idempotencyKey);
  if (entry && entry.controller.signal.aborted) {
    ttsInFlight.delete(idempotencyKey);
    entry = undefined;
  }
  if (!entry) {
    const controller = new AbortController();
    const promise = fetchTts(req, controller.signal, idempotencyKey).finally(() => {
      if (ttsInFlight.get(idempotencyKey) === entry) ttsInFlight.delete(idempotencyKey);
    });
    // 防止全部等待者提早取消時產生 unhandled rejection
    promise.catch(() => undefined);
    entry = { promise, controller, waiters: 0 };
    ttsInFlight.set(idempotencyKey, entry);
  }
  const joined = entry;
  joined.waiters++;
  return new Promise<TtsResponse>((resolve, reject) => {
    let settled = false;
    const leave = () => {
      if (settled) return;
      settled = true;
      joined.waiters = Math.max(0, joined.waiters - 1);
      if (joined.waiters === 0) {
        if (ttsInFlight.get(idempotencyKey) === joined) {
          ttsInFlight.delete(idempotencyKey);
        }
        joined.controller.abort();
      }
    };
    const onAbort = () => {
      leave();
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException('The operation was aborted.', 'AbortError'),
      );
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    joined.promise.then(
      (res) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        joined.waiters = Math.max(0, joined.waiters - 1);
        resolve(res);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        joined.waiters = Math.max(0, joined.waiters - 1);
        reject(err);
      },
    );
  });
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

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException('The operation was aborted.', 'AbortError'),
      );
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function enqueueAiRequest<T>(
  estimatedTokens: number,
  task: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const prevTail = aiQueueTail;
  const run = async (): Promise<T> => {
    // 排隊中被取消：不執行 task、不更新 pacing（未耗額度，Q-05 只減不增）
    throwIfAborted(signal);
    if (lastAiEndAt > 0) {
      const requiredWaitMs = Math.max(
        AI_MIN_PACING_MS,
        Math.ceil((lastAiTokens / AI_TARGET_TPM) * 60_000),
      );
      const waitMs = requiredWaitMs - (Date.now() - lastAiEndAt);
      if (waitMs > 0) await sleep(waitMs, signal);
    }
    throwIfAborted(signal);
    try {
      return await task();
    } finally {
      lastAiEndAt = Date.now();
      lastAiTokens = estimatedTokens;
    }
  };
  const next = prevTail.then(run, run);
  aiQueueTail = next.then(
    () => undefined,
    () => undefined,
  );
  if (!signal) return next;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException('The operation was aborted.', 'AbortError'),
      );
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    next.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

async function postJsonWithRateLimitRetry<T>(
  path: string,
  payload: string,
  estimatedTokens: number,
  batchNo: number,
  totalBatches: number,
  onStatus?: (message: string) => void,
  guard?: (value: unknown) => value is T,
  signal?: AbortSignal,
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await enqueueAiRequest(
        estimatedTokens,
        async () => {
          const res = await apiFetch(path, { method: 'POST', body: payload, signal });
          const data: unknown = await res.json();
          return guard ? assertContract(data, guard, path) : (data as T);
        },
        signal,
      );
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
        await sleep(delayMs, signal);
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
  options?: ApiRequestOptions,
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
    throwIfAborted(options?.signal);
    const data = await postJsonWithRateLimitRetry<{ decisions: AiCleanDecision[] }>(
      '/api/ai-clean',
      JSON.stringify({ blocks: batches[i].items }),
      batches[i].estimatedTokens,
      i + 1,
      batches.length,
      onStatus,
      isAiCleanResponse,
      options?.signal,
    );
    allDecisions.push(...data.decisions);
    if (onBatchDone) await onBatchDone(data.decisions);
  }
  return allDecisions;
}

export async function aiMergePairs(
  pairs: AiMergePairInput[],
  onStatus?: (message: string) => void,
  options?: ApiRequestOptions,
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
    throwIfAborted(options?.signal);
    const data = await postJsonWithRateLimitRetry<{ decisions: AiMergeDecision[] }>(
      '/api/ai-merge-pairs',
      JSON.stringify({ pairs: batches[i].items }),
      batches[i].estimatedTokens,
      i + 1,
      batches.length,
      onStatus,
      isAiMergeResponse,
      options?.signal,
    );
    allDecisions.push(...data.decisions);
  }
  return allDecisions;
}

export async function aiHierarchy(
  kind: AiHierarchyKind,
  items: AiHierarchyItemInput[],
  onStatus?: (message: string) => void,
  options?: ApiRequestOptions,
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
    throwIfAborted(options?.signal);
    const data = await postJsonWithRateLimitRetry<{ decisions: AiHierarchyDecision[] }>(
      '/api/ai-hierarchy',
      JSON.stringify({ kind, items: batches[i].items }),
      batches[i].estimatedTokens,
      i + 1,
      batches.length,
      onStatus,
      isAiHierarchyResponse,
      options?.signal,
    );
    allDecisions.push(...data.decisions);
  }
  return allDecisions;
}

export async function classifyDocument(
  sample: AiClassifyRequest,
  options?: ApiRequestOptions,
): Promise<AiClassifyResponse> {
  const estimatedTokens =
    estimateTextTokens(sample.sampleText) + (sample.imageBase64 ? 300 : 0) + 280;
  return postJsonWithRateLimitRetry<AiClassifyResponse>(
    '/api/ai-classify',
    JSON.stringify(sample),
    estimatedTokens,
    1,
    1,
    undefined,
    isAiClassifyResponse,
    options?.signal,
  );
}

export async function classifyDocumentPages(
  pages: { pageNumber: number; sampleText: string }[],
  onStatus?: (message: string) => void,
  options?: ApiRequestOptions,
): Promise<{ categories: Record<number, DocCategory>; confidences: Record<number, number> }> {
  const normalized = pages.map((p) => ({
    ...p,
    sampleText: p.sampleText.slice(0, 500),
  }));
  const batches = packByTokenBudget(
    normalized,
    (p) => estimateTextTokens(p.sampleText) + 45,
    AI_PAGES_MAX_ITEMS,
    280,
  );
  const categories: Record<number, DocCategory> = {};
  const confidences: Record<number, number> = {};
  for (let i = 0; i < batches.length; i++) {
    throwIfAborted(options?.signal);
    const data = await postJsonWithRateLimitRetry<{
      pages: { pageNumber: number; category: DocCategory; confidence: number }[];
    }>(
      '/api/ai-classify-pages',
      JSON.stringify({ pages: batches[i].items }),
      batches[i].estimatedTokens,
      i + 1,
      batches.length,
      onStatus,
      isAiClassifyPagesResponse,
      options?.signal,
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
export async function recognizePuaGlyphs(
  req: AiOcrGlyphsRequest,
  options?: ApiRequestOptions,
): Promise<AiOcrGlyphsResponse> {
  const res = await apiFetch('/api/ai-ocr-glyphs', {
    method: 'POST',
    body: JSON.stringify(req),
    signal: options?.signal,
  });
  return assertContract(await res.json(), isAiOcrGlyphsResponse, 'ai-ocr-glyphs');
}
