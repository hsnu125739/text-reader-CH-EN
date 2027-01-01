// pdf.ts 解構階段 3（H+I）：建行與橫排／直排頁面還原。
// 自 parsers/pdf.ts H 區（buildHorizontalLines，含上標註號過濾
// isSuperscriptFootnoteDigit）與 I 區（restoreHorizontalPage／
// restoreVerticalPage）逐字搬移（僅加上 export，註解隨程式搬），
// 就近常數 BOPOMOFO_OR_EMPHASIS_RE 一併搬入；直排還原順序、建行
// 分組門檻等調試知識零改變。STRICT_SENTENCE_END_RE／
// LEADING_OUTLINE_NUM_RE 為跨模組共用，置於 ./constants。
import type { DocCategory } from '@reader/shared';
import { isTocLeaderLine } from '../../core/clean/predicates';
import { getPdfLayoutPolicy } from './layout-policy';
import { pickModeKey, quantizeFontSize } from '../../core/structure/style';
import { getBand, isStandalonePageNumber } from './band';
import { LEADING_OUTLINE_NUM_RE, STRICT_SENTENCE_END_RE } from './constants';
import { isDistinctGlyphStyle, pickDominantFontFamily } from './font-style';
import {
  PURE_PAGE_NUM_TOKEN_RE,
  TOC_TAIL_PAGE_NUM_RE,
  computeWideGapMask,
  isTrailingPageNumber,
  joinTokens,
  median,
} from './text-join';
import type { PageData, RawGlyph, RestoredLine } from './types';

const BOPOMOFO_OR_EMPHASIS_RE = /^(?:[\u3105-\u312F\u02CA\u02C7\u02CB\u02D9\s]+|[•·・●○、。]+)$/;

/**
 * 判斷是否為緊貼正文且基準線抬高的上標註號數字（如 `有²話`、`¹生命`、`成為²神的兒女`）。
 * 依相鄰主字而非列平均 Y 判斷，避免跨折行的 `1:12` 等垂直置中標籤誤吸入上標數字。
 */
function isSuperscriptFootnoteDigit(g: RawGlyph, allItems: readonly RawGlyph[], refFontSize: number): boolean {
  if (g.fontSize > refFontSize * 0.72 || !/^\d{1,3}$/.test(g.str.trim())) return false;
  const maxGap = refFontSize * 0.5;
  return allItems.some((anchor) => {
    if (anchor === g || anchor.fontSize < refFontSize * 0.85) return false;
    const leftGap = Math.abs(g.x - (anchor.x + anchor.width));
    const rightGap = Math.abs(anchor.x - (g.x + g.width));
    if (leftGap > maxGap && rightGap > maxGap) return false;
    const dy = g.y - anchor.y;
    return dy >= anchor.fontSize * 0.25 && dy <= anchor.fontSize * 0.85;
  });
}

/**
 * 將一組同欄橫排 glyph 依 Y 座標分行並於行內由左至右組合成文字行。
 */
export function buildHorizontalLines(
  items: RawGlyph[],
  pageNumber: number,
  pageWidth: number,
  pageHeight: number,
  colId: number,
  medianFontSize: number,
  category: DocCategory
): RestoredLine[] {
  if (items.length === 0) return [];
  const filteredItems = items.filter((g) => !isSuperscriptFootnoteDigit(g, items, medianFontSize));
  if (filteredItems.length === 0) return [];
  const yTol = 0.45 * medianFontSize;
  const sorted = [...filteredItems].sort((a, b) => b.y - a.y || a.x - b.x);

  const rawRows: { y: number; items: RawGlyph[] }[] = [];
  for (const item of sorted) {
    let target = rawRows.find((r) => Math.abs(r.y - item.y) <= yTol);
    if (!target) {
      target = { y: item.y, items: [] };
      rawRows.push(target);
    }
    target.items.push(item);
    target.y =
      target.items.reduce((sum, g) => sum + g.y, 0) / target.items.length;
  }

  rawRows.sort((a, b) => b.y - a.y);

  const lines: RestoredLine[] = [];
  const yGaps: number[] = [];

  for (let idx = 0; idx < rawRows.length; idx++) {
    const row = rawRows[idx];
    row.items.sort((a, b) => a.x - b.x);

    // 同 Y 列中若水平間距極大（> 3×字級）且字體樣式明顯不同，拆為獨立行避免異物誤黏
    // 例外：列尾純頁碼 token（中／阿數字，≤ 6 字）保留於同行以便偵測無點線目錄的 \t
    const segments: RawGlyph[][] = [[]];
    for (let rIdx = 0; rIdx < row.items.length; rIdx++) {
      const g = row.items[rIdx];
      const currSeg = segments[segments.length - 1];
      if (currSeg.length > 0) {
        const prev = currSeg[currSeg.length - 1];
        const gap = g.x - (prev.x + prev.width);
        const maxFs = Math.max(prev.fontSize, g.fontSize);
        if (gap > maxFs * 3 && isDistinctGlyphStyle(prev, g)) {
          const tailText = row.items
            .slice(rIdx)
            .map((it) => it.str.replace(/\s+/g, ''))
            .join('');
          const isTrailingPageNum =
            tailText.length > 0 && tailText.length <= 6 && PURE_PAGE_NUM_TOKEN_RE.test(tailText);
          if (!isTrailingPageNum) {
            segments.push([g]);
            continue;
          }
        }
      }
      currSeg.push(g);
    }

    for (const seg of segments) {
      let text = '';
      let charWeightSum = 0;
      let boldChars = 0;
      const fontSizeWeights = new Map<number, number>();
      const colorWeights = new Map<string, number>();
      const cjkFontWeights = new Map<string, number>();
      const allFontWeights = new Map<string, number>();

      const segGaps: number[] = [];
      for (let gIdx = 1; gIdx < seg.length; gIdx++) {
        segGaps.push(seg[gIdx].x - (seg[gIdx - 1].x + seg[gIdx - 1].width));
      }
      const segRefFontSize = median(seg.map((it) => it.fontSize)) || medianFontSize;
      const wideGapMask = computeWideGapMask(segGaps, segRefFontSize);

      let leadingGapRatio: number | undefined;
      for (let gIdx = 0; gIdx < seg.length; gIdx++) {
        const g = seg[gIdx];
        const token = g.str;
        const gap = gIdx > 0 ? segGaps[gIdx - 1] : 0;
        if (leadingGapRatio === undefined && text && LEADING_OUTLINE_NUM_RE.test(text.trim())) {
          leadingGapRatio = Math.max(0, gap / Math.max(1, g.fontSize));
        }
        text = joinTokens(
          text,
          token,
          gap,
          g.fontSize,
          gIdx > 0 && wideGapMask[gIdx - 1] && isTrailingPageNumber(seg, gIdx)
        );

        const compact = token.replace(/\s+/g, '');
        const chars = compact.length || 1;
        charWeightSum += chars;
        const fsBucket = quantizeFontSize(g.fontSize);
        fontSizeWeights.set(fsBucket, (fontSizeWeights.get(fsBucket) ?? 0) + chars);
        if (g.color) colorWeights.set(g.color, (colorWeights.get(g.color) ?? 0) + chars);
        if (g.isBold) boldChars += chars;
        if (g.fontFamily) {
          allFontWeights.set(g.fontFamily, (allFontWeights.get(g.fontFamily) ?? 0) + chars);
          const cjkCount = (compact.match(/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/g) ?? []).length;
          if (cjkCount > 0) {
            cjkFontWeights.set(g.fontFamily, (cjkFontWeights.get(g.fontFamily) ?? 0) + cjkCount);
          }
        }
      }

      const trimmed = text.trim();
      if (!trimmed) continue;

      const minX = seg[0].x;
      const last = seg[seg.length - 1];
      const lineWidth = Math.max(1, last.x + last.width - minX);
      const modeFontSize = pickModeKey(fontSizeWeights) ?? medianFontSize;
      const modeColor = pickModeKey(colorWeights);
      const segY = seg.reduce((sum, g) => sum + g.y, 0) / seg.length;

      if (lines.length > 0) {
        const gap = lines[lines.length - 1].y - segY;
        if (gap > medianFontSize * 0.5) yGaps.push(gap);
      }

      lines.push({
        text: trimmed,
        pageNumber,
        pageWidth,
        pageHeight,
        x: minX,
        y: segY,
        width: lineWidth,
        fontSize: modeFontSize,
        fontFamily: pickDominantFontFamily(cjkFontWeights, allFontWeights),
        isBold: boldChars >= charWeightSum * 0.5,
        ...(modeColor ? { color: modeColor } : {}),
        weight: charWeightSum,
        colId,
        layout: 'horizontal',
        band: getBand(segY, pageHeight),
        category,
        isParagraphBreak: false,
        isNoise: false,
        ...(leadingGapRatio !== undefined ? { leadingGapRatio } : {}),
      });
    }
  }

  const medianGap = median(yGaps) || medianFontSize * 1.4;
  const isSlideMode = Boolean(getPdfLayoutPolicy(category).styleAwareSlideMerge);
  for (let i = 1; i < lines.length; i++) {
    const gap = lines[i - 1].y - lines[i].y;
    if (gap > 0) {
      const denom = Math.max(1, Math.max(lines[i - 1].fontSize, lines[i].fontSize));
      const ratio = gap / denom;
      lines[i].gapBeforeRatio = ratio;
      lines[i - 1].gapAfterRatio = ratio;
    }
    const isAbsSlideBreak =
      isSlideMode && gap > Math.max(lines[i - 1].fontSize, lines[i].fontSize) * 1.8;
    if ((gap > medianGap * 1.25 && gap - medianGap >= 3) || isAbsSlideBreak) {
      lines[i].isParagraphBreak = true;
    }
  }

  return lines;
}

/**
 * §4.3.4 橫排文字順序還原（隔離 90° 旋轉頁邊浮水印，並偵測垂直空白溝區分單欄／雙欄）。
 */
export function restoreHorizontalPage(
  page: PageData,
  enableTwoColumnSplit: boolean,
  category: DocCategory
): RestoredLine[] {
  const { items: rawItems, pageNumber, height: pageHeight, width: pageWidth } = page;
  if (rawItems.length === 0) return [];

  // 隔離 90° 旋轉文字（如 arXiv 頁邊直向浮水印），避免阻塞雙欄空白溝或黏入橫排正文
  const items = rawItems.filter((it) => !it.isRotatedVertical);
  const rotatedLines: RestoredLine[] = rawItems
    .filter((it) => it.isRotatedVertical)
    .map((it) => ({
      text: it.str.trim(),
      pageNumber,
      pageWidth,
      pageHeight,
      x: it.x,
      y: it.y,
      width: Math.max(it.fontSize, it.width),
      fontSize: it.fontSize,
      fontFamily: it.fontFamily,
      isBold: it.isBold,
      ...(it.color ? { color: it.color } : {}),
      weight: it.str.replace(/\s+/g, '').length || 1,
      colId: 99,
      layout: 'vertical' as const,
      band: 'middle' as const,
      category,
      isParagraphBreak: false,
      isNoise: it.x <= pageWidth * 0.12 || it.x >= pageWidth * 0.88,
    }))
    .filter((l) => l.text.length > 0);

  if (items.length === 0) {
    return rotatedLines;
  }

  const medianFontSize = median(items.map((i) => i.fontSize)) || 12;
  if (!enableTwoColumnSplit) {
    return [
      ...buildHorizontalLines(items, pageNumber, pageWidth, pageHeight, 0, medianFontSize, category),
      ...rotatedLines,
    ];
  }
  const minX = Math.min(...items.map((i) => i.x));
  const maxX = Math.max(...items.map((i) => i.x + i.width));
  const minY = Math.min(...items.map((i) => i.y));
  const maxY = Math.max(...items.map((i) => i.y));
  const contentWidth = maxX - minX;
  const contentHeight = maxY - minY;
  // 1.3 * medianFontSize 涵蓋標準 LaTeX / ACL / IEEE 雙欄論文約 16-17pt 的欄間距
  const minGutterWidth = 1.3 * medianFontSize;

  // 偵測貫穿頁高 >= 50%、寬度 >= 2.2 * medianFontSize 的垂直空白溝
  let bestGutter: {
    x: number;
    yLow: number;
    yHigh: number;
    clearance: number;
    score: number;
  } | null = null;

  if (contentWidth > minGutterWidth * 3 && items.length >= 6) {
    const halfMin = minGutterWidth / 2;
    const scanStart = minX + contentWidth * 0.25;
    const scanEnd = maxX - contentWidth * 0.25;
    const requiredHeight = Math.min(pageHeight * 0.5, Math.max(contentHeight * 0.65, medianFontSize * 4));

    for (let gx = scanStart; gx <= scanEnd; gx += 2) {
      // 找出橫跨此候選空白溝的項目（例如跨欄頂標或底標）
      const blockers = items
        .filter((it) => it.x < gx + halfMin && it.x + it.width > gx - halfMin)
        .sort((a, b) => a.y - b.y);

      // 找出未被阻擋的最大垂直區間
      const intervals: [number, number][] = [];
      let cursor = minY - 1;
      for (const b of blockers) {
        const bBottom = b.y - b.fontSize * 0.5;
        const bTop = b.y + b.fontSize;
        if (bBottom > cursor) {
          intervals.push([cursor, bBottom]);
        }
        cursor = Math.max(cursor, bTop);
      }
      if (maxY + 1 > cursor) {
        intervals.push([cursor, maxY + 1]);
      }

      for (const [yLow, yHigh] of intervals) {
        const spanH = yHigh - yLow;
        if (spanH < requiredHeight) continue;

        const inBand = items.filter((it) => it.y >= yLow && it.y <= yHigh);
        const leftItems = inBand.filter((it) => it.x + it.width <= gx);
        const rightItems = inBand.filter((it) => it.x >= gx);

        if (leftItems.length < 2 || rightItems.length < 2) continue;

        const leftEdge = Math.max(...leftItems.map((it) => it.x + it.width));
        const rightEdge = Math.min(...rightItems.map((it) => it.x));
        const clearance = rightEdge - leftEdge;

        if (clearance >= minGutterWidth) {
          // 優先涵蓋最多雙欄項目與最高垂直範圍，其次才比空白溝寬度
          const score =
            (leftItems.length + rightItems.length) * 10000 +
            spanH * 10 +
            clearance;
          if (!bestGutter || score > bestGutter.score) {
            bestGutter = {
              x: (leftEdge + rightEdge) / 2,
              yLow,
              yHigh,
              clearance,
              score,
            };
          }
        }
      }
    }
  }

  if (!bestGutter) {
    return [
      ...buildHorizontalLines(items, pageNumber, pageWidth, pageHeight, 0, medianFontSize, category),
      ...rotatedLines,
    ];
  }

  // 防誤判：寬字距表格／歌譜排版可能產生貫穿空白溝，透過同列欄內字距與中文延續標點驗證
  const { x: gutterX, yLow, yHigh, clearance } = bestGutter;
  const bandItems = items.filter((it) => it.y >= yLow && it.y <= yHigh);
  const leftCol = bandItems.filter((it) => it.x + it.width / 2 < gutterX);
  const rightCol = bandItems.filter((it) => it.x + it.width / 2 >= gutterX);

  const yTol = 0.45 * medianFontSize;
  const intraGaps: number[] = [];
  let totalColRows = 0;
  for (const colItems of [leftCol, rightCol]) {
    const rows: { y: number; items: RawGlyph[] }[] = [];
    for (const item of colItems) {
      let target = rows.find((r) => Math.abs(r.y - item.y) <= yTol);
      if (!target) {
        target = { y: item.y, items: [] };
        rows.push(target);
      }
      target.items.push(item);
    }
    totalColRows += rows.length;
    for (const row of rows) {
      row.items.sort((a, b) => a.x - b.x);
      for (let i = 1; i < row.items.length; i++) {
        const gap = row.items[i].x - (row.items[i - 1].x + row.items[i - 1].width);
        if (gap > 0) intraGaps.push(gap);
      }
    }
  }
  const medianIntraGap = median(intraGaps);
  // 僅當多數列皆存在寬字距（如歌譜／表格）時才擋下雙欄切分，避免誤傷英文雙欄論文偶發的句間／章節號間距
  if (intraGaps.length >= totalColRows * 0.5 && medianIntraGap > clearance * 0.45) {
    return [
      ...buildHorizontalLines(items, pageNumber, pageWidth, pageHeight, 0, medianFontSize, category),
      ...rotatedLines,
    ];
  }

  const leftPreviewRows = buildHorizontalLines(leftCol, pageNumber, pageWidth, pageHeight, 1, medianFontSize, category);
  const rightPreviewRows = buildHorizontalLines(rightCol, pageNumber, pageWidth, pageHeight, 2, medianFontSize, category);
  if (leftPreviewRows.length < 3 || rightPreviewRows.length < 3) {
    return [
      ...buildHorizontalLines(items, pageNumber, pageWidth, pageHeight, 0, medianFontSize, category),
      ...rotatedLines,
    ];
  }
  const pairedLeftRows = leftPreviewRows.filter((lRow) =>
    rightPreviewRows.some((rRow) => Math.abs(rRow.y - lRow.y) <= yTol)
  );
  const alignedContinuationRows = pairedLeftRows.filter((lRow) =>
    /[，、]$/.test(lRow.text.trimEnd())
  ).length;
  // 右欄若多數為與左欄同列的純頁碼（無點線橫排目錄），不得誤切為雙欄
  const pageNumRightRows = pairedLeftRows.filter((lRow) => {
    const rRow = rightPreviewRows.find((r) => Math.abs(r.y - lRow.y) <= yTol);
    return rRow !== undefined && TOC_TAIL_PAGE_NUM_RE.test(rRow.text.replace(/\s+/g, ''));
  }).length;
  if (
    pairedLeftRows.length > 0 &&
    (alignedContinuationRows / pairedLeftRows.length >= 0.4 ||
      (pairedLeftRows.length >= 2 && pageNumRightRows / pairedLeftRows.length >= 0.7))
  ) {
    return [
      ...buildHorizontalLines(items, pageNumber, pageWidth, pageHeight, 0, medianFontSize, category),
      ...rotatedLines,
    ];
  }

  // 雙欄順序：跨欄頂標優先 → 左欄由上至下 → 右欄由上至下 → 跨欄底標
  // 每個區段賦予遞增的內部 subPage；左右欄正規化 X 與欄寬以修正欄內置中／縮排基準，並保留實體 Y／pageHeight 以維持頁眉頁腳 band 判定
  const topSpan = items.filter((it) => it.y > yHigh);
  const bottomSpan = items.filter((it) => it.y < yLow);

  const normalizeColItems = (colItems: RawGlyph[]): { items: RawGlyph[]; width: number } => {
    const pad = medianFontSize * 0.5;
    const lo = Math.min(...colItems.map((it) => it.x));
    const hi = Math.max(...colItems.map((it) => it.x + it.width));
    const baseX = Math.max(0, lo - pad);
    return {
      items: colItems.map((it) => ({ ...it, x: it.x - baseX })),
      width: Math.max(medianFontSize * 2, hi + pad - baseX),
    };
  };

  let subIdx = 0;
  const tagSubPage = (colLines: RestoredLine[]): RestoredLine[] => {
    if (colLines.length === 0) return colLines;
    const idx = subIdx++;
    for (const l of colLines) l.subPage = idx;
    return colLines;
  };

  const topLines = tagSubPage(
    buildHorizontalLines(topSpan, pageNumber, pageWidth, pageHeight, 0, medianFontSize, category)
  );
  const leftNorm = normalizeColItems(leftCol);
  const leftLines = tagSubPage(
    buildHorizontalLines(leftNorm.items, pageNumber, leftNorm.width, pageHeight, 1, medianFontSize, category)
  );
  const rightNorm = normalizeColItems(rightCol);
  const rightLines = tagSubPage(
    buildHorizontalLines(rightNorm.items, pageNumber, rightNorm.width, pageHeight, 2, medianFontSize, category)
  );
  const bottomLines = tagSubPage(
    buildHorizontalLines(bottomSpan, pageNumber, pageWidth, pageHeight, 3, medianFontSize, category)
  );

  return [...topLines, ...leftLines, ...rightLines, ...bottomLines, ...rotatedLines];
}

/**
 * §4.3.3 直排文字順序還原：
 * 依 X 座標分欄（容差 0.6 * medianFontSize），欄序由右至左（降冪），欄內由上至下（PDF Y 降冪）。
 */
export function restoreVerticalPage(
  page: PageData,
  category: DocCategory,
  isSubPage = false
): RestoredLine[] {
  const { items, pageNumber, width: pageWidth, height: pageHeight } = page;
  if (items.length === 0) return [];

  const medianFontSize = median(items.map((i) => i.fontSize)) || 12;

  // 先抽離頂/底 10% 的獨立頁碼，並過濾細小直排注音／著重號避免重複唸
  // 直排書頁眉／頁腳常位於左右邊緣（fontSize 明顯較小），先算主體字級作為邊緣判斷基準
  const bodySizeEst = median(items.map((i) => i.fontSize)) || medianFontSize;
  const bandItems: RawGlyph[] = [];
  const bodyItems: RawGlyph[] = [];
  for (const item of items) {
    const band = getBand(item.y, pageHeight);
    if ((band === 'top' || band === 'bottom') && isStandalonePageNumber(item.str, band)) {
      bandItems.push(item);
    } else if (
      item.fontSize <= medianFontSize * 0.58 &&
      BOPOMOFO_OR_EMPHASIS_RE.test(item.str)
    ) {
      continue;
    } else {
      bodyItems.push(item);
    }
  }

  const xTol = 0.6 * medianFontSize;
  const sortedByX = [...bodyItems].sort((a, b) => b.x - a.x || b.y - a.y);

  const columns: { centerX: number; items: RawGlyph[] }[] = [];
  for (const item of sortedByX) {
    let target = columns.find((c) => Math.abs(c.centerX - item.x) <= xTol);
    if (!target) {
      target = { centerX: item.x, items: [] };
      columns.push(target);
    }
    target.items.push(item);
    target.centerX =
      target.items.reduce((sum, g) => sum + g.x, 0) / target.items.length;
  }

  // 欄序：由右至左（X 降冪）
  columns.sort((a, b) => b.centerX - a.centerX);

  const colLines: RestoredLine[] = [];
  const colGaps: number[] = [];

  for (const col of columns) {
    // 欄內：由上至下（PDF Y 降冪）
    col.items.sort((a, b) => b.y - a.y);

    let text = '';
    let charWeightSum = 0;
    let boldChars = 0;
    const fontSizeWeights = new Map<number, number>();
    const colorWeights = new Map<string, number>();
    const cjkFontWeights = new Map<string, number>();
    const allFontWeights = new Map<string, number>();

    const colItemGaps: number[] = [];
    for (let gIdx = 1; gIdx < col.items.length; gIdx++) {
      const prev = col.items[gIdx - 1];
      const curr = col.items[gIdx];
      colItemGaps.push(Math.max(0, prev.y - curr.y - curr.fontSize));
    }
    const colRefFontSize = median(col.items.map((it) => it.fontSize)) || medianFontSize;
    const wideGapMask = computeWideGapMask(colItemGaps, colRefFontSize);

    for (let gIdx = 0; gIdx < col.items.length; gIdx++) {
      const g = col.items[gIdx];
      const gap = gIdx > 0 ? colItemGaps[gIdx - 1] : 0;
      text = joinTokens(
        text,
        g.str,
        gap,
        g.fontSize,
        gIdx > 0 && wideGapMask[gIdx - 1] && isTrailingPageNumber(col.items, gIdx)
      );

      const compact = g.str.replace(/\s+/g, '');
      const chars = compact.length || 1;
      charWeightSum += chars;
      const fsBucket = quantizeFontSize(g.fontSize);
      fontSizeWeights.set(fsBucket, (fontSizeWeights.get(fsBucket) ?? 0) + chars);
      if (g.color) colorWeights.set(g.color, (colorWeights.get(g.color) ?? 0) + chars);
      if (g.isBold) boldChars += chars;
      if (g.fontFamily) {
        allFontWeights.set(g.fontFamily, (allFontWeights.get(g.fontFamily) ?? 0) + chars);
        const cjkCount = (compact.match(/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/g) ?? []).length;
        if (cjkCount > 0) {
          cjkFontWeights.set(g.fontFamily, (cjkFontWeights.get(g.fontFamily) ?? 0) + cjkCount);
        }
      }
    }

    const trimmed = text.trim();
    if (!trimmed) continue;

    if (colLines.length > 0) {
      const gap = colLines[colLines.length - 1].x - col.centerX;
      if (gap > 0) colGaps.push(gap);
    }

    const topY = col.items[0].y;
    const bottomY = col.items[col.items.length - 1].y;
    const modeFontSize = pickModeKey(fontSizeWeights) ?? medianFontSize;
    const modeColor = pickModeKey(colorWeights);
    const isSmallMarginCol =
      !isSubPage &&
      pageWidth > 0 &&
      modeFontSize <= bodySizeEst * 0.85 &&
      !(isTocLeaderLine(trimmed) && !trimmed.includes('\t')) &&
      (col.centerX >= pageWidth * 0.82 || col.centerX <= pageWidth * 0.18);
    const colBand: 'top' | 'bottom' | 'middle' = isSmallMarginCol
      ? col.centerX >= pageWidth * 0.82
        ? 'top'
        : 'bottom'
      : 'middle';

    colLines.push({
      text: trimmed,
      pageNumber,
      pageWidth,
      pageHeight,
      x: col.centerX,
      y: topY,
      width: Math.max(modeFontSize, topY - bottomY + modeFontSize),
      fontSize: modeFontSize,
      fontFamily: pickDominantFontFamily(cjkFontWeights, allFontWeights),
      isBold: boldChars >= charWeightSum * 0.5,
      ...(modeColor ? { color: modeColor } : {}),
      weight: charWeightSum,
      colId: 0,
      layout: 'vertical',
      band: colBand,
      category,
      isParagraphBreak: false,
      isNoise: false,
    });
  }

  // 偵測大欄距或相較前欄突然低格（段首縮排，排除連續同樣低格的讀經／引文續欄）插入段落邊界
  const medianGap = median(colGaps) || medianFontSize * 1.5;

  for (let i = 1; i < colLines.length; i++) {
    const prev = colLines[i - 1];
    const curr = colLines[i];
    const gap = prev.x - curr.x;
    if (gap > 0) {
      const ratio = gap / Math.max(1, Math.max(prev.fontSize, curr.fontSize));
      curr.gapBeforeRatio = ratio;
      prev.gapAfterRatio = ratio;
    }
    const prevEndedSentence = STRICT_SENTENCE_END_RE.test(prev.text.trimEnd());
    const isHangingContinuation =
      !prevEndedSentence &&
      Math.abs(curr.fontSize - prev.fontSize) <= 1 &&
      prev.width >= pageHeight * 0.6;
    const isNewlyIndented =
      curr.band === 'middle' &&
      prev.band === 'middle' &&
      prev.y - curr.y >= medianFontSize * 1.2 &&
      !isHangingContinuation;
    if (gap > medianGap * 1.8 || isNewlyIndented || prev.band !== curr.band) {
      curr.isParagraphBreak = true;
    }
  }

  // 附加抽離出來的頂/底頁碼，交給 §4.3.5 標記為 noise
  const noiseLines = buildHorizontalLines(
    bandItems,
    pageNumber,
    pageWidth,
    pageHeight,
    99,
    medianFontSize,
    category
  );

  return [...colLines, ...noiseLines];
}
