import type {
  DocCategory,
  FeatureId,
  ProgressAnchor,
  SourceFormat,
} from '@reader/shared';

/**
 * IndexedDB 形狀型別（S2 正式遷入 web，S1 遺留結案）：十個 store 的紀錄形狀
 * 定義於此，repository 實作見 adapters/db。schemaVersion 從 1 重起（Q-14/Q-19），
 * 與 pipelineVersion／settingsVersion 互不干擾；F2 書籤新增 bookmarks store
 * 升至 2，F3 PUA 對映新增 glyphMap store 升至 3，upgrade 只增 store、
 * 既有書架資料原地保留（不重設）。
 * 例外：TemplateFingerprintRecord 定義保留於 @reader/shared——parsers/pdf/
 * 直接 import 它（S7 前一行不碰，見完整開發計畫 §6 紀律 3）。
 */

export const CURRENT_SCHEMA_VERSION = 3;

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

/** F3 PUA 對映來源：使用者確認／Vision 辨識／匯入備份（來源不明時） */
export type GlyphMapSource = 'user' | 'vision' | 'import';

/**
 * `glyphMap` store（F3）：跨文件 PUA 造字對映表，鍵＝正規化字體名＋碼點
 * （同字體同碼點才同字；字體缺失／通用字族不入表）。信心與衝突規則見
 * core/glyph-map。獨立 store 而非塞入文件：對映跨文件共用、匯入先查表
 * 命中直接還原、未命中才送 Vision、辨識結果寫回；刪除文件不刪對映
 * （知識資產，比照 templates／lexicon）。
 */
export interface GlyphMapEntry {
  /** `${fontName}|U+XXXX`（由 fontName＋codePoint 衍生，讀寫皆重算不信任外部值） */
  key: string;
  /** 正規化字體名（去 subset 前綴／字重後綴／分隔符、小寫） */
  fontName: string;
  /** PUA 碼點（U+E000–U+F8FF） */
  codePoint: number;
  /** 還原字（可多字元） */
  value: string;
  /** 信心 0–1（user=1／vision=0.8／來源不明匯入封頂 0.6；自動還原門檻 0.7） */
  confidence: number;
  source: GlyphMapSource;
  /** ISO 時間（最後寫入） */
  updatedAt: string;
  /**
   * 衝突挑戰者（同鍵不同還原值且證據達門檻）：存在時停止自動套用、
   * 提示使用者手動確認；使用者確認任一值即清除（見 core/glyph-map）。
   * 跨出版方 EUDC 碼點分配不同時之誤配保險。
   */
  contested?: {
    value: string;
    confidence: number;
    source: GlyphMapSource;
    updatedAt: string;
  };
}
