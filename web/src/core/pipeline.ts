import {
  CURRENT_PIPELINE_VERSION,
  type DocCategory,
  type SegmentMeta,
  type SegmentPayload,
  type DocumentRecord,
  type FingerprintSignature,
  type ImportProgress,
  type TemplateFingerprintRecord,
  type TextBlock,
} from '@reader/shared';
import {
  DEFAULT_SETTINGS,
  type MixedLangMode,
} from '../types/settings';
import { parsePlainText } from '../parsers/txt';
import {
  LOCAL_FILE_ADAPTERS,
  epubAdapter,
  htmlAdapter,
  pasteAdapter,
  type LocalNonPdfFormat,
} from '../adapters/formats/non-pdf';
import { assertNonEmptyText, softSizeWarning } from '../app/input-boundary';
import { emitDegradationNotices, type NoticeSink } from '../app/notices';
import { PipelineError } from '../domain/errors';
import {
  buildSegmentMetasFromRanges,
  buildStagedSegmentMetas,
  cacheRawBuffer,
  computeSha256Hex,
  EPUB_STAGED_CHAR_BUDGET,
  PDF_STAGED_CHUNK_PAGES,
  PDF_STAGED_PAGE_THRESHOLD,
  planEpubRanges,
} from './staged-loader';
import { detectBlockQualityFlags } from './confidence';
import { detectDocumentFeatures } from './features';
import { applyGlyphMapToBlocks } from './pua';
import {
  buildDocStyleState,
  structureBlocks,
  type WebParseResult,
} from './structure/hierarchy';
import { buildSentencesFromBlocks, detectPrimaryLang } from './sentences';
import { resolveRolePolicy } from './speech';
import { classificationService } from '../app/classification';
import { capabilitiesOf, EXTENSION_FORMATS } from '../adapters/formats/registry';
import {
  defaultStageContext,
  type CategorySource,
  type ExtractResult,
  type StageContext,
} from '../domain/types';

export interface DocumentSample {
  sampleText: string;
  imageBase64?: string;
  imageMimeType?: 'image/jpeg';
}

export interface DocumentClassifyResult {
  category: DocCategory;
  confidence: number;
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
}

interface ResolvedCategoryMeta {
  category: DocCategory;
  categorySource: CategorySource;
  categoryConfidence?: number;
  templateId?: string;
}

/** 分類決策委派 ClassificationService（決策鏈唯一實作，時機與樣本不變） */
async function resolveCategory(
  sample: DocumentSample,
  options?: ParseOptions,
  fingerprint?: FingerprintSignature
): Promise<ResolvedCategoryMeta> {
  const decision = await classificationService.decide({
    specifiedCategory: options?.category,
    fingerprint,
    matchTemplate: options?.matchTemplate,
    sample,
    classify: options?.classify,
  });
  emitDegradationNotices(decision.degradations, options?.onNotice);
  return {
    category: decision.category,
    categorySource: decision.source,
    ...(decision.confidence !== undefined
      ? { categoryConfidence: decision.confidence }
      : {}),
    ...(decision.templateId ? { templateId: decision.templateId } : {}),
  };
}

/** WebParseResult → ExtractResult（hints 與 block 配對，kind 依 capabilities 宣告） */
function toExtractResult(parsed: WebParseResult): ExtractResult {
  const items = parsed.blocks.map((block, i) => ({
    block,
    ...(parsed.layoutHints?.[i] ? { hint: parsed.layoutHints[i] } : {}),
  }));
  const { blocks: _blocks, layoutHints: _hints, ...meta } = parsed;
  return capabilitiesOf(parsed.sourceFormat).structuredOutput
    ? { kind: 'structured', items, meta }
    : { kind: 'raw', items, meta };
}

function sampleFromBlocks(blocks: TextBlock[]): DocumentSample {
  const sampleText = blocks
    .slice(0, 20)
    .map((b) => b.text)
    .join('\n')
    .slice(0, 1500);
  return { sampleText };
}

/**
 * 同步為每個區塊產生可讀且確定的穩定錨點（`${pageNumber ?? 0}|${正規化前24字}|${同錨重複序號}`），
 * 供後續重新分析時精準與前綴轉移使用者覆寫。
 */
export function assignBlockAnchors(blocks: TextBlock[]): TextBlock[] {
  const seen = new Map<string, number>();
  return blocks.map((block) => {
    const page = block.pageNumber ?? 0;
    const norm = block.text.replace(/[\s\u00A0\u3000|]+/g, '').slice(0, 24);
    const baseKey = `${page}|${norm}`;
    const occ = seen.get(baseKey) ?? 0;
    seen.set(baseKey, occ + 1);
    const anchor = `${baseKey}|${occ}`;
    return block.anchor === anchor ? block : { ...block, anchor };
  });
}

function finalizeDocument(
  parsed: WebParseResult,
  meta: {
    category: DocCategory;
    categorySource?: CategorySource;
    categoryConfidence?: number;
    templateId?: string;
  } = { category: parsed.category ?? 'prose' },
  mixedLangMode: MixedLangMode = DEFAULT_SETTINGS.mixedLangMode,
  ctx: StageContext = defaultStageContext,
  onNotice?: NoticeSink
): DocumentRecord {
  const { category } = meta;
  const categorySource = meta.categorySource ?? parsed.categorySource ?? 'default';
  const categoryConfidence = meta.categoryConfidence ?? parsed.categoryConfidence;
  const templateId = meta.templateId ?? parsed.templateId;
  // 已結構化格式（capabilities 宣告，現為 PDF）不重複處理；其餘由配對 items 還原 hints
  const extract = toExtractResult(parsed);
  const structuredBlocks =
    extract.kind === 'structured'
      ? extract.items.map((item) => item.block)
      : structureBlocks(
          extract.items.map((item) => item.block),
          extract.items.map((item) => item.hint),
          category,
          parsed.pageCategories,
          undefined,
          {
            onDegradation: (d) => emitDegradationNotices([d], onNotice),
          }
        ).blocks;
  const blocks = detectBlockQualityFlags(assignBlockAnchors(structuredBlocks), category);
  const styleState = buildDocStyleState(blocks);
  const features = detectDocumentFeatures(blocks, category);
  const primaryLang = detectPrimaryLang(blocks);
  const { sentences, totalEstimatedSeconds } = buildSentencesFromBlocks(
    blocks,
    primaryLang,
    mixedLangMode
  );
  const now = ctx.now();

  return {
    id: ctx.newId(),
    title: parsed.title,
    sourceFormat: parsed.sourceFormat,
    ...(parsed.sourceRef ? { sourceRef: parsed.sourceRef } : {}),
    detectedLayout: parsed.detectedLayout,
    category,
    categorySource,
    ...(categoryConfidence !== undefined ? { categoryConfidence } : {}),
    ...(parsed.pageCategories ? { pageCategories: parsed.pageCategories } : {}),
    ...(parsed.pageCategoryConfidences
      ? { pageCategoryConfidences: parsed.pageCategoryConfidences }
      : {}),
    ...(parsed.skippedImagePages?.length ? { skippedImagePages: parsed.skippedImagePages } : {}),
    ...(parsed.largeImagePages?.length ? { largeImagePages: parsed.largeImagePages } : {}),
    features,
    analysis: {
      pipelineVersion: CURRENT_PIPELINE_VERSION,
      categorySource,
      ...(categoryConfidence !== undefined ? { categoryConfidence } : {}),
      ...(templateId ? { templateId } : {}),
    },
    ...(parsed.fingerprintSignature ? { fingerprintSignature: parsed.fingerprintSignature } : {}),
    styleState,
    primaryLang,
    blocks,
    sentences,
    lastSentenceIndex: 0,
    totalEstimatedSeconds,
    aiCleaned: false,
    createdAt: now,
    updatedAt: now,
  };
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
  return finalizeDocument(
    parsed,
    {
      category: options?.category ?? 'prose',
      categorySource: options?.category ? 'specified' : 'default',
    },
    options?.mixedLangMode,
    defaultStageContext,
    options?.onNotice
  );
}

/**
 * 解析直接貼上的純文字（非同步，若提供 classify 則先以 Gemini Decision 2 判定類別）。
 */
export async function parsePastedTextAsync(
  text: string,
  title?: string,
  options?: ParseOptions
): Promise<DocumentRecord> {
  await pasteAdapter.probe({ text, title });
  const parsed = await pasteAdapter.extract({ text, title });
  const meta = await resolveCategory(sampleFromBlocks(parsed.blocks), options);
  return finalizeDocument(parsed, meta, options?.mixedLangMode, defaultStageContext, options?.onNotice);
}

async function readFileAsArrayBuffer(file: File): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === 'function') {
    return file.arrayBuffer();
  }
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new PipelineError('READ_FAILED', 'acquire', '無法讀取檔案內容', { retryable: true }));
    reader.readAsArrayBuffer(file);
  });
}

/**
 * 在瀏覽器端解析本機檔案（txt / md / pdf / docx / epub），零上傳後端。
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
  const buffer = await readFileAsArrayBuffer(file);

  let parsed: WebParseResult;
  let meta: {
    category: DocCategory;
    categorySource?: CategorySource;
    categoryConfidence?: number;
    templateId?: string;
  } = { category: options?.category ?? 'prose', categorySource: 'default' };

  let stagedFormat: 'pdf' | 'epub' | null = null;
  let stagedTotalUnits = 0;
  let stagedEpubRanges: Array<{ start: number; end: number }> | null = null;
  const allowStaged = options?.stagedLoading !== false;

  if (EXTENSION_FORMATS[ext] === 'pdf') {
    // C-171 PDF 軟警告僅編排層介面（100MB 非阻斷提示），不改 pdf.ts 解析
    const pdfWarning = softSizeWarning('pdf', buffer.byteLength);
    if (pdfWarning) options?.onNotice?.(pdfWarning);
    const { getPdfPageCount, parsePdfFile } = await import('../parsers/pdf');
    const pageCount = allowStaged ? await getPdfPageCount(buffer) : 0;
    if (allowStaged && pageCount > PDF_STAGED_PAGE_THRESHOLD) {
      stagedFormat = 'pdf';
      stagedTotalUnits = pageCount;
      onProgress?.({
        stage: 'parsing',
        message: `長篇 PDF（共 ${pageCount} 頁），優先解析前 ${PDF_STAGED_CHUNK_PAGES} 頁…`,
      });
      parsed = await parsePdfFile(buffer, fileName, onProgress, {
        ...options,
        pageRange: { start: 1, end: Math.min(pageCount, PDF_STAGED_CHUNK_PAGES) },
        // 長書階段 0 仍只跑一次整書分類；避免 perPageClassify 一開始連打整本書
        perPageClassify: false,
      });
    } else {
      onProgress?.({ stage: 'parsing', message: `正在解析 ${fileName}…` });
      parsed = await parsePdfFile(buffer, fileName, onProgress, options);
    }
    meta = {
      category: parsed.category ?? meta.category,
      // Q-09：指定類別標 specified（pdf 封裝內部仍回 default，編排層補正，S7 接服務後移除）
      categorySource:
        options?.category && (parsed.categorySource ?? 'default') === 'default'
          ? 'specified'
          : (parsed.categorySource ?? 'default'),
      categoryConfidence: parsed.categoryConfidence,
      ...(parsed.templateId ? { templateId: parsed.templateId } : {}),
    };
  } else {
    // S3 新編排：五非 PDF 格式走 adapter probe/extract/capabilities，舊分派 switch 已刪
    const format = EXTENSION_FORMATS[ext] as LocalNonPdfFormat | undefined;
    const adapter = format ? LOCAL_FILE_ADAPTERS[format] : undefined;
    if (!format || !adapter) {
      throw new PipelineError(
        'UNSUPPORTED_FORMAT',
        'probe',
        `不支援的檔案格式（.${ext || '未知'}），請選擇 txt、md、pdf、docx 或 epub 檔案。`
      );
    }
    onProgress?.({ stage: 'parsing', message: `正在解析 ${fileName}…` });
    if (format === 'epub') {
      const probe = await epubAdapter.probe({
        buffer,
        fileName,
        probeChapterCounts: allowStaged,
      });
      if (probe.softWarning) options?.onNotice?.(probe.softWarning);
      const charCounts = probe.epubChapterCharCounts ?? [];
      const epubRanges = allowStaged ? planEpubRanges(charCounts, EPUB_STAGED_CHAR_BUDGET) : [];
      if (allowStaged && epubRanges.length > 1) {
        stagedFormat = 'epub';
        stagedTotalUnits = charCounts.length;
        stagedEpubRanges = epubRanges;
        const first = epubRanges[0];
        onProgress?.({
          stage: 'parsing',
          message: `長篇 EPUB（共 ${charCounts.length} 章），優先解析第 ${first.start}–${first.end} 章…`,
        });
        parsed = await epubAdapter.extract({ buffer, fileName, onProgress, chapterRange: first });
      } else {
        parsed = await epubAdapter.extract({ buffer, fileName, onProgress });
      }
    } else {
      const input = { buffer, fileName };
      const probe = await adapter.probe(input);
      if (probe.softWarning) options?.onNotice?.(probe.softWarning);
      parsed = await adapter.extract(input);
    }
    // 分類時機 post-extract、樣本不變（Q-01）
    meta = await resolveCategory(sampleFromBlocks(parsed.blocks), options);
  }

  onProgress?.({ stage: 'analyzing', message: '正在進行分句與語系分析…' });
  let record = finalizeDocument(parsed, meta, options?.mixedLangMode, defaultStageContext, options?.onNotice);

  if (stagedFormat) {
    const sourceSha256 = await computeSha256Hex(buffer);
    const stats = {
      blockCount: record.blocks.length,
      sentenceCount: record.sentences.length,
    };
    const segments =
      stagedFormat === 'epub' && stagedEpubRanges
        ? buildSegmentMetasFromRanges('epub', stagedEpubRanges, stats)
        : buildStagedSegmentMetas(stagedFormat, stagedTotalUnits, stats);
    record = {
      ...record,
      segments,
      totalSentencesCount: record.sentences.length,
      sourceSha256,
      sourceByteLength: buffer.byteLength,
      sourceTotalUnits: stagedTotalUnits,
    };
    cacheRawBuffer(record.id, buffer);
  }

  onProgress?.({ stage: 'done', message: '匯入完成' });
  return record;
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

  let rawBlocks: TextBlock[];
  let chunkSkippedImagePages: number[] = [];
  let chunkLargeImagePages: number[] = [];
  if (doc.sourceFormat === 'pdf') {
    const { parsePdfFile } = await import('../parsers/pdf');
    const parsed = await parsePdfFile(buffer, fileName, undefined, {
      category,
      ...(doc.pageCategories ? { pageCategories: doc.pageCategories } : {}),
      ...(doc.detectedLayout === 'horizontal' || doc.detectedLayout === 'vertical'
        ? { layoutDirection: doc.detectedLayout }
        : {}),
      ...(doc.styleState ? { priorStyleState: doc.styleState } : {}),
      pageRange: { start, end },
    });
    rawBlocks = parsed.blocks;
    if (parsed.skippedImagePages?.length) chunkSkippedImagePages = parsed.skippedImagePages;
    if (parsed.largeImagePages?.length) chunkLargeImagePages = parsed.largeImagePages;
  } else if (doc.sourceFormat === 'epub') {
    const parsed = await epubAdapter.extract({
      buffer,
      fileName,
      chapterRange: { start, end },
    });
    rawBlocks = structureBlocks(
      parsed.blocks,
      parsed.layoutHints,
      category,
      doc.pageCategories,
      doc.styleState
    ).blocks;
  } else {
    throw new PipelineError('SEGMENT_UNSUPPORTED', 'segment', `目前不支援 ${doc.sourceFormat} 的分段續載。`);
  }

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
  const rawSegment: SegmentPayload = {
    index: chunkIndex,
    blocks: prefixedBlocks,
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
 * 將已解析的單一 Chunk 合併進最新 DocumentRecord 快照（共用函式，確保 loadPendingSegment 與樂觀併發合併同步更新 styleState／skippedImagePages／totalEstimatedSeconds）。
 */
export function mergeSegmentIntoDocument(
  doc: DocumentRecord,
  segmentPayload: SegmentPayload,
  targetMeta: SegmentMeta,
  chunkSkippedImagePages?: readonly number[],
  chunkLargeImagePages?: readonly number[]
): { doc: DocumentRecord; mergedSegment: SegmentPayload; updatedMeta: SegmentMeta } {
  const existingIds = new Set(doc.blocks.map((b) => b.id));
  const freshNewBlocks = segmentPayload.blocks.filter((b) => !existingIds.has(b.id));
  const sentenceStart = doc.sentences.length;
  const reindexedSentences = segmentPayload.sentences.map((s, i) => ({
    ...s,
    index: sentenceStart + i,
  }));
  const chunkSeconds = reindexedSentences.reduce((sum, s) => sum + s.estimatedSeconds, 0);
  const updatedMeta: SegmentMeta = {
    ...targetMeta,
    parseStatus: 'parsed',
    blockCount: freshNewBlocks.length,
    sentenceCount: reindexedSentences.length,
    sentenceStart,
  };
  let cursor = 0;
  const nextSegments = (doc.segments ?? []).map((c) => {
    const item = c.index === updatedMeta.index ? updatedMeta : { ...c };
    if (item.parseStatus === 'parsed') {
      item.sentenceStart = cursor;
      cursor += item.sentenceCount;
    } else {
      item.sentenceStart = cursor;
    }
    return item;
  });
  const mergedSkippedImagePages =
    chunkSkippedImagePages && chunkSkippedImagePages.length > 0
      ? Array.from(new Set([...(doc.skippedImagePages ?? []), ...chunkSkippedImagePages])).sort(
          (a, b) => a - b
        )
      : doc.skippedImagePages;
  const mergedLargeImagePages =
    chunkLargeImagePages && chunkLargeImagePages.length > 0
      ? Array.from(new Set([...(doc.largeImagePages ?? []), ...chunkLargeImagePages])).sort(
          (a, b) => a - b
        )
      : doc.largeImagePages;
  const nextBlocks = [...doc.blocks, ...freshNewBlocks];
  const nextSentences = [...doc.sentences, ...reindexedSentences];
  const nextStyleState = buildDocStyleState(freshNewBlocks, doc.styleState);
  const nextFeatures = detectDocumentFeatures(nextBlocks, doc.category ?? 'prose');
  const nextDoc: DocumentRecord = {
    ...doc,
    blocks: nextBlocks,
    sentences: nextSentences,
    segments: nextSegments,
    features: nextFeatures,
    styleState: nextStyleState,
    ...(mergedSkippedImagePages ? { skippedImagePages: mergedSkippedImagePages } : {}),
    ...(mergedLargeImagePages ? { largeImagePages: mergedLargeImagePages } : {}),
    totalSentencesCount: nextSentences.length,
    totalEstimatedSeconds: doc.totalEstimatedSeconds + chunkSeconds,
    updatedAt: new Date().toISOString(),
  };
  const mergedSegment: SegmentPayload = {
    ...segmentPayload,
    blocks: freshNewBlocks,
    sentences: reindexedSentences,
  };
  return { doc: nextDoc, mergedSegment, updatedMeta };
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
  const adapter = htmlAdapter(sourceFormat);
  await adapter.probe({ html, sourceFormat, sourceRef });
  const parsed = await adapter.extract({ html, sourceFormat, sourceRef });
  return finalizeDocument(
    parsed,
    {
      category: options?.category ?? 'prose',
      categorySource: options?.category ? 'specified' : 'default',
    },
    options?.mixedLangMode,
    defaultStageContext,
    options?.onNotice
  );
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
  const adapter = htmlAdapter(sourceFormat);
  await adapter.probe({ html, sourceFormat, sourceRef });
  const parsed = await adapter.extract({ html, sourceFormat, sourceRef });
  const meta = await resolveCategory(
    sampleFromBlocks(parsed.blocks),
    options,
    parsed.fingerprintSignature
  );
  return finalizeDocument(parsed, meta, options?.mixedLangMode, defaultStageContext, options?.onNotice);
}

/**
 * 統一文件異動核心：重算品質旗標／特徵／句子與秒數、夾限 lastSentenceIndex、更新 updatedAt。
 */
export function rebuildDocument(
  doc: DocumentRecord,
  blocks: TextBlock[],
  mixedLangMode: MixedLangMode,
  patch?: Partial<
    Pick<
      DocumentRecord,
      | 'title'
      | 'sourceId'
      | 'createdAt'
      | 'primaryLang'
      | 'analysis'
      | 'overrides'
      | 'unmatchedOverrides'
      | 'previousSnapshot'
      | 'styleState'
      | 'skippedImagePages'
      | 'largeImagePages'
      | 'aiCleaned'
      | 'aiAutoRan'
      | 'aiAutoPaused'
      | 'aiPreviewCache'
      | 'category'
      | 'categorySource'
      | 'categoryConfidence'
      | 'pageCategories'
      | 'pageCategoryConfidences'
      | 'glyphMap'
    >
  >,
  readingOptions?: Record<string, boolean | string>,
  /** 注入時間使套用函數可確定性測試（純函數化）；省略時用現在時間，行為不變 */
  nowIso?: string
): DocumentRecord {
  const effectiveCategory = patch?.category ?? doc.category ?? 'prose';
  const flaggedBlocks = detectBlockQualityFlags(blocks, effectiveCategory);
  const features = detectDocumentFeatures(flaggedBlocks, effectiveCategory);
  const primaryLang = patch?.primaryLang ?? doc.primaryLang;
  const rolePolicy =
    readingOptions !== undefined ? resolveRolePolicy({ readingOptions }) : undefined;
  const { sentences, totalEstimatedSeconds } = buildSentencesFromBlocks(
    flaggedBlocks,
    primaryLang,
    mixedLangMode,
    rolePolicy,
    {
      category: effectiveCategory,
      repeatChorus: Boolean(readingOptions?.['sheet.repeatChorus']),
    }
  );
  const next: DocumentRecord = {
    ...doc,
    ...patch,
    primaryLang,
    features,
    blocks: flaggedBlocks,
    sentences,
    totalEstimatedSeconds,
    lastSentenceIndex: Math.min(
      doc.lastSentenceIndex,
      Math.max(0, sentences.length - 1)
    ),
    updatedAt: nowIso ?? new Date().toISOString(),
  };
  for (const key of [
    'categoryConfidence',
    'pageCategories',
    'pageCategoryConfidences',
    'aiPreviewCache',
    'aiAutoPaused',
    'glyphMap',
    'previousSnapshot',
    'unmatchedOverrides',
  ] as const) {
    if (patch && key in patch && patch[key] === undefined) {
      delete next[key];
    }
  }
  return next;
}

/**
 * 套用（或清除）per-document PUA 造字對映表，並重算 features（如 dialogue）、分句與朗讀時間。
 */
export function applyGlyphMapToDocument(
  doc: DocumentRecord,
  glyphMap: Record<string, string>,
  mixedLangMode: MixedLangMode,
  readingOptions?: Record<string, boolean | string>
): DocumentRecord {
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(glyphMap)) {
    const val = v.trim();
    if (k.length > 0 && val.length > 0) cleaned[k] = val;
  }
  const prevById = new Map(doc.blocks.map((b) => [b.id, b]));
  const mapped = applyGlyphMapToBlocks(doc.blocks, cleaned);
  const category = doc.category ?? 'prose';
  const anyTextChanged = mapped.some((b) => prevById.get(b.id)?.text !== b.text);
  const structured = anyTextChanged
    ? structureBlocks(
        mapped,
        mapped.map((b) => b.style),
        category,
        doc.pageCategories
      ).blocks
    : mapped;

  const finalBlocks = structured.map((b) => {
    const prev = prevById.get(b.id);
    if (!prev) return b;
    const textChanged = prev.text !== b.text;
    const next: TextBlock = { ...b };
    if (textChanged) {
      delete next.aiChecked;
      delete next.mergeChecked;
    } else if (prev.aiChecked) {
      next.aiChecked = true;
    }
    if (!textChanged && prev.mergeChecked) {
      next.mergeChecked = true;
    }
    if (prev.roleSource === 'user') {
      next.role = prev.role;
      next.skipped = prev.skipped;
      next.roleSource = 'user';
    } else if (!textChanged && prev.roleSource === 'ai') {
      next.role = prev.role;
      next.skipped = prev.skipped;
      next.roleSource = 'ai';
      if (prev.roleConfidence !== undefined) next.roleConfidence = prev.roleConfidence;
    }
    if (prev.levelSource === 'user' && prev.level !== undefined) {
      next.level = prev.level;
      next.levelSource = 'user';
    } else if (!textChanged && prev.levelSource === 'ai' && prev.level !== undefined) {
      next.level = prev.level;
      next.levelSource = 'ai';
      if (prev.levelConfidence !== undefined) next.levelConfidence = prev.levelConfidence;
    }
    return next;
  });

  return rebuildDocument(
    doc,
    finalBlocks,
    mixedLangMode,
    {
      glyphMap: Object.keys(cleaned).length > 0 ? cleaned : undefined,
      ...(anyTextChanged ? { styleState: buildDocStyleState(finalBlocks) } : {}),
    },
    readingOptions
  );
}

/**
 * 更新文件區塊並重建句子清單（維持 lastSentenceIndex 有效範圍）。
 */
export function updateDocumentBlocks(
  doc: DocumentRecord,
  blocks: TextBlock[],
  mixedLangMode: MixedLangMode,
  readingOptions?: Record<string, boolean | string>
): DocumentRecord {
  return rebuildDocument(doc, blocks, mixedLangMode, undefined, readingOptions);
}

/**
 * 切換中英混讀模式並重建句子清單（維持 lastSentenceIndex 有效範圍）。
 */
export function updateDocumentMixedLangMode(
  doc: DocumentRecord,
  mixedLangMode: MixedLangMode,
  readingOptions?: Record<string, boolean | string>
): DocumentRecord {
  return rebuildDocument(doc, doc.blocks, mixedLangMode, undefined, readingOptions);
}

/**
 * 切換朗讀模式預設或角色朗讀選項後重建句子清單（使開啟朗讀的 code／footnote／meta 進入句子列表）。
 */
export function updateDocumentReadingOptions(
  doc: DocumentRecord,
  readingOptions: Record<string, boolean | string> | undefined,
  mixedLangMode: MixedLangMode
): DocumentRecord {
  return rebuildDocument(doc, doc.blocks, mixedLangMode, undefined, readingOptions ?? {});
}

/**
 * 依指定類別（與可選逐頁分類）重跑規則與跨格式結構分析，並補齊經文綱目序號空白。
 */
export function restructureBlocksForCategory(
  blocks: TextBlock[],
  category: DocCategory,
  pageCategories?: Record<number, DocCategory>,
  onNotice?: NoticeSink
): TextBlock[] {
  const levelHints = blocks.map((b) => {
    if (b.style) {
      return b.role === 'heading' && b.level !== undefined
        ? { ...b.style, explicitHeadingLevel: b.level }
        : b.style;
    }
    return b.role === 'heading' && b.level !== undefined
      ? { explicitHeadingLevel: b.level }
      : undefined;
  });
  return structureBlocks(blocks, levelHints, category, pageCategories, undefined, {
    onDegradation: (d) => emitDegradationNotices([d], onNotice),
  }).blocks;
}

/**
 * 手動覆寫整份文件的互斥類別：清除逐頁分類、套用新類別區塊規則並重建句子清單。
 */
export function updateDocumentCategory(
  doc: DocumentRecord,
  category: DocCategory,
  mixedLangMode: MixedLangMode,
  readingOptions?: Record<string, boolean | string>,
  onNotice?: NoticeSink
): DocumentRecord {
  const blocks = restructureBlocksForCategory(doc.blocks, category, undefined, onNotice);
  return rebuildDocument(
    doc,
    blocks,
    mixedLangMode,
    {
      category,
      categorySource: 'user',
      categoryConfidence: undefined,
      pageCategories: undefined,
      pageCategoryConfidences: undefined,
    },
    readingOptions
  );
}
