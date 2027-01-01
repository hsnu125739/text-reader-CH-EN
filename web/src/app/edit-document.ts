/**
 * 編輯/還原用例（S4 先落地還原二選一 C-168；區塊編輯 S8 再擴充）。
 *
 * Q-10：還原規則判斷／上一版分析前，若有 user 修正，提示二選一
 * 「保留手動修正（預設）／完全覆蓋」，並顯示修正處數；保留時套不回去的
 * 修正進 unmatchedOverrides 佇列，不靜默丟失。無 user 修正時不提示，
 * 行為與移出前相同（直接還原）。
 */
import type {
  DocumentRecord,
  UnmatchedOverride,
} from '@reader/shared';
import { updateDocumentReadingOptions } from '../core/pipeline';
import {
  applyOverridesToBlocks,
  collectUserCorrections,
  restorePreviousSnapshot,
} from '../core/reanalyze';
import { restoreRuleRoles } from '../domain/ai-decisions';
import type { MixedLangMode } from '../types/settings';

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
