import type {
  BlockFlag,
  BlockNumberingMeta,
  BlockRole,
  CategorySource,
  DocCategory,
  DocumentRecord,
  StyleFingerprint,
  TextBlock,
} from '@reader/shared';
import type { Degradation } from './stage';

export type { BlockFlag, CategorySource };
export type { BlockLayoutHint } from '../core/structure/numbering';

/**
 * 階段型別（S1 凍結，架構書 v2 §4.1）：每階段具名型別，不變量進型別而非註解。
 * Raw 無 role/level/flags/anchor；Structured 已套規則與結構；Final 具 anchor/flags。
 * parser 產出持久化形狀，於 adapter 邊界（domain/block-boundary）轉換為
 * RawBlock＋SeedAnnotation；Finalize 產 FinalBlock，Persist 邊界才還原
 * 持久化形狀。持久化形狀為兩層模型（S2：DocumentSummary／FullDocument）。
 * M1 txt、M2 全部非 PDF、M4 PDF 複合階段、M5 Enrich 子管線三型別
 * 全流通；ExtractResult／ExtractMeta 過渡形狀已於 M4 刪除（設計 §4.2）。
 * M5 型別強制（D-S4）：中間層（編排＋階段內部）禁用持久化區塊型別，
 * eslint 強制；僅邊界模組（block-boundary／rebuild／ai-decisions／
 * edit-document／reanalyze／components／parsers 內部）可見 PersistedBlock。
 */

export interface RawBlock {
  id: string;
  order: number;
  text: string;
  rawText?: string;
  /** F2 簡轉繁前的簡體原文（text 為繁體；見 shared TextBlock.sourceText） */
  sourceText?: string;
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

/**
 * parser 預判註記（M2 正式化，設計 §4.3）：格式知識屬 Extract 內部——
 * parser 產 TextBlock 形狀時已判定的 role／level／skipped 等欄位，
 * 邊界轉換時與 RawBlock 無損分離保存，Clean 階段重組後即消失，
 * 不進後續階段型別、更不進持久化。M5 optional-bag 清理：flags／
 * anchor／origin 分屬 Finalize／使用者編輯，parser seed 型別明示排除，
 * 邊界轉換一併丟棄（parser 產出本無此三欄，grep＋轉換測試鎖定）；
 * 其餘欄位為持久化形狀扣掉 RawBlock，新增欄位自動進 seed、
 * 不會靜默遺失（轉換測試鎖定）。
 */
export type SeedAnnotation = Omit<
  TextBlock,
  keyof RawBlock | 'flags' | 'anchor' | 'origin'
>;

/**
 * Clean 輸出區塊（M2 分工明示，D-S1）：形狀同 StructuredBlock，但定案
 * 範圍不同——Clean 定案 role／ruleRole／skipped（除噪判定＋規則清理）；
 * level／numbering 此時僅為 seed 預判或規則初值，未定案，經 Structure
 * 階段階層分析後才定案（StructuredDoc.blocks）。讀 CleanedBlock 的
 * level 做決策是誤用，型別別名即文件。
 */
export type CleanedBlock = StructuredBlock;

export interface FinalBlock extends StructuredBlock {
  anchor: string;
  flags: BlockFlag[];
}

/**
 * 持久化區塊形狀（shared TextBlock 的邊界別名，M5）：只在 Persist／
 * Rebuild／Enrich 決策套用／區塊編輯邊界出現；中間層一律流通
 * Raw／Structured／Final（D-S4 lint 強制，eslint.config.mjs）。
 * 持久化形狀本身不縮（§7.1：相容性與資產保全優先），optional 欄位
 * 為稀疏標注（來源／信心／編號／樣式），非未定案的 optional-bag：
 * 每欄位的寫入階段見 StructuredBlock／FinalBlock 分工。
 */
export type PersistedBlock = TextBlock;

/**
 * Classify 階段輸出（§三 #4；M5 自 app/classification 移至 domain，
 * 使階段文件型別與邊界轉換不反向依賴 app 層）：類別／來源／信心／
 * 範本學習證據，meta 不再夾帶 category（§4.2 ExtractMeta 刪除後形狀）。
 */
export interface CategoryDecision {
  category: DocCategory;
  source: CategorySource;
  confidence?: number;
  templateId?: string;
  /** 是否可計入範本學習證據（僅 ai/fingerprint 為 true） */
  learnable: boolean;
  degradations: Degradation[];
}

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

/** 降級事實定義移至 domain/stage（M1 階段契約，stage 擴充為 StageName）；此處 re-export 維持既有 import 路徑 */
export type { Degradation } from './stage';

/**
 * 書架摘要（S2 兩層模型 Q-07：summaries store，書架只讀此層）。
 * 不含 blocks/sentences 與重資產（overrides/glyph 建議/AI 快取/快照/樣式狀態/指紋，
 * 皆只存完整文件層）；摘要由完整文件衍生、同交易寫入（adapters/db deriveSummary）。
 * 型別與 store 邊界分離，摘要覆寫完整文件在編譯期不可能（舊防覆寫 throw 已刪）。
 */
export type DocumentSummary = Omit<
  DocumentRecord,
  | 'blocks'
  | 'sentences'
  | 'previousSnapshot'
  | 'overrides'
  | 'unmatchedOverrides'
  | 'glyphMap'
  | 'glyphSuggestions'
  | 'puaFonts'
  | 'aiPreviewCache'
  | 'styleState'
  | 'fingerprintSignature'
> & {
  /** 儲存形狀版本（S2 從 1 重起） */
  schemaVersion: number;
  totalSentencesCount: number;
  /** 每句估計秒數（輕量，供書架剩餘時間精確計算，不載 sentences） */
  sentenceEstimatedSeconds: number[];
  /** 分段解析完整度（有 pending segment 為 partial） */
  completeness: 'complete' | 'partial';
};

/** 完整文件（documents store，開書才載入） */
export type FullDocument = DocumentRecord;
