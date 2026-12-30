import {
  CURRENT_PIPELINE_VERSION,
  type BlockOverride,
  type DocCategory,
  type DocumentRecord,
  type MixedLangMode,
  type SourceBlobRecord,
  type SourceFormat,
  type TextBlock,
  type UnmatchedOverride,
} from '@reader/shared';
import { detectBlockQualityFlags } from './confidence';
import { detectDocumentFeatures } from './features';
import {
  assignBlockAnchors,
  parseFetchedHtml,
  parseFetchedHtmlAsync,
  parseLocalFile,
  parsePastedText,
  parsePastedTextAsync,
  restructureBlocksForCategory,
  updateDocumentCategory,
  type DocumentClassifier,
  type DocumentPagesClassifier,
} from './pipeline';
import { buildSentencesFromBlocks, detectPrimaryLang } from './sentences';
import { computeSha256Hex } from './staged-loader';

export { assignBlockAnchors };

const MIME_BY_FORMAT: Record<SourceFormat, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  epub: 'application/epub+zip',
  txt: 'text/plain;charset=utf-8',
  md: 'text/markdown;charset=utf-8',
  url: 'text/html;charset=utf-8',
  gdoc: 'text/html;charset=utf-8',
  paste: 'text/plain;charset=utf-8',
};

function parseAnchorParts(anchor: string): { page: string; norm: string } {
  const firstSep = anchor.indexOf('|');
  if (firstSep === -1) return { page: '0', norm: anchor };
  const secondSep = anchor.indexOf('|', firstSep + 1);
  const page = anchor.slice(0, firstSep);
  const norm = secondSep === -1 ? anchor.slice(firstSep + 1) : anchor.slice(firstSep + 1, secondSep);
  return { page, norm };
}

async function blobToUint8Array(data: Blob | string): Promise<Uint8Array> {
  if (typeof data === 'string') {
    return new TextEncoder().encode(data);
  }
  if (typeof data.arrayBuffer === 'function') {
    return new Uint8Array(await data.arrayBuffer());
  }
  const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new Error('無法讀取原始檔資料'));
    reader.readAsArrayBuffer(data);
  });
  return new Uint8Array(buffer);
}

/**
 * 以區塊的穩定 anchor（缺省時即時補算）upsert 使用者手動覆寫，保留既有覆寫欄位。
 */
export function recordUserOverride(
  doc: DocumentRecord,
  blockId: string,
  patch: Partial<Pick<TextBlock, 'role' | 'level' | 'skipped' | 'text'>>
): BlockOverride[] {
  const existing = doc.overrides ?? [];
  const targetIdx = doc.blocks.findIndex((b) => b.id === blockId);
  if (targetIdx === -1) return existing;

  const targetBlock = doc.blocks[targetIdx];
  const anchor = targetBlock.anchor ?? assignBlockAnchors(doc.blocks)[targetIdx].anchor!;

  const prevIdx = existing.findIndex((o) => o.anchor === anchor);
  const merged: BlockOverride = {
    ...(prevIdx >= 0 ? existing[prevIdx] : {}),
    anchor,
    ...(patch.role !== undefined ? { role: patch.role } : {}),
    ...(patch.level !== undefined ? { level: patch.level } : {}),
    ...(patch.skipped !== undefined ? { skipped: patch.skipped } : {}),
    ...(patch.text !== undefined ? { text: patch.text } : {}),
  };
  if (
    patch.role !== undefined &&
    patch.role !== 'heading' &&
    patch.role !== 'numbered' &&
    patch.level === undefined
  ) {
    delete merged.level;
  }

  if (prevIdx >= 0) {
    return existing.map((o, i) => (i === prevIdx ? merged : o));
  }
  return [...existing, merged];
}

function applyOverrideToBlock(block: TextBlock, ov: BlockOverride): void {
  if (ov.role !== undefined) {
    block.role = ov.role;
    if (ov.role !== 'heading' && ov.role !== 'numbered') {
      delete block.level;
      delete block.levelSource;
      delete block.levelConfidence;
      delete block.numbering;
    } else if (ov.role === 'heading') {
      delete block.numbering;
    }
  }
  if (ov.level !== undefined && (block.role === 'heading' || block.role === 'numbered')) {
    block.level = ov.level;
    block.levelSource = 'user';
  }
  if (ov.skipped !== undefined) {
    block.skipped = ov.skipped;
  }
  if (ov.role !== undefined || ov.level !== undefined || ov.skipped !== undefined) {
    block.roleSource = 'user';
    delete block.flags;
  }
}

/**
 * 將使用者覆寫套回重跑解析產生的新區塊：
 * - 精準 anchor 命中：完整轉移 role（標記 roleSource: 'user'）、skipped、text
 * - 同頁＋前 12 字前綴命中：轉移 role 與 skipped；文字編輯不靜默丟棄，改列入 unmatchedOverrides
 * - 完全未命中且含文字編輯：列入 unmatchedOverrides
 */
export function applyOverridesToBlocks(
  newBlocks: TextBlock[],
  overrides: readonly BlockOverride[]
): { blocks: TextBlock[]; unmatchedOverrides: UnmatchedOverride[] } {
  const anchored = assignBlockAnchors(newBlocks);
  if (overrides.length === 0) {
    return { blocks: anchored, unmatchedOverrides: [] };
  }

  const result = anchored.map((b) => ({ ...b }));
  const anchorToIndex = new Map<string, number>();
  result.forEach((b, idx) => {
    if (b.anchor) anchorToIndex.set(b.anchor, idx);
  });

  const usedIndices = new Set<number>();
  const matchedOverrideIndices = new Set<number>();
  const unmatchedOverrides: UnmatchedOverride[] = [];

  // 階段 1：精準 anchor 命中
  overrides.forEach((ov, ovIdx) => {
    const idx = anchorToIndex.get(ov.anchor);
    if (idx === undefined || usedIndices.has(idx)) return;
    usedIndices.add(idx);
    matchedOverrideIndices.add(ovIdx);
    const block = result[idx];
    applyOverrideToBlock(block, ov);
    if (ov.text !== undefined) {
      block.text = ov.text;
    }
  });

  // 階段 2：區塊邊界合併／拆開時，依同頁＋正規化前 12 字前綴轉移 role / skipped
  overrides.forEach((ov, ovIdx) => {
    if (matchedOverrideIndices.has(ovIdx)) return;
    const { page, norm } = parseAnchorParts(ov.anchor);
    const ovPrefix12 = norm.slice(0, 12);

    let matchedIdx = -1;
    if (ovPrefix12.length >= 2) {
      for (let i = 0; i < result.length; i++) {
        if (usedIndices.has(i)) continue;
        const bParts = parseAnchorParts(result[i].anchor ?? '');
        if (bParts.page !== page) continue;
        const bPrefix12 = bParts.norm.slice(0, 12);
        const prefixHit =
          bParts.norm.startsWith(ovPrefix12) ||
          (bPrefix12.length >= 4 && norm.startsWith(bPrefix12));
        if (prefixHit) {
          matchedIdx = i;
          break;
        }
      }
    }

    if (matchedIdx >= 0) {
      usedIndices.add(matchedIdx);
      applyOverrideToBlock(result[matchedIdx], ov);
      if (ov.text !== undefined) {
        unmatchedOverrides.push({
          anchor: ov.anchor,
          preview: norm || ov.text.slice(0, 24),
          text: ov.text,
        });
      }
      return;
    }

    if (ov.text !== undefined) {
      unmatchedOverrides.push({
        anchor: ov.anchor,
        preview: norm || ov.text.slice(0, 24),
        text: ov.text,
      });
    }
  });

  return { blocks: result, unmatchedOverrides };
}

/**
 * 建立可存入 IndexedDB `sources` store 的原始檔紀錄（含 byteLength 與 SHA-256）。
 */
export async function buildSourceBlobRecord(
  documentId: string,
  format: SourceFormat,
  data: Blob | string,
  meta?: { fileName?: string; sourceRef?: string; mimeType?: string }
): Promise<SourceBlobRecord> {
  const bytes = await blobToUint8Array(data);
  const sha256 = await computeSha256Hex(bytes);
  return {
    id: `src-${documentId}`,
    documentId,
    format,
    ...(meta?.fileName ? { fileName: meta.fileName } : {}),
    ...(meta?.sourceRef ? { sourceRef: meta.sourceRef } : {}),
    mimeType: meta?.mimeType || MIME_BY_FORMAT[format],
    data,
    byteLength: bytes.byteLength,
    sha256,
    createdAt: Date.now(),
  };
}

export interface ReanalyzeOptions {
  category?: DocCategory;
  mixedLangMode: MixedLangMode;
  classify?: DocumentClassifier;
  classifyPages?: DocumentPagesClassifier;
}

async function reparseFromSource(
  doc: DocumentRecord,
  source: SourceBlobRecord,
  options: ReanalyzeOptions
): Promise<DocumentRecord> {
  const { category, mixedLangMode, classify, classifyPages } = options;

  if (source.format === 'paste') {
    const rawText =
      typeof source.data === 'string'
        ? source.data
        : new TextDecoder().decode(await blobToUint8Array(source.data));
    if (!category && classify) {
      return parsePastedTextAsync(rawText, doc.title, { mixedLangMode, classify });
    }
    return parsePastedText(rawText, doc.title, {
      category: category ?? doc.category ?? 'prose',
      mixedLangMode,
    });
  }

  if (source.format === 'url' || source.format === 'gdoc') {
    const html =
      typeof source.data === 'string'
        ? source.data
        : new TextDecoder().decode(await blobToUint8Array(source.data));
    const ref = source.sourceRef ?? doc.sourceRef ?? '';
    if (!category && classify) {
      return parseFetchedHtmlAsync(html, source.format, ref, { mixedLangMode, classify });
    }
    return parseFetchedHtml(html, source.format, ref, {
      category: category ?? doc.category ?? 'prose',
      mixedLangMode,
    });
  }

  const fileName = source.fileName || `${doc.title}.${source.format}`;
  const bytes = await blobToUint8Array(source.data);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const file = new File([copy.buffer], fileName, {
    type: source.mimeType || MIME_BY_FORMAT[source.format],
  });
  return parseLocalFile(file, undefined, {
    ...(category ? { category } : !classify && !classifyPages ? { category: doc.category ?? 'prose' } : {}),
    mixedLangMode,
    stagedLoading: false,
    ...(category ? {} : { classify, classifyPages }),
  });
}

/**
 * 重新分析文件：
 * - 有原始檔（`source`）：完整重跑管線 ①～⑤（可重切版面與規則），以 anchor 轉移使用者覆寫，回傳 `mode: 'full'`。
 * - 無原始檔：退回階段 ③～⑤ 重套規則，回傳 `mode: 'rules_only'`。
 * 兩種路徑皆保留單層 `previousSnapshot` 供一鍵還原。
 */
export async function reanalyzeDocument(
  doc: DocumentRecord,
  source: SourceBlobRecord | undefined,
  options: ReanalyzeOptions
): Promise<{ doc: DocumentRecord; mode: 'full' | 'rules_only' }> {
  const now = new Date().toISOString();
  const previousSnapshot: NonNullable<DocumentRecord['previousSnapshot']> = {
    blocks: doc.blocks,
    category: doc.category,
    ...(doc.pageCategories ? { pageCategories: doc.pageCategories } : {}),
    savedAt: now,
  };

  if (source) {
    const reparsed = await reparseFromSource(doc, source, options);
    const { blocks: mergedBlocks, unmatchedOverrides } = applyOverridesToBlocks(
      reparsed.blocks,
      doc.overrides ?? []
    );

    const finalCategory = options.category ?? reparsed.category ?? 'prose';
    const blocks = detectBlockQualityFlags(mergedBlocks, finalCategory);
    const categorySource = options.category ? 'user' : (reparsed.categorySource ?? 'default');
    const categoryConfidence = options.category ? undefined : reparsed.categoryConfidence;
    const templateId = options.category ? undefined : reparsed.analysis?.templateId;
    const features = detectDocumentFeatures(blocks, finalCategory);
    const primaryLang = detectPrimaryLang(blocks);
    const { sentences, totalEstimatedSeconds } = buildSentencesFromBlocks(
      blocks,
      primaryLang,
      options.mixedLangMode
    );

    const nextDoc: DocumentRecord = {
      ...reparsed,
      id: doc.id,
      title: doc.title || reparsed.title,
      createdAt: doc.createdAt,
      updatedAt: now,
      sourceId: doc.sourceId ?? source.id,
      category: finalCategory,
      categorySource,
      ...(categoryConfidence !== undefined ? { categoryConfidence } : {}),
      ...(options.category
        ? {}
        : reparsed.pageCategories
          ? { pageCategories: reparsed.pageCategories }
          : {}),
      ...(options.category
        ? {}
        : reparsed.pageCategoryConfidences
          ? { pageCategoryConfidences: reparsed.pageCategoryConfidences }
          : {}),
      features,
      analysis: {
        pipelineVersion: CURRENT_PIPELINE_VERSION,
        categorySource,
        ...(categoryConfidence !== undefined ? { categoryConfidence } : {}),
        ...(templateId ? { templateId } : {}),
      },
      ...(doc.overrides?.length ? { overrides: doc.overrides } : {}),
      ...(unmatchedOverrides.length > 0 ? { unmatchedOverrides } : {}),
      ...(doc.aiAutoRan !== undefined ? { aiAutoRan: doc.aiAutoRan } : {}),
      previousSnapshot,
      primaryLang,
      blocks,
      sentences,
      totalEstimatedSeconds,
      lastSentenceIndex: Math.min(doc.lastSentenceIndex, Math.max(0, sentences.length - 1)),
    };
    if (options.category) {
      delete nextDoc.categoryConfidence;
      delete nextDoc.pageCategories;
      delete nextDoc.pageCategoryConfidences;
    }

    return { doc: nextDoc, mode: 'full' };
  }

  // 無原始檔：退回階段 ③～⑤ 重套規則
  let updated: DocumentRecord;
  if (options.category) {
    const categoryChanged = options.category !== (doc.category ?? 'prose');
    const cleanedBlocks = categoryChanged
      ? doc.blocks.map((b) => {
          if (!b.aiChecked) return b;
          const next = { ...b };
          delete next.aiChecked;
          return next;
        })
      : doc.blocks;
    const baseUpdated = updateDocumentCategory(
      { ...doc, blocks: cleanedBlocks },
      options.category,
      options.mixedLangMode
    );
    const { blocks: merged } = applyOverridesToBlocks(baseUpdated.blocks, doc.overrides ?? []);
    const blocks = detectBlockQualityFlags(merged, options.category);
    const features = detectDocumentFeatures(blocks, options.category);
    const { sentences, totalEstimatedSeconds } = buildSentencesFromBlocks(
      blocks,
      baseUpdated.primaryLang,
      options.mixedLangMode
    );
    updated = {
      ...baseUpdated,
      blocks,
      features,
      sentences,
      totalEstimatedSeconds,
      lastSentenceIndex: Math.min(doc.lastSentenceIndex, Math.max(0, sentences.length - 1)),
      updatedAt: now,
    };
    if (categoryChanged) {
      delete updated.aiPreviewCache;
      delete updated.aiAutoPaused;
    }
  } else {
    const category = doc.category ?? 'prose';
    const ruled = assignBlockAnchors(
      restructureBlocksForCategory(doc.blocks, category, doc.pageCategories)
    );
    const { blocks: merged } = applyOverridesToBlocks(ruled, doc.overrides ?? []);
    const blocks = detectBlockQualityFlags(merged, category);
    const features = detectDocumentFeatures(blocks, category);
    const { sentences, totalEstimatedSeconds } = buildSentencesFromBlocks(
      blocks,
      doc.primaryLang,
      options.mixedLangMode
    );
    updated = {
      ...doc,
      blocks,
      features,
      sentences,
      totalEstimatedSeconds,
      lastSentenceIndex: Math.min(doc.lastSentenceIndex, Math.max(0, sentences.length - 1)),
      updatedAt: now,
    };
  }

  const categorySource = updated.categorySource ?? doc.analysis?.categorySource ?? 'default';
  const ensuredBlocks = updated.blocks.every((b) => b.anchor)
    ? updated.blocks
    : assignBlockAnchors(updated.blocks);
  const nextDoc: DocumentRecord = {
    ...updated,
    blocks: ensuredBlocks,
    analysis: {
      pipelineVersion: CURRENT_PIPELINE_VERSION,
      categorySource,
      ...(updated.categoryConfidence !== undefined
        ? { categoryConfidence: updated.categoryConfidence }
        : {}),
    },
    previousSnapshot,
    updatedAt: now,
  };
  delete nextDoc.unmatchedOverrides;

  return { doc: nextDoc, mode: 'rules_only' };
}

/**
 * 還原至最近一次重新分析前保留的 `previousSnapshot`（並重建句子與特徵）。
 */
export function restorePreviousSnapshot(
  doc: DocumentRecord,
  mixedLangMode: MixedLangMode
): DocumentRecord {
  const snap = doc.previousSnapshot;
  if (!snap) return doc;

  const category = snap.category ?? doc.category ?? 'prose';
  const blocks = snap.blocks.every((b) => b.anchor)
    ? snap.blocks
    : assignBlockAnchors(snap.blocks);
  const features = detectDocumentFeatures(blocks, category);
  const primaryLang = detectPrimaryLang(blocks);
  const { sentences, totalEstimatedSeconds } = buildSentencesFromBlocks(
    blocks,
    primaryLang,
    mixedLangMode
  );

  const restored: DocumentRecord = {
    ...doc,
    category,
    blocks,
    features,
    primaryLang,
    sentences,
    totalEstimatedSeconds,
    lastSentenceIndex: Math.min(doc.lastSentenceIndex, Math.max(0, sentences.length - 1)),
    updatedAt: new Date().toISOString(),
  };

  if (snap.pageCategories) restored.pageCategories = snap.pageCategories;
  else delete restored.pageCategories;
  delete restored.previousSnapshot;
  delete restored.unmatchedOverrides;

  return restored;
}
