/**
 * 編輯/還原用例（S4 還原二選一 C-168；S8 區塊新增/刪除/拆分 C-160…C-162）。
 *
 * Q-10：還原規則判斷／上一版分析前，若有 user 修正，提示二選一
 * 「保留手動修正（預設）／完全覆蓋」，並顯示修正處數；保留時套不回去的
 * 修正進 unmatchedOverrides 佇列，不靜默丟失。無 user 修正時不提示，
 * 行為與移出前相同（直接還原）。
 *
 * 區塊編輯走 Rebuild/Commit 收斂路徑（rebuildDocument 重算句子/特徵，
 * App commitDocument 同交易持久化）；新區塊標記 origin:'user-edit'，
 * 不做 overrides 持久化。full 重新分析（有原始檔重解析）時編輯消失，
 * 分析前二次確認（planReanalyze）；rules_only 無原始檔可還原原文，
 * 編輯保留不消失（刪除 user-edit 區塊將遺失原文而非僅消失編輯）。
 * AI 合併接縫資訊未保留（applyAiMergeDecisions 吸收 next 區塊、
 * 僅留拼接後文字），拆分點一律由使用者指定（游標位置）。
 */
import type {
  BlockRole,
  DocumentRecord,
  UnmatchedOverride,
} from '@reader/shared';
import type { PersistedBlock } from '../domain/types';
import {
  rebuildDocument,
  updateDocumentReadingOptions,
} from '../core/rebuild';
import {
  blockAnchorBaseKey,
} from '../core/anchors';
import {
  applyOverridesToBlocks,
  collectUserCorrections,
  restorePreviousSnapshot,
} from '../core/reanalyze';
import { isDefaultSkippedRole, restoreRuleRoles } from '../core/ai-decisions';
import { defaultStageContext } from '../domain/types';
import type { MixedLangMode } from '../types/settings';

export interface EditSettings {
  mixedLangMode: MixedLangMode;
  readingOptions: Record<string, boolean | string>;
}

export type RestoreKind = 'rules' | 'snapshot';
export type RestoreChoice = 'keep-user' | 'overwrite';

/** 預設選擇：保留手動修正（C-168）。 */
export const DEFAULT_RESTORE_CHOICE: RestoreChoice = 'keep-user';

export interface RestorePlan {
  kind: RestoreKind;
  /** user 修正處數（區塊 role/level/skipped/text 與 overrides 聯集計數） */
  userCorrectionCount: number;
  requiresChoice: boolean;
}

// user 修正聯集單一住所於 core/reanalyze（S6：重新分析與還原共用），此處轉出維持既有介面
export { collectUserCorrections };

export function planRestore(doc: DocumentRecord, kind: RestoreKind): RestorePlan {
  const userCorrectionCount = collectUserCorrections(doc).length;
  return { kind, userCorrectionCount, requiresChoice: userCorrectionCount > 0 };
}

/**
 * 依二選一執行還原。
 * - overwrite：完全覆蓋，user 修正與 overrides 一併清除（不留重新分析時復活的尾巴）。
 * - keep-user（預設）：先還原，再把 user 修正套回；套不回者進 unmatchedOverrides。
 */
export function restoreWithChoice(
  doc: DocumentRecord,
  kind: RestoreKind,
  choice: RestoreChoice,
  settings: { mixedLangMode: MixedLangMode; readingOptions: Record<string, boolean | string> },
): DocumentRecord {
  const corrections = collectUserCorrections(doc);
  const base =
    kind === 'rules'
      ? updateDocumentReadingOptions(
          restoreRuleRoles(doc, settings.mixedLangMode),
          settings.readingOptions,
          settings.mixedLangMode,
        )
      : restorePreviousSnapshot(doc, settings.mixedLangMode, settings.readingOptions);

  if (choice === 'overwrite' || corrections.length === 0) {
    const next: DocumentRecord = { ...base };
    delete next.overrides;
    delete next.unmatchedOverrides;
    return next;
  }

  // S6：applyOverridesToBlocks 未命中全欄位進 unmatched（含非文字修正），不再另行比對
  const { blocks, unmatchedOverrides } = applyOverridesToBlocks(base.blocks, corrections);
  const unmatchedByAnchor = new Map<string, UnmatchedOverride>();
  for (const item of unmatchedOverrides) unmatchedByAnchor.set(item.anchor, item);
  // 與既有 unmatched 聯集：舊的未對應提示不因本次還原被靜默清掉
  for (const item of base.unmatchedOverrides ?? []) {
    if (!unmatchedByAnchor.has(item.anchor)) unmatchedByAnchor.set(item.anchor, item);
  }
  const unmatched = [...unmatchedByAnchor.values()];
  // 套回後重建句子/特徵（文字或角色改變影響朗讀），保留 base 的還原狀態欄位
  const rebuilt = updateDocumentReadingOptions(
    { ...base, blocks },
    settings.readingOptions,
    settings.mixedLangMode,
  );
  return {
    ...rebuilt,
    overrides: corrections,
    ...(unmatched.length > 0 ? { unmatchedOverrides: unmatched } : {}),
  };
}

// ── S8 區塊編輯（C-160…C-162）────────────────────────────────────────────

/** 區塊編輯意圖（ReaderView 轉發、App 執行；判別聯合） */
export type BlockEditOp =
  | { kind: 'add'; afterBlockId: string | null; text: string; role: BlockRole }
  | { kind: 'delete'; blockId: string }
  | { kind: 'split'; blockId: string; offset: number; currentText: string };

/**
 * 目前文件尚存的區塊編輯次數（二次確認顯示）：以累計計數為準
 * （刪除不留痕跡）；計數缺失但有 user-edit 區塊時（如舊快照還原）
 * 以區塊數下限計，不低報為零。
 */
export function countUserBlockEdits(doc: DocumentRecord): number {
  // 計數為權威（拆分一次產生兩個 user-edit 區塊，不以區塊數計）；
  // 計數缺失但有 user-edit 區塊時以區塊數下限計，不低報為零。
  if (doc.userBlockEditCount !== undefined) return doc.userBlockEditCount;
  return doc.blocks.filter((b) => b.origin === 'user-edit').length;
}

export interface ReanalyzePlan {
  userBlockEditCount: number;
  /** full 重解析將使區塊編輯消失且確有編輯時，須二次確認（Q-10） */
  requiresConfirmation: boolean;
}

/**
 * 重新分析前計畫：僅 full 重解析（有原始檔）使區塊編輯消失；
 * rules_only 保留編輯，不需確認（見檔頭說明）。
 */
export function planReanalyze(
  doc: DocumentRecord,
  willFullReparse: boolean,
): ReanalyzePlan {
  const userBlockEditCount = countUserBlockEdits(doc);
  return {
    userBlockEditCount,
    requiresConfirmation: willFullReparse && userBlockEditCount > 0,
  };
}

/** 為新區塊產生不與既有 anchor 衝突的 anchor（既有 anchor 不重算、不漂移） */
function freshAnchor(block: PersistedBlock, existing: readonly PersistedBlock[]): string {
  const baseKey = blockAnchorBaseKey(block);
  const used = new Set(existing.map((b) => b.anchor).filter(Boolean));
  let occ = 0;
  while (used.has(`${baseKey}|${occ}`)) occ += 1;
  return `${baseKey}|${occ}`;
}

function renumber(blocks: PersistedBlock[]): PersistedBlock[] {
  return blocks.map((b, i) => (b.order === i ? b : { ...b, order: i }));
}

function commitBlockEdit(
  doc: DocumentRecord,
  blocks: PersistedBlock[],
  settings: EditSettings,
): DocumentRecord {
  return rebuildDocument(
    doc,
    renumber(blocks),
    settings.mixedLangMode,
    { userBlockEditCount: countUserBlockEdits(doc) + 1 },
    settings.readingOptions,
  );
}

/**
 * 新增區塊（C-160）：afterBlockId 為 null 時插入文件開頭，否則插入該區塊之後
 * （任意位置）。文字空白或目標區塊不存在回傳 null（不異動）。
 * 新區塊 roleSource:'user' 使 AI 分類/合併不改判使用者內容。
 */
export function addBlock(
  doc: DocumentRecord,
  afterBlockId: string | null,
  input: { text: string; role: BlockRole },
  settings: EditSettings,
  newId: () => string = defaultStageContext.newId,
): DocumentRecord | null {
  const text = input.text.trim();
  if (!text) return null;
  const afterIdx =
    afterBlockId === null ? -1 : doc.blocks.findIndex((b) => b.id === afterBlockId);
  if (afterBlockId !== null && afterIdx === -1) return null;
  const neighbor = doc.blocks[afterIdx] ?? doc.blocks[0];
  const structural = input.role === 'heading' || input.role === 'numbered';
  const block: PersistedBlock = {
    id: newId(),
    order: afterIdx + 1,
    role: input.role,
    ruleRole: input.role,
    text,
    skipped: isDefaultSkippedRole(input.role),
    roleSource: 'user',
    ...(structural ? { level: 1, levelSource: 'user' as const } : {}),
    ...(neighbor?.pageNumber !== undefined ? { pageNumber: neighbor.pageNumber } : {}),
    origin: 'user-edit',
  };
  block.anchor = freshAnchor(block, doc.blocks);
  const blocks = [
    ...doc.blocks.slice(0, afterIdx + 1),
    block,
    ...doc.blocks.slice(afterIdx + 1),
  ];
  return commitBlockEdit(doc, blocks, settings);
}

/**
 * 刪除區塊（C-161，與「跳過」並存、刪除即移除）：最後一個區塊不可刪
 * （文件須保留至少一區塊），目標不存在回傳 null。
 * 既有 overrides 不清除：full 重新分析時區塊本就還原，其手動修正
 * 依原機制套回（資產保全）；刪除本身隨重新分析消失（二次確認涵蓋）。
 */
export function deleteBlock(
  doc: DocumentRecord,
  blockId: string,
  settings: EditSettings,
): DocumentRecord | null {
  if (doc.blocks.length <= 1) return null;
  if (!doc.blocks.some((b) => b.id === blockId)) return null;
  return commitBlockEdit(
    doc,
    doc.blocks.filter((b) => b.id !== blockId),
    settings,
  );
}

/**
 * 拆分區塊（C-162，含 AI 合併區塊拆回）：拆分點由使用者指定
 * （merge 未保留接縫資訊，見檔頭）；offset 為 currentText 內位置
 * （含尚未 debounce commit 的草稿文字）。兩半皆標記 origin:'user-edit'、
 * roleSource:'user'，清除 rawText（與拆分後文字不再對應，防 glyph
 * 重套還原）與 sourceText（F2 簡體原文同理）與第二半的
 * numbering/aiChecked/mergeChecked。
 * 拆分點落在頭尾或任一半空白回傳 null。
 */
export function splitBlock(
  doc: DocumentRecord,
  blockId: string,
  offset: number,
  currentText: string,
  settings: EditSettings,
  newId: () => string = defaultStageContext.newId,
): DocumentRecord | null {
  const idx = doc.blocks.findIndex((b) => b.id === blockId);
  if (idx === -1) return null;
  if (!Number.isInteger(offset) || offset <= 0 || offset >= currentText.length) {
    return null;
  }
  const leftText = currentText.slice(0, offset).trimEnd();
  const rightText = currentText.slice(offset).trimStart();
  if (!leftText.trim() || !rightText.trim()) return null;

  const original = doc.blocks[idx];
  const first: PersistedBlock = {
    ...original,
    text: leftText,
    origin: 'user-edit',
    roleSource: 'user',
    ...(original.level !== undefined ? { levelSource: 'user' as const } : {}),
  };
  delete first.rawText;
  delete first.sourceText;
  const second: PersistedBlock = {
    ...original,
    id: newId(),
    order: idx + 1,
    text: rightText,
    origin: 'user-edit',
    roleSource: 'user',
    ...(original.level !== undefined ? { levelSource: 'user' as const } : {}),
  };
  delete second.rawText;
  delete second.sourceText;
  delete second.numbering;
  delete second.aiChecked;
  delete second.mergeChecked;
  delete second.flags;
  second.anchor = freshAnchor(second, doc.blocks);

  const blocks = [
    ...doc.blocks.slice(0, idx),
    first,
    second,
    ...doc.blocks.slice(idx + 1),
  ];
  return commitBlockEdit(doc, blocks, settings);
}

/** 依意圖執行區塊編輯；無效意圖回傳 null（呼叫端提示、不 commit） */
export function applyBlockEdit(
  doc: DocumentRecord,
  op: BlockEditOp,
  settings: EditSettings,
  newId: () => string = defaultStageContext.newId,
): DocumentRecord | null {
  switch (op.kind) {
    case 'add':
      return addBlock(doc, op.afterBlockId, { text: op.text, role: op.role }, settings, newId);
    case 'delete':
      return deleteBlock(doc, op.blockId, settings);
    case 'split':
      return splitBlock(doc, op.blockId, op.offset, op.currentText, settings, newId);
  }
}
