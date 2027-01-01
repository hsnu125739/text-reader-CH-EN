import type {
  DocCategory,
  FeatureId,
  SourceFormat,
} from '@reader/shared';

/**
 * IndexedDB 形狀型別（S2 正式遷入 web，S1 遺留結案）：八個 store 的紀錄形狀
 * 定義於此，repository 實作見 adapters/db。schemaVersion 從 1 重起（Q-14/Q-19），
 * 與 pipelineVersion／settingsVersion 互不干擾。
 * 例外：TemplateFingerprintRecord 定義保留於 @reader/shared——parsers/pdf.ts
 * 直接 import 它且 S7 前一行不碰（見完整開發計畫 §6 紀律 3）。
 */

export const CURRENT_SCHEMA_VERSION = 1;

export type { DocumentSummary, FullDocument } from '../domain/types';
export type { ProgressAnchor } from '@reader/shared';

/** `sources` store：原始檔（可選保存） */
export interface SourceBlobRecord {
  id: string;
  documentId: string;
  format: SourceFormat;
  fileName?: string;
  sourceRef?: string;
  mimeType: string;
  data: Blob | string;
  byteLength: number;
  sha256: string;
  createdAt: number;
}

/** `audioCache` store：內容定址音訊（LRU 上限見 settings.cacheLimitBytes） */
export interface AudioCacheEntry {
  /** sha256(voiceName + '|' + ssmlEnabled + '|' + speakingContent) */
  key: string;
  documentId: string;
  sentenceId: string;
  voiceName: string;
  mimeType: string;
  blob: Blob;
  byteLength: number;
  createdAt: number;
  lastAccessedAt: number;
}

/** `lexicon` store：使用者朗讀詞典 */
export interface LexiconEntry {
  id: string;
  match: string;
  action: 'replace' | 'phoneme' | 'sub';
  value: string;
  scope?: 'all' | DocCategory | FeatureId;
  note?: string;
  source: 'builtin' | 'user';
}

/**
 * `tombstones` store（C-166/Q-08）：已刪文件記錄，長期保留（D-07）。
 * 所有背景寫入（saveDocument／saveSource／putAudio／進度）寫入前查此 store，
 * 命中丟棄，刪除後不復活。
 */
export interface TombstoneRecord {
  documentId: string;
  deletedAt: number;
}
