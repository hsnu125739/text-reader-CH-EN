import type { DocumentRecord, TextBlock } from '@reader/shared';
import { mergePuaFonts } from '../../core/glyph-map';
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

export interface DocMergeOptions {
  readingOptions?: Record<string, boolean | string>;
  mixedLangMode?: MixedLangMode;
}

export function revOf(doc: { rev?: number } | undefined | null): number {
  const rev = doc?.rev;
  return typeof rev === 'number' && Number.isFinite(rev) && rev > 0
    ? Math.floor(rev)
    : 0;
}

function isUserBlock(block: TextBlock): boolean {
  return (
    block.origin === 'user-edit' ||
    block.roleSource === 'user' ||
    block.levelSource === 'user'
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

function mergeBlocks(
  stored: DocumentRecord,
  incoming: DocumentRecord,
  origin: DocWriteOrigin,
): TextBlock[] {
  const incomingById = new Map(incoming.blocks.map((b) => [b.id, b]));
  const storedIds = new Set(stored.blocks.map((b) => b.id));
  const result: TextBlock[] = [];

  if (origin === 'user' || origin === 'import') {
    // 使用者/匯入意圖為結構權威；逐區塊保留 stored 的 AI 決策
    // （文字未變且未被使用者改判時），不讓舊基底洗掉背景 AI 成果。
    const storedById = new Map(stored.blocks.map((b) => [b.id, b]));
    for (const block of incoming.blocks) {
      const prev = storedById.get(block.id);
      if (!prev || prev.text !== block.text) {
        result.push(block);
        continue;
      }
      result.push(applyAiBlockFields(block, prev));
    }
    // stored 有、incoming 無：使用者刪除/拆分意圖，移除；
    // 但 origin='user-edit' 且 incoming 完全未含（可能為他分頁新增）
    // ——incoming 基底舊於 stored 時無法區分「我刪的」與「他新增的」，
    // 保全優先：保留他分頁新增的使用者區塊，附在原相對位置尾端由
    // order 重排。匯入覆蓋（import）則以備份為準，不保留。
    if (origin === 'user') {
      for (const block of stored.blocks) {
        if (!incomingById.has(block.id) && block.origin === 'user-edit') {
          result.push(block);
        }
      }
    }
    return result;
  }

  // ai / system：stored 為結構權威。
  for (const block of stored.blocks) {
    const inc = incomingById.get(block.id);
    if (!inc) {
      // incoming 缺少此區塊：ai 跨頁合併移除（使用者區塊除外保全），
      // system 續載不刪既有區塊。
      if (origin === 'ai' && !isUserBlock(block)) continue;
      result.push(block);
      continue;
    }
    if (origin === 'system') {
      result.push(block);
      continue;
    }
    // ai：套 AI 決策；文字差異僅在 stored 非使用者區塊時取 incoming
    // （跨頁合併串接文字），使用者編輯文字永不被 AI 覆蓋。
    let next = applyAiBlockFields(block, inc);
    if (inc.text !== block.text && !isUserBlock(block)) {
      next = { ...next, text: inc.text };
      if (inc.rawText !== undefined) next.rawText = inc.rawText;
      else delete next.rawText;
      // F2：簡體原文隨文字同進退，不留舊原文對應新文字
      if (inc.sourceText !== undefined) next.sourceText = inc.sourceText;
      else delete next.sourceText;
    }
    result.push(next);
  }
  // incoming 新增區塊：system 為 segment 追加（併入）；ai 不新增
  // 結構（合併結果區塊 id 沿用既有），出現新 id 視為他方資產併入保全。
  for (const block of incoming.blocks) {
    if (!storedIds.has(block.id)) result.push(block);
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
    // 使用者寫入不洗掉 stored 的暫停旗標（他分頁剛按還原/暫停）
    if (stored.aiAutoPaused && !incoming.aiAutoPaused && incoming.aiCleaned === stored.aiCleaned) {
      // 僅在 incoming 未涉及 AI 狀態時保留；還原意圖（aiCleaned 變化）尊重 incoming
      base.aiAutoPaused = true;
    }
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
    // 續載系統欄位取 incoming（segment 進度/原始檔關聯）
    base.segments = incoming.segments ?? stored.segments;
    base.sourceId = incoming.sourceId ?? stored.sourceId;
    base.skippedImagePages = incoming.skippedImagePages ?? stored.skippedImagePages;
    base.largeImagePages = incoming.largeImagePages ?? stored.largeImagePages;
    base.styleState = incoming.styleState ?? stored.styleState;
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

  const blocks = mergeBlocks(stored, incoming, origin).map((b, i) => ({
    ...b,
    order: i,
  }));
  // sentences 為 blocks 衍生：merge 後區塊與某一側完全一致時保留該側
  // sentences（不重建洗掉句子位移/分段句序）；兩側皆不一致（真合併）
  // 才以注入設定重建。
  const blockSignature = (list: TextBlock[]) =>
    JSON.stringify(
      list.map((b) => [
        b.id, b.text, b.role, b.skipped, b.level ?? null,
        b.roleSource ?? null, b.levelSource ?? null, b.origin ?? null,
      ]),
    );
  const signature = blockSignature(blocks);
  if (signature === blockSignature(incoming.blocks)) {
    base.blocks = blocks;
    base.sentences = incoming.sentences;
    base.totalEstimatedSeconds = incoming.totalEstimatedSeconds;
    base.totalSentencesCount = incoming.sentences.length;
    return { ...base, rev: revOf(stored) };
  }
  if (signature === blockSignature(stored.blocks)) {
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
    lastSentenceIndex: stored.lastSentenceIndex,
    ...(stored.progressAnchor ? { progressAnchor: stored.progressAnchor } : {}),
    rev: revOf(stored),
  };
}
