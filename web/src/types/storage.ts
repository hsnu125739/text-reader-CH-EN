/**
 * IndexedDB 形狀型別住所（S1 型別回家）：定義仍在 @reader/shared 以維持既有 import 相容，
 * S2 新 schema（summaries/documents/…）時定義正式遷入並依兩層模型重設計。
 */
export type {
  AudioCacheEntry,
  DocChunkMeta,
  DocChunkRecord,
  LexiconEntry,
  SourceBlobRecord,
  TemplateFingerprintRecord,
} from '@reader/shared';
export type { DocumentSummary, FullDocument } from '../domain/types';
