import type { DocCategory, TextBlock } from '@reader/shared';
import { parseChineseNumber } from './features';

/** AI 判定低信心門檻初值（待黃金測試集校準微調） */
export const LOW_CONFIDENCE_THRESHOLD = 0.72;

/** 待確認區塊審計旗標的繁體中文說明標籤 */
export const BLOCK_FLAG_LABELS: Record<string, string> = {
  low_confidence: 'AI 判定信心偏低',
  ai_rule_disagree: 'AI 與規則判定不一致',
  none_answer: 'AI 無法確定角色',
  outline_sequence_break: '綱目編號序列不連續',
  heading_too_long: '標題文字過長',
};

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
 * 針對非雜訊區塊計算確定性品質旗標（不覆寫既有 AI 旗標 `none_answer` / `ai_rule_disagree`）：
 * - `low_confidence`：`roleSource === 'ai'` 且 `roleConfidence < LOW_CONFIDENCE_THRESHOLD`
 * - `heading_too_long`：標題字數過長（一般文件 > 50 字；經文綱目 > 220 字）
 * - `outline_sequence_break`：經文綱目大點（壹貳參）、中點（一二三）、小點（1 2 3）跳號或倒退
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
    const preserved = (block.flags ?? []).filter((f) => !MANAGED_QUALITY_FLAGS.has(f));

    if (block.role === 'noise' || block.roleSource === 'user') {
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
      block.roleSource === 'ai' &&
      block.roleConfidence !== undefined &&
      block.roleConfidence < LOW_CONFIDENCE_THRESHOLD
    ) {
      nextFlags.push('low_confidence');
    }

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
