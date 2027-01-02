import type { DocCategory, FeatureId } from '@reader/shared';
import type { CleanedBlock, StructuredBlock } from '../../domain/types';
import type { Degradation, StageStep } from '../../domain/stage';
import { detectDocumentFeatures } from '../features';
import {
  applyRulesForBlocksByPage,
  ensureBibleHeadingSpaces,
} from '../rule-registry';
import type { BlockLayoutHint } from '../structure/numbering';
import { rehomeStandaloneLabelBlocks } from './label-rehome';
import { toPersistedStyle } from '../structure/style';

/**
 * Clean 階段宣告式步驟清單（主流程階段契約設計 §4.3／§五，M3 收攏）：
 * 文件層清理的唯一住所——原 structure/hierarchy.cleanBlocks 本體逐字
 * 拆為有序小步驟，操作與順序零改變（corpus baseline 零差異護航）：
 *   1. normalize-block-identity：補齊穩定暫態 id／提示持久化
 *   2. rehome-standalone-labels：獨立標號歸位＋強制切塊（跨頁兜底，
 *      特徵偵測前定案文字；認定閘門見 domain/label-patterns）
 *   3. detect-features：文件特徵偵測（規則 feature 閘門輸入）
 *   4. bible-heading-spacing：經文綱目序號補空白（規則前，避免無空白大點退回 body）
 *   5. rule-registry：宣告式區塊規則除噪（common→類別專屬→feature，
 *      後接 markTocSections；規則順序住 rule-registry.BLOCK_RULES，不在此重排）
 *   6. align-hints：規則後區塊對齊版面提示（Structure 輸入）
 * 新增清理規則＝寫小模組＋插入清單一行＋corpus 案例（§5.2），
 * 不做 runtime 外掛系統（D-S2）。四處清理歸屬（§4.3）：parser 預清理
 * 留 Extract 內部、句切過濾屬 Finalize、speech normalize 屬 Speech
 * （core/speech/speech-text），皆不進本清單。
 */

/** Clean 步驟上下文：步驟間相依以型別明示，禁止跨步驟隱含狀態（§5.3） */
export interface CleanStepContext {
  /** Extract 原始提示（僅步驟 1 讀取，之後以 hintsById 對齊） */
  rawHints: readonly (BlockLayoutHint | undefined)[] | undefined;
  fallbackCategory: DocCategory;
  pageCategories?: Record<number, DocCategory>;
  onDegradation?: (d: Degradation) => void;
  /** 目前區塊（步驟逐段轉換；步驟 4 後 role／skipped 定案） */
  blocks: StructuredBlock[];
  hintsById: Map<string, BlockLayoutHint>;
  /** 步驟 2 產出、步驟 4 消費 */
  features: FeatureId[];
  /** 步驟 5 產出（Clean 輸出的一部分，Structure 輸入） */
  alignedHints: (BlockLayoutHint | undefined)[];
}

const cleanSteps: StageStep<CleanStepContext>[] = [
  {
    name: 'normalize-block-identity',
    apply(ctx) {
      const hintsById = new Map<string, BlockLayoutHint>();
      const blocks = ctx.blocks.map((b, i) => {
        const id = b.id || `b-${String(i + 1).padStart(3, '0')}`;
        const hint = ctx.rawHints?.[i] ?? b.style;
        if (hint) hintsById.set(id, hint);
        const persisted = b.style ?? toPersistedStyle(hint);
        if (b.id === id && b.style === persisted) return b;
        return {
          ...b,
          id,
          ...(persisted ? { style: persisted } : {}),
        };
      });
      return { ...ctx, blocks, hintsById };
    },
  },
  {
    name: 'rehome-standalone-labels',
    apply(ctx) {
      return {
        ...ctx,
        blocks: rehomeStandaloneLabelBlocks(
          ctx.blocks,
          ctx.fallbackCategory,
          ctx.pageCategories,
        ),
      };
    },
  },
  {
    name: 'detect-features',
    apply(ctx) {
      return {
        ...ctx,
        features: detectDocumentFeatures(ctx.blocks, ctx.fallbackCategory),
      };
    },
  },
  {
    name: 'bible-heading-spacing',
    apply(ctx) {
      return {
        ...ctx,
        blocks: ensureBibleHeadingSpaces(
          ctx.blocks,
          ctx.fallbackCategory,
          ctx.pageCategories,
        ),
      };
    },
  },
  {
    name: 'rule-registry',
    apply(ctx) {
      return {
        ...ctx,
        blocks: applyRulesForBlocksByPage(
          ctx.blocks,
          ctx.fallbackCategory,
          ctx.pageCategories,
          ctx.features,
          { onDegradation: ctx.onDegradation },
        ),
      };
    },
  },
  {
    name: 'align-hints',
    apply(ctx) {
      return {
        ...ctx,
        alignedHints: ctx.blocks.map((b) => ctx.hintsById.get(b.id) ?? b.style),
      };
    },
  },
];

/** 步驟順序宣告（測試鎖定；順序即行為，變更須 corpus 差異人審） */
export const CLEAN_STEP_NAMES: readonly string[] = cleanSteps.map((s) => s.name);

/**
 * Clean 階段本體（同步純轉換）：依宣告清單逐步驟套用。
 * 輸入為 Extract 產出區塊＋對齊提示＋分類決策類別（逐頁類別可選）；
 * 輸出 role／skipped 定案的區塊＋對齊提示，level／numbering 未定案
 * （Structure 階段定案，D-S1 分工）。降級事實經 onDegradation 回報
 * （規則 throw 跳過，D-04），由主流程統一轉 notice。
 */
export function runCleanSteps(
  rawBlocks: readonly StructuredBlock[],
  rawHints: readonly (BlockLayoutHint | undefined)[] | undefined,
  fallbackCategory: DocCategory = 'prose',
  pageCategories?: Record<number, DocCategory>,
  options?: { onDegradation?: (d: Degradation) => void },
): { blocks: CleanedBlock[]; alignedHints: (BlockLayoutHint | undefined)[] } {
  const initial: CleanStepContext = {
    rawHints,
    fallbackCategory,
    pageCategories,
    onDegradation: options?.onDegradation,
    blocks: [...rawBlocks],
    hintsById: new Map(),
    features: [],
    alignedHints: [],
  };
  const result = cleanSteps.reduce((acc, step) => step.apply(acc), initial);
  return { blocks: result.blocks, alignedHints: result.alignedHints };
}
