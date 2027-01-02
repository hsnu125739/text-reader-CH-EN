import type {
  DocCategory,
  DocStyleState,
  DocumentRecord,
  FingerprintSignature,
  ImportProgress,
  TemplateFingerprintRecord,
} from '@reader/shared';
import type { FormatAdapter, LocalFileInput } from '../../adapters/formats/registry';
import {
  buildSegmentMetasFromRanges,
  cacheRawBuffer,
  computeSha256Hex,
} from '../../core/staged-loader';
import {
  toExtractedDoc,
  type ExtractedDoc,
} from '../../domain/block-boundary';
import { PipelineError } from '../../domain/errors';
import {
  assertStageNotAborted,
  type StageRunContext,
} from '../../domain/stage';
import {
  defaultStageContext,
  type CategoryDecision,
  type StructuredBlock,
} from '../../domain/types';
import { convertBlocksIfSimplifiedSync } from '../../core/script-convert';
import { parsePlainText } from '../../parsers/txt';
import { DEFAULT_SETTINGS, type MixedLangMode } from '../../types/settings';
import { specifiedOrDefaultDecision } from '../classification';
import { assertHardCharLimit, assertNonEmptyText } from '../input-boundary';
import { emitDegradationNotices, type NoticeSink } from '../notices';
import { runGraph, runGraphSync } from './executor';
import {
  buildImportGraph,
  CLEAN_STRUCTURE_GRAPH,
  SYNC_COMPLETE_GRAPH,
  requireSlot,
  type ChainSpec,
  type ImportChainState,
  type StageChainImportPorts,
} from './graph';
import {
  htmlRoute,
  pasteRoute,
  resolveLocalFileRoute,
  shouldProbeStaged,
} from './routing';
import { toDocumentRecord } from './stages';

/**
 * 主流程入口組裝（A1）：公開 parse 入口只組裝 ChainSpec／ports，
 * 階段順序與分支由 graph 宣告、executor 讀圖執行、格式路由歸
 * routing、階段實作歸 stages。本模組保留的編排只有圖外邊界：
 * 進度形狀映射、FinalizedDoc→DocumentRecord、分段 meta 註冊與
 * done 進度（時機與文案與舊路徑逐字一致）。
 */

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

/**
 * 執行匯入階段圖並組裝 DocumentRecord：降級逐節點轉 notice
 * （executor hook，時機同舊路徑）；取消於節點邊界檢查、取消不
 * 產出文件；分段首段完成後註冊 segment meta 並暫存原始檔。
 */
async function runStageChain<Input>(
  spec: ChainSpec<Input>,
  ports: StageChainImportPorts,
  ctx: StageRunContext,
): Promise<DocumentRecord> {
  const initial: ImportChainState<Input> = { ...spec.initial };
  const state = await runGraph(
    buildImportGraph<Input>(),
    initial,
    {
      spec,
      ports,
      ctx,
      mixedLangMode: ports.mixedLangMode ?? DEFAULT_SETTINGS.mixedLangMode,
    },
    {
      onDegradations: (degradations) =>
        emitDegradationNotices(degradations, ports.onNotice),
    },
  );
  assertStageNotAborted(ctx);
  const finalized = requireSlot(state, 'finalized', 'finalize');
  const staged = state.probe?.staged;
  let record = toDocumentRecord(finalized, ctx);
  if (staged && state.stagedBuffer) {
    const sourceSha256 = await computeSha256Hex(state.stagedBuffer);
    assertStageNotAborted(ctx);
    record = {
      ...record,
      segments: buildSegmentMetasFromRanges(spec.adapter.format, staged.ranges, {
        blockCount: record.blocks.length,
        sentenceCount: record.sentences.length,
      }),
      totalSentencesCount: record.sentences.length,
      sourceSha256,
      sourceByteLength: state.stagedBuffer.byteLength,
      sourceTotalUnits: staged.totalUnits,
    };
    cacheRawBuffer(record.id, state.stagedBuffer);
  }
  if (state.progressLabel) {
    ports.onProgress?.({ stage: 'done', message: '匯入完成' });
  }
  return record;
}

/**
 * 本機檔案完整階段鏈：Acquire→Probe→Extract→Classify→Clean→Structure→Finalize。
 * adapter 由路由表依副檔名查 registry 注入；分段規劃僅
 * supportsStagedLoad 格式且未停用 stagedLoading 時請求 probe 估算。
 */
export async function runStageChainImport(
  file: File,
  adapter: FormatAdapter<LocalFileInput>,
  ports: StageChainImportPorts = {},
): Promise<DocumentRecord> {
  const ctx = makeRunContext(ports);
  return runStageChain(
    {
      adapter,
      acquire: {
        file,
        onAcquired: (source) => {
          const baseInput: LocalFileInput = {
            buffer: source.buffer,
            fileName: source.fileName,
            onProgress: ports.onProgress,
            probeStaged: shouldProbeStaged(adapter, ports),
          };
          return {
            probeInput: baseInput,
            extractInput: () => baseInput,
            progressLabel: source.fileName,
            stagedBuffer: source.buffer,
          };
        },
      },
    },
    ports,
    ctx,
  );
}

/** 貼上文字階段鏈（Acquire 為意圖本身；無內部進度，文案由呼叫端負責） */
async function runStageChainPaste(
  text: string,
  title: string | undefined,
  ports: StageChainImportPorts = {},
): Promise<DocumentRecord> {
  const ctx = makeRunContext(ports);
  assertStageNotAborted(ctx);
  const input = { text, title };
  return runStageChain(
    {
      adapter: pasteRoute(),
      initial: { probeInput: input, extractInput: () => input },
    },
    ports,
    ctx,
  );
}

/** 網頁／Google Docs HTML 階段鏈（Acquire 為 fetch 結果，呼叫端已擷取） */
async function runStageChainHtml(
  html: string,
  sourceFormat: 'url' | 'gdoc',
  sourceRef: string,
  ports: StageChainImportPorts = {},
): Promise<DocumentRecord> {
  const ctx = makeRunContext(ports);
  assertStageNotAborted(ctx);
  const input = { html, sourceFormat, sourceRef };
  return runStageChain(
    {
      adapter: htmlRoute(sourceFormat),
      initial: { probeInput: input, extractInput: () => input },
    },
    ports,
    ctx,
  );
}

/**
 * 同步完成鏈（Clean→Structure→Finalize→DocumentRecord）：無 AI 分類的
 * 同步入口（parsePastedText）以既定 decision 呼叫同步階段圖，
 * 階段本體與 async 鏈同一實作，不另設同步管線。降級 notice 時機
 * 同 async 鏈。
 */
function completeStageChainSync(
  extracted: ExtractedDoc,
  decision: CategoryDecision,
  ports: Pick<StageChainImportPorts, 'mixedLangMode' | 'onNotice' | 'now' | 'newId'> = {},
): DocumentRecord {
  const ctx: StageRunContext = {
    signal: new AbortController().signal,
    now: ports.now ?? defaultStageContext.now,
    newId: ports.newId ?? defaultStageContext.newId,
  };
  const state = runGraphSync(
    SYNC_COMPLETE_GRAPH,
    { extracted, decision },
    {
      mixedLangMode: ports.mixedLangMode ?? DEFAULT_SETTINGS.mixedLangMode,
    },
    {
      onDegradations: (degradations) =>
        emitDegradationNotices(degradations, ports.onNotice),
    },
  );
  return toDocumentRecord(requireSlot(state, 'finalized', 'finalize'), ctx);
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
  const state = runGraphSync(
    CLEAN_STRUCTURE_GRAPH,
    { extracted, decision },
    { priorStyleState: opts.priorStyleState },
    {
      onDegradations: (degradations) =>
        emitDegradationNotices(degradations, opts.onNotice),
    },
  );
  return requireSlot(state, 'structured', 'structure').blocks;
}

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
  assertHardCharLimit(text.length, '貼上文字');
  const rawParsed = parsePlainText(text, title, 'paste');
  if (!rawParsed.blocks.some((b) => !b.skipped && b.text.trim().length > 0)) {
    throw new PipelineError('EMPTY_CONTENT', 'extract', '貼上文字未包含可讀取的文字內容，未建立文件。');
  }
  // F2 簡轉繁（同步入口）：字典已載入才轉換，未載入降級保留簡體＋
  // notice；生產貼上走 parsePastedTextAsync 正常懶載入轉換。
  const conversion = convertBlocksIfSimplifiedSync(rawParsed.blocks);
  if (conversion.degradations.length > 0) {
    emitDegradationNotices(conversion.degradations, options?.onNotice);
  }
  const parsed = conversion.converted
    ? {
        ...rawParsed,
        title: conversion.convertText
          ? conversion.convertText(rawParsed.title)
          : rawParsed.title,
        blocks: conversion.blocks,
        convertedFromSimplified: true,
      }
    : rawParsed;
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
 * 全部格式走階段圖（Acquire→Finalize）：post-extract 格式經
 * Classify／Clean／Structure，pre-extract 複合格式（PDF）分類封裝
 * 在 Extract 內部、產出直通 Finalize；路由只讀 adapter
 * capabilities 宣告（routing 路由表），編排層無格式名分支
 * （eslint 強制）。本函數只做路由判定與舊入口形狀轉換。
 */
export async function parseLocalFile(
  file: File,
  onProgress?: (p: ImportProgress) => void,
  options?: ParseOptions
): Promise<DocumentRecord> {
  const fileName = file.name || '未命名檔案';
  const route = resolveLocalFileRoute(fileName);

  if (route.kind === 'legacy-doc') {
    throw new PipelineError('LEGACY_DOC', 'probe', '不支援舊版 .doc 格式，請先另存為 .docx 後再匯入。');
  }

  onProgress?.({ stage: 'reading', message: `正在讀取 ${fileName}…` });

  if (route.kind === 'unsupported') {
    throw new PipelineError(
      'UNSUPPORTED_FORMAT',
      'probe',
      `不支援的檔案格式（.${route.ext || '未知'}），請選擇 txt、md、pdf、docx 或 epub 檔案。`
    );
  }
  return runStageChainImport(file, route.adapter, {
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
