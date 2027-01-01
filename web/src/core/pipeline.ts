import {
  CURRENT_PIPELINE_VERSION,
  type BlockRole,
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
import { BIBLE_VERSE_LINE_RE, CHAPTER_HEADING_RE, isTocHeadingLine } from './cleaner';
import { detectBlockQualityFlags, LOW_CONFIDENCE_THRESHOLD } from './confidence';
import { detectDocumentFeatures } from './features';
import { applyGlyphMapToBlocks } from './pua';
import {
  analyzeNumberingHierarchy,
  buildDocStyleState,
  selectNumberingGroupSamples,
  structureBlocks,
  type WebParseResult,
} from './structure/hierarchy';
import {
  detectNumberings,
  toBlockNumberingMeta,
} from './structure/numbering';
import {
  computeStyleKey,
  isStyleCompatible,
  mergeStyleFingerprints,
} from './structure/style';
import { buildSentencesFromBlocks, detectPrimaryLang } from './sentences';
import { isPolicyOverridableSkippedRole, resolveRolePolicy } from './speech';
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

const VALID_ROLES = new Set<BlockRole>([
  'heading',
  'numbered',
  'body',
  'quote',
  'noise',
  'code',
  'table',
  'footnote',
  'verse',
  'caption',
  'sidenote',
  'meta',
  'toc',
]);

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
  readingOptions?: Record<string, boolean | string>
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
    updatedAt: new Date().toISOString(),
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

const AI_PREVIEW_CHARS = 50;
const AI_PREV_TAIL_CHARS = 25;
const AI_PDF_WINDOW_PAGES = 20;
const AI_SECTION_MAX_BLOCKS = 60;
const AI_SECTION_MAX_CHARS = 5_000;
const AI_WINDOW_MAX_CANDIDATES = 120;
const MAX_HEADING_SAMPLE_TOTAL = 60;
const MAX_HIERARCHY_SAMPLE_TOTAL = 80;
const DEFINITE_HEADING_PREFIX_RE =
  /^(?:[壹貳參叁肆伍陸柒捌玖拾]+[\s、]|[一二三四五六七八九十]+[\s、.]|第.{1,5}[部篇卷章節回]|Chapter\s+\d+|Part\s+\d+)/i;
const SUSPICIOUS_PROSE_RE =
  /(?:https?:\/\/|www\.|@|©|Copyright|doi:|arXiv:|ISBN|延伸閱讀|相關|訂閱|分享|留言|版權)/i;
const LEADING_QUOTE_RE = /^[「『“"]/;
const TRAILING_PAREN_REF_RE = /[（(][^（）()]{1,24}\d[^（）()]{0,12}[）)]\s*$/;
const NOISE_SYMBOL_OR_DIGIT_RE = /[0-9|｜•·─━—–_=+*/\\<>[\]{}#@$%^&~]/g;

export interface AiCleanCandidate {
  id: string;
  preview: string;
  charCount: number;
  pageNumber?: number;
  prevTail?: string;
}

function extractPrevTail(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  if (trimmed.length <= AI_PREV_TAIL_CHARS) return trimmed;
  return `…${trimmed.slice(-(AI_PREV_TAIL_CHARS - 1))}`;
}

export function isDefaultSkippedRole(role: BlockRole): boolean {
  return role === 'noise' || isPolicyOverridableSkippedRole(role);
}

function isConfirmedSkipped(block: TextBlock): boolean {
  return isDefaultSkippedRole(block.ruleRole) && block.skipped;
}

function isDefinitelyNotNeedingAi(
  block: TextBlock,
  index: number,
  total: number,
  pageEdgeIds: Set<string>
): boolean {
  // 1. 規則已確認為雜訊／程式碼／註腳／目錄／中繼資訊且預設跳過，或已明確辨識為附經文
  if (isConfirmedSkipped(block) || block.role === 'verse') return true;

  const trimmed = block.text.trim();
  // 2. 明確章節／綱目序號標題或編號
  if (
    (block.role === 'heading' || block.role === 'numbered') &&
    DEFINITE_HEADING_PREFIX_RE.test(trimmed)
  ) {
    return true;
  }

  if (block.role !== 'body') return false;

  // 3. 縮排附經文或讀經行維持一般正文
  if (BIBLE_VERSE_LINE_RE.test(trimmed)) return true;

  // 4. 非文件首尾、非短頁邊緣且無異常特徵的長正文段落
  if (index < 5 || index >= total - 5) return false;
  if (pageEdgeIds.has(block.id) && trimmed.length < 100) return false;
  if (trimmed.length < 65) return false;
  if (!/[。！？.!?]/.test(trimmed)) return false;
  if (LEADING_QUOTE_RE.test(trimmed)) return false;
  if (TRAILING_PAREN_REF_RE.test(trimmed)) return false;
  if (SUSPICIOUS_PROSE_RE.test(trimmed)) return false;
  const noisyCount = trimmed.match(NOISE_SYMBOL_OR_DIGIT_RE)?.length ?? 0;
  if (noisyCount / trimmed.length >= 0.3) return false;
  return true;
}

function computePageEdgeIds(blocks: readonly TextBlock[]): Set<string> {
  const pageFirst = new Map<number, string>();
  const pageLast = new Map<number, string>();
  for (const b of blocks) {
    if (b.pageNumber === undefined || isConfirmedSkipped(b)) continue;
    if (!pageFirst.has(b.pageNumber)) pageFirst.set(b.pageNumber, b.id);
    pageLast.set(b.pageNumber, b.id);
  }
  return new Set<string>([...pageFirst.values(), ...pageLast.values()]);
}

/** 產生短區塊（<=60字）的跨區間去重快取鍵；長段落回傳 null 以免前 50 字撞車誤判 */
export function buildAiPreviewKey(
  block: Pick<TextBlock, 'role' | 'text'>,
  category: DocCategory = 'prose'
): string | null {
  const trimmed = block.text.trim();
  if (!trimmed || trimmed.length > 60) return null;
  return `${category}|${block.role}|${trimmed}`;
}

/**
 * 篩選出最關鍵／最易出錯的區塊交給 Gemini Decision 2 判斷，並對完全相同內容去重。
 */
export function selectBlocksForAiClean(blocks: TextBlock[]): {
  candidates: AiCleanCandidate[];
  duplicateGroups: Map<string, string[]>;
} {
  const pageEdgeIds = computePageEdgeIds(blocks);
  const candidates: AiCleanCandidate[] = [];
  const keyToRepId = new Map<string, string>();
  const duplicateGroups = new Map<string, string[]>();
  let lastValidText = '';

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const isSkipped = isConfirmedSkipped(block);
    const prevTail = extractPrevTail(lastValidText);
    if (!isSkipped) {
      lastValidText = block.text;
    }
    if (isDefinitelyNotNeedingAi(block, i, blocks.length, pageEdgeIds)) continue;
    const preview = block.text.slice(0, AI_PREVIEW_CHARS);
    const key = `${block.role}|${preview}`;
    const repId = keyToRepId.get(key);
    if (repId) {
      duplicateGroups.get(repId)!.push(block.id);
      continue;
    }
    keyToRepId.set(key, block.id);
    duplicateGroups.set(block.id, [block.id]);
    candidates.push({
      id: block.id,
      preview,
      charCount: block.text.length,
      ...(block.pageNumber !== undefined ? { pageNumber: block.pageNumber } : {}),
      ...(prevTail ? { prevTail } : {}),
    });
  }

  return { candidates, duplicateGroups };
}

export interface AiWindowPlan {
  /** 本次視窗起始區塊索引 */
  startBlockIndex: number;
  /** 尚需呼叫 API 的代表候選區塊（已排除快取與明確免檢） */
  candidates: AiCleanCandidate[];
  /** 代表區塊 ID -> 同視窗重複區塊 ID 清單 */
  duplicateGroups: Map<string, string[]>;
  /** 代表區塊 ID -> preview cache key（供每批即時回寫文件快取） */
  candidateKeys: Map<string, string>;
  /** 命中 `doc.aiPreviewCache` 的既有決策（不送 API，直接套用） */
  cachedDecisions: AiDecisionInput[];
  /** 本視窗內明確不需送 AI、可直接標記 aiChecked 的區塊 ID */
  autoCheckedIds: string[];
  /** 本視窗涵蓋的未檢候選筆數（含命中快取者，不含免檢） */
  windowCandidateCount: number;
  /** 全文件剩餘未檢且需 AI 判斷的總區塊數 */
  remainingCount: number;
}

/**
 * 依文件格式規劃單次安全 AI 整理視窗（避免 50K TPM 爆量）：
 * - EPUB（含章節 pageNumber）：1 章
 * - PDF（含頁碼 pageNumber）：20 頁（受 AI_WINDOW_MAX_CANDIDATES=120 保護，實測密集書峰值僅 ~38% of 50K TPM）
 * - 其他格式：約 60 區塊或 5,000 字
 * - 無論何種格式，單窗未命中快取之候選代表最多 120 筆
 */
export function selectAiWindow(doc: DocumentRecord, startBlockIndex = 0): AiWindowPlan {
  const blocks = doc.blocks;
  const pageEdgeIds = computePageEdgeIds(blocks);
  const cache = doc.aiPreviewCache ?? {};

  const isEligible = (block: TextBlock, idx: number): boolean =>
    !block.aiChecked &&
    block.roleSource !== 'user' &&
    !isDefinitelyNotNeedingAi(block, idx, blocks.length, pageEdgeIds);

  // 統計全文件所有尚未 aiChecked 的候選總數
  let remainingCount = 0;
  let firstEligibleFromStart = -1;
  let firstEligibleGlobal = -1;
  for (let i = 0; i < blocks.length; i++) {
    if (isEligible(blocks[i], i)) {
      remainingCount++;
      if (firstEligibleGlobal === -1) firstEligibleGlobal = i;
      if (i >= startBlockIndex && firstEligibleFromStart === -1) firstEligibleFromStart = i;
    }
  }

  const effectiveStart = firstEligibleFromStart !== -1 ? firstEligibleFromStart : firstEligibleGlobal;
  if (effectiveStart === -1) {
    return {
      startBlockIndex: 0,
      candidates: [],
      duplicateGroups: new Map(),
      candidateKeys: new Map(),
      cachedDecisions: [],
      autoCheckedIds: [],
      windowCandidateCount: 0,
      remainingCount: 0,
    };
  }

  const startBlock = blocks[effectiveStart];
  const startPage = startBlock.pageNumber;
  const usePageWindow =
    startPage !== undefined && (doc.sourceFormat === 'pdf' || doc.sourceFormat === 'epub');
  const maxPage =
    usePageWindow && startPage !== undefined
      ? doc.sourceFormat === 'epub'
        ? startPage
        : startPage + AI_PDF_WINDOW_PAGES - 1
      : undefined;

  const candidates: AiCleanCandidate[] = [];
  const duplicateGroups = new Map<string, string[]>();
  const candidateKeys = new Map<string, string>();
  const keyToRepId = new Map<string, string>();
  const cachedDecisions: AiDecisionInput[] = [];
  const autoCheckedIds: string[] = [];

  let windowCandidateCount = 0;
  let sectionChars = 0;
  let sectionBlocks = 0;
  let lastValidText = '';

  for (let i = 0; i < effectiveStart; i++) {
    if (!isConfirmedSkipped(blocks[i])) lastValidText = blocks[i].text;
  }

  for (let i = effectiveStart; i < blocks.length; i++) {
    const block = blocks[i];
    if (usePageWindow && maxPage !== undefined && block.pageNumber !== undefined && block.pageNumber > maxPage) {
      break;
    }
    if (!usePageWindow && (sectionBlocks >= AI_SECTION_MAX_BLOCKS || sectionChars >= AI_SECTION_MAX_CHARS)) {
      break;
    }
    if (candidates.length >= AI_WINDOW_MAX_CANDIDATES) {
      break;
    }

    const isSkipped = isConfirmedSkipped(block);
    const prevTail = extractPrevTail(lastValidText);
    if (!isSkipped) lastValidText = block.text;

    if (block.aiChecked || block.roleSource === 'user') continue;

    if (isDefinitelyNotNeedingAi(block, i, blocks.length, pageEdgeIds)) {
      autoCheckedIds.push(block.id);
      continue;
    }

    sectionBlocks++;
    sectionChars += block.text.length;
    windowCandidateCount++;

    const pageCat =
      (block.pageNumber !== undefined ? doc.pageCategories?.[block.pageNumber] : undefined) ??
      doc.category ??
      'prose';
    const cacheKey = buildAiPreviewKey(block, pageCat);
    const cached = cacheKey ? cache[cacheKey] : undefined;
    if (cached) {
      cachedDecisions.push({
        id: block.id,
        role: cached.role,
        ...(cached.confidence !== undefined ? { confidence: cached.confidence } : {}),
      });
      continue;
    }

    const dedupKey = `${pageCat}|${block.role}|${block.text.slice(0, AI_PREVIEW_CHARS)}|${block.text.length}`;
    const repId = keyToRepId.get(dedupKey);
    if (repId) {
      duplicateGroups.get(repId)!.push(block.id);
      continue;
    }
    keyToRepId.set(dedupKey, block.id);
    duplicateGroups.set(block.id, [block.id]);
    if (cacheKey) candidateKeys.set(block.id, cacheKey);
    candidates.push({
      id: block.id,
      preview: block.text.slice(0, AI_PREVIEW_CHARS),
      charCount: block.text.length,
      ...(block.pageNumber !== undefined ? { pageNumber: block.pageNumber } : {}),
      ...(prevTail ? { prevTail } : {}),
    });
  }

  return {
    startBlockIndex: effectiveStart,
    candidates,
    duplicateGroups,
    candidateKeys,
    cachedDecisions,
    autoCheckedIds,
    windowCandidateCount,
    remainingCount,
  };
}

export interface NextAiActionInfo {
  mode: 'done' | 'full' | 'chapter' | 'pages' | 'section';
  label: string;
  remainingCount: number;
  startBlockIndex: number;
}

/**
 * 依據剩餘待整理區塊與文件格式，產生動態 AI 整理按鈕文字（不提供「整理全書」）。
 */
export function describeNextAiAction(doc: DocumentRecord, fromBlockIndex = 0): NextAiActionInfo {
  const plan = selectAiWindow(doc, fromBlockIndex);
  if (plan.remainingCount === 0) {
    const pendingMerge = selectCrossPageMergePairs(doc.blocks).length;
    const hPlan = selectBlocksForAiHierarchy(doc.blocks, doc.category, { onlyUnconfirmed: true });
    const pendingHierarchy = hPlan.headingItems.length + hPlan.numberedItems.length;
    const pendingExtra = pendingMerge + pendingHierarchy;
    if (pendingExtra > 0) {
      return { mode: 'full', label: '整理全文', remainingCount: pendingExtra, startBlockIndex: 0 };
    }
    return { mode: 'done', label: '', remainingCount: 0, startBlockIndex: 0 };
  }
  if (plan.remainingCount <= plan.windowCandidateCount) {
    return {
      mode: 'full',
      label: '整理全文',
      remainingCount: plan.remainingCount,
      startBlockIndex: plan.startBlockIndex,
    };
  }
  const wrappedBack = plan.startBlockIndex < fromBlockIndex;
  const startPage = doc.blocks[plan.startBlockIndex]?.pageNumber;
  if (doc.sourceFormat === 'epub') {
    return {
      mode: 'chapter',
      label: wrappedBack && startPage !== undefined ? `整理第 ${startPage} 章` : '整理下一章',
      remainingCount: plan.remainingCount,
      startBlockIndex: plan.startBlockIndex,
    };
  }
  if (doc.sourceFormat === 'pdf') {
    const endPage = startPage !== undefined ? startPage + AI_PDF_WINDOW_PAGES - 1 : undefined;
    return {
      mode: 'pages',
      label:
        wrappedBack && startPage !== undefined && endPage !== undefined
          ? `整理第 ${startPage}–${endPage} 頁`
          : '整理後二十頁',
      remainingCount: plan.remainingCount,
      startBlockIndex: plan.startBlockIndex,
    };
  }
  return {
    mode: 'section',
    label: wrappedBack ? '整理前段未檢' : '整理下一段',
    remainingCount: plan.remainingCount,
    startBlockIndex: plan.startBlockIndex,
  };
}

export interface AiDecisionInput {
  id: string;
  role: BlockRole | 'none';
  confidence?: number;
}

function applyAiFlags(
  block: TextBlock,
  flag: 'none_answer' | 'ai_rule_disagree' | null
): void {
  const set = new Set(block.flags ?? []);
  set.delete('none_answer');
  set.delete('ai_rule_disagree');
  if (flag) set.add(flag);
  if (set.size > 0) block.flags = Array.from(set);
  else delete block.flags;
}

/**
 * 將代表區塊的 AI 決策展開至所有內容相同的重複區塊。
 */
export function expandAiDecisions(
  decisions: AiDecisionInput[],
  duplicateGroups: Map<string, string[]>
): AiDecisionInput[] {
  const expanded: AiDecisionInput[] = [];
  for (const d of decisions) {
    const ids = duplicateGroups.get(d.id) ?? [d.id];
    for (const id of ids) {
      expanded.push({
        id,
        role: d.role,
        ...(d.confidence !== undefined ? { confidence: d.confidence } : {}),
      });
    }
  }
  return expanded;
}

/**
 * 套用 Gemini AI 智慧整理的區塊分類決策：
 * - 100% 保留原有 TextBlock.text 與 ruleRole 不改寫
 * - 'none' 回應：維持規則判斷，記錄 roleConfidence 與 'none_answer' 待確認旗標
 * - AI 與規則一致：採納結果、清除待確認旗標
 * - AI 與規則不一致且信心 >= LOW_CONFIDENCE_THRESHOLD：以 AI 為準，不標記待確認（保留 ruleRole 供還原）
 * - AI 與規則不一致且信心 < LOW_CONFIDENCE_THRESHOLD：維持規則判斷，標記 'ai_rule_disagree' 待確認
 */
export function applyAiDecisions(
  doc: DocumentRecord,
  decisions: AiDecisionInput[],
  mixedLangMode: MixedLangMode,
  options?: {
    autoCheckedIds?: readonly string[];
    cacheUpdates?: Record<string, { role: BlockRole | 'none'; confidence?: number }>;
    readingOptions?: Record<string, boolean | string>;
    clearAutoPaused?: boolean;
  }
): DocumentRecord {
  const decisionMap = new Map<string, AiDecisionInput>();
  for (const item of decisions) {
    if (item.role === 'none' || VALID_ROLES.has(item.role)) {
      decisionMap.set(item.id, item);
    }
  }
  const autoCheckedSet = new Set(options?.autoCheckedIds ?? []);
  let appliedAiCount = 0;

  const updatedBlocks: TextBlock[] = doc.blocks.map((block) => {
    // 絕不覆寫使用者手動確認或調整過的區塊
    if (block.roleSource === 'user') return block;

    const decision = decisionMap.get(block.id);
    if (!decision) {
      if (autoCheckedSet.has(block.id) && !block.aiChecked) {
        return { ...block, aiChecked: true };
      }
      return block;
    }
    appliedAiCount++;

    const confidencePatch =
      decision.confidence !== undefined ? { roleConfidence: decision.confidence } : {};

    if (decision.role === 'none') {
      const nextBlock: TextBlock = { ...block, aiChecked: true, ...confidencePatch };
      applyAiFlags(nextBlock, 'none_answer');
      return nextBlock;
    }

    const nextRole = decision.role;
    const isAgree = nextRole === block.ruleRole;
    const isConfident =
      decision.confidence === undefined || decision.confidence >= LOW_CONFIDENCE_THRESHOLD;

    if (!isAgree && !isConfident) {
      const nextBlock: TextBlock = {
        ...block,
        role: block.ruleRole,
        skipped: isDefaultSkippedRole(block.ruleRole),
        roleSource: 'rule',
        aiChecked: true,
        ...confidencePatch,
      };
      applyAiFlags(nextBlock, 'ai_rule_disagree');
      return nextBlock;
    }

    const nextBlock: TextBlock = {
      ...block,
      role: nextRole,
      skipped: isDefaultSkippedRole(nextRole),
      roleSource: 'ai',
      aiChecked: true,
      ...confidencePatch,
    };
    if (nextRole === 'heading' || nextRole === 'numbered') {
      if (nextBlock.level === undefined) nextBlock.level = block.ruleLevel ?? 1;
      if (nextBlock.levelSource === undefined) nextBlock.levelSource = 'rule';
      if (nextRole !== 'numbered') delete nextBlock.numbering;
    } else {
      delete nextBlock.level;
      delete nextBlock.levelSource;
      delete nextBlock.levelConfidence;
      delete nextBlock.numbering;
    }
    applyAiFlags(nextBlock, null);
    return nextBlock;
  });

  let finalBlocks = updatedBlocks;
  if (finalBlocks.some((b) => b.role === 'numbered' && !b.numbering)) {
    const nums = detectNumberings(
      finalBlocks.map((b) => ({
        text: b.text,
        skip: b.role !== 'numbered',
        hint: b.style,
      })),
      doc.category ?? 'prose'
    );
    finalBlocks = finalBlocks.map((b, i) => {
      if (b.role !== 'numbered' || b.numbering || !nums[i]) return b;
      const num = nums[i]!;
      return {
        ...b,
        numbering: toBlockNumberingMeta(num),
        ...(b.style ? { style: { ...b.style, numberingSig: num.sig } } : {}),
      };
    });
  }

  const nextCache =
    options?.cacheUpdates && Object.keys(options.cacheUpdates).length > 0
      ? { ...(doc.aiPreviewCache ?? {}), ...options.cacheUpdates }
      : doc.aiPreviewCache;

  return rebuildDocument(
    doc,
    finalBlocks,
    mixedLangMode,
    {
      aiCleaned: doc.aiCleaned || appliedAiCount > 0,
      aiAutoRan: true,
      ...(options?.clearAutoPaused ? { aiAutoPaused: undefined } : {}),
      ...(nextCache ? { aiPreviewCache: nextCache } : {}),
    },
    options?.readingOptions
  );
}

export interface AiHierarchyRequestItem {
  id: string;
  text: string;
  prefix?: string;
  pageNumber?: number;
  styleHint?: string;
  groupId?: string;
  groupCount?: number;
}

export interface AiHierarchySelection {
  headingItems: AiHierarchyRequestItem[];
  numberedItems: AiHierarchyRequestItem[];
  /** groupId -> 該標題樣式群組內全部 block ID（僅 > 60 筆啟用抽樣時有值） */
  headingGroupMembers: Map<string, string[]>;
  /** groupId -> 該樣式群組內全部 block ID（僅 > 80 筆啟用方案一抽樣時有值） */
  numberedGroupMembers: Map<string, string[]>;
}

/**
 * 準備 M3 AI 第二階段層次確認請求包：
 * - heading（3.3）：<= 60 筆全數送出；> 60 筆依 (ruleLevel, 字數級距) 分層抽樣代表
 * - numbered（3.4）：<= 80 筆全數送出；> 80 筆依方案一以 `selectNumberingGroupSamples` 群組抽樣
 */
export function selectBlocksForAiHierarchy(
  blocks: readonly TextBlock[],
  category: DocCategory = 'prose',
  options?: { onlyUnconfirmed?: boolean }
): AiHierarchySelection {
  const onlyUnconfirmed = options?.onlyUnconfirmed ?? false;
  const headingBlocks: TextBlock[] = [];
  const numberedIndices: number[] = [];

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.skipped) continue;
    if (onlyUnconfirmed && (b.levelSource === 'ai' || b.levelSource === 'user')) continue;
    if (b.role === 'heading') {
      headingBlocks.push(b);
    } else if (b.role === 'numbered') {
      numberedIndices.push(i);
    }
  }

  const headingItems: AiHierarchyRequestItem[] = [];
  const headingGroupMembers = new Map<string, string[]>();
  const toHeadingItem = (
    b: TextBlock,
    extra?: { groupId: string; groupCount: number }
  ): AiHierarchyRequestItem => {
    const ruleLvl = b.ruleLevel ?? b.level;
    return {
      id: b.id,
      text: b.text.slice(0, 50),
      ...(b.pageNumber !== undefined ? { pageNumber: b.pageNumber } : {}),
      ...(ruleLvl !== undefined ? { styleHint: `規則L${ruleLvl}` } : {}),
      ...(extra ?? {}),
    };
  };

  if (headingBlocks.length <= MAX_HEADING_SAMPLE_TOTAL) {
    for (const b of headingBlocks) headingItems.push(toHeadingItem(b));
  } else {
    // > 60 筆標題：依 (ruleLevel, 長度級距) 分層抽樣，避免長書數百個標題塞爆 50K TPM
    const groups = new Map<string, TextBlock[]>();
    for (const b of headingBlocks) {
      const ruleLvl = b.ruleLevel ?? b.level ?? 0;
      const lenBucket = b.text.trim().length <= 12 ? 'S' : b.text.trim().length <= 30 ? 'M' : 'L';
      const gid = `h_L${ruleLvl}_${lenBucket}`;
      const list = groups.get(gid);
      if (list) list.push(b);
      else groups.set(gid, [b]);
    }
    const entries = Array.from(groups.entries());
    const perGroupCap = Math.max(1, Math.floor(MAX_HEADING_SAMPLE_TOTAL / entries.length));
    for (const [gid, members] of entries) {
      headingGroupMembers.set(
        gid,
        members.map((m) => m.id)
      );
      const count = Math.min(members.length, perGroupCap, 8);
      for (let k = 0; k < count && headingItems.length < MAX_HEADING_SAMPLE_TOTAL; k++) {
        const idx =
          count === 1 ? 0 : Math.floor((k * (members.length - 1)) / (count - 1));
        headingItems.push(toHeadingItem(members[idx], { groupId: gid, groupCount: members.length }));
      }
    }
  }

  const numberedItems: AiHierarchyRequestItem[] = [];
  const numberedGroupMembers = new Map<string, string[]>();

  const toNumberedItem = (
    b: TextBlock,
    extra?: { groupId: string; groupCount: number }
  ): AiHierarchyRequestItem => {
    const prefix = b.numbering?.rawToken;
    const ruleLvl = b.ruleLevel ?? b.level;
    const styleParts: string[] = [];
    if (b.numbering) styleParts.push(b.numbering.tokenType);
    if (ruleLvl !== undefined) styleParts.push(`規則L${ruleLvl}`);
    return {
      id: b.id,
      text: b.text.slice(0, 50),
      ...(prefix ? { prefix } : {}),
      ...(b.pageNumber !== undefined ? { pageNumber: b.pageNumber } : {}),
      ...(styleParts.length > 0 ? { styleHint: styleParts.join(' ') } : {}),
      ...(extra ?? {}),
    };
  };

  if (numberedIndices.length <= MAX_HIERARCHY_SAMPLE_TOTAL) {
    for (const idx of numberedIndices) {
      numberedItems.push(toNumberedItem(blocks[idx]));
    }
    return { headingItems, numberedItems, headingGroupMembers, numberedGroupMembers };
  }

  // > 80 筆：方案一群組代表抽樣；保留真實 b.style，若缺 styleId 則補 ruleLevel 避免誤併不同層群組
  const { hierarchy } = analyzeNumberingHierarchy(
    numberedIndices.map((idx) => {
      const b = blocks[idx];
      const ruleLvl = b.ruleLevel ?? b.level;
      const styleIdFallback = ruleLvl !== undefined ? `L${ruleLvl}` : undefined;
      const hint = b.style
        ? {
            ...b.style,
            ...(styleIdFallback && !b.style.styleId ? { styleId: styleIdFallback } : {}),
          }
        : styleIdFallback
          ? { styleId: styleIdFallback }
          : undefined;
      return {
        text: b.text,
        ...(hint ? { hint } : {}),
      };
    }),
    category
  );

  // 保留無法被 detectNumberings 辨識的 numbered 區塊（例如 aiClean 升級但前綴非標準）
  const coveredPositions = new Set<number>();
  for (const g of hierarchy.groups) {
    for (const pos of g.memberIndices) coveredPositions.add(pos);
  }
  const unmatchedPositions = numberedIndices
    .map((_, pos) => pos)
    .filter((pos) => !coveredPositions.has(pos));
  const unmatchedBudget = Math.min(
    unmatchedPositions.length,
    Math.floor(MAX_HIERARCHY_SAMPLE_TOTAL / 4)
  );
  const selections = selectNumberingGroupSamples(
    hierarchy.groups,
    MAX_HIERARCHY_SAMPLE_TOTAL - unmatchedBudget
  );
  for (const sel of selections) {
    if (sel.sampleIndices.length === 0) continue;
    const memberIds = sel.memberIndices.map((pos) => blocks[numberedIndices[pos]].id);
    numberedGroupMembers.set(sel.groupId, memberIds);
    for (const pos of sel.sampleIndices) {
      numberedItems.push(
        toNumberedItem(blocks[numberedIndices[pos]], {
          groupId: sel.groupId,
          groupCount: sel.totalCount,
        })
      );
    }
  }
  for (
    let i = 0;
    i < unmatchedPositions.length && numberedItems.length < MAX_HIERARCHY_SAMPLE_TOTAL;
    i++
  ) {
    numberedItems.push(toNumberedItem(blocks[numberedIndices[unmatchedPositions[i]]]));
  }

  return { headingItems, numberedItems, headingGroupMembers, numberedGroupMembers };
}

export interface AiHierarchyDecisionInput {
  id: string;
  level: number | 'none';
  confidence?: number;
}

function applySingleLevelDecision(
  block: TextBlock,
  decision: { level: number | 'none'; confidence?: number }
): TextBlock {
  const nextBlock: TextBlock = { ...block };
  if (decision.confidence !== undefined) nextBlock.levelConfidence = decision.confidence;
  else delete nextBlock.levelConfidence;

  if (decision.level === 'none') {
    applyAiFlags(nextBlock, 'none_answer');
    return nextBlock;
  }

  const ruleLvl = block.ruleLevel ?? block.level;
  const isAgree = ruleLvl !== undefined && decision.level === ruleLvl;
  const isConfident =
    decision.confidence === undefined || decision.confidence >= LOW_CONFIDENCE_THRESHOLD;

  if (!isAgree && !isConfident) {
    if (ruleLvl !== undefined) nextBlock.level = ruleLvl;
    nextBlock.levelSource = 'rule';
    applyAiFlags(nextBlock, 'ai_rule_disagree');
    return nextBlock;
  }

  nextBlock.level = decision.level;
  nextBlock.levelSource = 'ai';
  applyAiFlags(nextBlock, null);
  return nextBlock;
}

const CROSS_PAGE_END_PUNCT_RE = /[。！？!?.](?:[」』”"'）)\]]+)?$/;
const CROSS_PAGE_CJK_OR_PUNCT_RE =
  /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF，。！？；：、（）「」『』《》【】—…]/;

export interface AiMergePairCandidate {
  id: string;
  prevTail: string;
  nextHead: string;
  pageNumber: number;
}

export interface AiMergeDecisionInput {
  id: string;
  merge: boolean;
  confidence?: number;
}

function joinCrossPageText(prevText: string, nextText: string): string {
  const left = prevText.trimEnd();
  const right = nextText.trimStart();
  if (!left) return right;
  if (!right) return left;
  if (/[A-Za-z]-$/.test(left) && /^[a-z]/.test(right)) {
    return `${left.slice(0, -1)}${right}`;
  }
  if (
    CROSS_PAGE_CJK_OR_PUNCT_RE.test(left[left.length - 1]) &&
    CROSS_PAGE_CJK_OR_PUNCT_RE.test(right[0])
  ) {
    return `${left}${right}`;
  }
  return `${left} ${right}`;
}

const NON_MERGEABLE_ROLES = new Set<BlockRole>(['noise', 'toc', 'code', 'table', 'meta']);

/**
 * 挑選需由 AI Decision 判斷是否跨頁合併的配對：
 * 不限角色（排除非連續結構區塊 noise／toc／code／table／meta 與使用者鎖定區塊），
 * 僅限相鄰頁、樣式指紋相容、中間僅允許略過的 noise、前段未以句末標點結尾且後段非章節／目錄標題。
 */
export function selectCrossPageMergePairs(
  blocks: readonly TextBlock[]
): AiMergePairCandidate[] {
  const pairs: AiMergePairCandidate[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const prev = blocks[i];
    if (
      prev.skipped ||
      NON_MERGEABLE_ROLES.has(prev.role) ||
      prev.roleSource === 'user' ||
      prev.mergeChecked ||
      !prev.style ||
      prev.pageNumber === undefined
    ) {
      continue;
    }
    const prevText = prev.text.trim();
    if (!prevText || CROSS_PAGE_END_PUNCT_RE.test(prevText)) continue;

    let j = i + 1;
    while (j < blocks.length && blocks[j].skipped && blocks[j].role === 'noise') j++;
    const next = blocks[j];
    const nextPage = next?.pageNumber;
    const isAdjacentPageOrSubPage =
      nextPage !== undefined &&
      (nextPage === prev.pageNumber + 1 ||
        (nextPage === prev.pageNumber &&
          next.subPage !== undefined &&
          next.subPage === (prev.subPage ?? 0) + 1));
    if (
      !next ||
      next.skipped ||
      NON_MERGEABLE_ROLES.has(next.role) ||
      next.roleSource === 'user' ||
      !isAdjacentPageOrSubPage ||
      nextPage === undefined ||
      !next.style ||
      computeStyleKey(prev.style, 'merge') !== computeStyleKey(next.style, 'merge') ||
      !isStyleCompatible(prev.style, next.style)
    ) {
      continue;
    }
    const nextText = next.text.trim();
    if (!nextText || CHAPTER_HEADING_RE.test(nextText) || isTocHeadingLine(nextText)) continue;

    pairs.push({
      id: `${prev.id}|${next.id}`,
      prevTail: prevText.slice(-40),
      nextHead: nextText.slice(0, 40),
      pageNumber: nextPage,
    });
  }
  return pairs;
}

/**
 * 套用跨頁合併 AI 決策：所有已評估配對的 prev 皆標記 mergeChecked，
 * 僅高信心 merge: true 會把 next 併入 prev（支援連續跨頁鏈式合併，並保留中間 noise 區塊）。
 */
export function applyAiMergeDecisions(
  doc: DocumentRecord,
  decisions: readonly AiMergeDecisionInput[],
  mixedLangMode: MixedLangMode,
  readingOptions?: Record<string, boolean | string>
): { doc: DocumentRecord; mergedCount: number } {
  if (decisions.length === 0) return { doc, mergedCount: 0 };

  const blockIndex = new Map<string, number>();
  const working = doc.blocks.map((b, idx) => {
    blockIndex.set(b.id, idx);
    return b;
  });

  const redirect = new Map<string, string>();
  const absorbed = new Set<string>();
  const resolveRoot = (id: string): string => {
    let cur = id;
    while (redirect.has(cur)) cur = redirect.get(cur)!;
    return cur;
  };

  let touched = false;
  let mergedCount = 0;

  for (const d of decisions) {
    const sep = d.id.indexOf('|');
    if (sep <= 0) continue;
    const rawPrevId = d.id.slice(0, sep);
    const nextId = d.id.slice(sep + 1);
    const prevId = resolveRoot(rawPrevId);
    const prevIdx = blockIndex.get(prevId);
    const nextIdx = blockIndex.get(nextId);
    if (prevIdx === undefined || nextIdx === undefined || prevIdx === nextIdx) continue;
    if (absorbed.has(nextId)) continue;

    const prevBlock = working[prevIdx];
    const nextBlock = working[nextIdx];
    if (prevBlock.roleSource === 'user' || nextBlock.roleSource === 'user') continue;

    touched = true;
    const isConfidentMerge =
      d.merge && (d.confidence === undefined || d.confidence >= LOW_CONFIDENCE_THRESHOLD);
    if (isConfidentMerge) {
      const mergedStyle = mergeStyleFingerprints([prevBlock.style, nextBlock.style]);
      const roleDiffers = prevBlock.role !== nextBlock.role;
      const mergedBlock: TextBlock = {
        ...prevBlock,
        text: joinCrossPageText(prevBlock.text, nextBlock.text),
        ...(mergedStyle ? { style: mergedStyle } : {}),
        mergeChecked: true,
      };
      // 跨角色合併保留前塊角色，但清掉 aiChecked 讓 AI 以合併後全文重判角色
      if (roleDiffers) {
        delete mergedBlock.aiChecked;
      }
      working[prevIdx] = mergedBlock;
      absorbed.add(nextId);
      redirect.set(nextId, prevId);
      mergedCount++;
    } else if (!prevBlock.mergeChecked) {
      working[prevIdx] = { ...prevBlock, mergeChecked: true };
    }
  }

  if (!touched) return { doc, mergedCount: 0 };

  const nextBlocks = working.filter((b) => !absorbed.has(b.id));
  return {
    doc: rebuildDocument(doc, nextBlocks, mixedLangMode, undefined, readingOptions),
    mergedCount,
  };
}

/**
 * 套用 M3 AI 層次確認決策（含群組抽樣回填）：
 * - 100% 保留原有 TextBlock.text、ruleRole 與 ruleLevel
 * - 信心 >= LOW_CONFIDENCE_THRESHOLD 採納並標記 levelSource: 'ai'
 * - 群組抽樣回填採信心加權多數決，避免單一離群樣本覆寫整組
 */
export function applyAiHierarchyDecisions(
  doc: DocumentRecord,
  decisions: AiHierarchyDecisionInput[],
  mixedLangMode: MixedLangMode,
  groupMembers?: Map<string, string[]>,
  readingOptions?: Record<string, boolean | string>
): DocumentRecord {
  const byBlockId = new Map<string, { level: number | 'none'; confidence?: number }>();
  for (const d of decisions) {
    if (d.level === 'none' || (Number.isInteger(d.level) && d.level >= 1 && d.level <= 6)) {
      byBlockId.set(d.id, { level: d.level, confidence: d.confidence });
    }
  }
  if (byBlockId.size === 0) return doc;

  const resolvedById = new Map<string, { level: number | 'none'; confidence?: number }>();
  const groupedBlockIds = new Set<string>();

  if (groupMembers && groupMembers.size > 0) {
    for (const memberIds of groupMembers.values()) {
      const weights = new Map<number, { sum: number; count: number }>();
      let totalWeight = 0;
      let noneWeight = 0;
      let anyNone = false;
      let maxNoneConf = 0;
      let anySample = false;

      for (const mId of memberIds) {
        groupedBlockIds.add(mId);
        const dec = byBlockId.get(mId);
        if (!dec) continue;
        anySample = true;
        const w = dec.confidence ?? 1;
        totalWeight += w;
        if (dec.level === 'none') {
          anyNone = true;
          noneWeight += w;
          maxNoneConf = Math.max(maxNoneConf, dec.confidence ?? 0);
          continue;
        }
        const entry = weights.get(dec.level) ?? { sum: 0, count: 0 };
        entry.sum += w;
        entry.count += 1;
        weights.set(dec.level, entry);
      }

      if (!anySample) continue;
      let winner: { level: number; avgConf: number; weight: number } | null = null;
      for (const [lvl, entry] of weights) {
        if (!winner || entry.sum > winner.weight) {
          winner = { level: lvl, avgConf: entry.sum / entry.count, weight: entry.sum };
        }
      }

      // 加極小容差避免 IEEE 754 浮點誤差（例如 0.8+0.8+0.8 > 4.8/2）讓真平票誤判為勝出
      const halfThreshold = totalWeight / 2 + 1e-9;
      let groupDecision: { level: number | 'none'; confidence?: number };
      if (winner && winner.weight > halfThreshold) {
        groupDecision = { level: winner.level, confidence: winner.avgConf };
      } else if (anyNone && (!winner || noneWeight > halfThreshold)) {
        groupDecision = { level: 'none', confidence: maxNoneConf };
      } else {
        // 平票或票數分散（不依賴輸入順序）：保留規則層級並標記 none_answer
        groupDecision = { level: 'none', confidence: 0.5 };
      }

      for (const mId of memberIds) {
        resolvedById.set(mId, groupDecision);
      }
    }
  }

  for (const [id, dec] of byBlockId) {
    if (!groupedBlockIds.has(id)) {
      resolvedById.set(id, dec);
    }
  }

  const updatedBlocks = doc.blocks.map((block) => {
    if (block.roleSource === 'user' || block.levelSource === 'user') return block;
    const dec = resolvedById.get(block.id);
    if (!dec) return block;
    return applySingleLevelDecision(block, dec);
  });

  const nextStyleState = buildDocStyleState(updatedBlocks, doc.styleState, true);
  return rebuildDocument(doc, updatedBlocks, mixedLangMode, { styleState: nextStyleState }, readingOptions);
}

/**
 * 一鍵還原所有區塊至規則引擎原始判定的 ruleRole 與 skipped 狀態，並清除 AI 欄位。
 */
export function restoreRuleRoles(
  doc: DocumentRecord,
  mixedLangMode: MixedLangMode
): DocumentRecord {
  const restoredBlocks: TextBlock[] = doc.blocks.map((block) => {
    const nextFlags = block.flags?.filter(
      (f) => f !== 'none_answer' && f !== 'ai_rule_disagree' && f !== 'low_confidence'
    );
    const nextBlock: TextBlock = {
      ...block,
      role: block.ruleRole,
      skipped: isDefaultSkippedRole(block.ruleRole),
      roleSource: 'rule',
    };
    delete nextBlock.roleConfidence;
    delete nextBlock.levelConfidence;
    delete nextBlock.aiChecked;
    if (block.ruleLevel !== undefined) {
      nextBlock.level = block.ruleLevel;
      nextBlock.levelSource = 'rule';
    } else {
      delete nextBlock.level;
      delete nextBlock.levelSource;
    }
    if (block.ruleRole !== 'numbered') {
      delete nextBlock.numbering;
    }
    if (nextFlags && nextFlags.length > 0) nextBlock.flags = nextFlags;
    else delete nextBlock.flags;
    return nextBlock;
  });

  return rebuildDocument(doc, restoredBlocks, mixedLangMode, {
    aiCleaned: false,
    aiAutoRan: true,
    aiAutoPaused: true,
    aiPreviewCache: undefined,
  });
}
