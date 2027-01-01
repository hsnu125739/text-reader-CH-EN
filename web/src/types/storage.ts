import type {
  DocCategory,
  FeatureId,
  ProgressAnchor,
  SourceFormat,
} from '@reader/shared';

/**
 * IndexedDB 形狀型別（S2 正式遷入 web，S1 遺留結案）：九個 store 的紀錄形狀
 * 定義於此，repository 實作見 adapters/db。schemaVersion 從 1 重起（Q-14/Q-19），
 * 與 pipelineVersion／settingsVersion 互不干擾；F2 書籤新增 bookmarks store
 * 升至 2，upgrade 只增 store、既有書架資料原地保留（不重設）。
 * 例外：TemplateFingerprintRecord 定義保留於 @reader/shared——parsers/pdf/
 * 直接 import 它（S7 前一行不碰，見完整開發計畫 §6 紀律 3）。
 */

export const CURRENT_SCHEMA_VERSION = 2;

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

/**
 * `bookmarks` store（F2）：文件內書籤，by-documentId 索引。
 * 位置以進度語意錨點（ProgressAnchor，C-165）為權威：重新分析／重建句子後
 * 比照進度錨點盡力還原（區塊→句序→hash→index 快取夾限）；sentenceIndex
 * 僅為建立當下的 index 快取（錨點全失時的 fallback，不雙寫權威值）。
 * preview 為建立當下句子文字節錄（原文節錄不改寫），供清單呈現——
 * 即使原句已消失仍可辨識書籤內容。獨立 store 而非塞入文件兩層：
 * 書籤增刪不觸碰完整文件／摘要（比照進度只寫摘要層的輕量紀律），
 * 刪除文件時同交易級聯清除。
 */
export interface BookmarkRecord {
  id: string;
  documentId: string;
  anchor: ProgressAnchor;
  sentenceIndex: number;
  preview: string;
  /** ISO 時間（建立當下） */
  createdAt: string;
}
