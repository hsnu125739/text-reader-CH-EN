import type { DocCategory, TextBlock } from '@reader/shared';
import { parseChineseNumber } from './features';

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
export function getBlockFlagGroup(block: Pick<TextBlock, 'flags'>): ReviewFlagGroup | null {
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

const LEGAL_DIGIT_MAP: Record<string, number> = {
  壹: 1,
  貳: 2,
  參: 3,
  叁: 3,
  肆: 4,
  伍: 5,
  陸: 6,
  柒: 7,
  捌: 8,
  玖: 9,
};

const MAJOR_MARKER_RE = /^([壹貳參叁肆伍陸柒捌玖拾]+)(?:\s|[\u4E00-\u9FFF「『（(《])/;
const MID_MARKER_RE = /^([一二三四五六七八九十]+)(?:\s+(?!\d)|(?=[\u4E00-\u9FFF「『（(《]))/;
const SMALL_MARKER_RE = /^(\d{1,2})\s+\S/;
const CHAPTER_NUM_RE = /^(?:第\s*([一二三四五六七八九十百零\d]+)\s*[章篇部]|Chapter\s+(\d+))/i;
const DOTTED_SUB_HEADING_RE = /^(\d+)\.(\d+)(?:\s|$)/;
const DOTTED_TOP_HEADING_RE = /^(\d+)\.(?!\d)(?:\s|$)/;

function parseLegalChineseNumber(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (!s.includes('拾')) {
    return s.length === 1 ? (LEGAL_DIGIT_MAP[s] ?? null) : null;
  }
  const idx = s.indexOf('拾');
  const tensPart = s.slice(0, idx);
  const onesPart = s.slice(idx + 1);
  const tens = tensPart === '' ? 1 : LEGAL_DIGIT_MAP[tensPart];
  if (tens === undefined) return null;
  const ones = onesPart === '' ? 0 : LEGAL_DIGIT_MAP[onesPart];
  if (ones === undefined) return null;
  return tens * 10 + ones;
}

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
 * - `heading_too_long`：標題字數過長（一般文件 > 50 字；經文綱目 > 220 字）
 * - `outline_sequence_break`：經文綱目大點（壹貳參）、中點（一二三）、小點（1 2 3）或一般標題編號跳號／倒退
 */
export function detectBlockQualityFlags(
  blocks: TextBlock[],
  category?: DocCategory
): TextBlock[] {
  const isBibleOutline = category === 'bible_outline';
  const maxHeadingLen = isBibleOutline ? 220 : 50;

  let lastMajor: number | null = null;
  let lastMid: number | null = null;
  let lastSmall: number | null = null;
  let lastChapter: number | null = null;
  let lastTopNum: number | null = null;
  const lastSubByTop = new Map<number, number>();

  return blocks.map((block) => {
    // 使用者手動編輯或確認過的區塊清除所有待確認旗標
    if (block.roleSource === 'user') {
      if (!block.flags || block.flags.length === 0) return block;
      const next = { ...block };
      delete next.flags;
      return next;
    }

    const preserved = (block.flags ?? []).filter((f) => !MANAGED_QUALITY_FLAGS.has(f));

    if (block.role === 'noise') {
      if (sameStringArray(block.flags, preserved)) return block;
      if (preserved.length === 0) {
        const next = { ...block };
        delete next.flags;
        return next;
      }
      return { ...block, flags: preserved };
    }

    const nextFlags = [...preserved];
    const trimmed = block.text.trim();

    if (
      (block.role === 'h1' || block.role === 'h2' || block.role === 'h3') &&
      trimmed.length > maxHeadingLen
    ) {
      nextFlags.push('heading_too_long');
    }

    if (isBibleOutline) {
      let seqBreak = false;
      if (block.role === 'h1') {
        const m = trimmed.match(MAJOR_MARKER_RE);
        const n = m ? parseLegalChineseNumber(m[1]) : null;
        if (n !== null) {
          if (lastMajor !== null && n !== lastMajor + 1) {
            seqBreak = true;
          }
          lastMajor = n;
          lastMid = null;
          lastSmall = null;
        }
      } else if (block.role === 'h2') {
        const m = trimmed.match(MID_MARKER_RE);
        const n = m ? parseChineseNumber(m[1]) : null;
        if (n !== null) {
          if (lastMid !== null && n !== lastMid + 1) {
            seqBreak = true;
          }
          lastMid = n;
          lastSmall = null;
        }
      } else if (block.role === 'h3') {
        const m = trimmed.match(SMALL_MARKER_RE);
        const n = m ? Number.parseInt(m[1], 10) : null;
        if (n !== null && n >= 1) {
          if (lastSmall !== null && n !== lastSmall + 1) {
            seqBreak = true;
          }
          lastSmall = n;
        }
      }

      if (seqBreak) {
        nextFlags.push('outline_sequence_break');
      }
    } else if (block.role === 'h1' || block.role === 'h2' || block.role === 'h3') {
      let seqBreak = false;
      const chMatch = trimmed.match(CHAPTER_NUM_RE);
      const subMatch = trimmed.match(DOTTED_SUB_HEADING_RE);
      const topMatch = !subMatch ? trimmed.match(DOTTED_TOP_HEADING_RE) : null;

      if (chMatch) {
        const raw = chMatch[1] || chMatch[2];
        const n = parseChineseNumber(raw);
        if (n !== null) {
          if (lastChapter !== null && n !== lastChapter + 1) {
            seqBreak = true;
          }
          lastChapter = n;
          lastTopNum = null;
          lastSubByTop.clear();
        }
      } else if (subMatch) {
        const parent = Number.parseInt(subMatch[1], 10);
        const sub = Number.parseInt(subMatch[2], 10);
        const prevSub = lastSubByTop.get(parent);
        if (prevSub !== undefined && sub !== prevSub + 1) {
          seqBreak = true;
        }
        lastSubByTop.set(parent, sub);
      } else if (topMatch) {
        const n = Number.parseInt(topMatch[1], 10);
        if (lastTopNum !== null && n !== lastTopNum + 1) {
          seqBreak = true;
        }
        lastTopNum = n;
        lastSubByTop.delete(n);
      }

      if (seqBreak) {
        nextFlags.push('outline_sequence_break');
      }
    }

    if (sameStringArray(block.flags, nextFlags)) return block;
    if (nextFlags.length === 0) {
      const next = { ...block };
      delete next.flags;
      return next;
    }
    return { ...block, flags: nextFlags };
  });
}

/**
 * 取得所有尚未由使用者確認且帶有品質／審計旗標的待確認區塊。
 */
export function getReviewQueueBlocks(blocks: readonly TextBlock[]): TextBlock[] {
  return blocks.filter(
    (block) => block.roleSource !== 'user' && Boolean(block.flags && block.flags.length > 0)
  );
}
