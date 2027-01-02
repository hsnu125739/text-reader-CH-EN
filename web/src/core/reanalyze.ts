import {
  CURRENT_PIPELINE_VERSION,
  type BlockOverride,
  type DocCategory,
  type DocumentRecord,
  type SourceFormat,
  type UnmatchedOverride,
} from '@reader/shared';
import type { PersistedBlock } from '../domain/types';
import {
  type MixedLangMode,
} from '../types/settings';
import {
  type SourceBlobRecord,
} from '../types/storage';
import {
  parseFetchedHtml,
  parseFetchedHtmlAsync,
  parseLocalFile,
  parsePastedTextAsync,
  type DocumentClassifier,
  type DocumentPagesClassifier,
} from '../app/orchestrator';
import {
  rebuildDocument,
  restructureBlocksForCategory,
} from './rebuild';
import {
  assignBlockAnchors,
} from './anchors';
import { buildDocStyleState } from './structure/hierarchy';
import { detectPrimaryLang } from './sentences';
import { computeSha256Hex } from './staged-loader';
import { PipelineError } from '../domain/errors';
import { carryAiDecisionsExact } from './ai-decisions';
import { deriveProgressAnchor, resolveProgressAnchor } from '../domain/progress-anchor';
import { applyGlyphMapToBlocks } from './pua';
import type { NoticeSink } from '../app/notices';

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
    reader.onerror = () => reject(reader.error ?? new PipelineError('READ_FAILED', 'acquire', '無法讀取原始檔資料', { retryable: true }));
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
  patch: Partial<Pick<PersistedBlock, 'role' | 'level' | 'skipped' | 'text'>>
): BlockOverride[] {
  const existing = doc.overrides ?? [];
  const targetIdx = doc.blocks.findIndex((b) => b.id === blockId);
  if (targetIdx === -1) return existing;
  // S8/Q-10：user-edit 區塊（新增/拆分）不做 overrides 持久化——重新分析時
  // 整體消失（分析前二次確認），不留 unmatched 尾巴。
  if (doc.blocks[targetIdx].origin === 'user-edit') return existing;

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

function overrideFromUserBlock(block: PersistedBlock): BlockOverride | null {
  // S8/Q-10：user-edit 區塊不進 overrides 聯集（重新分析消失、不進 unmatched）
  if (block.origin === 'user-edit') return null;
  if (block.roleSource !== 'user' && block.levelSource !== 'user') return null;
  if (!block.anchor) return null;
  return {
    anchor: block.anchor,
    ...(block.roleSource === 'user' ? { role: block.role, skipped: block.skipped } : {}),
    ...(block.levelSource === 'user' && block.level !== undefined
      ? { level: block.level }
      : {}),
  };
}

/**
 * 目前文件的 user 修正清單：doc.overrides（持久化覆寫，含文字編輯）與
 * 區塊上 roleSource/levelSource='user'（尚未進 overrides 者）依 anchor 聯集，
 * overrides 欄位優先（文字編輯只存在於 overrides）。
 * S6：重新分析與還原共用此聯集，區塊上的 user 修正不因未進 overrides 而遺失。
 */
export function collectUserCorrections(doc: DocumentRecord): BlockOverride[] {
  const byAnchor = new Map<string, BlockOverride>();
  for (const block of doc.blocks) {
    const ov = overrideFromUserBlock(block);
    if (ov) byAnchor.set(ov.anchor, ov);
  }
  for (const ov of doc.overrides ?? []) {
    byAnchor.set(ov.anchor, { ...byAnchor.get(ov.anchor), ...ov });
  }
  return [...byAnchor.values()];
}

/** unmatched 佇列項目的人讀說明（UI 提示共用；文字編輯原文優先） */
export function describeUnmatchedOverride(item: UnmatchedOverride): string {
  const parts: string[] = [];
  if (item.text !== undefined) parts.push(item.text);
  if (item.role !== undefined) parts.push(`角色改為 ${item.role}`);
  if (item.level !== undefined) parts.push(`層級改為 ${item.level}`);
  if (item.skipped !== undefined) parts.push(item.skipped ? '設為跳過朗讀' : '設為朗讀');
  return parts.join('；') || '手動修正';
}

function applyOverrideToBlock(block: PersistedBlock, ov: BlockOverride): void {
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
 * 將使用者覆寫套回重跑解析產生的新區塊（user 修正維持 anchor 模糊比對，Q-12）：
 * - 精準 anchor 命中：完整轉移 role（標記 roleSource: 'user'）、level、skipped、text
 * - 同頁＋前 12 字前綴命中：轉移 role / level / skipped；文字編輯不套（邊界已變），
 *   未轉移的欄位進 unmatchedOverrides
 * - 完全未命中：全欄位（role/level/skipped/text）進 unmatchedOverrides，不靜默丟失（S6/Q-17）
 * level 僅能套在 heading/numbered 上；套不進去的 level 同樣進 unmatched。
 */
export function applyOverridesToBlocks(
  newBlocks: PersistedBlock[],
  overrides: readonly BlockOverride[]
): { blocks: PersistedBlock[]; unmatchedOverrides: UnmatchedOverride[] } {
  // 保留已存在之穩定 anchor（例如還原規則保留手動修正時，避免以改字後文字覆寫原 anchor 造成失配）
  const anchored = newBlocks.every((b) => Boolean(b.anchor))
    ? newBlocks
    : assignBlockAnchors(newBlocks);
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

  const pushUnmatched = (ov: BlockOverride, fields: Partial<UnmatchedOverride>): void => {
    const { norm } = parseAnchorParts(ov.anchor);
    unmatchedOverrides.push({
      anchor: ov.anchor,
      preview: norm || (fields.text ?? describeUnmatchedOverride({ anchor: ov.anchor, preview: '', ...fields })).slice(0, 24),
      ...fields,
    });
  };
  const levelDropped = (ov: BlockOverride, block: PersistedBlock): boolean =>
    ov.level !== undefined && block.level !== ov.level;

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
      // 使用者文字覆寫後，PUA 替換前原文與簡體原文皆不再對應，一併清除避免後續套用蓋回舊字
      delete block.rawText;
      delete block.sourceText;
    }
    if (levelDropped(ov, block)) pushUnmatched(ov, { level: ov.level });
  });

  // 階段 2：區塊邊界合併／拆開時，依同頁＋正規化前 12 字前綴轉移 role / level / skipped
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
      const leftover: Partial<UnmatchedOverride> = {};
      if (ov.text !== undefined) leftover.text = ov.text;
      if (levelDropped(ov, result[matchedIdx])) leftover.level = ov.level;
      if (Object.keys(leftover).length > 0) pushUnmatched(ov, leftover);
      return;
    }

    // 完全未命中：全欄位進 unmatched，不靜默丟失（S6/Q-17）
    pushUnmatched(ov, {
      ...(ov.role !== undefined ? { role: ov.role } : {}),
      ...(ov.level !== undefined ? { level: ov.level } : {}),
      ...(ov.skipped !== undefined ? { skipped: ov.skipped } : {}),
      ...(ov.text !== undefined ? { text: ov.text } : {}),
    });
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
  readingOptions?: Record<string, boolean | string>;
  classify?: DocumentClassifier;
  classifyPages?: DocumentPagesClassifier;
  onNotice?: NoticeSink;
}

async function reparseFromSource(
  doc: DocumentRecord,
  source: SourceBlobRecord,
  options: ReanalyzeOptions
): Promise<DocumentRecord> {
  const { category, mixedLangMode, classify, classifyPages, onNotice } = options;

  if (source.format === 'paste') {
    const rawText =
      typeof source.data === 'string'
        ? source.data
        : new TextDecoder().decode(await blobToUint8Array(source.data));
    // F2：貼上重解析一律走 async 入口，簡體原文可懶載入字典轉繁
    // （同步入口字典未載入時只能降級保留簡體）
    return parsePastedTextAsync(rawText, doc.title, {
      category: category ?? (classify ? undefined : (doc.category ?? 'prose')),
      mixedLangMode,
      classify: category ? undefined : classify,
      onNotice,
    });
  }

  if (source.format === 'url' || source.format === 'gdoc') {
    const html =
      typeof source.data === 'string'
        ? source.data
        : new TextDecoder().decode(await blobToUint8Array(source.data));
    const ref = source.sourceRef ?? doc.sourceRef ?? '';
    if (!category && classify) {
      return parseFetchedHtmlAsync(html, source.format, ref, { mixedLangMode, classify, onNotice });
    }
    return await parseFetchedHtml(html, source.format, ref, {
      category: category ?? doc.category ?? 'prose',
      mixedLangMode,
      onNotice,
    });
  }

  const fileName = source.fileName || `${doc.title}.${source.format}`;
  const bytes = await blobToUint8Array(source.data);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const file = new File([copy.buffer], fileName, {
    type: source.mimeType || MIME_BY_FORMAT[source.format],
  });
  const preserveExistingCategory = !category && !classify && !classifyPages;
  return parseLocalFile(file, undefined, {
    ...(category
      ? { category }
      : preserveExistingCategory
        ? {
            category: doc.category ?? 'prose',
            ...(doc.pageCategories ? { pageCategories: doc.pageCategories } : {}),
          }
        : {}),
    mixedLangMode,
    stagedLoading: false,
    ...(category ? {} : { classify, classifyPages }),
    onNotice,
  });
}

/** S6 資產保全報告：重新分析前後資產差異的可核對數字（DoD 證據與 UI 提示來源） */
export interface ReanalyzeAssetReport {
  /** 完全一致攜帶的 AI 決策數（C-169） */
  aiCarriedCount: number;
  /** 其中以合併整組一致攜帶者 */
  aiMergedGroupCount: number;
  /** 不一致／歧義未攜帶、留待背景補跑的 AI 決策數 */
  aiDroppedCount: number;
  /** 未能自動套回、進 unmatched 佇列的 user 修正數 */
  unmatchedCount: number;
}

function pageCategoriesEqual(
  a: Record<number, DocCategory> | undefined,
  b: Record<number, DocCategory> | undefined,
): boolean {
  const aKeys = Object.keys(a ?? {});
  const bKeys = Object.keys(b ?? {});
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((k) => a?.[Number(k)] === b?.[Number(k)]);
}

/**
 * 重新分析文件（S6 資產保全，Q-17）：
 * - 有原始檔（`source`）：完整重跑管線 ①～⑤（可重切版面與規則），回傳 `mode: 'full'`。
 *   資產全保留：glyphMap（重新套用）/glyphSuggestions/puaAutoPaused/puaBannerDismissedKey、
 *   ai 狀態（aiCleaned 依攜帶結果、aiAutoRan/aiAutoPaused/aiPreviewCache）、
 *   sourceSha256/sourceByteLength/sourceTotalUnits/sourceRef/fingerprintSignature、
 *   進度語意錨點、overrides 聯集；AI 決策依 C-169 完全一致攜帶，不一致留待背景補跑；
 *   categorySource='user'/'specified' 不被重解析覆蓋（以原類別重解析、不重跑分類）；
 *   overrides 未命中全進 unmatchedOverrides。
 * - 無原始檔：退回階段 ③～⑤ 重套規則，回傳 `mode: 'rules_only'`（資產同樣保留，
 *   類別變更時 aiPreviewCache 依 category 分鍵保留、aiAutoPaused 為使用者偏好保留）。
 * 兩種路徑皆先完整計算、保留單層 `previousSnapshot`，由呼叫端單一交易寫入
 * （saveDocument 摘要＋完整文件同交易）；計算失敗拋錯、原文件不動。
 */
export async function reanalyzeDocument(
  doc: DocumentRecord,
  source: SourceBlobRecord | undefined,
  options: ReanalyzeOptions
): Promise<{ doc: DocumentRecord; mode: 'full' | 'rules_only'; assets: ReanalyzeAssetReport }> {
  const now = new Date().toISOString();
  const previousSnapshot: NonNullable<DocumentRecord['previousSnapshot']> = {
    blocks: doc.blocks,
    // S8：區塊編輯計數隨快照保留，還原快照後二次確認計數不遺失
    ...(doc.userBlockEditCount !== undefined
      ? { userBlockEditCount: doc.userBlockEditCount }
      : {}),
    // F2：簡轉繁狀態隨快照保留，還原時區塊文字系統一致
    ...(doc.convertedFromSimplified ? { convertedFromSimplified: true } : {}),
    category: doc.category,
    ...(doc.categorySource ? { categorySource: doc.categorySource } : {}),
    ...(doc.categoryConfidence !== undefined
      ? { categoryConfidence: doc.categoryConfidence }
      : {}),
    ...(doc.pageCategories ? { pageCategories: doc.pageCategories } : {}),
    ...(doc.pageCategoryConfidences
      ? { pageCategoryConfidences: doc.pageCategoryConfidences }
      : {}),
    savedAt: now,
  };
  const corrections = collectUserCorrections(doc);
  const progressAnchor = doc.progressAnchor ?? deriveProgressAnchor(doc, doc.lastSentenceIndex);

  if (source) {
    // categorySource user/specified 受保護：以原類別重解析，不讓重分類覆蓋（§6.3）
    const protectedCategory =
      !options.category &&
      (doc.categorySource === 'user' || doc.categorySource === 'specified')
        ? (doc.category ?? 'prose')
        : undefined;
    const reparsed = await reparseFromSource(
      doc,
      source,
      protectedCategory ? { ...options, category: protectedCategory } : options,
    );

    const preserveExistingClassification =
      !options.category && !protectedCategory && !options.classify && !options.classifyPages;
    const finalCategory = options.category ?? protectedCategory ?? reparsed.category ?? 'prose';
    const categorySource = options.category
      ? 'user'
      : protectedCategory
        ? doc.categorySource!
        : preserveExistingClassification
          ? (doc.categorySource ?? doc.analysis?.categorySource ?? reparsed.categorySource ?? 'default')
          : (reparsed.categorySource ?? 'default');
    const categoryConfidence =
      options.category || protectedCategory
        ? undefined
        : preserveExistingClassification
          ? doc.categoryConfidence
          : reparsed.categoryConfidence;
    const templateId =
      options.category || protectedCategory
        ? undefined
        : preserveExistingClassification
          ? doc.analysis?.templateId
          : reparsed.analysis?.templateId;
    const pageCategories =
      options.category || protectedCategory
        ? undefined
        : preserveExistingClassification
          ? doc.pageCategories
          : reparsed.pageCategories;
    const pageCategoryConfidences =
      options.category || protectedCategory
        ? undefined
        : preserveExistingClassification
          ? doc.pageCategoryConfidences
          : reparsed.pageCategoryConfidences;

    // glyph 資產重新套用（anchor 以 rawText 為基準，套用後不漂移）
    const glyphBlocks =
      doc.glyphMap && Object.keys(doc.glyphMap).length > 0
        ? applyGlyphMapToBlocks(reparsed.blocks, doc.glyphMap)
        : reparsed.blocks;

    // AI 決策完全一致攜帶（C-169）；類別（含逐頁）改變時決策語境已變，不攜帶、留待補跑
    const categoryUnchanged =
      finalCategory === (doc.category ?? 'prose') &&
      pageCategoriesEqual(pageCategories, doc.pageCategories);
    const carry = categoryUnchanged
      ? carryAiDecisionsExact(doc.blocks, glyphBlocks)
      : { blocks: glyphBlocks, carriedCount: 0, mergedGroupCount: 0, droppedCount: 0 };

    const { blocks: mergedBlocks, unmatchedOverrides } = applyOverridesToBlocks(
      carry.blocks,
      corrections,
    );

    const fingerprintSignature = reparsed.fingerprintSignature ?? doc.fingerprintSignature;
    const sourceRef = doc.sourceRef ?? reparsed.sourceRef;
    const sourceSha256 = source.sha256 ?? doc.sourceSha256;
    const sourceByteLength = source.byteLength ?? doc.sourceByteLength;
    const sourceTotalUnits = doc.sourceTotalUnits ?? reparsed.sourceTotalUnits;

    const nextDoc = rebuildDocument(
      { ...reparsed, lastSentenceIndex: doc.lastSentenceIndex },
      mergedBlocks,
      options.mixedLangMode,
      {
        // F2：舊簡體文件首次重解析轉繁時採用新書名（首頁最大字體行／
        // 繁體標題），修正舊版以章名代替書名；其餘保留原書名資產
        title:
          reparsed.convertedFromSimplified && !doc.convertedFromSimplified && reparsed.title
            ? reparsed.title
            : doc.title || reparsed.title,
        convertedFromSimplified: reparsed.convertedFromSimplified,
        createdAt: doc.createdAt,
        sourceId: doc.sourceId ?? source.id,
        primaryLang: detectPrimaryLang(mergedBlocks),
        category: finalCategory,
        categorySource,
        categoryConfidence,
        pageCategories,
        pageCategoryConfidences,
        analysis: {
          pipelineVersion: CURRENT_PIPELINE_VERSION,
          categorySource,
          ...(categoryConfidence !== undefined ? { categoryConfidence } : {}),
          ...(templateId ? { templateId } : {}),
        },
        ...(corrections.length ? { overrides: corrections } : {}),
        unmatchedOverrides: unmatchedOverrides.length > 0 ? unmatchedOverrides : undefined,
        // ── S6 資產保留清單（§6.3）──
        ...(doc.glyphMap ? { glyphMap: doc.glyphMap } : {}),
        ...(doc.glyphSuggestions ? { glyphSuggestions: doc.glyphSuggestions } : {}),
        ...(doc.puaAutoPaused !== undefined ? { puaAutoPaused: doc.puaAutoPaused } : {}),
        ...(doc.puaBannerDismissedKey
          ? { puaBannerDismissedKey: doc.puaBannerDismissedKey }
          : {}),
        aiCleaned: carry.carriedCount > 0,
        ...(doc.aiAutoRan !== undefined ? { aiAutoRan: doc.aiAutoRan } : {}),
        ...(doc.aiAutoPaused !== undefined ? { aiAutoPaused: doc.aiAutoPaused } : {}),
        ...(doc.aiPreviewCache ? { aiPreviewCache: doc.aiPreviewCache } : {}),
        ...(sourceRef ? { sourceRef } : {}),
        ...(sourceSha256 ? { sourceSha256 } : {}),
        ...(sourceByteLength !== undefined ? { sourceByteLength } : {}),
        ...(sourceTotalUnits !== undefined ? { sourceTotalUnits } : {}),
        ...(fingerprintSignature ? { fingerprintSignature } : {}),
        ...(progressAnchor ? { progressAnchor } : {}),
        // full 重解析已解析全文，分段 pending 狀態消滅
        segments: undefined,
        // S8/Q-10：區塊編輯已隨重新分析消失（分析前已二次確認），計數清除
        userBlockEditCount: undefined,
        styleState: buildDocStyleState(mergedBlocks),
        previousSnapshot,
      },
      options.readingOptions
    );
    nextDoc.id = doc.id;
    // O3：保留既有 rev，避免 full 重解析寫入 IDB 時因 rev=0 必然觸發假性 CAS merge
    if (doc.rev !== undefined) nextDoc.rev = doc.rev;
    nextDoc.updatedAt = now;
    // 進度以語意錨點在新句子中重新定位，index 僅快取（C-165）
    nextDoc.lastSentenceIndex = resolveProgressAnchor(
      nextDoc,
      progressAnchor,
      doc.lastSentenceIndex,
    );

    return {
      doc: nextDoc,
      mode: 'full',
      assets: {
        aiCarriedCount: carry.carriedCount,
        aiMergedGroupCount: carry.mergedGroupCount,
        aiDroppedCount: carry.droppedCount,
        unmatchedCount: unmatchedOverrides.length,
      },
    };
  }

  // 無原始檔：退回階段 ③～⑤ 重套規則（單次 rebuildDocument）
  const finalCategory = options.category ?? doc.category ?? 'prose';
  const categoryChanged = Boolean(
    options.category &&
      (options.category !== (doc.category ?? 'prose') ||
        Boolean(doc.pageCategories && Object.keys(doc.pageCategories).length > 0)),
  );
  const baseBlocks = categoryChanged
    ? doc.blocks.map((b) => {
        if (b.origin === 'user-edit') return b;
        const next = { ...b };
        delete next.aiChecked;
        delete next.mergeChecked;
        if (next.roleSource === 'ai') {
          next.role = next.ruleRole;
          next.roleSource = 'rule';
          delete next.roleConfidence;
        }
        if (next.levelSource === 'ai') {
          if (next.ruleLevel !== undefined) {
            next.level = next.ruleLevel;
            next.levelSource = 'rule';
          } else {
            delete next.level;
            delete next.levelSource;
          }
          delete next.levelConfidence;
        }
        if (next.flags) {
          const kept = next.flags.filter(
            (f) => f !== 'none_answer' && f !== 'ai_rule_disagree' && f !== 'low_confidence',
          );
          if (kept.length > 0) next.flags = kept;
          else delete next.flags;
        }
        return next;
      })
    : doc.blocks;
  const rawRuled = options.category
    ? restructureBlocksForCategory(baseBlocks, options.category, undefined, options.onNotice)
    : restructureBlocksForCategory(baseBlocks, finalCategory, doc.pageCategories, options.onNotice);
  // S8：user-edit 區塊為使用者內容，重套規則不重新分類（角色/層級/跳過/文字原樣保留）
  const userEditById = new Map(
    baseBlocks.filter((b) => b.origin === 'user-edit').map((b) => [b.id, b]),
  );
  const protectedRuled =
    userEditById.size === 0
      ? rawRuled
      : rawRuled.map((b) => userEditById.get(b.id) ?? b);
  const ruled = protectedRuled.every((b) => b.anchor)
    ? protectedRuled
    : assignBlockAnchors(protectedRuled);
  const { blocks: mergedBlocks, unmatchedOverrides } = applyOverridesToBlocks(ruled, corrections);
  const categorySource = options.category
    ? 'user'
    : (doc.categorySource ?? doc.analysis?.categorySource ?? 'default');
  const categoryConfidence = options.category ? undefined : doc.categoryConfidence;
  const nextDoc = rebuildDocument(
    doc,
    mergedBlocks,
    options.mixedLangMode,
    {
      category: finalCategory,
      categorySource,
      categoryConfidence,
      pageCategories: options.category ? undefined : doc.pageCategories,
      pageCategoryConfidences: options.category ? undefined : doc.pageCategoryConfidences,
      // S6：aiPreviewCache 依 category 分鍵、aiAutoPaused 為使用者偏好，類別變更皆保留；
      // aiCleaned 則隨 aiChecked 清除而歸零，待背景補跑後重新標記。
      ...(categoryChanged ? { aiCleaned: false } : {}),
      ...(corrections.length ? { overrides: corrections } : {}),
      unmatchedOverrides: unmatchedOverrides.length > 0 ? unmatchedOverrides : undefined,
      ...(progressAnchor ? { progressAnchor } : {}),
      // S8/Q-10：rules_only 無原始檔可還原原文，區塊編輯保留（計數不清除）；
      // 僅 full 重解析使編輯消失，分析前二次確認（見 app/edit-document planReanalyze）。
      analysis: {
        pipelineVersion: CURRENT_PIPELINE_VERSION,
        categorySource,
        ...(categoryConfidence !== undefined ? { categoryConfidence } : {}),
      },
      styleState: buildDocStyleState(mergedBlocks),
      previousSnapshot,
    },
    options.readingOptions
  );
  nextDoc.updatedAt = now;
  nextDoc.lastSentenceIndex = resolveProgressAnchor(
    nextDoc,
    progressAnchor,
    doc.lastSentenceIndex,
  );

  return {
    doc: nextDoc,
    mode: 'rules_only',
    assets: {
      aiCarriedCount: 0,
      aiMergedGroupCount: 0,
      aiDroppedCount: 0,
      unmatchedCount: unmatchedOverrides.length,
    },
  };
}

/**
 * 還原至最近一次重新分析前保留的 `previousSnapshot`（並重建句子與特徵）。
 * S6：類別來源／信心度／逐頁分類一併還原；進度錨點在還原後句子中重新定位。
 */
export function restorePreviousSnapshot(
  doc: DocumentRecord,
  mixedLangMode: MixedLangMode,
  readingOptions?: Record<string, boolean | string>
): DocumentRecord {
  const snap = doc.previousSnapshot;
  if (!snap) return doc;

  const category = snap.category ?? doc.category ?? 'prose';
  const categorySource = snap.categorySource ?? doc.categorySource;
  const blocks = snap.blocks.every((b) => b.anchor)
    ? snap.blocks
    : assignBlockAnchors(snap.blocks);
  const restored = rebuildDocument(
    doc,
    blocks,
    mixedLangMode,
    {
      category,
      ...(categorySource ? { categorySource } : {}),
      categoryConfidence: snap.categoryConfidence,
      primaryLang: detectPrimaryLang(blocks),
      pageCategories: snap.pageCategories,
      pageCategoryConfidences: snap.pageCategoryConfidences,
      styleState: buildDocStyleState(blocks),
      previousSnapshot: undefined,
      unmatchedOverrides: undefined,
      // S8：區塊編輯計數隨快照還原（快照無計數＝當時無編輯，清除現值）
      userBlockEditCount: snap.userBlockEditCount,
      // F2：簡轉繁狀態隨快照還原（快照無旗標＝當時未轉換，清除現值）
      convertedFromSimplified: snap.convertedFromSimplified,
    },
    readingOptions
  );
  restored.lastSentenceIndex = resolveProgressAnchor(
    restored,
    doc.progressAnchor,
    doc.lastSentenceIndex,
  );
  return restored;
}
