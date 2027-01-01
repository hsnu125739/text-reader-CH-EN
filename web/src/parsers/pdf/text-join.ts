// pdf.ts 解構階段 2（F）：token／行接合與通用工具（median）。
// 自 parsers/pdf.ts F 區逐字搬移（僅加上 export，註解隨程式搬），
// 接合空白規則等調試知識零改變。CJK_CHAR_RE／LEADING_OUTLINE_NUM_RE
// 為跨模組共用，置於 ./constants。
import { CJK_CHAR_RE, LEADING_OUTLINE_NUM_RE } from './constants';
import type { RawGlyph } from './types';

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

const CJK_OR_PUNCT_RE =
  /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF，。！？；：、（）「」『』《》【】—…]/;

export const PURE_PAGE_NUM_TOKEN_RE = /^[\d一二三四五六七八九十百零○〇]+$/;
export const TOC_TAIL_PAGE_NUM_RE = /^(?:\d{1,5}|[一二三四五六七八九十百零○〇]{1,5})頁?$/;

export function isTrailingPageNumber(items: readonly RawGlyph[], startIdx: number): boolean {
  let tail = '';
  for (let i = startIdx; i < items.length; i++) {
    tail += items[i].str.replace(/\s+/g, '');
    if (tail.length > 6) return false;
  }
  return TOC_TAIL_PAGE_NUM_RE.test(tail);
}

/**
 * 依同行／同欄所有相鄰間距計算「真空白」遮罩（保留為 \t，供無點線目錄辨識且避免誤傷左右對齊）。
 * - ≥ 2 個間距：gap >= max(p25SmallGap * 2.5, fontSize * 0.8)
 * - 僅 1 個間距：退回絕對門檻 gap >= fontSize * 1.5
 */
export function computeWideGapMask(gaps: number[], fontSize: number): boolean[] {
  if (gaps.length === 0) return [];
  if (gaps.length === 1) return [gaps[0] >= fontSize * 1.5];
  const sorted = gaps.map((g) => Math.max(0, g)).sort((a, b) => a - b);
  const smallGap = sorted[Math.floor((sorted.length - 1) * 0.25)];
  const threshold = Math.max(smallGap * 2.5, fontSize * 0.7);
  return gaps.map((g) => g >= threshold);
}

export function joinTokens(
  prev: string,
  next: string,
  gap: number,
  fontSize: number,
  isWideGap = false
): string {
  if (!prev) return next;
  if (!next) return prev;
  if (isWideGap) {
    const left = prev.trimEnd();
    const right = next.trimStart();
    return left && right ? `${left}\t${right}` : `${prev}${next}`;
  }
  const lastChar = prev[prev.length - 1];
  const firstChar = next[0];
  if (/\s/.test(lastChar) || /\s/.test(firstChar)) {
    return `${prev}${next}`;
  }
  if (CJK_CHAR_RE.test(lastChar) && CJK_CHAR_RE.test(firstChar)) {
    const threshold = LEADING_OUTLINE_NUM_RE.test(prev.trim()) ? fontSize * 0.5 : fontSize * 0.8;
    return gap > threshold ? `${prev} ${next}` : `${prev}${next}`;
  }
  return gap > fontSize * 0.15 ? `${prev} ${next}` : `${prev}${next}`;
}

export function joinLinesSmart(prevText: string, nextText: string): string {
  const left = prevText.trimEnd();
  const right = nextText.trimStart();
  if (!left) return right;
  if (!right) return left;

  // 英文行尾連字號修復：infor- + mation → information
  if (/[A-Za-z]-$/.test(left) && /^[a-z]/.test(right)) {
    return `${left.slice(0, -1)}${right}`;
  }

  const lastChar = left[left.length - 1];
  const firstChar = right[0];
  if (CJK_OR_PUNCT_RE.test(lastChar) && CJK_OR_PUNCT_RE.test(firstChar)) {
    return `${left}${right}`;
  }
  return `${left} ${right}`;
}
