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

export interface HealthResponse {
  ok: true;
}

export interface AuthVerifyResponse {
  ok: true;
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
  'URL_BLOCKED',
  'URL_FETCH_FAILED',
  'UPSTREAM_ERROR',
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
  return isRecord(value) && value.ok === true;
}

export function isQuotaStatus(value: unknown): value is QuotaStatus {
  if (!isRecord(value) || typeof value.monthKey !== 'string') return false;
  if (!isFiniteNumber(value.aiRequestsToday) || !isRecord(value.tiers)) return false;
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
    isFiniteNumber(value.confidence)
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
