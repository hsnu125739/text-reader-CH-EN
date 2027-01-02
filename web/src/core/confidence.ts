import type { BlockFlag, DocCategory } from '@reader/shared';
import type { StructuredBlock } from '../domain/types';

/** AI 判定低信心門檻（已由 10 份黃金語料 227 候選區塊校準：一致 p50=0.751、不一致 p50=0.631，0.70–0.75 區間平滑） */
export const LOW_CONFIDENCE_THRESHOLD = 0.72;

/** 待確認旗標分類：判斷類（AI 信心不足／無法確定）與結構類（編號跳號／標題過長） */
export type ReviewFlagGroup = 'judgment' | 'structure';

/** 待確認區塊審計旗標的繁體中文說明標籤 */
export const BLOCK_FLAG_LABELS: Record<string, string> = {
  ai_rule_disagree: 'AI 與規則不一致（信心不足）',
  none_answer: 'AI 無法確定角色',
  outline_sequence_break: '綱目編號序列不連續',
  heading_too_long: '標題文字過長',
};

/** 各旗標所屬分類（供編輯頁分頁籤與配色區分） */
export const BLOCK_FLAG_GROUP: Record<string, ReviewFlagGroup> = {
  ai_rule_disagree: 'judgment',
  none_answer: 'judgment',
  outline_sequence_break: 'structure',
  heading_too_long: 'structure',
};

/** 判斷單一旗標是否為判斷類，未知旗標預設歸為結構類 */
export function getFlagGroup(flag: string): ReviewFlagGroup {
  return BLOCK_FLAG_GROUP[flag] ?? 'structure';
}

/** 取得區塊的主要待確認分類（同時包含兩類時優先歸為判斷類） */
export function getBlockFlagGroup(block: { flags?: readonly BlockFlag[] }): ReviewFlagGroup | null {
  const flags = block.flags;
  if (!flags || flags.length === 0) return null;
  if (flags.some((f) => getFlagGroup(f) === 'judgment')) return 'judgment';
  return 'structure';
}

const MANAGED_QUALITY_FLAGS = new Set([
  'low_confidence',
  'heading_too_long',
  'outline_sequence_break',
]);

function sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const lenA = a?.length ?? 0;
  const lenB = b?.length ?? 0;
  if (lenA !== lenB) return false;
  for (let i = 0; i < lenA; i++) {
    if (a![i] !== b![i]) return false;
  }
  return true;
}

/**
 * 針對非雜訊區塊計算確定性品質旗標（不覆寫既有 AI 旗標 `none_answer` / `ai_rule_disagree`，並清除舊版遺留的 `low_confidence`）：
 * - `heading_too_long`：標題或編號區塊字數過長（一般文件 > 50 字；經文綱目 > 220 字）
 * - `outline_sequence_break`：依 `block.numbering`（`sig` + `interval` + `value`）偵測同區間編號跳號／倒退
 */
export function detectBlockQualityFlags<T extends StructuredBlock & { flags?: BlockFlag[] }>(
  blocks: readonly T[],
  category?: DocCategory
): Array<T & { flags?: BlockFlag[] }> {
  const isBibleOutline = category === 'bible_outline';
  const maxHeadingLen = isBibleOutline ? 220 : 50;
  const lastBySig = new Map<string, { value: number; interval: number }>();

  return blocks.map((block) => {
    // 使用者手動編輯或確認過的區塊清除所有待確認旗標
    if (block.roleSource === 'user') {
      if (!block.flags || block.flags.length === 0) return block;
      const next: T = { ...block };
      delete next.flags;
      return next;
    }

    const preserved = (block.flags ?? []).filter((f) => !MANAGED_QUALITY_FLAGS.has(f));

    if (block.role === 'noise') {
      if (sameStringArray(block.flags, preserved)) return block;
      if (preserved.length === 0) {
        const next: T = { ...block };
        delete next.flags;
        return next;
      }
      return { ...block, flags: preserved } as T;
    }

    const nextFlags = [...preserved];
    const trimmed = block.text.trim();

    if (
      (block.role === 'heading' || block.role === 'numbered') &&
      trimmed.length > maxHeadingLen
    ) {
      nextFlags.push('heading_too_long');
    }

    // F2：章節標題升 heading 後保留 numbering，序列檢查同樣適用
    if (
      (block.role === 'numbered' || block.role === 'heading') &&
      block.numbering &&
      !block.numbering.isBullet
    ) {
      const { sig, value, interval } = block.numbering;
      const prev = lastBySig.get(sig);
      if (prev && prev.interval === interval && value !== prev.value + 1) {
        nextFlags.push('outline_sequence_break');
      }
      lastBySig.set(sig, { value, interval });
    }

    if (sameStringArray(block.flags, nextFlags)) return block;
    if (nextFlags.length === 0) {
      const next: T = { ...block };
      delete next.flags;
      return next;
    }
    return { ...block, flags: nextFlags } as T;
  });
}

/**
 * 取得所有尚未由使用者確認且帶有品質／審計旗標的待確認區塊。
 */
export function getReviewQueueBlocks<T extends StructuredBlock & { flags?: BlockFlag[] }>(
  blocks: readonly T[],
): T[] {
  return blocks.filter(
    (block) => block.roleSource !== 'user' && Boolean(block.flags && block.flags.length > 0)
  );
}
