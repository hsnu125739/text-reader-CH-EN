import {
  CURRENT_PIPELINE_VERSION,
  type DocCategory,
  type DocStyleState,
  type DocumentRecord,
  type ImportProgress,
  type SegmentMeta,
  type SegmentPayload,
  type SourceFormat,
  type TemplateFingerprintRecord,
  type FingerprintSignature,
} from '@reader/shared';
import { readFileAsArrayBuffer } from '../adapters/file-source';
import { LOCAL_FILE_ADAPTERS } from '../adapters/formats';
import { htmlAdapter, pasteAdapter } from '../adapters/formats/non-pdf';
import {
  EXTENSION_FORMATS,
  type ExtractParams,
  type FormatAdapter,
  type LocalFileInput,
  type ProbeResult,
} from '../adapters/formats/registry';
import { assignBlockAnchors } from '../core/anchors';
import { runCleanSteps } from '../core/clean';
import { detectBlockQualityFlags } from '../core/confidence';
import { detectDocumentFeatures } from '../core/features';
import { applyGlyphMapToBlocks } from '../core/pua';
import { mergeSegmentIntoDocument } from '../core/rebuild';
import { buildSentencesFromBlocks, detectPrimaryLang } from '../core/sentences';
import { resolveRolePolicy } from '../core/speech';
import {
  buildSegmentMetasFromRanges,
  cacheRawBuffer,
  computeSha256Hex,
} from '../core/staged-loader';
import {
  buildDocStyleState,
  structureCleanedBlocks,
} from '../core/structure/hierarchy';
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
} from '../domain/block-boundary';
import { PipelineError } from '../domain/errors';
import {
  assertStageNotAborted,
  stageOutcome,
  type Degradation,
  type Stage,
  type StageOutcome,
  type StageRunContext,
  type StageStep,
} from '../domain/stage';
import {
  defaultStageContext,
  type CategoryDecision,
  type StructuredBlock,
} from '../domain/types';
import { parsePlainText } from '../parsers/txt';
import { DEFAULT_SETTINGS, type MixedLangMode } from '../types/settings';
import {
  classificationService,
  specifiedOrDefaultDecision,
  type ClassificationService,
  type ClassifyFn,
  type ClassifyPagesFn,
  type MatchTemplateFn,
} from './classification';
import { assertNonEmptyText } from './input-boundary';
import { emitDegradationNotices, type NoticeSink } from './notices';

/**
 * 主流程 orchestrator（主流程階段契約設計 §一／§三，M1 契約落地、M2 非 PDF 全接、
 * M3 Clean 收攏至 core/clean 宣告式步驟清單、M4 PDF 複合化接鏈）：
 * 主流程擁有階段圖——順序、分支、取消、進度、降級 notice 由此控制；
 * 格式處理器只暴露 Probe／Extract 入口，其餘階段格式無關、型別真流通：
 *   Acquire → Probe → Extract(RawBlock[]) → Classify(CategoryDecision)
 *   → Clean(CleanedBlock[]) → Structure(StructuredBlock[])
 *   → Finalize(FinalBlock[]＋sentences) → DocumentRecord（Persist 邊界形狀，
 *     儲存編排見 app/persist Persist 階段）
 * 全部格式走此鏈；分支只讀 capabilities 宣告（classifyTiming 路由、
 * supportsTemplate／supportsPerUnitClassify 閘門、supportsStagedLoad
 * 分段規劃），編排層無格式名分支（eslint 強制）。pre-extract／
 * structured 格式（PDF）的 Extract 為複合階段（§4.4）：分類政策與
 * 分類服務窄介面經 ExtractParams 明示注入、callback 封裝在複合階段
 * 內部，產出 StructuredDoc 後主流程跳過 Classify／Clean／Structure
 * （已結構化驗證直通，§三 #6）直入 Finalize。
 * 行為（進度文案、分類時機與樣本、降級 notice、產出形狀）與舊路徑逐字一致，
 * corpus baseline 零差異為護欄。M5：匯入入口（parse*）與分段續載
 * 歸位本模組（§7.2 pipeline 解散），邊界轉換移 domain/block-boundary，
 * 本模組零持久化區塊型別（D-S4 lint 強制）；Enrich 子管線見
 * app/enrich-subpipeline，Rebuild 見 core/rebuild。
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

const acquireStage: Stage<AcquireInput, AcquiredSource> = {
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

function probeStage<Input>(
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

interface ExtractStageInput<Input> {
  input: Input;
  params: ExtractParams;
  /** 進度文案（本機檔案）；缺省不回報（貼上／網頁舊路徑無內部進度） */
  message?: string;
}

function extractStage<Input>(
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
function compositeExtractStage<Input>(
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

interface ClassifyStageDeps {
  classification: ClassificationService;
  classify?: ClassifyFn;
  matchTemplate?: MatchTemplateFn;
}

function classifyStage(deps: ClassifyStageDeps): Stage<ClassifyStageInput, CategoryDecision> {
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
function runCleanStage(input: CleanStageInput): StageOutcome<CleanedDoc> {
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

const cleanStage: Stage<CleanStageInput, CleanedDoc> = {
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
function runStructureStage(input: StructureStageInput): StageOutcome<StructuredDoc> {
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

const structureStage: Stage<StructureStageInput, StructuredDoc> = {
  name: 'structure',
  async run(input, ctx) {
    assertStageNotAborted(ctx);
    return runStructureStage(input);
  },
};

/** Finalize 階段本體（同步；async Stage 與同步入口共用） */
function runFinalizeStage(input: FinalizeStageInput): StageOutcome<FinalizedDoc> {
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

const finalizeStage: Stage<FinalizeStageInput, FinalizedDoc> = {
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
function toDocumentRecord(finalized: FinalizedDoc, ctx: StageRunContext): DocumentRecord {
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

// ── 主流程骨架（通用鏈；入口依來源組裝 Acquire／adapter 輸入） ───────────────

export interface StageChainImportPorts {
  /** 直接指定互斥類別（跳過 AI 分類） */
  category?: DocCategory;
  /** 整份 AI 分類（開啟 AI 整理時傳入；失敗降級 prose，Q-04） */
  classify?: ClassifyFn;
  /** 逐頁 AI 分類（僅 supportsPerUnitClassify 格式經複合階段呼叫） */
  classifyPages?: ClassifyPagesFn;
  /** 直接指定各頁互斥類別（僅 supportsPerUnitClassify） */
  pageCategories?: Record<number, DocCategory>;
  /** 強制每一頁獨立判定類別（僅 supportsPerUnitClassify；分段首段強制 false） */
  perPageClassify?: boolean;
  /** 範本指紋比對（僅 supportsTemplate 格式啟用，capabilities 閘門） */
  matchTemplate?: MatchTemplateFn;
  mixedLangMode?: MixedLangMode;
  /** 是否對長文件啟用分段解析（預設 true；僅 supportsStagedLoad 格式生效） */
  stagedLoading?: boolean;
  onNotice?: NoticeSink;
  onProgress?: (progress: ImportProgress) => void;
  signal?: AbortSignal;
  /** 測試注入點（fake 分類服務／確定性 id 與時間） */
  classification?: ClassificationService;
  now?: () => string;
  newId?: () => string;
}

function makeRunContext(ports: StageChainImportPorts): StageRunContext {
  return {
    signal: ports.signal ?? new AbortController().signal,
    now: ports.now ?? defaultStageContext.now,
    newId: ports.newId ?? defaultStageContext.newId,
    onProgress: (p) => {
      if (p.stage === 'extract') {
        ports.onProgress?.({ stage: 'parsing', message: p.message });
      } else if (p.stage === 'finalize') {
        ports.onProgress?.({ stage: 'analyzing', message: p.message });
      }
    },
  };
}

interface ChainSpec<Input> {
  adapter: FormatAdapter<Input>;
  probeInput: Input;
  /** 依 ExtractParams 組裝 adapter 輸入（來源差異只在此組裝，鏈本體無格式分支） */
  extractInput: (params: ExtractParams) => Input;
  /** 本機檔案名：有值才回報 parsing／analyzing／done 進度（舊路徑文案） */
  progressLabel?: string;
  /** 分段首段完成後計算 SHA 並暫存原始檔（本機分段格式） */
  stagedBuffer?: ArrayBuffer;
}

/**
 * 通用階段鏈：Probe→Extract→(Classify→Clean→Structure)→Finalize。
 * 分支只讀 capabilities：classifyTiming 與 structuredOutput 須一致
 * （pre-extract⇔structured 複合階段、post-extract⇔raw 通用鏈，
 * 不一致視為契約錯誤大聲失敗）；supportsTemplate／
 * supportsPerUnitClassify 決定是否傳範本比對／逐頁分類參數；
 * probe.staged 決定首段 ExtractParams.range 與分段 meta（迴圈續載
 * 由 segment-loading 逐段呼叫 Clean／Structure 子集，見
 * runCleanStructureStages；複合格式續載產出直通）。
 * 複合路徑：分類政策與分類服務窄介面經 ExtractParams 注入複合
 * 階段（§2.4 callback 內部化），Extract 產 StructuredDoc 後跳過
 * Classify／Clean／Structure；分段首段 perPageClassify 強制 false
 * （長文件首段只跑一次整份分類，避免逐頁連打整本書，舊行為）。
 * 降級事實逐階段收集、統一轉 notice（時機與舊路徑一致）；取消於階段
 * 邊界檢查，取消不產出文件。
 */
async function runStageChain<Input>(
  spec: ChainSpec<Input>,
  ports: StageChainImportPorts,
  ctx: StageRunContext,
): Promise<DocumentRecord> {
  const { adapter } = spec;
  const caps = adapter.capabilities;
  const composite = caps.classifyTiming === 'pre-extract';
  if (composite !== caps.structuredOutput) {
    throw new PipelineError(
      'UNKNOWN',
      'probe',
      `格式 ${adapter.format} 的 capabilities 不一致（classifyTiming=${caps.classifyTiming}、structuredOutput=${caps.structuredOutput}），複合階段契約要求兩者同真或同假。`,
    );
  }
  const collect = <Out>(outcome: StageOutcome<Out>): Out => {
    emitDegradationNotices(outcome.degradations, ports.onNotice);
    return outcome.value;
  };

  const probe = collect(await probeStage(adapter).run(spec.probeInput, ctx));
  const staged = probe.staged;
  const params: ExtractParams = {
    ...(staged ? { range: staged.ranges[0] } : {}),
    ...(composite
      ? {
          category: ports.category,
          pageCategories: ports.pageCategories,
          perPageClassify: caps.supportsPerUnitClassify
            ? staged
              ? false
              : ports.perPageClassify
            : undefined,
          classify: ports.classify,
          classifyPages: caps.supportsPerUnitClassify
            ? ports.classifyPages
            : undefined,
          matchTemplate: caps.supportsTemplate ? ports.matchTemplate : undefined,
        }
      : {}),
  };
  const extractMessage = spec.progressLabel
    ? staged
      ? staged.message
      : `正在解析 ${spec.progressLabel}…`
    : undefined;

  let structured: StructuredDoc;
  if (composite) {
    structured = collect(
      await compositeExtractStage(adapter, ports.category).run(
        {
          input: spec.extractInput(params),
          params,
          ...(extractMessage ? { message: extractMessage } : {}),
        },
        ctx,
      ),
    );
  } else {
    const extracted = collect(
      await extractStage(adapter).run(
        {
          input: spec.extractInput(params),
          params,
          ...(extractMessage ? { message: extractMessage } : {}),
        },
        ctx,
      ),
    );
    const decision = collect(
      await classifyStage({
        classification: ports.classification ?? classificationService,
        classify: ports.classify,
        matchTemplate: caps.supportsTemplate ? ports.matchTemplate : undefined,
      }).run({ doc: extracted, specifiedCategory: ports.category }, ctx),
    );
    const cleaned = collect(await cleanStage.run({ doc: extracted, decision }, ctx));
    structured = collect(await structureStage.run({ doc: cleaned }, ctx));
  }
  // 貼上／網頁舊路徑無 analyzing 進度：僅本機檔案回報（progressLabel 有值）
  const finalizeCtx: StageRunContext = spec.progressLabel
    ? ctx
    : { ...ctx, onProgress: undefined };
  const finalized = collect(
    await finalizeStage.run(
      { doc: structured, mixedLangMode: ports.mixedLangMode ?? DEFAULT_SETTINGS.mixedLangMode },
      finalizeCtx,
    ),
  );
  assertStageNotAborted(ctx);
  let record = toDocumentRecord(finalized, ctx);
  if (staged && spec.stagedBuffer) {
    const sourceSha256 = await computeSha256Hex(spec.stagedBuffer);
    record = {
      ...record,
      segments: buildSegmentMetasFromRanges(adapter.format, staged.ranges, {
        blockCount: record.blocks.length,
        sentenceCount: record.sentences.length,
      }),
      totalSentencesCount: record.sentences.length,
      sourceSha256,
      sourceByteLength: spec.stagedBuffer.byteLength,
      sourceTotalUnits: staged.totalUnits,
    };
    cacheRawBuffer(record.id, spec.stagedBuffer);
  }
  if (spec.progressLabel) {
    ports.onProgress?.({ stage: 'done', message: '匯入完成' });
  }
  return record;
}

/**
 * 本機檔案完整階段鏈：Acquire→Probe→Extract→Classify→Clean→Structure→Finalize。
 * adapter 由編排分派依副檔名查 registry 注入；分段規劃僅
 * supportsStagedLoad 格式且未停用 stagedLoading 時請求 probe 估算。
 */
export async function runStageChainImport(
  file: File,
  adapter: FormatAdapter<LocalFileInput>,
  ports: StageChainImportPorts = {},
): Promise<DocumentRecord> {
  const ctx = makeRunContext(ports);
  const sourceOutcome = await acquireStage.run({ file, format: adapter.format }, ctx);
  emitDegradationNotices(sourceOutcome.degradations, ports.onNotice);
  const source = sourceOutcome.value;
  const probeStaged =
    ports.stagedLoading !== false && adapter.capabilities.supportsStagedLoad;
  const baseInput: LocalFileInput = {
    buffer: source.buffer,
    fileName: source.fileName,
    onProgress: ports.onProgress,
    probeStaged,
  };
  return runStageChain(
    {
      adapter,
      probeInput: baseInput,
      extractInput: () => baseInput,
      progressLabel: source.fileName,
      stagedBuffer: source.buffer,
    },
    ports,
    ctx,
  );
}

/** 貼上文字階段鏈（Acquire 為意圖本身；無內部進度，文案由呼叫端負責） */
export async function runStageChainPaste(
  text: string,
  title: string | undefined,
  ports: StageChainImportPorts = {},
): Promise<DocumentRecord> {
  const ctx = makeRunContext(ports);
  assertStageNotAborted(ctx);
  const input = { text, title };
  return runStageChain(
    { adapter: pasteAdapter, probeInput: input, extractInput: () => input },
    ports,
    ctx,
  );
}

/** 網頁／Google Docs HTML 階段鏈（Acquire 為 fetch 結果，呼叫端已擷取） */
export async function runStageChainHtml(
  html: string,
  sourceFormat: 'url' | 'gdoc',
  sourceRef: string,
  ports: StageChainImportPorts = {},
): Promise<DocumentRecord> {
  const ctx = makeRunContext(ports);
  assertStageNotAborted(ctx);
  const input = { html, sourceFormat, sourceRef };
  return runStageChain(
    { adapter: htmlAdapter(sourceFormat), probeInput: input, extractInput: () => input },
    ports,
    ctx,
  );
}

/**
 * 同步完成鏈（Clean→Structure→Finalize→DocumentRecord）：無 AI 分類的
 * 同步入口（parsePastedText）以既定 decision 呼叫，階段本體與 async 鏈
 * 同一實作，不另設同步管線。降級 notice 時機同 async 鏈。
 */
export function completeStageChainSync(
  extracted: ExtractedDoc,
  decision: CategoryDecision,
  ports: Pick<StageChainImportPorts, 'mixedLangMode' | 'onNotice' | 'now' | 'newId'> = {},
): DocumentRecord {
  const ctx: StageRunContext = {
    signal: new AbortController().signal,
    now: ports.now ?? defaultStageContext.now,
    newId: ports.newId ?? defaultStageContext.newId,
  };
  const collect = <Out>(outcome: StageOutcome<Out>): Out => {
    emitDegradationNotices(outcome.degradations, ports.onNotice);
    return outcome.value;
  };
  const cleaned = collect(runCleanStage({ doc: extracted, decision }));
  const structured = collect(runStructureStage({ doc: cleaned }));
  const finalized = collect(
    runFinalizeStage({
      doc: structured,
      mixedLangMode: ports.mixedLangMode ?? DEFAULT_SETTINGS.mixedLangMode,
    }),
  );
  return toDocumentRecord(finalized, ctx);
}

/**
 * 分段續載子集（Extract 後）：Clean→Structure 兩階段，沿用文件既定
 * 類別與前段樣式狀態；Finalize 的錨點／旗標／分句由續載合併邏輯
 * （loadPendingSegment）依既有語意處理。
 */
export function runCleanStructureStages(
  extracted: ExtractedDoc,
  decision: CategoryDecision,
  opts: { priorStyleState?: DocStyleState; onNotice?: NoticeSink } = {},
): StructuredBlock[] {
  const cleaned = runCleanStage({ doc: extracted, decision });
  emitDegradationNotices(cleaned.degradations, opts.onNotice);
  const structured = runStructureStage({
    doc: cleaned.value,
    priorStyleState: opts.priorStyleState,
  });
  return structured.value.blocks;
}

// ── 匯入入口與分段續載（§7.2：pipeline 解散，編排歸主流程） ─────────────────

export interface DocumentSample {
  sampleText: string;
  imageBase64?: string;
  imageMimeType?: 'image/jpeg';
}

export interface DocumentClassifyResult {
  category: DocCategory;
  confidence: number;
  degraded?: 'text-only';
}

export interface DocumentPagesClassifyResult {
  categories: Record<number, DocCategory>;
  confidences: Record<number, number>;
}

export type DocumentClassifier = (sample: DocumentSample) => Promise<DocumentClassifyResult>;

export type DocumentPagesClassifier = (
  pages: { pageNumber: number; sampleText: string }[]
) => Promise<DocumentPagesClassifyResult>;

export interface ParseOptions {
  /** 直接指定互斥類別（跳過 AI 分類） */
  category?: DocCategory;
  /** 直接指定各頁互斥類別（跳過 AI 分類） */
  pageCategories?: Record<number, DocCategory>;
  /** 強制每一頁獨立判定類別（false 時僅於低信心自動升級） */
  perPageClassify?: boolean;
  /** 比對已確認之本機範本指紋，命中時跳過 AI 分類呼叫 */
  matchTemplate?: (candidate: FingerprintSignature) => TemplateFingerprintRecord | null;
  /** 開啟 AI 整理時傳入：先呼叫 Gemini Decision 2 判定類別，失敗則安全退回 'prose' */
  classify?: DocumentClassifier;
  /** 開啟「每一頁獨立判定類別」或自適應升級時傳入：針對 PDF 各頁批次呼叫 Decision 2 */
  classifyPages?: DocumentPagesClassifier;
  /** 分句與混讀模式（預設 DEFAULT_SETTINGS.mixedLangMode） */
  mixedLangMode?: MixedLangMode;
  /** 是否對長 PDF/EPUB 啟用分段解析（預設 true；完整回歸測試或重新分析可設為 false） */
  stagedLoading?: boolean;
  /** 非阻斷提示 sink（C-167 分類降級／D-04 規則跳過／C-171 軟警告） */
  onNotice?: NoticeSink;
  /** 取消訊號（階段鏈逐階段邊界檢查，含 PDF 複合階段前後） */
  signal?: AbortSignal;
}

/**
 * 解析直接貼上的純文字（同步，僅套用通用規則或指定 category）。
 */
export function parsePastedText(
  text: string,
  title?: string,
  options?: Pick<ParseOptions, 'category' | 'mixedLangMode' | 'onNotice'>
): DocumentRecord {
  // 同步入口套用與 pasteAdapter 相同的輸入邊界（C-171：空內容報錯、50 萬字硬上限）
  assertNonEmptyText(text, '貼上文字');
  const parsed = parsePlainText(text, title, 'paste');
  if (!parsed.blocks.some((b) => !b.skipped && b.text.trim().length > 0)) {
    throw new PipelineError('EMPTY_CONTENT', 'extract', '貼上文字未包含可讀取的文字內容，未建立文件。');
  }
  // M2：同步入口同走階段本體（Clean→Structure→Finalize），decision 為
  // 指定／預設（無 AI 分類），與舊路徑產出逐字一致
  return completeStageChainSync(toExtractedDoc(parsed), specifiedOrDefaultDecision(options?.category), {
    mixedLangMode: options?.mixedLangMode,
    onNotice: options?.onNotice,
  });
}

/**
 * 解析直接貼上的純文字（非同步，若提供 classify 則先以 Gemini Decision 2 判定類別）。
 */
export async function parsePastedTextAsync(
  text: string,
  title?: string,
  options?: ParseOptions
): Promise<DocumentRecord> {
  return runStageChainPaste(text, title, {
    category: options?.category,
    classify: options?.classify,
    matchTemplate: options?.matchTemplate,
    mixedLangMode: options?.mixedLangMode,
    onNotice: options?.onNotice,
    signal: options?.signal,
  });
}

/**
 * 在瀏覽器端解析本機檔案（txt / md / pdf / docx / epub），零上傳後端。
 * M4 起全部格式走 app/orchestrator 階段鏈（Acquire→Finalize）：
 * post-extract 格式經 Classify／Clean／Structure，pre-extract
 * 複合格式（PDF）分類封裝在 Extract 內部、產出直通 Finalize；
 * 路由只讀 adapter capabilities 宣告，編排層無格式名分支
 * （eslint 強制）。本函數只做副檔名分派與舊入口形狀轉換。
 */
export async function parseLocalFile(
  file: File,
  onProgress?: (p: ImportProgress) => void,
  options?: ParseOptions
): Promise<DocumentRecord> {
  const fileName = file.name || '未命名檔案';
  const ext = fileName.includes('.')
    ? fileName.slice(fileName.lastIndexOf('.') + 1).toLowerCase()
    : '';

  if (ext === 'doc') {
    throw new PipelineError('LEGACY_DOC', 'probe', '不支援舊版 .doc 格式，請先另存為 .docx 後再匯入。');
  }

  onProgress?.({ stage: 'reading', message: `正在讀取 ${fileName}…` });

  const format = EXTENSION_FORMATS[ext];
  const adapter = format ? LOCAL_FILE_ADAPTERS[format] : undefined;
  if (!format || !adapter) {
    throw new PipelineError(
      'UNSUPPORTED_FORMAT',
      'probe',
      `不支援的檔案格式（.${ext || '未知'}），請選擇 txt、md、pdf、docx 或 epub 檔案。`
    );
  }
  return runStageChainImport(file, adapter, {
    category: options?.category,
    pageCategories: options?.pageCategories,
    perPageClassify: options?.perPageClassify,
    classify: options?.classify,
    classifyPages: options?.classifyPages,
    matchTemplate: options?.matchTemplate,
    mixedLangMode: options?.mixedLangMode,
    stagedLoading: options?.stagedLoading,
    onNotice: options?.onNotice,
    onProgress,
    signal: options?.signal,
  });
}

/**
 * 解析單一 pending Chunk（PDF 頁碼範圍或 EPUB 單章），回傳更新後的文件與新 Chunk 紀錄。
 * 既有已解析區塊、手動覆寫與閱讀進度完全保持不變。
 */
export async function loadPendingSegment(
  doc: DocumentRecord,
  buffer: ArrayBuffer,
  chunkIndex: number,
  mixedLangMode: MixedLangMode,
  readingOptions?: Record<string, boolean | string>
): Promise<{ doc: DocumentRecord; segmentPayload: SegmentPayload; meta: SegmentMeta }> {
  const segments = doc.segments;
  const target = segments?.find((c) => c.index === chunkIndex);
  if (!segments || !target || target.parseStatus !== 'pending') {
    throw new PipelineError('SEGMENT_NOT_FOUND', 'segment', `找不到可載入的分段（index=${chunkIndex}）。`);
  }
  const start = target.pageStart ?? 1;
  const end = target.pageEnd ?? start;
  const category = doc.category ?? 'prose';
  const fileName = doc.sourceRef || `${doc.title}.${doc.sourceFormat}`;

  // S7：續載同樣查 registry——supportsStagedLoad 宣告可續載格式，
  // structuredOutput 宣告產出是否已結構化，編排層不寫格式名分支。
  const adapter = LOCAL_FILE_ADAPTERS[doc.sourceFormat];
  if (!adapter || !adapter.capabilities.supportsStagedLoad) {
    throw new PipelineError('SEGMENT_UNSUPPORTED', 'segment', `目前不支援 ${doc.sourceFormat} 的分段續載。`);
  }
  const { degradations: _degradations, ...parsed } = await adapter.extract(
    { buffer, fileName },
    {
      range: { start, end },
      category,
      ...(doc.pageCategories ? { pageCategories: doc.pageCategories } : {}),
      ...(doc.detectedLayout === 'horizontal' || doc.detectedLayout === 'vertical'
        ? { layoutDirection: doc.detectedLayout }
        : {}),
      ...(doc.styleState ? { priorStyleState: doc.styleState } : {}),
    }
  );
  // 非 structured 格式續載走 Clean→Structure 階段子集（沿用既定
  // 類別與前段樣式）；structured 複合格式（PDF）產出經邊界型別
  // 轉換直通（M4，§4.4），錨點／旗標由下方合併邏輯補齊。
  const rawBlocks: StructuredBlock[] = adapter.capabilities.structuredOutput
    ? toStructuredDoc(parsed, category).blocks.map((b) => ({ ...b }))
    : runCleanStructureStages(
        toExtractedDoc(parsed),
        { ...specifiedOrDefaultDecision(category), source: doc.categorySource ?? 'default' },
        { priorStyleState: doc.styleState },
      ).map((b) => ({ ...b }));
  const chunkSkippedImagePages = parsed.skippedImagePages ?? [];
  const chunkLargeImagePages = parsed.largeImagePages ?? [];

  const prevMaxOrder = doc.blocks.reduce((max, b) => Math.max(max, b.order), -1);
  const orderBase = Math.max(chunkIndex * 10_000, prevMaxOrder + 1);
  const glyphAppliedRaw =
    doc.glyphMap && Object.keys(doc.glyphMap).length > 0
      ? applyGlyphMapToBlocks(rawBlocks, doc.glyphMap)
      : rawBlocks;
  const prefixedBlocks = detectBlockQualityFlags(
    assignBlockAnchors(
      glyphAppliedRaw.map((b, i) => ({
        ...b,
        id: `c${chunkIndex}-${b.id || `b-${String(i + 1).padStart(3, '0')}`}`,
        order: orderBase + i,
      }))
    ),
    category
  );

  const rolePolicy =
    readingOptions !== undefined ? resolveRolePolicy({ readingOptions }) : undefined;
  const { sentences: rawSentences } = buildSentencesFromBlocks(
    prefixedBlocks,
    doc.primaryLang,
    mixedLangMode,
    rolePolicy,
    {
      category,
      repeatChorus: Boolean(readingOptions?.['sheet.repeatChorus']),
    }
  );
  // FinalBlock → 持久化形狀只在 SegmentPayload 邊界還原（空 flags 刪鍵，
  // 與舊路徑逐字一致）；中間流通為 Structured→Final（M5 型別強制）。
  const rawSegment: SegmentPayload = {
    index: chunkIndex,
    blocks: prefixedBlocks.map((b) =>
      fromFinalBlock({ ...b, anchor: b.anchor ?? '', flags: b.flags ?? [] }),
    ),
    sentences: rawSentences,
  };
  const { doc: nextDoc, mergedSegment, updatedMeta } = mergeSegmentIntoDocument(
    doc,
    rawSegment,
    target,
    chunkSkippedImagePages,
    chunkLargeImagePages
  );
  return { doc: nextDoc, segmentPayload: mergedSegment, meta: updatedMeta };
}

/**
 * 解析由後端 /api/fetch-url 抓回的公開網頁或 Google Docs HTML（僅套用通用規則或指定 category）。
 * 非同步：一般網頁路徑需動態載入 Readability。
 */
export async function parseFetchedHtml(
  html: string,
  sourceFormat: 'url' | 'gdoc',
  sourceRef: string,
  options?: Pick<ParseOptions, 'category' | 'mixedLangMode' | 'onNotice'>
): Promise<DocumentRecord> {
  // M2：階段鏈 Classify 以指定／預設決策（無 classify／matchTemplate，
  // 與舊指定／預設語意逐字一致）
  return runStageChainHtml(html, sourceFormat, sourceRef, {
    category: options?.category,
    mixedLangMode: options?.mixedLangMode,
    onNotice: options?.onNotice,
  });
}

/**
 * 解析公開網頁或 Google Docs HTML（非同步，若提供 classify 則先以 Gemini Decision 2 判定類別）。
 */
export async function parseFetchedHtmlAsync(
  html: string,
  sourceFormat: 'url' | 'gdoc',
  sourceRef: string,
  options?: ParseOptions
): Promise<DocumentRecord> {
  return runStageChainHtml(html, sourceFormat, sourceRef, {
    category: options?.category,
    classify: options?.classify,
    matchTemplate: options?.matchTemplate,
    mixedLangMode: options?.mixedLangMode,
    onNotice: options?.onNotice,
    signal: options?.signal,
  });
}
