/**
 * 區塊型別邊界轉換（主流程階段契約設計 §4.2，M5 自 app/orchestrator
 * 搬移）：持久化形狀（PersistedBlock）只在本模組與 Persist／Rebuild／
 * Enrich 決策邊界出現；中間層流通 RawBlock（Extract）→ CleanedBlock
 * （Clean）→ StructuredBlock（Structure）→ FinalBlock（Finalize），
 * D-S4 lint 強制中間層禁用持久化型別。轉換欄位子集明示、遺失即設計
 * 錯誤，邊界轉換測試鎖定（m1／m4／m5）。
 */
import type {
  DocCategory,
  DocStyleState,
  FeatureId,
  FingerprintSignature,
  LayoutDirection,
  SentenceItem,
  SentenceLang,
  SourceFormat } from '@reader/shared';
import type { BlockLayoutHint } from '../core/structure/numbering';
import type { WebParseResult } from '../core/structure/hierarchy';
import type {
  CategoryDecision,
  CleanedBlock,
  FinalBlock,
  PersistedBlock,
  RawBlock,
  SeedAnnotation,
  StructuredBlock } from './types';

/** Extract 單項：RawBlock 本體＋版面提示＋parser 預判註記（SeedAnnotation） */
export interface ExtractedItem {
  block: RawBlock;
  hint?: BlockLayoutHint;
  seed: SeedAnnotation;
}

/** Extract 輸出 meta：類別不在此（CategoryDecision 承載，§4.2） */
export interface ExtractedDocMeta {
  title: string;
  sourceFormat: SourceFormat;
  sourceRef?: string;
  detectedLayout: LayoutDirection;
  pageCategories?: Record<number, DocCategory>;
  pageCategoryConfidences?: Record<number, number>;
  skippedImagePages?: number[];
  largeImagePages?: number[];
  fingerprintSignature?: FingerprintSignature;
  /** F2：解析產出已簡轉繁（Persist 邊界寫入 DocumentRecord） */
  convertedFromSimplified?: boolean;
  /** F3：PUA 字體紀錄（Persist 邊界寫入 DocumentRecord.puaFonts） */
  puaFonts?: Record<string, string[]>;
}

/** Extract 輸出（post-extract 格式產 Raw；複合階段產 StructuredDoc） */
export interface ExtractedDoc {
  meta: ExtractedDocMeta;
  items: ExtractedItem[];
}

/**
 * Clean 輸出：CleanedBlock（role／skipped 定案，level／numbering 未定案，
 * 分工見 domain/types CleanedBlock）＋對齊提示（Structure 輸入）。
 */
export interface CleanedDoc {
  meta: ExtractedDocMeta;
  decision: CategoryDecision;
  blocks: CleanedBlock[];
  hints: (BlockLayoutHint | undefined)[];
}

/** Structure 輸出：階層完成（role／level／numbering 定案） */
export interface StructuredDoc {
  meta: ExtractedDocMeta;
  decision: CategoryDecision;
  blocks: StructuredBlock[];
}

/** Finalize 輸出：FinalBlock＋sentences＋文件級分析（Persist 輸入前身） */
export interface FinalizedDoc {
  meta: ExtractedDocMeta;
  decision: CategoryDecision;
  blocks: FinalBlock[];
  sentences: SentenceItem[];
  totalEstimatedSeconds: number;
  features: FeatureId[];
  styleState: DocStyleState;
  primaryLang: SentenceLang;
}

/** PersistedBlock → RawBlock＋seed：Raw 欄位與其餘欄位無損分離 */
export function toExtractedItem(block: PersistedBlock, hint?: BlockLayoutHint): ExtractedItem {
  // flags／anchor／origin 屬 Finalize／使用者編輯，seed 型別明示排除（M5）
  const { id, order, text, rawText, sourceText, pageNumber, subPage, flags: _flags, anchor: _anchor, origin: _origin, ...seed } = block;
  const raw: RawBlock = {
    id,
    order,
    text,
    ...(rawText !== undefined ? { rawText } : {}),
    ...(sourceText !== undefined ? { sourceText } : {}),
    ...(pageNumber !== undefined ? { pageNumber } : {}),
    ...(subPage !== undefined ? { subPage } : {}),
  };
  return { block: raw, ...(hint ? { hint } : {}), seed };
}

/** RawBlock＋seed → StructuredBlock（Clean 階段輸入重組；seed 欄位即結構標注） */
export function fromExtractedItem(item: ExtractedItem): StructuredBlock {
  return { ...item.block, ...item.seed };
}

/**
 * PersistedBlock → StructuredBlock：flags／anchor 由 Finalize 負責、origin 僅
 * 使用者編輯產生，三者在此階段前不存在，轉換明示不帶（測試鎖定）。
 */
export function toStructuredBlock(block: PersistedBlock): StructuredBlock {
  const {
    id, order, text, rawText, sourceText, pageNumber, subPage,
    role, ruleRole, skipped, roleSource, roleConfidence,
    level, ruleLevel, levelSource, levelConfidence,
    numbering, aiChecked, style, mergeChecked,
  } = block;
  return {
    id, order, text, role, ruleRole, skipped,
    ...(rawText !== undefined ? { rawText } : {}),
    ...(sourceText !== undefined ? { sourceText } : {}),
    ...(pageNumber !== undefined ? { pageNumber } : {}),
    ...(subPage !== undefined ? { subPage } : {}),
    ...(roleSource !== undefined ? { roleSource } : {}),
    ...(roleConfidence !== undefined ? { roleConfidence } : {}),
    ...(level !== undefined ? { level } : {}),
    ...(ruleLevel !== undefined ? { ruleLevel } : {}),
    ...(levelSource !== undefined ? { levelSource } : {}),
    ...(levelConfidence !== undefined ? { levelConfidence } : {}),
    ...(numbering !== undefined ? { numbering } : {}),
    ...(aiChecked !== undefined ? { aiChecked } : {}),
    ...(style !== undefined ? { style } : {}),
    ...(mergeChecked !== undefined ? { mergeChecked } : {}),
  };
}

/**
 * PersistedBlock（已錨定＋旗標）→ FinalBlock：flags 正規化為陣列（缺省＝[]），
 * anchor 由 assignBlockAnchors 保證存在；出口轉換再還原持久化形狀。
 */
export function toFinalBlock(block: PersistedBlock): FinalBlock {
  return {
    ...toStructuredBlock(block),
    anchor: block.anchor ?? '',
    flags: block.flags ? [...block.flags] : [],
  };
}

/**
 * FinalBlock → PersistedBlock（Persist 邊界）：空 flags 還原為缺省，
 * 與舊路徑持久化形狀逐字一致（corpus baseline 零差異）。
 */
export function fromFinalBlock(block: FinalBlock): PersistedBlock {
  const { flags, ...rest } = block;
  return flags.length > 0 ? { ...rest, flags } : rest;
}

function toExtractedDocMeta(parsed: WebParseResult): ExtractedDocMeta {
  return {
    title: parsed.title,
    sourceFormat: parsed.sourceFormat,
    detectedLayout: parsed.detectedLayout,
    ...(parsed.sourceRef ? { sourceRef: parsed.sourceRef } : {}),
    ...(parsed.pageCategories ? { pageCategories: parsed.pageCategories } : {}),
    ...(parsed.pageCategoryConfidences
      ? { pageCategoryConfidences: parsed.pageCategoryConfidences }
      : {}),
    ...(parsed.skippedImagePages?.length
      ? { skippedImagePages: parsed.skippedImagePages }
      : {}),
    ...(parsed.largeImagePages?.length ? { largeImagePages: parsed.largeImagePages } : {}),
    ...(parsed.fingerprintSignature
      ? { fingerprintSignature: parsed.fingerprintSignature }
      : {}),
    ...(parsed.convertedFromSimplified ? { convertedFromSimplified: true } : {}),
    ...(parsed.puaFonts && Object.keys(parsed.puaFonts).length > 0
      ? { puaFonts: parsed.puaFonts }
      : {}),
  };
}

/** parser 產出 → ExtractedDoc（adapter 邊界；同步入口與續載共用） */
export function toExtractedDoc(parsed: WebParseResult): ExtractedDoc {
  const items = parsed.blocks.map((block, i) => toExtractedItem(block, parsed.layoutHints?.[i]));
  return { meta: toExtractedDocMeta(parsed), items };
}

/**
 * 複合階段產出 → StructuredDoc（§4.4 邊界型別化）：分類決策已於
 * 複合階段內部完成（specified／範本／AI／逐頁，Q-01），meta 的
 * category 欄位在此收斂為 CategoryDecision（learnable 依來源：
 * 僅 ai／fingerprint 計入範本學習證據，Q-09）；區塊經
 * toStructuredBlock 轉換——parser 產出無 anchor／flags／origin
 * （Finalize／使用者編輯才產生），轉換無損（測試鎖定）。
 * category 缺省時 fallback 指定類別／prose、source 缺省 default，
 * 與舊編排逐字一致。
 */
export function toStructuredDoc(
  parsed: WebParseResult,
  specifiedCategory?: DocCategory,
): StructuredDoc {
  const source = parsed.categorySource ?? 'default';
  const decision: CategoryDecision = {
    category: parsed.category ?? specifiedCategory ?? 'prose',
    source,
    ...(parsed.categoryConfidence !== undefined
      ? { confidence: parsed.categoryConfidence }
      : {}),
    ...(parsed.templateId ? { templateId: parsed.templateId } : {}),
    learnable: source === 'ai' || source === 'fingerprint',
    degradations: [],
  };
  return {
    meta: toExtractedDocMeta(parsed),
    decision,
    blocks: parsed.blocks.map(toStructuredBlock),
  };
}
