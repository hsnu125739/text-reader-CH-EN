import {
  CURRENT_PIPELINE_VERSION,
  type DocCategory,
  type DocStyleState,
  type DocumentRecord,
  type SourceFormat,
} from '@reader/shared';
import { readFileAsArrayBuffer } from '../../adapters/file-source';
import type {
  ExtractParams,
  FormatAdapter,
  ProbeResult,
} from '../../adapters/formats/registry';
import { assignBlockAnchors } from '../../core/anchors';
import { runCleanSteps } from '../../core/clean';
import { detectBlockQualityFlags } from '../../core/confidence';
import { detectDocumentFeatures } from '../../core/features';
import { buildSentencesFromBlocks, detectPrimaryLang } from '../../core/sentences';
import {
  buildDocStyleState,
  structureCleanedBlocks,
} from '../../core/structure/hierarchy';
import {
  fromExtractedItem,
  fromFinalBlock,
  toExtractedDoc,
  toFinalBlock,
  toStructuredBlock,
  toStructuredDoc,
  type CleanedDoc,
  type ExtractedDoc,
  type FinalizedDoc,
  type StructuredDoc,
} from '../../domain/block-boundary';
import {
  assertStageNotAborted,
  stageOutcome,
  type Degradation,
  type Stage,
  type StageOutcome,
  type StageRunContext,
  type StageStep,
} from '../../domain/stage';
import type { CategoryDecision, StructuredBlock } from '../../domain/types';
import type { MixedLangMode } from '../../types/settings';
import type {
  ClassificationService,
  ClassifyFn,
  MatchTemplateFn,
} from '../classification';

/**
 * 階段實作（A1 自 orchestrator.ts 逐字搬移，行為零改變）：每階段一個
 * Stage 入口，服務相依性以窄介面工廠注入（設計 §2.3）；格式處理器只
 * 暴露 Probe／Extract（複合 Extract 見 §4.4），其餘階段格式無關。
 * 本模組只被同目錄 graph／entries 消費，不對外（index 門面不轉出）。
 */

// ── 階段輸入／輸出型別（§三；meta 拆入各階段輸出型別） ──────────────────

/** Acquire 輸入：本機檔案意圖（格式已由編排分派判定） */
export interface AcquireInput {
  file: File;
  format: SourceFormat;
}

/** Acquire 輸出：已讀入的來源（buffer＋來源資訊） */
export interface AcquiredSource {
  format: SourceFormat;
  fileName: string;
  buffer: ArrayBuffer;
}

/** Classify 輸入：ExtractedDoc 樣本來源＋指定類別（服務相依性由工廠注入） */
export interface ClassifyStageInput {
  doc: ExtractedDoc;
  specifiedCategory?: DocCategory;
}

/** Clean 輸入：ExtractedDoc＋分類決策（規則依類別套用） */
export interface CleanStageInput {
  doc: ExtractedDoc;
  decision: CategoryDecision;
}

/** Structure 輸入：CleanedDoc＋前段樣式接續（分段續載沿用首段判定） */
export interface StructureStageInput {
  doc: CleanedDoc;
  priorStyleState?: DocStyleState;
}

/** Finalize 輸入：StructuredDoc＋分句設定切片（§2.3 設定以參數傳入） */
export interface FinalizeStageInput {
  doc: StructuredDoc;
  mixedLangMode: MixedLangMode;
}

// ── 階段實作（服務相依性以窄介面工廠注入，§2.3） ────────────────────────────

export const acquireStage: Stage<AcquireInput, AcquiredSource> = {
  name: 'acquire',
  async run(input, ctx) {
    assertStageNotAborted(ctx);
    const buffer = await readFileAsArrayBuffer(input.file);
    return stageOutcome({
      format: input.format,
      fileName: input.file.name || '未命名檔案',
      buffer,
    });
  },
};

export function probeStage<Input>(
  adapter: FormatAdapter<Input>,
): Stage<Input, ProbeResult> {
  return {
    name: 'probe',
    async run(input, ctx) {
      assertStageNotAborted(ctx);
      const probe = await adapter.probe(input);
      // Probe 降級（軟警告）經 StageOutcome 流通，主流程統一轉 notice
      return stageOutcome(probe, probe.degradations);
    },
  };
}

export interface ExtractStageInput<Input> {
  input: Input;
  params: ExtractParams;
  /** 進度文案（本機檔案）；缺省不回報（貼上／網頁舊路徑無內部進度） */
  message?: string;
}

export function extractStage<Input>(
  adapter: FormatAdapter<Input>,
): Stage<ExtractStageInput<Input>, ExtractedDoc> {
  return {
    name: 'extract',
    async run({ input, params, message }, ctx) {
      assertStageNotAborted(ctx);
      if (message) ctx.onProgress?.({ stage: 'extract', done: 0, message });
      const outcome = await adapter.extract(input, params);
      const { degradations, ...parsed } = outcome;
      return stageOutcome(toExtractedDoc(parsed), degradations ?? []);
    },
  };
}

/**
 * 複合 Extract 階段（pre-extract／structured，§4.4）：與 extractStage
 * 同一 adapter 入口，差異只在邊界型別——產出 StructuredDoc（含內部
 * 分類決策），主流程據此跳過 Classify／Clean／Structure。
 */
export function compositeExtractStage<Input>(
  adapter: FormatAdapter<Input>,
  specifiedCategory?: DocCategory,
): Stage<ExtractStageInput<Input>, StructuredDoc> {
  return {
    name: 'extract',
    async run({ input, params, message }, ctx) {
      assertStageNotAborted(ctx);
      if (message) ctx.onProgress?.({ stage: 'extract', done: 0, message });
      const outcome = await adapter.extract(input, params);
      const { degradations, ...parsed } = outcome;
      return stageOutcome(toStructuredDoc(parsed, specifiedCategory), degradations ?? []);
    },
  };
}

/** 分類樣本（與舊路徑 sampleFromBlocks 逐字一致：前 20 區塊、1500 字） */
function sampleFromExtracted(doc: ExtractedDoc): { sampleText: string } {
  const sampleText = doc.items
    .slice(0, 20)
    .map((item) => item.block.text)
    .join('\n')
    .slice(0, 1500);
  return { sampleText };
}

export interface ClassifyStageDeps {
  classification: ClassificationService;
  classify?: ClassifyFn;
  matchTemplate?: MatchTemplateFn;
}

export function classifyStage(deps: ClassifyStageDeps): Stage<ClassifyStageInput, CategoryDecision> {
  return {
    name: 'classify',
    async run(input, ctx) {
      assertStageNotAborted(ctx);
      const decision = await deps.classification.decide({
        specifiedCategory: input.specifiedCategory,
        fingerprint: input.doc.meta.fingerprintSignature,
        matchTemplate: deps.matchTemplate,
        sample: sampleFromExtracted(input.doc),
        classify: deps.classify,
      });
      return stageOutcome(decision, decision.degradations);
    },
  };
}

/**
 * Clean 階段本體（同步；async Stage 與同步入口共用同一實作）：
 * 文件層清理住 core/clean 宣告式步驟清單（M3 收攏，§4.3／§五——
 * id 補齊／features／經文補空白／rule-registry 除噪／提示對齊，
 * 順序宣告即文件）；主流程只做型別邊界轉換與降級收集，
 * 不持有清理規則。parser 預清理留 Extract、句切屬 Finalize、
 * speech normalize 屬 Speech，皆不在此階段。
 */
export function runCleanStage(input: CleanStageInput): StageOutcome<CleanedDoc> {
  const degradations: Degradation[] = [];
  const cleaned = runCleanSteps(
    input.doc.items.map(fromExtractedItem),
    input.doc.items.map((item) => item.hint),
    input.decision.category,
    input.doc.meta.pageCategories,
    { onDegradation: (d) => degradations.push(d) },
  );
  return stageOutcome(
    {
      meta: input.doc.meta,
      decision: input.decision,
      blocks: cleaned.blocks.map(toStructuredBlock),
      hints: cleaned.alignedHints,
    },
    degradations,
  );
}

export const cleanStage: Stage<CleanStageInput, CleanedDoc> = {
  name: 'clean',
  async run(input, ctx) {
    assertStageNotAborted(ctx);
    return runCleanStage(input);
  },
};

/** Structure 步驟清單（§5.1）：單步承載既有階層分析，後續增刪策略步驟 */
interface StructureStepContext {
  doc: CleanedDoc;
  priorStyleState?: DocStyleState;
  blocks: StructuredBlock[];
}

const structureSteps: StageStep<StructureStepContext>[] = [
  {
    name: 'hierarchy-structure',
    apply(ctx) {
      const blocks = structureCleanedBlocks(
        ctx.doc.blocks,
        ctx.doc.hints,
        ctx.doc.decision.category,
        ctx.doc.meta.pageCategories,
        ctx.priorStyleState,
      );
      return { ...ctx, blocks: blocks.map(toStructuredBlock) };
    },
  },
];

/** Structure 階段本體（同步；async Stage 與同步入口／續載共用） */
export function runStructureStage(input: StructureStageInput): StageOutcome<StructuredDoc> {
  const initial: StructureStepContext = {
    doc: input.doc,
    priorStyleState: input.priorStyleState,
    blocks: [],
  };
  const result = structureSteps.reduce((acc, step) => step.apply(acc), initial);
  return stageOutcome({
    meta: input.doc.meta,
    decision: input.doc.decision,
    blocks: result.blocks,
  });
}

export const structureStage: Stage<StructureStageInput, StructuredDoc> = {
  name: 'structure',
  async run(input, ctx) {
    assertStageNotAborted(ctx);
    return runStructureStage(input);
  },
};

/** Finalize 階段本體（同步；async Stage 與同步入口共用） */
export function runFinalizeStage(input: FinalizeStageInput): StageOutcome<FinalizedDoc> {
  const { doc, mixedLangMode } = input;
  const category = doc.decision.category;
  const flagged = detectBlockQualityFlags(assignBlockAnchors(doc.blocks), category);
  const blocks = flagged.map(toFinalBlock);
  const styleState = buildDocStyleState(blocks);
  const features = detectDocumentFeatures(blocks, category);
  const primaryLang = detectPrimaryLang(blocks);
  const { sentences, totalEstimatedSeconds } = buildSentencesFromBlocks(
    blocks,
    primaryLang,
    mixedLangMode,
  );
  return stageOutcome({
    meta: doc.meta,
    decision: doc.decision,
    blocks,
    sentences,
    totalEstimatedSeconds,
    features,
    styleState,
    primaryLang,
  });
}

export const finalizeStage: Stage<FinalizeStageInput, FinalizedDoc> = {
  name: 'finalize',
  async run(input, ctx) {
    assertStageNotAborted(ctx);
    ctx.onProgress?.({ stage: 'finalize', done: 0, message: '正在進行分句與語系分析…' });
    return runFinalizeStage(input);
  },
};

/**
 * FinalizedDoc → DocumentRecord（Persist 邊界形狀，儲存編排見
 * app/persist）：categorySource／confidence／templateId 來自
 * CategoryDecision，逐頁分類與影像頁來自 meta。
 */
export function toDocumentRecord(finalized: FinalizedDoc, ctx: StageRunContext): DocumentRecord {
  const { meta, decision } = finalized;
  const now = ctx.now();
  return {
    id: ctx.newId(),
    title: meta.title,
    sourceFormat: meta.sourceFormat,
    ...(meta.sourceRef ? { sourceRef: meta.sourceRef } : {}),
    detectedLayout: meta.detectedLayout,
    category: decision.category,
    categorySource: decision.source,
    ...(decision.confidence !== undefined
      ? { categoryConfidence: decision.confidence }
      : {}),
    ...(meta.pageCategories ? { pageCategories: meta.pageCategories } : {}),
    ...(meta.pageCategoryConfidences
      ? { pageCategoryConfidences: meta.pageCategoryConfidences }
      : {}),
    ...(meta.skippedImagePages?.length
      ? { skippedImagePages: meta.skippedImagePages }
      : {}),
    ...(meta.largeImagePages?.length ? { largeImagePages: meta.largeImagePages } : {}),
    features: finalized.features,
    analysis: {
      pipelineVersion: CURRENT_PIPELINE_VERSION,
      categorySource: decision.source,
      ...(decision.confidence !== undefined
        ? { categoryConfidence: decision.confidence }
        : {}),
      ...(decision.templateId ? { templateId: decision.templateId } : {}),
    },
    ...(meta.fingerprintSignature
      ? { fingerprintSignature: meta.fingerprintSignature }
      : {}),
    ...(meta.convertedFromSimplified ? { convertedFromSimplified: true } : {}),
    ...(meta.puaFonts ? { puaFonts: meta.puaFonts } : {}),
    styleState: finalized.styleState,
    primaryLang: finalized.primaryLang,
    blocks: finalized.blocks.map(fromFinalBlock),
    sentences: finalized.sentences,
    lastSentenceIndex: 0,
    totalEstimatedSeconds: finalized.totalEstimatedSeconds,
    aiCleaned: false,
    createdAt: now,
    updatedAt: now,
  };
}
