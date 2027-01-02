/**
 * Rebuild 階段（主流程階段契約設計 §三 #10／§7.2，M5 pipeline 殘餘歸位）：
 * 一切文件異動的收斂點——區塊編輯、AI 決策套用、造字對映、類別覆寫、
 * 朗讀選項切換、分段合併皆經 rebuildDocument 重算旗標／特徵／分句／秒數，
 * 資產保全規則不變。輸入為持久化形狀（DocumentRecord／PersistedBlock），
 * 本模組是 Rebuild 邊界，中間層（編排／階段鏈）不直操持久化區塊型別
 * （D-S4 lint 強制，見 eslint.config.mjs）。
 * 函數本體自 core/pipeline.ts 逐字搬移（M5 刪除該檔），行為零改變。
 */
import type {
  DocCategory,
  DocumentRecord,
  SegmentMeta,
  SegmentPayload } from '@reader/shared';
import type { NoticeSink } from '../app/notices';
import { emitDegradationNotices } from '../app/notices';
import type { PersistedBlock } from '../domain/types';
import type { MixedLangMode } from '../types/settings';
import { detectBlockQualityFlags } from './confidence';
import { detectDocumentFeatures } from './features';
import { mergePuaFonts } from './glyph-map';
import { applyGlyphMapToBlocks } from './pua';
import { resolveRolePolicy } from './speech';
import { buildSentencesFromBlocks } from './sentences';
import { buildDocStyleState, structureBlocks } from './structure/hierarchy';

/**
 * 將已解析的單一 Chunk 合併進最新 DocumentRecord 快照（共用函式，確保 loadPendingSegment 與樂觀併發合併同步更新 styleState／skippedImagePages／totalEstimatedSeconds）。
 */
export function mergeSegmentIntoDocument(
  doc: DocumentRecord,
  segmentPayload: SegmentPayload,
  targetMeta: SegmentMeta,
  chunkSkippedImagePages?: readonly number[],
  chunkLargeImagePages?: readonly number[],
  chunkPuaFonts?: Record<string, string[]>,
  convertedFromSimplified?: boolean
): { doc: DocumentRecord; mergedSegment: SegmentPayload; updatedMeta: SegmentMeta } {
  const existingIds = new Set(doc.blocks.map((b) => b.id));
  const freshNewBlocks = segmentPayload.blocks.filter((b) => !existingIds.has(b.id));
  const freshBlockIds = new Set(freshNewBlocks.map((b) => b.id));
  const sentenceStart = doc.sentences.length;
  const reindexedSentences = segmentPayload.sentences
    .filter((s) => freshBlockIds.has(s.blockId))
    .map((s, i) => ({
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
  const mergedPuaFonts = mergePuaFonts(doc.puaFonts, chunkPuaFonts);
  const nextDoc: DocumentRecord = {
    ...doc,
    blocks: nextBlocks,
    sentences: nextSentences,
    segments: nextSegments,
    features: nextFeatures,
    styleState: nextStyleState,
    ...(mergedPuaFonts ? { puaFonts: mergedPuaFonts } : {}),
    ...(convertedFromSimplified ? { convertedFromSimplified: true } : {}),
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
 * 統一文件異動核心：重算品質旗標／特徵／句子與秒數、夾限 lastSentenceIndex、更新 updatedAt。
 */
export function rebuildDocument(
  doc: DocumentRecord,
  blocks: PersistedBlock[],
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
      | 'glyphSuggestions'
      | 'puaAutoPaused'
      | 'puaBannerDismissedKey'
      | 'progressAnchor'
      | 'sourceRef'
      | 'sourceSha256'
      | 'sourceByteLength'
      | 'sourceTotalUnits'
      | 'fingerprintSignature'
      | 'segments'
      | 'userBlockEditCount'
      | 'convertedFromSimplified'
      | 'puaFonts'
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
    ...(doc.totalSentencesCount !== undefined ? { totalSentencesCount: sentences.length } : {}),
    totalEstimatedSeconds,
    lastSentenceIndex: Math.max(
      0,
      Math.min(doc.lastSentenceIndex, Math.max(0, sentences.length - 1))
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
    'glyphSuggestions',
    'puaAutoPaused',
    'puaBannerDismissedKey',
    'progressAnchor',
    'previousSnapshot',
    'unmatchedOverrides',
    'segments',
    'userBlockEditCount',
    'convertedFromSimplified',
    'puaFonts',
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
    const next: PersistedBlock = { ...b };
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
      if (prev.role !== 'heading' && prev.role !== 'numbered') {
        delete next.level;
        delete next.levelSource;
        delete next.levelConfidence;
        delete next.numbering;
      }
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
  blocks: PersistedBlock[],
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
  blocks: PersistedBlock[],
  category: DocCategory,
  pageCategories?: Record<number, DocCategory>,
  onNotice?: NoticeSink
): PersistedBlock[] {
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
