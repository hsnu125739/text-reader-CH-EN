/**
 * 編輯/還原用例（S4 先落地還原二選一 C-168；區塊編輯 S8 再擴充）。
 *
 * Q-10：還原規則判斷／上一版分析前，若有 user 修正，提示二選一
 * 「保留手動修正（預設）／完全覆蓋」，並顯示修正處數；保留時套不回去的
 * 修正進 unmatchedOverrides 佇列，不靜默丟失。無 user 修正時不提示，
 * 行為與移出前相同（直接還原）。
 */
import type {
  BlockOverride,
  DocumentRecord,
  TextBlock,
  UnmatchedOverride,
} from '@reader/shared';
import { updateDocumentReadingOptions } from '../core/pipeline';
import { applyOverridesToBlocks, restorePreviousSnapshot } from '../core/reanalyze';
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

function overrideFromUserBlock(block: TextBlock): BlockOverride | null {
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

export function planRestore(doc: DocumentRecord, kind: RestoreKind): RestorePlan {
  const userCorrectionCount = collectUserCorrections(doc).length;
  return { kind, userCorrectionCount, requiresChoice: userCorrectionCount > 0 };
}

function parseAnchorParts(anchor: string): { page: string; norm: string } {
  const firstSep = anchor.indexOf('|');
  if (firstSep === -1) return { page: '0', norm: anchor };
  const secondSep = anchor.indexOf('|', firstSep + 1);
  return {
    page: anchor.slice(0, firstSep),
    norm: secondSep === -1 ? anchor.slice(firstSep + 1) : anchor.slice(firstSep + 1, secondSep),
  };
}

/**
 * 判斷修正能否套回目標區塊集合（精準 anchor，或同頁＋前 12 字前綴，
 * 與 applyOverridesToBlocks 相同比對標準）。不能套回者回傳該修正，
 * 供進 unmatched 佇列——含非文字修正，不靜默丟失（C-168）。
 */
function findUnmatchableCorrections(
  targetBlocks: readonly TextBlock[],
  corrections: readonly BlockOverride[],
): BlockOverride[] {
  const anchors = new Set(targetBlocks.map((b) => b.anchor).filter(Boolean));
  const usedAnchors = new Set<string>();
  const unmatchable: BlockOverride[] = [];
  for (const ov of corrections) {
    if (anchors.has(ov.anchor) && !usedAnchors.has(ov.anchor)) {
      usedAnchors.add(ov.anchor);
      continue;
    }
    const { page, norm } = parseAnchorParts(ov.anchor);
    const prefix12 = norm.slice(0, 12);
    const prefixHit =
      prefix12.length >= 2 &&
      targetBlocks.some((b) => {
        if (!b.anchor || usedAnchors.has(b.anchor)) return false;
        const parts = parseAnchorParts(b.anchor);
        if (parts.page !== page) return false;
        const bPrefix12 = parts.norm.slice(0, 12);
        return (
          parts.norm.startsWith(prefix12) ||
          (bPrefix12.length >= 4 && norm.startsWith(bPrefix12))
        );
      });
    if (!prefixHit) unmatchable.push(ov);
  }
  return unmatchable;
}

function describeCorrection(ov: BlockOverride): string {
  const parts: string[] = [];
  if (ov.text !== undefined) parts.push(ov.text);
  if (ov.role !== undefined) parts.push(`角色改為 ${ov.role}`);
  if (ov.level !== undefined) parts.push(`層級改為 ${ov.level}`);
  if (ov.skipped !== undefined) parts.push(ov.skipped ? '設為跳過朗讀' : '設為朗讀');
  return parts.join('；') || '手動修正';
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

  const unmatchable = findUnmatchableCorrections(base.blocks, corrections);
  const { blocks, unmatchedOverrides } = applyOverridesToBlocks(base.blocks, corrections);
  const unmatchedByAnchor = new Map<string, UnmatchedOverride>();
  for (const item of unmatchedOverrides) unmatchedByAnchor.set(item.anchor, item);
  for (const ov of unmatchable) {
    if (!unmatchedByAnchor.has(ov.anchor)) {
      const { norm } = parseAnchorParts(ov.anchor);
      unmatchedByAnchor.set(ov.anchor, {
        anchor: ov.anchor,
        preview: norm || describeCorrection(ov).slice(0, 24),
        text: describeCorrection(ov),
      });
    }
  }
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
