import type {
  ApiError,
  ApiErrorCode,
  BlockRole,
  DocCategory,
  PuaGlyphSuggestion,
  QuotaStatus,
  TtsLanguageCode,
  VoiceTier,
} from './types';

/**
 * 前後端 API 契約單一真相（S1 凍結）。
 * 12 端點：health、auth/verify、quota、voices、fetch-url、tts、
 * ai-clean、ai-merge-pairs、ai-hierarchy、ai-classify、ai-classify-pages、ai-ocr-glyphs。
 * 驗證 guard 為手寫輕量實作：請求在 server 入口驗、回應在 client 出口驗，
 * 形狀漂移在邊界爆發而非遠處。AI 決策型別刻意不含 text 欄位（原文不可被 AI 改寫）。
 */

export type ErrorCode = ApiErrorCode;
export type { ApiError, QuotaStatus };

/**
 * 契約版本 handshake（S9）：client 帶 X-Contract-Version、server 回同名 header
 * 與 health/auth body 的 contractVersion。不符僅提示、不硬擋（部署窗口容忍，
 * 前後端同批發布仍為原則）。v1 為 S1 凍結形狀（無版本欄位），v2 為 S9，
 * v3 為 O1 後端邊界：上游逾時統一 504/UPSTREAM_TIMEOUT、網路錯誤 502、
 * TTS X-Idempotency-Key 冪等去重、X-Request-Id 回應 header。
 */
export const CONTRACT_VERSION = 3;
export const CONTRACT_VERSION_HEADER = 'X-Contract-Version';

/**
 * TTS 冪等鍵 header（O1/D-16）：值為前端音訊快取鍵（內容定址雜湊）。
 * 後端以記憶體短效去重（60 秒 in-flight＋完成重播）防重送重扣；
 * 未帶此 header 的舊 client 行為不變（每次照常合成）。
 */
export const IDEMPOTENCY_KEY_HEADER = 'X-Idempotency-Key';

/** 請求追蹤 header（O1）：server 每請求產生 requestId 並回此 header，與結構化 log 對照 */
export const REQUEST_ID_HEADER = 'X-Request-Id';

/**
 * 聲線名稱 → tier 權威對照（S9 單一真相，前後端共用）。
 * 以 GCP 聲線命名慣例判定；無法判定回 null（後端拒絕，避免 Studio 等
 * 未納入配額等級的高價聲線以低 tier 宣告繞過硬鎖）。
 * chirp 一律歸最高等級 chirp3_hd（零帳單防線從嚴）。
 */
export function resolveVoiceTier(voiceName: string): VoiceTier | null {
  const lower = voiceName.toLowerCase();
  if (lower.includes('chirp')) return 'chirp3_hd';
  if (lower.includes('neural2')) return 'neural2';
  if (lower.includes('wavenet')) return 'wavenet';
  return null;
}

export interface HealthResponse {
  ok: true;
  contractVersion?: number;
}

export interface AuthVerifyResponse {
  ok: true;
  contractVersion?: number;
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

export interface FetchUrlRequest {
  url: string;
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

export interface AiCleanBlockInput {
  id: string;
  preview: string;
  charCount: number;
  pageNumber?: number;
  prevTail?: string;
}

export interface AiCleanRequest {
  blocks: AiCleanBlockInput[];
}

export interface AiCleanDecision {
  id: string;
  role: BlockRole | 'none';
  confidence?: number;
}

export interface AiCleanResponse {
  decisions: AiCleanDecision[];
}

export interface AiMergePairInput {
  id: string;
  prevTail: string;
  nextHead: string;
  pageNumber?: number;
}

export interface AiMergeRequest {
  pairs: AiMergePairInput[];
}

export interface AiMergeDecision {
  id: string;
  merge: boolean;
  confidence?: number;
}

export interface AiMergeResponse {
  decisions: AiMergeDecision[];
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

export interface AiHierarchyRequest {
  kind: AiHierarchyKind;
  items: AiHierarchyItemInput[];
}

export interface AiHierarchyDecision {
  id: string;
  level: number | 'none';
  confidence?: number;
}

export interface AiHierarchyResponse {
  decisions: AiHierarchyDecision[];
}

export interface AiClassifyRequest {
  sampleText: string;
  imageBase64?: string;
  imageMimeType?: 'image/jpeg' | 'image/png';
}

export interface AiClassifyResponse {
  category: DocCategory;
  confidence: number;
  /** D-01 降級事實：附圖分類遇上游 429 時改純文字分類成功 */
  degraded?: 'text-only';
}

export interface AiClassifyPageInput {
  pageNumber: number;
  sampleText: string;
}

export interface AiClassifyPagesRequest {
  pages: AiClassifyPageInput[];
}

export interface AiClassifyPageDecision {
  pageNumber: number;
  category: DocCategory;
  confidence: number;
}

export interface AiClassifyPagesResponse {
  pages: AiClassifyPageDecision[];
}

export interface AiOcrGlyphsRequest {
  imageBase64: string;
  imageMimeType: 'image/png' | 'image/jpeg';
  items: Array<{ num: number; samples: string[] }>;
}

export interface AiOcrGlyphsResponse {
  results: Record<string, PuaGlyphSuggestion>;
  modelUsed: string;
}

// ---- 輕量驗證 guard ----

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

const DOC_CATEGORIES: ReadonlySet<string> = new Set([
  'prose',
  'academic',
  'sheet_music',
  'slides',
  'bible_outline',
]);

const BLOCK_ROLES: ReadonlySet<string> = new Set([
  'heading',
  'numbered',
  'body',
  'quote',
  'noise',
  'code',
  'table',
  'footnote',
  'verse',
  'caption',
  'sidenote',
  'meta',
  'toc',
]);

const ERROR_CODES: ReadonlySet<string> = new Set([
  'UNAUTHORIZED',
  'QUOTA_EXCEEDED',
  'RATE_LIMITED',
  'INVALID_INPUT',
  'TIER_MISMATCH',
  'NOT_FOUND',
  'URL_BLOCKED',
  'URL_FETCH_FAILED',
  'UPSTREAM_ERROR',
  'UPSTREAM_TIMEOUT',
  'CONFIG_MISSING',
]);

export function isApiErrorBody(value: unknown): value is { error: ApiError } {
  if (!isRecord(value) || !isRecord(value.error)) return false;
  return (
    typeof value.error.code === 'string' &&
    ERROR_CODES.has(value.error.code) &&
    typeof value.error.message === 'string'
  );
}

export function isOkResponse(value: unknown): value is HealthResponse {
  return (
    isRecord(value) &&
    value.ok === true &&
    (value.contractVersion === undefined || isFiniteNumber(value.contractVersion))
  );
}

export function isQuotaStatus(value: unknown): value is QuotaStatus {
  if (!isRecord(value) || typeof value.monthKey !== 'string') return false;
  if (!isFiniteNumber(value.aiRequestsToday) || !isRecord(value.tiers)) return false;
  if (
    value.anomalies !== undefined &&
    (!Array.isArray(value.anomalies) ||
      !value.anomalies.every(
        (a) =>
          isRecord(a) &&
          typeof a.at === 'string' &&
          (a.kind === 'refund-failed' || a.kind === 'retry-extra-unpaid') &&
          typeof a.tier === 'string' &&
          isFiniteNumber(a.chars) &&
          typeof a.monthKey === 'string',
      ))
  ) {
    return false;
  }
  const tiers = value.tiers;
  return (['wavenet', 'neural2', 'chirp3_hd'] as const).every((tier) => {
    const usage = tiers[tier];
    return (
      isRecord(usage) &&
      usage.tier === tier &&
      isFiniteNumber(usage.usedChars) &&
      isFiniteNumber(usage.hardLimitChars) &&
      isFiniteNumber(usage.freeTierChars)
    );
  });
}

export function isVoicesResponse(value: unknown): value is VoicesResponse {
  if (!isRecord(value) || !Array.isArray(value.voices)) return false;
  if (value.source !== 'gcp' && value.source !== 'fallback') return false;
  return value.voices.every(
    (v) =>
      isRecord(v) &&
      typeof v.name === 'string' &&
      typeof v.languageCode === 'string' &&
      typeof v.ssmlGender === 'string' &&
      typeof v.tier === 'string',
  );
}

export function isFetchUrlResponse(value: unknown): value is FetchUrlResponse {
  return (
    isRecord(value) &&
    typeof value.finalUrl === 'string' &&
    (value.sourceFormat === 'gdoc' || value.sourceFormat === 'url') &&
    typeof value.contentType === 'string' &&
    typeof value.html === 'string'
  );
}

function isDecisionArray<T>(
  value: unknown,
  check: (item: Record<string, unknown>) => boolean,
): value is { decisions: T[] } {
  return (
    isRecord(value) &&
    Array.isArray(value.decisions) &&
    value.decisions.every((d) => isRecord(d) && check(d))
  );
}

export function isAiCleanResponse(value: unknown): value is AiCleanResponse {
  return isDecisionArray<AiCleanDecision>(
    value,
    (d) =>
      typeof d.id === 'string' &&
      typeof d.role === 'string' &&
      (d.role === 'none' || BLOCK_ROLES.has(d.role)),
  );
}

export function isAiMergeResponse(value: unknown): value is AiMergeResponse {
  return isDecisionArray<AiMergeDecision>(
    value,
    (d) => typeof d.id === 'string' && typeof d.merge === 'boolean',
  );
}

export function isAiHierarchyResponse(value: unknown): value is AiHierarchyResponse {
  return isDecisionArray<AiHierarchyDecision>(
    value,
    (d) =>
      typeof d.id === 'string' &&
      (d.level === 'none' || isFiniteNumber(d.level)),
  );
}

export function isAiClassifyResponse(value: unknown): value is AiClassifyResponse {
  return (
    isRecord(value) &&
    typeof value.category === 'string' &&
    DOC_CATEGORIES.has(value.category) &&
    isFiniteNumber(value.confidence) &&
    (value.degraded === undefined || value.degraded === 'text-only')
  );
}

export function isAiClassifyPagesResponse(
  value: unknown,
): value is AiClassifyPagesResponse {
  return (
    isRecord(value) &&
    Array.isArray(value.pages) &&
    value.pages.every(
      (p) =>
        isRecord(p) &&
        isFiniteNumber(p.pageNumber) &&
        typeof p.category === 'string' &&
        DOC_CATEGORIES.has(p.category) &&
        isFiniteNumber(p.confidence),
    )
  );
}

export function isAiOcrGlyphsResponse(value: unknown): value is AiOcrGlyphsResponse {
  if (!isRecord(value) || !isRecord(value.results)) return false;
  if (typeof value.modelUsed !== 'string') return false;
  return Object.values(value.results).every(
    (r) =>
      isRecord(r) &&
      typeof r.best === 'string' &&
      Array.isArray(r.alts) &&
      r.alts.every((a) => typeof a === 'string'),
  );
}
