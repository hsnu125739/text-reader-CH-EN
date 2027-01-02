import type { DocumentRecord, SegmentMeta, TextBlock } from '@reader/shared';
import { mergePuaFonts } from '../../core/glyph-map';
import { applyGlyphMapToBlocks } from '../../core/pua';
import { updateDocumentBlocks } from '../../core/rebuild';
import type { MixedLangMode } from '../../types/settings';

/**
 * O3 欄位級 merge（CAS 衝突時於 IDB 同交易內執行，見 repository
 * updateDocument）：incoming 是以舊 rev 為基底算出的新文件，
 * stored 是交易內重讀的現行文件。無 base 快照可做三方 merge，
 * 改以「欄位所有權」規則合併，保證能力 superset：
 *
 * - 進度（lastSentenceIndex／progressAnchor）：永遠 stored 勝
 *   （權威在摘要層，repository 另以摘要錨點覆寫，見 updateDocument）。
 * - 使用者資產：overrides／unmatchedOverrides／userBlockEditCount／
 *   glyphMap（使用者確認）／puaAutoPaused／aiAutoPaused／
 *   puaBannerDismissedKey 與 origin='user-edit'、roleSource／
 *   levelSource='user' 的區塊欄位——stored 勝，AI／背景寫入不覆蓋；
 *   incoming 為使用者寫入（origin='user'）時取 incoming（其編輯意圖
 *   最新），但仍保留 stored 的 AI 決策（下條）。
 * - AI 決策：roleSource／levelSource='ai' 的 role／level／信心、
 *   aiChecked／mergeChecked、aiCleaned／aiAutoRan、aiPreviewCache
 *   （聯集，incoming 勝同鍵）、glyphSuggestions（聯集，stored 勝
 *   同鍵——不覆蓋已確認/既有建議）、pageCategories（分類來源為
 *   ai/fingerprint 時 incoming 勝）——incoming 為 AI 寫入時套上
 *   stored；incoming 為使用者寫入時保留 stored 的 AI 決策，
 *   除非該區塊被使用者改判（source='user'）或文字已變。
 * - 結構差異：incoming 缺少的 stored 區塊——使用者編輯區塊保留；
 *   origin='ai' 時視為跨頁合併移除（stored 非使用者區塊才移除）；
 *   origin='user' 時視為使用者刪除/拆分，移除；origin='system'
 *   （續載/重建）保留 stored 全部、只併入 incoming 新增區塊
 *   （segment 追加）與 segments/sourceId 等系統欄位。
 * - 其餘文件欄位（title/category/analysis/previousSnapshot/
 *   segments/sourceId/styleState/fingerprint 等）：依 origin——
 *   user/import 取 incoming（意圖性整體異動：改類別/還原/重新分析/
 *   匯入覆蓋），ai/system 取 stored（背景不覆蓋使用者整體異動），
 *   例外：system 的 segments/sourceId/skippedImagePages/
 *   largeImagePages 取 incoming（續載進度），ai 的 aiCleaned/
 *   aiAutoRan 取 OR。
 *
 * 合併後以 updateDocumentBlocks 重建 sentences（設定由呼叫端經
 * options 注入；未注入用預設，開書時 reading-options 重建會再校正）。
 */

export type DocWriteOrigin = 'user' | 'ai' | 'system' | 'import';

export type AiWriteOp = 'role' | 'merge' | 'hierarchy' | 'pua';

export interface DocMergeOptions {
  readingOptions?: Record<string, boolean | string>;
  mixedLangMode?: MixedLangMode;
  /** AI 背景寫入子意圖：僅 merge 允許依 absorbedBlockIds 刪塊與改合併塊文字 */
  aiOp?: AiWriteOp;
  /** enrich-merge 吸收掉的區塊 ID 清單（其餘 stored 區塊絕不誤刪） */
  absorbedBlockIds?: readonly string[];
  /** 使用者本次明確刪除的區塊 ID（避免衝突合併復活已刪的 user-edit 區塊） */
  deletedBlockIds?: readonly string[];
  /** 使用者本次實際修改的區塊 ID（未異動區塊保留 stored 的他分頁編輯） */
  dirtyBlockIds?: readonly string[];
  /** 僅明確重傳原始檔時設 true，允許更新 sourceId（防 clearAllSources 復活） */
  allowSourceIdChange?: boolean;
}

export function revOf(doc: { rev?: number } | undefined | null): number {
  const rev = doc?.rev;
  return typeof rev === 'number' && Number.isFinite(rev) && rev > 0
    ? Math.floor(rev)
    : 0;
}

function collectTextOverrideAnchors(doc: DocumentRecord): ReadonlySet<string> {
  const set = new Set<string>();
  for (const ov of doc.overrides ?? []) {
    if (ov.text !== undefined) set.add(ov.anchor);
  }
  return set;
}

function isUserBlock(
  block: TextBlock,
  textOverrideAnchors?: ReadonlySet<string>,
): boolean {
  return (
    block.origin === 'user-edit' ||
    block.roleSource === 'user' ||
    block.levelSource === 'user' ||
    Boolean(block.anchor && textOverrideAnchors?.has(block.anchor))
  );
}

/** 把 AI 決策欄位自 source 套到 target（使用者欄位不覆蓋） */
function applyAiBlockFields(target: TextBlock, source: TextBlock): TextBlock {
  const next: TextBlock = { ...target };
  if (source.roleSource === 'ai' && target.roleSource !== 'user') {
    next.role = source.role;
    next.skipped = source.skipped;
    next.roleSource = 'ai';
    if (source.roleConfidence !== undefined) next.roleConfidence = source.roleConfidence;
    else delete next.roleConfidence;
  }
  if (source.levelSource === 'ai' && target.levelSource !== 'user') {
    if (source.level !== undefined) next.level = source.level;
    else delete next.level;
    next.levelSource = 'ai';
    if (source.levelConfidence !== undefined) next.levelConfidence = source.levelConfidence;
    else delete next.levelConfidence;
    if (source.numbering !== undefined) next.numbering = source.numbering;
  }
  if (source.aiChecked) next.aiChecked = true;
  if (source.mergeChecked) next.mergeChecked = true;
  return next;
}

/** 合併他分頁未觸及的使用者角色／層級修改（當 incoming 仍為 rule 時保留 stored 的 user 判定） */
function preserveStoredUserAnnotations(
  target: TextBlock,
  stored: TextBlock,
): TextBlock {
  let next = applyAiBlockFields(target, stored);
  if (stored.roleSource === 'user' && target.roleSource !== 'user') {
    next = {
      ...next,
      role: stored.role,
      skipped: stored.skipped,
      roleSource: 'user',
    };
    delete next.roleConfidence;
  }
  if (stored.levelSource === 'user' && target.levelSource !== 'user') {
    next = { ...next, levelSource: 'user' };
    if (stored.level !== undefined) next.level = stored.level;
    else delete next.level;
    delete next.levelConfidence;
  }
  return next;
}

function mergeSegments(
  stored: SegmentMeta[] | undefined,
  incoming: SegmentMeta[] | undefined,
): SegmentMeta[] | undefined {
  if (!stored) return incoming;
  if (!incoming) return stored;
  const byIndex = new Map<number, SegmentMeta>();
  for (const seg of stored) byIndex.set(seg.index, seg);
  for (const seg of incoming) {
    const prev = byIndex.get(seg.index);
    if (!prev || (prev.parseStatus !== 'parsed' && seg.parseStatus === 'parsed')) {
      byIndex.set(seg.index, seg);
    }
  }
  return [...byIndex.values()].sort((a, b) => a.index - b.index);
}

function unionNumbers(
  a: number[] | undefined,
  b: number[] | undefined,
): number[] | undefined {
  if (!a?.length && !b?.length) return undefined;
  return [...new Set([...(a ?? []), ...(b ?? [])])].sort((x, y) => x - y);
}

function mergeBlocks(
  stored: DocumentRecord,
  incoming: DocumentRecord,
  origin: DocWriteOrigin,
  options: DocMergeOptions,
): TextBlock[] {
  const incomingById = new Map(incoming.blocks.map((b) => [b.id, b]));
  const storedIds = new Set(stored.blocks.map((b) => b.id));
  const storedTextOverrides = collectTextOverrideAnchors(stored);
  const result: TextBlock[] = [];

  if (origin === 'user' || origin === 'import') {
    const storedById = new Map(stored.blocks.map((b) => [b.id, b]));
    const dirtySet = options.dirtyBlockIds ? new Set(options.dirtyBlockIds) : null;
    const deletedSet = options.deletedBlockIds ? new Set(options.deletedBlockIds) : null;
    for (const block of incoming.blocks) {
      const prev = storedById.get(block.id);
      if (!prev) {
        result.push(block);
        continue;
      }
      // 具明確 dirtyBlockIds 時：未異動區塊保留 stored（保留他分頁文字與角色編輯）
      if (origin === 'user' && dirtySet && !dirtySet.has(block.id)) {
        result.push(prev);
        continue;
      }
      if (prev.text !== block.text) {
        result.push(block);
        continue;
      }
      result.push(
        origin === 'user'
          ? preserveStoredUserAnnotations(block, prev)
          : applyAiBlockFields(block, prev),
      );
    }
    // stored 有、incoming 無：排除本機明確刪除（deletedSet）與匯入覆蓋；
    // 僅保留他分頁新增的 user-edit 區塊並依原 order 插回相對位置。
    if (origin === 'user') {
      const preserved: TextBlock[] = [];
      for (const block of stored.blocks) {
        if (
          !incomingById.has(block.id) &&
          block.origin === 'user-edit' &&
          !deletedSet?.has(block.id)
        ) {
          preserved.push(block);
        }
      }
      if (preserved.length > 0) {
        for (const block of preserved) {
          const insertAt = Math.max(0, Math.min(block.order, result.length));
          result.splice(insertAt, 0, block);
        }
      }
    }
    return result;
  }

  const absorbedSet =
    origin === 'ai' && options.aiOp === 'merge' && options.absorbedBlockIds
      ? new Set(options.absorbedBlockIds)
      : null;

  // ai / system：stored 為結構權威。
  for (const block of stored.blocks) {
    const inc = incomingById.get(block.id);
    if (!inc) {
      // 僅 enrich-merge 明確回報吸收的 blockId（且非使用者區塊）才移除；
      // 其他 incoming 缺少的區塊（例如分段續載新增段或重解析新塊）一律保留。
      if (absorbedSet?.has(block.id) && !isUserBlock(block, storedTextOverrides)) {
        continue;
      }
      result.push(block);
      continue;
    }
    if (origin === 'system') {
      result.push(block);
      continue;
    }
    // ai：只套 AI 決策；絕不在 role/hierarchy/pua 時以舊快照覆寫 text/rawText/sourceText。
    let next = applyAiBlockFields(block, inc);
    if (
      options.aiOp === 'merge' &&
      inc.text !== block.text &&
      !isUserBlock(block, storedTextOverrides)
    ) {
      next = { ...next, text: inc.text };
      if (inc.rawText !== undefined) next.rawText = inc.rawText;
      else delete next.rawText;
      if (inc.sourceText !== undefined) next.sourceText = inc.sourceText;
      else delete next.sourceText;
    }
    result.push(next);
  }
  // incoming 新增區塊：僅 system（分段續載）併入新塊；ai 不得把舊快照塊塞回重解析文件
  if (origin === 'system') {
    for (const block of incoming.blocks) {
      if (!storedIds.has(block.id)) result.push(block);
    }
  }
  return result;
}

function unionRecord<T>(
  stored: Record<string, T> | undefined,
  incoming: Record<string, T> | undefined,
  winner: 'stored' | 'incoming',
): Record<string, T> | undefined {
  if (!stored && !incoming) return undefined;
  const merged =
    winner === 'incoming'
      ? { ...(stored ?? {}), ...(incoming ?? {}) }
      : { ...(incoming ?? {}), ...(stored ?? {}) };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function mergeDocuments(
  stored: DocumentRecord,
  incoming: DocumentRecord,
  origin: DocWriteOrigin,
  options: DocMergeOptions = {},
): DocumentRecord {
  const userIntent = origin === 'user' || origin === 'import';
  const base: DocumentRecord = userIntent ? { ...incoming } : { ...stored };

  // 進度永遠 stored 勝（摘要錨點另於 repository 覆寫為權威）
  base.lastSentenceIndex = stored.lastSentenceIndex;
  if (stored.progressAnchor) base.progressAnchor = stored.progressAnchor;
  else delete base.progressAnchor;

  // 使用者資產：user/import 取 incoming，其餘 stored 勝
  if (!userIntent) {
    base.overrides = stored.overrides;
    base.unmatchedOverrides = stored.unmatchedOverrides;
    base.userBlockEditCount = stored.userBlockEditCount;
    base.puaAutoPaused = stored.puaAutoPaused;
    base.aiAutoPaused = stored.aiAutoPaused;
    base.puaBannerDismissedKey = stored.puaBannerDismissedKey;
    // glyphMap 聯集、stored（使用者確認）勝同鍵；AI 自動套用建議的新鍵併入
    base.glyphMap = unionRecord(stored.glyphMap, incoming.glyphMap, 'stored');
  } else if (origin === 'user') {
    // overrides 以 anchor 聯集（incoming 勝同 anchor，他分頁修正不遺失）
    const overrideByAnchor = new Map((stored.overrides ?? []).map((o) => [o.anchor, o]));
    for (const o of incoming.overrides ?? []) overrideByAnchor.set(o.anchor, o);
    base.overrides = overrideByAnchor.size > 0 ? [...overrideByAnchor.values()] : undefined;
    if (!base.overrides) delete base.overrides;
    base.userBlockEditCount = Math.max(
      stored.userBlockEditCount ?? 0,
      incoming.userBlockEditCount ?? 0,
    );
    if (!base.userBlockEditCount) delete base.userBlockEditCount;
    // 聯集 glyphMap（incoming 勝同鍵，不洗掉他分頁或背景 PUA 剛寫入的對映）
    base.glyphMap = unionRecord(stored.glyphMap, incoming.glyphMap, 'incoming');
    if (stored.puaAutoPaused && !incoming.puaAutoPaused && !incoming.glyphMap) {
      base.puaAutoPaused = true;
    }
    if (!incoming.puaBannerDismissedKey && stored.puaBannerDismissedKey) {
      base.puaBannerDismissedKey = stored.puaBannerDismissedKey;
    }
    // 使用者寫入不洗掉 stored 的暫停旗標（他分頁剛按還原/暫停）
    if (stored.aiAutoPaused && !incoming.aiAutoPaused && incoming.aiCleaned === stored.aiCleaned) {
      // 僅在 incoming 未涉及 AI 狀態時保留；還原意圖（aiCleaned 變化）尊重 incoming
      base.aiAutoPaused = true;
    }
  }

  // sourceId 權威在 stored（防 clearAllSources 後舊快照將 sourceId 寫回復活）；
  // 僅明確重傳原始檔（allowSourceIdChange）或 import 時採 incoming。
  if (!options.allowSourceIdChange && origin !== 'import') {
    if (stored.sourceId !== undefined) base.sourceId = stored.sourceId;
    else delete base.sourceId;
  }

  // AI 資產聯集/OR（雙向皆不遺失）
  base.aiCleaned = stored.aiCleaned || incoming.aiCleaned;
  base.aiAutoRan = stored.aiAutoRan || incoming.aiAutoRan;
  if (!base.aiAutoRan) delete base.aiAutoRan;
  base.aiPreviewCache = unionRecord(stored.aiPreviewCache, incoming.aiPreviewCache, 'incoming');
  base.glyphSuggestions = unionRecord(
    stored.glyphSuggestions,
    incoming.glyphSuggestions,
    'stored',
  );
  // F3 PUA 字體紀錄聯集（雙向皆不遺失；多字體歧義保留降級語意）
  base.puaFonts = mergePuaFonts(stored.puaFonts, incoming.puaFonts);
  if (!base.puaFonts) delete base.puaFonts;
  if (!base.aiPreviewCache) delete base.aiPreviewCache;
  if (!base.glyphSuggestions) delete base.glyphSuggestions;
  if (!base.glyphMap) delete base.glyphMap;

  if (origin === 'system') {
    // 續載系統欄位逐段合併（parsed 優先於 pending，不讓舊快照把已載入段退回 pending）
    base.segments = mergeSegments(stored.segments, incoming.segments);
    if (!base.segments) delete base.segments;
    if (options.allowSourceIdChange && incoming.sourceId !== undefined) {
      base.sourceId = incoming.sourceId;
    }
    base.skippedImagePages = unionNumbers(stored.skippedImagePages, incoming.skippedImagePages);
    base.largeImagePages = unionNumbers(stored.largeImagePages, incoming.largeImagePages);
    if (!base.skippedImagePages) delete base.skippedImagePages;
    if (!base.largeImagePages) delete base.largeImagePages;
    base.styleState = incoming.styleState ?? stored.styleState;
    if (incoming.convertedFromSimplified) base.convertedFromSimplified = true;
  }
  if (origin === 'ai') {
    // AI 分類資產：incoming 分類來源為 ai/fingerprint 時套用，
    // 使用者/指定分類（stored）不被 AI 覆蓋。
    if (
      (incoming.categorySource === 'ai' || incoming.categorySource === 'fingerprint') &&
      stored.categorySource !== 'user' &&
      stored.categorySource !== 'specified'
    ) {
      base.category = incoming.category;
      base.categorySource = incoming.categorySource;
      base.categoryConfidence = incoming.categoryConfidence;
      base.pageCategories = incoming.pageCategories ?? stored.pageCategories;
      base.pageCategoryConfidences =
        incoming.pageCategoryConfidences ?? stored.pageCategoryConfidences;
    }
  }

  base.createdAt = stored.createdAt;
  base.updatedAt =
    incoming.updatedAt > stored.updatedAt ? incoming.updatedAt : stored.updatedAt;
  base.rev = revOf(stored);

  let blocks = mergeBlocks(stored, incoming, origin, options).map((b, i) => ({
    ...b,
    order: i,
  }));
  // PUA 背景寫入衝突時，於合併後統一重套合併的 glyphMap（不回滾其他欄位、不覆蓋已使用者改字）
  if (origin === 'ai' && options.aiOp === 'pua' && !base.puaAutoPaused && base.glyphMap) {
    blocks = applyGlyphMapToBlocks(blocks, base.glyphMap);
  }
  // sentences 為 blocks 衍生：merge 後區塊與類別／語系皆與某一側一致時保留該側
  // sentences；兩側皆不一致（真合併）才以注入設定重建。
  const blockSignature = (list: TextBlock[], docRef: DocumentRecord) =>
    JSON.stringify([
      docRef.category ?? 'prose',
      docRef.primaryLang,
      list.map((b) => [
        b.id, b.text, b.role, b.skipped, b.level ?? null,
        b.roleSource ?? null, b.levelSource ?? null, b.origin ?? null,
        b.numbering?.sig ?? null, b.numbering?.value ?? null,
      ]),
    ]);
  const signature = blockSignature(blocks, base);
  if (signature === blockSignature(incoming.blocks, incoming)) {
    base.blocks = blocks;
    base.sentences = incoming.sentences;
    base.totalEstimatedSeconds = incoming.totalEstimatedSeconds;
    base.totalSentencesCount = incoming.sentences.length;
    return { ...base, rev: revOf(stored) };
  }
  if (signature === blockSignature(stored.blocks, stored)) {
    base.blocks = blocks;
    base.sentences = stored.sentences;
    base.totalEstimatedSeconds = stored.totalEstimatedSeconds;
    base.totalSentencesCount = stored.sentences.length;
    return { ...base, rev: revOf(stored) };
  }
  const rebuilt = updateDocumentBlocks(
    base,
    blocks,
    options.mixedLangMode ?? 'auto_per_sentence',
    options.readingOptions,
  );
  // rebuild 夾限 index；進度錨點權威由 repository 以摘要覆寫，
  // 此處保留 stored 錨點供 deriveSummary resolve。
  return {
    ...rebuilt,
    totalSentencesCount: rebuilt.sentences.length,
    lastSentenceIndex: stored.lastSentenceIndex,
    ...(stored.progressAnchor ? { progressAnchor: stored.progressAnchor } : {}),
    rev: revOf(stored),
  };
}
