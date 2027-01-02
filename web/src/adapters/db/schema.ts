import type { TemplateFingerprintRecord } from '@reader/shared';
import type { DocumentSummary, FullDocument } from '../../domain/types';
import { deriveProgressAnchor, resolveProgressAnchor } from '../../domain/progress-anchor';
import {
  CURRENT_SETTINGS_VERSION,
  DEFAULT_SETTINGS,
  type UserSettings,
} from '../../types/settings';
import {
  CURRENT_SCHEMA_VERSION,
  type AudioCacheEntry,
  type BookmarkRecord,
  type GlyphMapEntry,
  type LexiconEntry,
  type SourceBlobRecord,
  type TombstoneRecord,
} from '../../types/storage';
import { StorageError } from './errors';

/**
 * 儲存形狀：摘要衍生、設定只補缺省、讀出形狀驗證（輕量 guard，
 * 不以型別斷言信任 IDB 內容；驗證失敗拋 StorageError invalid_shape）。
 */

/**
 * 由完整文件衍生書架摘要（Q-07 兩層）：剝離 blocks/sentences 與重資產，
 * 進度錨點依 lastSentenceIndex 重新衍生（與 sentences 一致，C-165）。
 */
export function deriveSummary(doc: FullDocument): DocumentSummary {
  const {
    blocks: _blocks,
    sentences,
    previousSnapshot: _snapshot,
    overrides: _overrides,
    unmatchedOverrides: _unmatched,
    glyphMap: _glyphMap,
    glyphSuggestions: _glyphSuggestions,
    puaFonts: _puaFonts,
    aiPreviewCache: _aiPreviewCache,
    styleState: _styleState,
    fingerprintSignature: _fingerprint,
    progressAnchor: existingAnchor,
    ...rest
  } = doc;
  // 既有語意錨點為權威（C-165）：rebuild 後 sentences 位移仍恢復同一句，
  // index 快取隨錨點修正；無錨點才由 index 衍生。
  const lastSentenceIndex = existingAnchor
    ? resolveProgressAnchor(doc, existingAnchor, doc.lastSentenceIndex)
    : doc.lastSentenceIndex;
  const progressAnchor =
    existingAnchor ?? deriveProgressAnchor(doc, doc.lastSentenceIndex);
  return {
    ...rest,
    lastSentenceIndex,
    ...(progressAnchor ? { progressAnchor } : {}),
    schemaVersion: CURRENT_SCHEMA_VERSION,
    totalSentencesCount: sentences.length,
    sentenceEstimatedSeconds: sentences.map((s) => s.estimatedSeconds),
    completeness: doc.segments?.some((seg) => seg.parseStatus === 'pending')
      ? 'partial'
      : 'complete',
  };
}

/**
 * 設定只補缺省、永不覆蓋（Q-19）：已存值（含 false／空字串）一律保留，
 * 僅缺漏欄位以預設補齊；readingOptions 逐鍵同理。settingsVersion 升至目前版。
 * 不做舊欄位遷移——S2 乾淨重設（Q-14），舊設定不遷入新 DB。
 */
export function fillSettingsDefaults(saved?: Partial<UserSettings> | null): UserSettings {
  if (!saved) return { ...DEFAULT_SETTINGS, readingOptions: { ...DEFAULT_SETTINGS.readingOptions } };
  const defaults = DEFAULT_SETTINGS as unknown as Record<string, unknown>;
  const filled: Record<string, unknown> = { ...DEFAULT_SETTINGS };
  for (const [key, value] of Object.entries(saved)) {
    if (key === 'readingOptions' || value === undefined) continue;
    if (!Object.prototype.hasOwnProperty.call(defaults, key)) continue;
    const expectedType = typeof defaults[key];
    if (typeof value !== expectedType) continue;
    if (expectedType === 'number' && !Number.isFinite(value as number)) continue;
    filled[key] = value;
  }
  const readingOptions: Record<string, boolean | string> = {
    ...DEFAULT_SETTINGS.readingOptions,
  };
  if (isRecord(saved.readingOptions)) {
    for (const [k, v] of Object.entries(saved.readingOptions)) {
      if (typeof v === 'boolean' || typeof v === 'string') {
        readingOptions[k] = v;
      }
    }
  }
  // 舊欄位 skipBibleCitations=true 且新鍵缺省時補入（補缺省，非覆蓋已存值）
  if (
    saved.skipBibleCitations === true &&
    readingOptions['bible.skipCitations'] === undefined
  ) {
    readingOptions['bible.skipCitations'] = true;
  }
  filled.readingOptions = readingOptions;
  filled.settingsVersion = CURRENT_SETTINGS_VERSION;
  return filled as unknown as UserSettings;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(store: string, field: string): StorageError {
  return new StorageError('invalid_shape', `本機資料形狀異常（${store}.${field}），無法安全讀取。`);
}

function requireString(rec: Record<string, unknown>, store: string, field: string): void {
  if (typeof rec[field] !== 'string') throw invalid(store, field);
}

function requireNumber(rec: Record<string, unknown>, store: string, field: string): void {
  if (typeof rec[field] !== 'number' || !Number.isFinite(rec[field])) throw invalid(store, field);
}

function requireArray(rec: Record<string, unknown>, store: string, field: string): void {
  if (!Array.isArray(rec[field])) throw invalid(store, field);
}

export function validateSummary(value: unknown): DocumentSummary {
  if (!isRecord(value)) throw invalid('summaries', '(record)');
  requireString(value, 'summaries', 'id');
  requireString(value, 'summaries', 'title');
  requireString(value, 'summaries', 'updatedAt');
  requireNumber(value, 'summaries', 'totalSentencesCount');
  requireArray(value, 'summaries', 'sentenceEstimatedSeconds');
  // O3 rev：舊摘要無此欄位視為 0；有值須為非負有限數
  if (value.rev !== undefined && (typeof value.rev !== 'number' || !Number.isFinite(value.rev) || value.rev < 0)) {
    throw invalid('summaries', 'rev');
  }
  if ('blocks' in value || 'sentences' in value) throw invalid('summaries', 'blocks/sentences');
  return value as unknown as DocumentSummary;
}

export function validateFullDocument(value: unknown): FullDocument {
  if (!isRecord(value)) throw invalid('documents', '(record)');
  requireString(value, 'documents', 'id');
  requireString(value, 'documents', 'title');
  requireArray(value, 'documents', 'blocks');
  requireArray(value, 'documents', 'sentences');
  requireNumber(value, 'documents', 'lastSentenceIndex');
  if (value.rev !== undefined && (typeof value.rev !== 'number' || !Number.isFinite(value.rev) || value.rev < 0)) {
    throw invalid('documents', 'rev');
  }
  return value as unknown as FullDocument;
}

export function validateSettings(value: unknown): Partial<UserSettings> {
  if (!isRecord(value)) throw invalid('settings', '(record)');
  if (value.readingOptions !== undefined && !isRecord(value.readingOptions)) {
    throw invalid('settings', 'readingOptions');
  }
  return value as Partial<UserSettings>;
}

export function validateSource(value: unknown): SourceBlobRecord {
  if (!isRecord(value)) throw invalid('sources', '(record)');
  requireString(value, 'sources', 'id');
  requireString(value, 'sources', 'documentId');
  requireNumber(value, 'sources', 'byteLength');
  if (!('data' in value)) throw invalid('sources', 'data');
  return value as unknown as SourceBlobRecord;
}

export function validateAudioEntry(value: unknown): AudioCacheEntry {
  if (!isRecord(value)) throw invalid('audioCache', '(record)');
  requireString(value, 'audioCache', 'key');
  requireString(value, 'audioCache', 'documentId');
  requireNumber(value, 'audioCache', 'byteLength');
  requireNumber(value, 'audioCache', 'lastAccessedAt');
  if (!('blob' in value)) throw invalid('audioCache', 'blob');
  return value as unknown as AudioCacheEntry;
}

export function validateTemplate(value: unknown): TemplateFingerprintRecord {
  if (!isRecord(value)) throw invalid('templates', '(record)');
  requireString(value, 'templates', 'id');
  requireString(value, 'templates', 'category');
  if (value.sourceKind !== 'pdf' && value.sourceKind !== 'url') {
    throw invalid('templates', 'sourceKind');
  }
  return value as unknown as TemplateFingerprintRecord;
}

export function validateLexiconEntry(value: unknown): LexiconEntry {
  if (!isRecord(value)) throw invalid('lexicon', '(record)');
  requireString(value, 'lexicon', 'id');
  requireString(value, 'lexicon', 'match');
  requireString(value, 'lexicon', 'value');
  return value as unknown as LexiconEntry;
}

export function validateTombstone(value: unknown): TombstoneRecord {
  if (!isRecord(value)) throw invalid('tombstones', '(record)');
  requireString(value, 'tombstones', 'documentId');
  requireNumber(value, 'tombstones', 'deletedAt');
  return value as unknown as TombstoneRecord;
}

export function validateBookmark(value: unknown): BookmarkRecord {
  if (!isRecord(value)) throw invalid('bookmarks', '(record)');
  requireString(value, 'bookmarks', 'id');
  requireString(value, 'bookmarks', 'documentId');
  requireNumber(value, 'bookmarks', 'sentenceIndex');
  requireString(value, 'bookmarks', 'preview');
  requireString(value, 'bookmarks', 'createdAt');
  if (!isRecord(value.anchor)) throw invalid('bookmarks', 'anchor');
  if (typeof value.anchor.blockAnchor !== 'string') {
    throw invalid('bookmarks', 'anchor.blockAnchor');
  }
  if (
    typeof value.anchor.sentenceOrdinal !== 'number' ||
    !Number.isFinite(value.anchor.sentenceOrdinal)
  ) {
    throw invalid('bookmarks', 'anchor.sentenceOrdinal');
  }
  if (typeof value.anchor.sentenceHash !== 'string') {
    throw invalid('bookmarks', 'anchor.sentenceHash');
  }
  return value as unknown as BookmarkRecord;
}

export function validateGlyphMapEntry(value: unknown): GlyphMapEntry {
  if (!isRecord(value)) throw invalid('glyphMap', '(record)');
  requireString(value, 'glyphMap', 'key');
  requireString(value, 'glyphMap', 'fontName');
  requireNumber(value, 'glyphMap', 'codePoint');
  requireString(value, 'glyphMap', 'value');
  requireNumber(value, 'glyphMap', 'confidence');
  requireString(value, 'glyphMap', 'updatedAt');
  if (
    value.source !== 'user' &&
    value.source !== 'vision' &&
    value.source !== 'import'
  ) {
    throw invalid('glyphMap', 'source');
  }
  const codePoint = value.codePoint as number;
  if (!Number.isInteger(codePoint) || codePoint < 0xe000 || codePoint > 0xf8ff) {
    throw invalid('glyphMap', 'codePoint');
  }
  const confidence = value.confidence as number;
  if (confidence < 0 || confidence > 1) throw invalid('glyphMap', 'confidence');
  const trimmedVal = (value.value as string).trim();
  if (!(value.fontName as string) || !trimmedVal || trimmedVal.length > 16) {
    throw invalid('glyphMap', 'fontName/value');
  }
  if (value.contested !== undefined) {
    const c = value.contested;
    if (
      !isRecord(c) ||
      typeof c.value !== 'string' ||
      !c.value.trim() ||
      c.value.trim().length > 16 ||
      typeof c.confidence !== 'number' ||
      !Number.isFinite(c.confidence) ||
      c.confidence < 0 ||
      c.confidence > 1 ||
      (c.source !== 'user' && c.source !== 'vision' && c.source !== 'import') ||
      typeof c.updatedAt !== 'string'
    ) {
      throw invalid('glyphMap', 'contested');
    }
  }
  return value as unknown as GlyphMapEntry;
}
