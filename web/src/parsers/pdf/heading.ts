// pdf.ts 解構階段 3（K）：內文字級、置中表格列正規化、標題角色、
// 對齊與主導類別判定。
// 自 parsers/pdf.ts K 區逐字搬移（僅加上 export，註解隨程式搬），
// 標題判定門檻與分支順序等調試知識零改變。SENTENCE_END_RE／
// STRICT_SENTENCE_END_RE／HEADING_DISALLOWED_END_RE／
// HEADING_DISALLOWED_END_ALLOW_Q_RE／LIST_ITEM_START_RE 為跨模組
// 共用（assembleBlocks 亦用，階段 5 搬移），置於 ./constants。
// isLineMutedColor 原位於本區段內，唯一使用者為除噪邏輯，已隨
// 階段 3（J）搬入 ./noise。
import type { BlockAlignment, BlockRole, DocCategory } from '@reader/shared';
import { CHAPTER_HEADING_RE } from '../../core/clean/predicates';
import { BIBLE_VERSE_LINE_RE } from '../../domain/bible';
import { matchStandaloneLabel } from '../../domain/label-patterns';
import { getPdfLayoutPolicy } from './layout-policy';
import { isFakeHeading } from '../../core/structure/hierarchy';
import { isStyleCompatible } from '../../core/structure/style';
import {
  HEADING_DISALLOWED_END_ALLOW_Q_RE,
  HEADING_DISALLOWED_END_RE,
  LIST_ITEM_START_RE,
  SENTENCE_END_RE,
  STRICT_SENTENCE_END_RE,
} from './constants';
import { lineStyleView } from './font-style';
import { joinLinesSmart } from './text-join';
import type { AssembleInputLine, NoisedLine, PageData, PageLine } from './types';

/**
 * §4.3.7 計算全書有效內文字級眾數 bodySize。
 */
export function computeBodyFontSize(lines: PageLine[]): number {
  const buckets = new Map<number, number>();
  for (const line of lines) {
    if (line.isNoise) continue;
    const rounded = Math.round(line.fontSize * 2) / 2;
    const weight = line.text.replace(/\s+/g, '').length || 1;
    buckets.set(rounded, (buckets.get(rounded) ?? 0) + weight);
  }

  let bodySize = 12;
  let maxWeight = -1;
  for (const [size, weight] of buckets) {
    if (weight > maxWeight) {
      maxWeight = weight;
      bodySize = size;
    }
  }
  return bodySize;
}

/**
 * 單筆兜底（標號歸位）：修正表格左欄垂直置中標號（如聖經節數
 * 2:7、2:10）夾在右欄折行之間的問題——將標號歸回行首，並將
 * 右欄兩行合併成完整一句。成欄（≥2）者已由 restore 窄欄歸位
 * 處理，此處只收單筆形狀；補樣式檢核（中間行須為獨立標號，
 * domain/label-patterns），且受 layout-policy 排除法管
 * （僅 sheet_music 關閉）。合併行標 isParagraphBreak 強制段首
 * 切塊，不與前段黏連。
 */
export function normalizeCenteredTableRows(lines: NoisedLine[]): AssembleInputLine[] {
  const result: PageLine[] = [];
  let i = 0;
  while (i < lines.length) {
    if (i + 2 < lines.length) {
      const prev = lines[i];
      const mid = lines[i + 1];
      const next = lines[i + 2];
      const samePageH =
        prev.pageNumber === mid.pageNumber &&
        mid.pageNumber === next.pageNumber &&
        prev.category === mid.category &&
        mid.category === next.category &&
        prev.layout === 'horizontal' &&
        mid.layout === 'horizontal' &&
        next.layout === 'horizontal' &&
        !prev.isNoise &&
        !mid.isNoise &&
        !next.isNoise;

      const isCenteredLabel =
        samePageH &&
        Boolean(getPdfLayoutPolicy(mid.category).fixCenteredTableLabels) &&
        matchStandaloneLabel(mid.text) !== null &&
        mid.x + mid.width < prev.x - prev.fontSize * 0.5 &&
        Math.abs(prev.x - next.x) <= prev.fontSize * 0.8 &&
        prev.y > mid.y &&
        mid.y > next.y &&
        prev.y - next.y <= prev.fontSize * 2.4 &&
        !SENTENCE_END_RE.test(prev.text.trimEnd()) &&
        Math.abs(prev.fontSize - next.fontSize) <= 1.5;

      if (isCenteredLabel) {
        result.push({
          ...prev,
          text: `${mid.text.trim()} ${joinLinesSmart(prev.text, next.text)}`,
          x: mid.x,
          y: prev.y,
          width: Math.max(prev.x + prev.width, next.x + next.width) - mid.x,
          isParagraphBreak: true,
        });
        i += 3;
        continue;
      }
    }
    result.push(lines[i]);
    i++;
  }
  return result;
}

/**
 * §4.3.7 依字級眾數、粗細、顏色與上下句樣式指紋判定標題角色。
 */
export function classifyPdfHeadingRole(
  line: PageLine,
  bodySize: number,
  allowQuestionHeading = false,
  prevLine?: PageLine,
  nextLine?: PageLine,
  hasBoldContrast = false
): BlockRole {
  const trimmed = line.text.trim();
  if (!trimmed || trimmed.length > 60 || isFakeHeading(trimmed, line.fontSize, bodySize)) {
    return 'body';
  }
  const endRe = allowQuestionHeading
    ? HEADING_DISALLOWED_END_ALLOW_Q_RE
    : HEADING_DISALLOWED_END_RE;
  if (endRe.test(trimmed)) return 'body';

  // 若前後句為同頁、同樣式、正常行距的長正文，抑制短斷行誤升格為 heading（如「第四節以『然而神』開頭…」）
  const isChapter = CHAPTER_HEADING_RE.test(trimmed);
  if (!isChapter && line.fontSize < bodySize * 1.18) {
    const isNeighborBody = (nb: PageLine | undefined, gapRatio: number | undefined): boolean => {
      if (!nb || nb.isNoise || nb.pageNumber !== line.pageNumber || nb.layout !== line.layout) {
        return false;
      }
      if (gapRatio !== undefined && gapRatio > 2.2) return false;
      const nbText = nb.text.trim();
      const looksLikeProse =
        nbText.length > 40 || STRICT_SENTENCE_END_RE.test(nbText);
      if (!looksLikeProse) return false;
      return isStyleCompatible(lineStyleView(line), lineStyleView(nb), {
        fontSizeTol: Math.max(0.8, bodySize * 0.08),
      });
    };
    if (
      isNeighborBody(prevLine, line.gapBeforeRatio) ||
      isNeighborBody(nextLine, line.gapAfterRatio)
    ) {
      return 'body';
    }
  }

  if (line.fontSize >= bodySize * 1.2) return 'heading';
  if (line.fontSize >= bodySize * 1.08 && (line.isBold || isChapter)) {
    return 'heading';
  }
  // 同字級獨立粗體短小標（如「讀經」「註解」「討論」「信息選讀：」），須有非粗體對比且相鄰行非同字級粗體
  if (
    hasBoldContrast &&
    line.isBold &&
    line.fontSize >= bodySize * 0.95 &&
    trimmed.length <= 16 &&
    !/[，、；,;]$/.test(trimmed) &&
    !LIST_ITEM_START_RE.test(trimmed) &&
    !BIBLE_VERSE_LINE_RE.test(trimmed)
  ) {
    const isSameSizeBoldNeighbor = (nb: PageLine | undefined): boolean =>
      Boolean(
        nb &&
          !nb.isNoise &&
          nb.pageNumber === line.pageNumber &&
          nb.subPage === line.subPage &&
          nb.colId === line.colId &&
          nb.layout === line.layout &&
          nb.isBold &&
          Math.abs(nb.fontSize - line.fontSize) <= 0.8
      );
    if (!isSameSizeBoldNeighbor(prevLine) && !isSameSizeBoldNeighbor(nextLine)) {
      return 'heading';
    }
  }
  return 'body';
}

export function inferLineAlignment(line: PageLine): BlockAlignment {
  if (line.layout === 'vertical') {
    if (line.pageHeight <= 0) return 'left';
    const topMargin = Math.max(0, line.pageHeight - line.y);
    const bottomMargin = Math.max(0, line.y - line.width);
    const tol = Math.max(line.fontSize * 0.8, line.pageHeight * 0.02);
    if (
      line.width < line.pageHeight * 0.85 &&
      topMargin >= line.pageHeight * 0.08 &&
      Math.abs(topMargin - bottomMargin) <= tol
    ) {
      return 'center';
    }
    if (topMargin >= line.pageHeight * 0.55 && bottomMargin <= line.pageHeight * 0.15) {
      return 'right';
    }
    return 'left';
  }
  if (line.pageWidth <= 0) return 'left';
  const center = line.x + line.width / 2;
  if (
    line.x >= line.pageWidth * 0.1 &&
    Math.abs(center - line.pageWidth / 2) <= line.pageWidth * 0.1 &&
    line.width < line.pageWidth * 0.85
  ) {
    return 'center';
  }
  if (line.x >= line.pageWidth * 0.55 && line.x + line.width >= line.pageWidth * 0.78) {
    return 'right';
  }
  return 'left';
}

export function resolveBlockAlignment(
  firstLine: PageLine,
  lastLine: PageLine,
  nextLine: PageLine | undefined,
  bodyFontSize: number
): BlockAlignment {
  const alignment = inferLineAlignment(firstLine);
  if (
    alignment !== 'center' ||
    !nextLine ||
    nextLine.isNoise ||
    nextLine.pageNumber !== lastLine.pageNumber ||
    nextLine.layout !== lastLine.layout
  ) {
    return alignment;
  }
  const sameStyle = isStyleCompatible(lineStyleView(lastLine), lineStyleView(nextLine), {
    fontSizeTol: Math.max(1.5, bodyFontSize * 0.12),
  });
  const gap =
    lastLine.layout === 'vertical'
      ? Math.abs(lastLine.x - nextLine.x)
      : Math.abs(lastLine.y - nextLine.y);
  const normalSpacing = gap <= Math.max(lastLine.fontSize, nextLine.fontSize) * 2.5;
  if (sameStyle && normalSpacing && inferLineAlignment(nextLine) !== 'center') {
    return 'left';
  }
  return alignment;
}

export function computeDominantCategory(
  nonEmptyPages: PageData[],
  fallback: DocCategory,
  pageCategories?: Record<number, DocCategory>
): DocCategory {
  if (!pageCategories) return fallback;
  const counts = new Map<DocCategory, number>();
  for (const page of nonEmptyPages) {
    const cat = pageCategories[page.pageNumber] ?? fallback;
    counts.set(cat, (counts.get(cat) ?? 0) + 1);
  }
  let best: DocCategory = fallback;
  let bestCount = -1;
  for (const [cat, count] of counts) {
    if (count > bestCount) {
      bestCount = count;
      best = cat;
    }
  }
  return best;
}
