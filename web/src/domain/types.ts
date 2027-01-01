import type {
  BlockFlag,
  BlockNumberingMeta,
  BlockRole,
  CategorySource,
  DocCategory,
  DocumentRecord,
  FingerprintSignature,
  LayoutDirection,
  SourceFormat,
  StyleFingerprint,
  TextBlock,
} from '@reader/shared';

export type { BlockFlag, CategorySource };
export type { BlockLayoutHint } from '../core/structure/numbering';
import type { BlockLayoutHint } from '../core/structure/numbering';

/**
 * 階段型別（S1 凍結，架構書 v2 §4.1）：每階段具名型別，不變量進型別而非註解。
 * Raw 無 role/level/flags/anchor；Structured 已套規則與結構；Final 具 anchor/flags。
 * 現有 parser 產出 TextBlock 形狀，於 adapter 邊界轉換為 ExtractResult，
 * finalize 判 kind 而非格式名。持久化形狀仍為 DocumentRecord（S2 新 schema 再收緊）。
 */

export interface RawBlock {
  id: string;
  order: number;
  text: string;
  rawText?: string;
  pageNumber?: number;
  subPage?: number;
}

export interface StructuredBlock extends RawBlock {
  role: BlockRole;
  ruleRole: BlockRole;
  skipped: boolean;
  roleSource?: 'rule' | 'ai' | 'user';
  roleConfidence?: number;
  level?: number;
  ruleLevel?: number;
  levelSource?: 'rule' | 'ai' | 'user';
  levelConfidence?: number;
  numbering?: BlockNumberingMeta;
  aiChecked?: boolean;
  style?: StyleFingerprint;
  mergeChecked?: boolean;
}

export interface FinalBlock extends StructuredBlock {
  anchor: string;
  flags: BlockFlag[];
}

export interface ExtractMeta {
  title: string;
  sourceFormat: SourceFormat;
  sourceRef?: string;
  detectedLayout: LayoutDirection;
  category?: DocCategory;
  categorySource?: CategorySource;
  categoryConfidence?: number;
  pageCategories?: Record<number, DocCategory>;
  pageCategoryConfidences?: Record<number, number>;
  skippedImagePages?: number[];
  largeImagePages?: number[];
  fingerprintSignature?: FingerprintSignature;
  templateId?: string;
}

export type ExtractResult =
  | {
      kind: 'raw';
      items: Array<{ block: TextBlock; hint?: BlockLayoutHint }>;
      meta: ExtractMeta;
    }
  | {
      kind: 'structured';
      items: Array<{ block: TextBlock; hint?: BlockLayoutHint }>;
      meta: ExtractMeta;
    };

/** 非確定性注入：finalize 的 id/時間改參數注入，單元測試可確定性比對 */
export interface StageContext {
  now: () => string;
  newId: () => string;
}

export const defaultStageContext: StageContext = {
  now: () => new Date().toISOString(),
  newId: () =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `doc-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
};

/** 降級事實（Q-04：分類/儲存失敗顯示非阻斷提示的資料來源） */
export interface Degradation {
  stage: 'classify' | 'template' | 'storage' | 'rule' | 'enrich';
  code: string;
  message: string;
}

/** 書架摘要（S2 兩層模型型別先行：不含 blocks/sentences） */
export type DocumentSummary = Omit<DocumentRecord, 'blocks' | 'sentences'> & {
  totalSentencesCount: number;
};

/** 完整文件（開書才載入） */
export type FullDocument = DocumentRecord;

export function toDocumentSummary(doc: DocumentRecord): DocumentSummary {
  const { blocks: _blocks, sentences, ...rest } = doc;
  return { ...rest, totalSentencesCount: doc.totalSentencesCount ?? sentences.length };
}
