/// <reference types="vite/client" />
import type {
  BlockRole,
  ImportProgress,
  LayoutDirection,
  ParseResult,
  TextBlock,
} from '@reader/shared';
import type * as PdfjsType from 'pdfjs-dist';
import pdfjsWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { applyRuleCleaner, CHAPTER_HEADING_RE } from '../core/cleaner';
import { stripFileExtension } from './txt';

const SCANNED_PDF_ERROR =
  '此 PDF 疑似為掃描圖片檔（無內嵌文字層），目前不支援 OCR，請改用可選取文字的 PDF 或其他格式。';

const CJK_CHAR_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;
const SENTENCE_END_RE = /[。！？…!?.;:]$/;
const HEADING_DISALLOWED_END_RE = /[。！？!?.]$/;

interface RawGlyph {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize: number;
  isRotatedVertical: boolean;
  isBold: boolean;
}

interface PageData {
  pageNumber: number;
  width: number;
  height: number;
  items: RawGlyph[];
}

interface PageLine {
  text: string;
  pageNumber: number;
  pageHeight: number;
  x: number;
  y: number;
  width: number;
  fontSize: number;
  isBold: boolean;
  colId: number;
  layout: 'horizontal' | 'vertical';
  band: 'top' | 'bottom' | 'middle';
  isParagraphBreak: boolean;
  isNoise: boolean;
}

type PdfjsModule = typeof PdfjsType;

let pdfjsPromise: Promise<PdfjsModule> | null = null;

async function getPdfjs(): Promise<PdfjsModule> {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      if (import.meta.env.MODE === 'test') {
        const legacy = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as PdfjsModule;
        return legacy;
      }
      const mod = await import('pdfjs-dist');
      if (!mod.GlobalWorkerOptions.workerSrc) {
        mod.GlobalWorkerOptions.workerSrc = pdfjsWorkerUrl;
      }
      return mod;
    })();
  }
  return pdfjsPromise;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function isStandalonePageNumber(text: string, band: 'top' | 'bottom' | 'middle'): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/^[-–—·•]\s*\d+\s*[-–—·•]$/.test(t)) return true;
  if (/^\d+\s*\/\s*\d+$/.test(t)) return true;
  if (/^第\s*\d+\s*[頁页]$/.test(t)) return true;
  if (/^(?:Page|P\.?)\s*\d+(?:\s*(?:of|\/)\s*\d+)?$/i.test(t)) return true;
  if ((band === 'top' || band === 'bottom') && /^\d{1,5}$/.test(t)) return true;
  return false;
}

function getBand(y: number, pageHeight: number): 'top' | 'bottom' | 'middle' {
  if (pageHeight <= 0) return 'middle';
  if (y >= pageHeight * 0.9) return 'top';
  if (y <= pageHeight * 0.1) return 'bottom';
  return 'middle';
}

function joinTokens(prev: string, next: string, gap: number, fontSize: number): string {
  if (!prev) return next;
  if (!next) return prev;
  const lastChar = prev[prev.length - 1];
  const firstChar = next[0];
  if (/\s/.test(lastChar) || /\s/.test(firstChar)) {
    return `${prev}${next}`;
  }
  if (CJK_CHAR_RE.test(lastChar) && CJK_CHAR_RE.test(firstChar)) {
    return gap > fontSize * 0.8 ? `${prev} ${next}` : `${prev}${next}`;
  }
  return gap > fontSize * 0.15 ? `${prev} ${next}` : `${prev}${next}`;
}

function joinLinesSmart(prevText: string, nextText: string): string {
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
  if (CJK_CHAR_RE.test(lastChar) && CJK_CHAR_RE.test(firstChar)) {
    return `${left}${right}`;
  }
  return `${left} ${right}`;
}

/**
 * §4.3.2 逐頁判定直排 / 橫排：
 * 結合旋轉矩陣、相鄰位移向量（|dy| > |dx| * 1.4 vs |dx| > |dy| * 1.4）與軸向群聚度驗證（colRun vs rowRun）。
 */
function detectPageLayout(page: PageData): 'horizontal' | 'vertical' {
  const { items, height } = page;
  if (items.length === 0) return 'horizontal';

  // 排除頂/底 10% 孤立頁碼以免干擾方向判斷
  const filtered = items.filter((item) => {
    const band = getBand(item.y, height);
    return !isStandalonePageNumber(item.str, band);
  });
  const active = filtered.length >= 4 ? filtered : items;
  const medianFontSize = median(active.map((i) => i.fontSize)) || 12;

  let verticalVotes = 0;
  let horizontalVotes = 0;

  // 1. 旋轉矩陣與多字元橫向字串內部流向
  for (const item of active) {
    const len = item.str.replace(/\s+/g, '').length;
    if (len === 0) continue;
    if (item.isRotatedVertical) {
      verticalVotes += len;
    } else if (len >= 2 && item.width >= item.fontSize * 1.1) {
      horizontalVotes += len - 1;
    }
  }

  // 2. 相鄰位移向量分析
  for (let i = 1; i < active.length; i++) {
    const prev = active[i - 1];
    const curr = active[i];
    const dx = Math.abs(curr.x - prev.x);
    const dy = Math.abs(curr.y - prev.y);
    if (dx < 0.1 && dy < 0.1) continue;
    // 跳過換行／換欄的大幅對角跳躍
    if (dx > medianFontSize * 2 && dy > medianFontSize * 2) continue;

    if (dy > dx * 1.4) {
      verticalVotes++;
    } else if (dx > dy * 1.4) {
      horizontalVotes++;
    }
  }

  // 3. 軸向群聚度驗證（colRun vs rowRun）
  const bucketSize = Math.max(1, 0.6 * medianFontSize);
  const xBuckets = new Map<number, number>();
  const yBuckets = new Map<number, number>();
  let totalChars = 0;

  for (const item of active) {
    const len = item.str.replace(/\s+/g, '').length;
    if (len === 0) continue;
    totalChars += len;

    const xb = Math.round(item.x / bucketSize);
    const yb = Math.round(item.y / bucketSize);

    if (item.isRotatedVertical) {
      xBuckets.set(xb, (xBuckets.get(xb) ?? 0) + len);
      const span = Math.max(1, Math.min(len, Math.round(item.width / bucketSize) || len));
      for (let s = 0; s < span; s++) {
        yBuckets.set(yb - s, (yBuckets.get(yb - s) ?? 0) + len / span);
      }
    } else if (len > 1 && item.width > item.fontSize * 1.1) {
      yBuckets.set(yb, (yBuckets.get(yb) ?? 0) + len);
      const span = Math.max(1, Math.round(item.width / bucketSize));
      for (let s = 0; s < span; s++) {
        xBuckets.set(xb + s, (xBuckets.get(xb + s) ?? 0) + len / span);
      }
    } else {
      xBuckets.set(xb, (xBuckets.get(xb) ?? 0) + len);
      yBuckets.set(yb, (yBuckets.get(yb) ?? 0) + len);
    }
  }

  const colRun = totalChars / Math.max(1, xBuckets.size);
  const rowRun = totalChars / Math.max(1, yBuckets.size);
  const totalVotes = verticalVotes + horizontalVotes;
  const verticalRatio = totalVotes > 0 ? verticalVotes / totalVotes : 0;

  return verticalRatio >= 0.6 && colRun >= rowRun * 1.2 ? 'vertical' : 'horizontal';
}

/**
 * 將一組同欄橫排 glyph 依 Y 座標分行並於行內由左至右組合成文字行。
 */
function buildHorizontalLines(
  items: RawGlyph[],
  pageNumber: number,
  pageHeight: number,
  colId: number,
  medianFontSize: number
): PageLine[] {
  if (items.length === 0) return [];
  const yTol = 0.45 * medianFontSize;
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);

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

  const lines: PageLine[] = [];
  const yGaps: number[] = [];

  for (let idx = 0; idx < rawRows.length; idx++) {
    const row = rawRows[idx];
    row.items.sort((a, b) => a.x - b.x);

    let text = '';
    let prevEnd = 0;
    let charWeightSum = 0;
    let fontSizeSum = 0;
    let boldChars = 0;

    for (const g of row.items) {
      const token = g.str;
      const gap = text ? g.x - prevEnd : 0;
      text = joinTokens(text, token, gap, g.fontSize);
      prevEnd = g.x + g.width;

      const chars = token.replace(/\s+/g, '').length || 1;
      charWeightSum += chars;
      fontSizeSum += g.fontSize * chars;
      if (g.isBold) boldChars += chars;
    }

    const trimmed = text.trim();
    if (!trimmed) continue;

    const minX = row.items[0].x;
    const last = row.items[row.items.length - 1];
    const lineWidth = Math.max(1, last.x + last.width - minX);
    const avgFontSize = charWeightSum > 0 ? fontSizeSum / charWeightSum : medianFontSize;

    if (lines.length > 0) {
      const gap = lines[lines.length - 1].y - row.y;
      if (gap > 0) yGaps.push(gap);
    }

    lines.push({
      text: trimmed,
      pageNumber,
      pageHeight,
      x: minX,
      y: row.y,
      width: lineWidth,
      fontSize: avgFontSize,
      isBold: boldChars >= charWeightSum * 0.5,
      colId,
      layout: 'horizontal',
      band: getBand(row.y, pageHeight),
      isParagraphBreak: false,
      isNoise: false,
    });
  }

  const medianGap = median(yGaps) || medianFontSize * 1.4;
  for (let i = 1; i < lines.length; i++) {
    const gap = lines[i - 1].y - lines[i].y;
    if (gap > medianGap * 1.8) {
      lines[i].isParagraphBreak = true;
    }
  }

  return lines;
}

/**
 * §4.3.4 橫排文字順序還原（偵測垂直空白溝以區分單欄／雙欄）。
 */
function restoreHorizontalPage(page: PageData): PageLine[] {
  const { items, pageNumber, height: pageHeight } = page;
  if (items.length === 0) return [];

  const medianFontSize = median(items.map((i) => i.fontSize)) || 12;
  const minX = Math.min(...items.map((i) => i.x));
  const maxX = Math.max(...items.map((i) => i.x + i.width));
  const minY = Math.min(...items.map((i) => i.y));
  const maxY = Math.max(...items.map((i) => i.y));
  const contentWidth = maxX - minX;
  const contentHeight = maxY - minY;
  const minGutterWidth = 2.2 * medianFontSize;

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
    return buildHorizontalLines(items, pageNumber, pageHeight, 0, medianFontSize);
  }

  // 雙欄順序：跨欄頂標優先 → 左欄由上至下 → 右欄由上至下 → 跨欄底標
  const { x: gutterX, yLow, yHigh } = bestGutter;
  const topSpan = items.filter((it) => it.y > yHigh);
  const bottomSpan = items.filter((it) => it.y < yLow);
  const bandItems = items.filter((it) => it.y >= yLow && it.y <= yHigh);
  const leftCol = bandItems.filter((it) => it.x + it.width / 2 < gutterX);
  const rightCol = bandItems.filter((it) => it.x + it.width / 2 >= gutterX);

  return [
    ...buildHorizontalLines(topSpan, pageNumber, pageHeight, 0, medianFontSize),
    ...buildHorizontalLines(leftCol, pageNumber, pageHeight, 1, medianFontSize),
    ...buildHorizontalLines(rightCol, pageNumber, pageHeight, 2, medianFontSize),
    ...buildHorizontalLines(bottomSpan, pageNumber, pageHeight, 3, medianFontSize),
  ];
}

/**
 * §4.3.3 直排文字順序還原：
 * 依 X 座標分欄（容差 0.6 * medianFontSize），欄序由右至左（降冪），欄內由上至下（PDF Y 降冪）。
 */
function restoreVerticalPage(page: PageData): PageLine[] {
  const { items, pageNumber, height: pageHeight } = page;
  if (items.length === 0) return [];

  const medianFontSize = median(items.map((i) => i.fontSize)) || 12;

  // 先抽離頂/底 10% 的獨立頁碼，避免混入直排正文欄
  const bandItems: RawGlyph[] = [];
  const bodyItems: RawGlyph[] = [];
  for (const item of items) {
    const band = getBand(item.y, pageHeight);
    if ((band === 'top' || band === 'bottom') && isStandalonePageNumber(item.str, band)) {
      bandItems.push(item);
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

  const colLines: PageLine[] = [];
  const colGaps: number[] = [];

  for (const col of columns) {
    // 欄內：由上至下（PDF Y 降冪）
    col.items.sort((a, b) => b.y - a.y);

    let text = '';
    let prevY = 0;
    let charWeightSum = 0;
    let fontSizeSum = 0;
    let boldChars = 0;

    for (const g of col.items) {
      const gap = text ? Math.max(0, prevY - g.y - g.fontSize) : 0;
      text = joinTokens(text, g.str, gap, g.fontSize);
      prevY = g.y;

      const chars = g.str.replace(/\s+/g, '').length || 1;
      charWeightSum += chars;
      fontSizeSum += g.fontSize * chars;
      if (g.isBold) boldChars += chars;
    }

    const trimmed = text.trim();
    if (!trimmed) continue;

    if (colLines.length > 0) {
      const gap = colLines[colLines.length - 1].x - col.centerX;
      if (gap > 0) colGaps.push(gap);
    }

    const topY = col.items[0].y;
    const bottomY = col.items[col.items.length - 1].y;
    const avgFontSize = charWeightSum > 0 ? fontSizeSum / charWeightSum : medianFontSize;

    colLines.push({
      text: trimmed,
      pageNumber,
      pageHeight,
      x: col.centerX,
      y: topY,
      width: Math.max(avgFontSize, topY - bottomY + avgFontSize),
      fontSize: avgFontSize,
      isBold: boldChars >= charWeightSum * 0.5,
      colId: 0,
      layout: 'vertical',
      band: 'middle',
      isParagraphBreak: false,
      isNoise: false,
    });
  }

  // 偵測大欄距或首字低格（段首縮排）插入段落邊界
  const medianGap = median(colGaps) || medianFontSize * 1.5;
  const maxTopY = colLines.length > 0 ? Math.max(...colLines.map((l) => l.y)) : 0;

  for (let i = 1; i < colLines.length; i++) {
    const gap = colLines[i - 1].x - colLines[i].x;
    const isIndented = maxTopY - colLines[i].y >= medianFontSize * 1.6;
    if (gap > medianGap * 1.8 || isIndented) {
      colLines[i].isParagraphBreak = true;
    }
  }

  // 附加抽離出來的頂/底頁碼，交給 §4.3.5 標記為 noise
  const noiseLines = buildHorizontalLines(
    bandItems,
    pageNumber,
    pageHeight,
    99,
    medianFontSize
  );

  return [...colLines, ...noiseLines];
}

/**
 * §4.3.5 跨頁重複頁首／頁尾與獨立頁碼除噪標記。
 */
function markHeaderFooterAndPageNumbers(lines: PageLine[], totalPages: number): void {
  const bandPageSets = new Map<string, Set<number>>();

  for (const line of lines) {
    if (isStandalonePageNumber(line.text, line.band)) {
      line.isNoise = true;
      continue;
    }
    if (line.band === 'top' || line.band === 'bottom') {
      const normalized = line.text.trim().replace(/\d+/g, '{N}');
      if (!normalized) continue;
      const key = `${line.band}:${normalized}`;
      let pages = bandPageSets.get(key);
      if (!pages) {
        pages = new Set<number>();
        bandPageSets.set(key, pages);
      }
      pages.add(line.pageNumber);
    }
  }

  const repeatingKeys = new Set<string>();
  for (const [key, pages] of bandPageSets) {
    if (pages.size >= 3 && pages.size / Math.max(1, totalPages) >= 0.4) {
      repeatingKeys.add(key);
    }
  }

  for (const line of lines) {
    if (line.isNoise) continue;
    if (line.band === 'top' || line.band === 'bottom') {
      const normalized = line.text.trim().replace(/\d+/g, '{N}');
      if (repeatingKeys.has(`${line.band}:${normalized}`)) {
        line.isNoise = true;
      }
    }
  }
}

/**
 * §4.3.7 計算全書有效內文字級眾數 bodySize。
 */
function computeBodyFontSize(lines: PageLine[]): number {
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
 * §4.3.7 依字級眾數判定標題層級。
 */
function classifyPdfHeadingRole(
  text: string,
  fontSize: number,
  isBold: boolean,
  bodySize: number
): BlockRole {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 60) return 'body';
  if (HEADING_DISALLOWED_END_RE.test(trimmed)) return 'body';

  if (fontSize >= bodySize * 1.45) return 'h1';
  if (fontSize >= bodySize * 1.2) return 'h2';
  if (fontSize >= bodySize * 1.08 && (isBold || CHAPTER_HEADING_RE.test(trimmed))) {
    return 'h3';
  }
  return 'body';
}

/**
 * §4.3.6 智慧斷行合併、英文行尾連字號修復與標題區塊輸出。
 */
function assembleBlocks(lines: PageLine[], bodySize: number): TextBlock[] {
  // 計算每種 (page, colId) 的眾數行長（取前 75% 百分位以代表滿行長度）
  const colLengths = new Map<string, number[]>();
  for (const line of lines) {
    if (line.isNoise || line.layout !== 'horizontal') continue;
    const key = `${line.pageNumber}:${line.colId}`;
    let arr = colLengths.get(key);
    if (!arr) {
      arr = [];
      colLengths.set(key, arr);
    }
    arr.push(line.text.length);
  }

  const colRefLen = new Map<string, number>();
  for (const [key, arr] of colLengths) {
    const sorted = [...arr].sort((a, b) => a - b);
    const p75 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.75))];
    colRefLen.set(key, p75);
  }

  const blocks: TextBlock[] = [];
  let seq = 0;

  interface DraftBlock {
    text: string;
    lastLine: PageLine;
    role: BlockRole;
    pageNumber: number;
  }

  let current: DraftBlock | null = null;

  const flush = () => {
    if (!current) return;
    const text = current.text.trim();
    if (text) {
      seq++;
      // 若為合併後的多行短標題，再確認一次字數上限（≤ 60 字）
      const finalRole: BlockRole =
        current.role !== 'body' && current.role !== 'noise' && text.length > 60
          ? 'body'
          : current.role;
      blocks.push({
        id: `b-${String(seq).padStart(3, '0')}`,
        order: seq - 1,
        role: finalRole,
        ruleRole: finalRole,
        text,
        pageNumber: current.pageNumber,
        skipped: finalRole === 'noise',
      });
    }
    current = null;
  };

  for (const line of lines) {
    if (line.isNoise) {
      flush();
      seq++;
      blocks.push({
        id: `b-${String(seq).padStart(3, '0')}`,
        order: seq - 1,
        role: 'noise',
        ruleRole: 'noise',
        text: line.text.trim(),
        pageNumber: line.pageNumber,
        skipped: true,
      });
      continue;
    }

    const lineRole = classifyPdfHeadingRole(
      line.text,
      line.fontSize,
      line.isBold,
      bodySize
    );

    if (!current) {
      current = {
        text: line.text,
        lastLine: line,
        role: lineRole,
        pageNumber: line.pageNumber,
      };
      continue;
    }

    const prevLine = current.lastLine;
    const sameFont =
      Math.abs(line.fontSize - prevLine.fontSize) <= Math.max(1.5, bodySize * 0.12);
    const sameFlow =
      line.layout === prevLine.layout &&
      (line.pageNumber === prevLine.pageNumber
        ? line.colId === prevLine.colId ||
          (line.layout === 'horizontal' && prevLine.colId === 1 && line.colId === 2)
        : true);

    // 標題與正文不合併；同層級短標題若折行則可合併
    if (current.role !== 'body' || lineRole !== 'body') {
      if (
        current.role === lineRole &&
        sameFont &&
        !line.isParagraphBreak &&
        line.pageNumber === prevLine.pageNumber &&
        current.text.length + line.text.length <= 60
      ) {
        current.text = joinLinesSmart(current.text, line.text);
        current.lastLine = line;
      } else {
        flush();
        current = {
          text: line.text,
          lastLine: line,
          role: lineRole,
          pageNumber: line.pageNumber,
        };
      }
      continue;
    }

    // 正文智慧斷行合併
    const isHyphenWrap =
      /[A-Za-z]-$/.test(prevLine.text.trimEnd()) && /^[a-z]/.test(line.text.trimStart());
    const prevEndsSentence = SENTENCE_END_RE.test(prevLine.text.trimEnd());
    const refLen = colRefLen.get(`${prevLine.pageNumber}:${prevLine.colId}`) ?? 0;
    const prevNearFullLine =
      line.layout === 'vertical'
        ? !line.isParagraphBreak
        : refLen === 0 || prevLine.text.length >= refLen * 0.75;

    const shouldMerge =
      sameFlow &&
      sameFont &&
      !line.isParagraphBreak &&
      (isHyphenWrap || (!prevEndsSentence && prevNearFullLine));

    if (shouldMerge) {
      current.text = joinLinesSmart(current.text, line.text);
      current.lastLine = line;
    } else {
      flush();
      current = {
        text: line.text,
        lastLine: line,
        role: lineRole,
        pageNumber: line.pageNumber,
      };
    }
  }

  flush();
  return applyRuleCleaner(blocks);
}

/**
 * 解析本機 PDF 檔案（含掃描版偵測、直／橫排判定與還原、雙欄、頁首頁尾除噪、連字號修復與字級標題偵測）。
 */
export async function parsePdfFile(
  buffer: ArrayBuffer,
  fileName: string,
  onProgress?: (p: ImportProgress) => void
): Promise<ParseResult> {
  const pdfjs = await getPdfjs();
  const data = new Uint8Array(buffer.slice(0));

  const loadingTask = pdfjs.getDocument({
    data,
    disableFontFace: true,
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: 0,
  });

  const pdfDoc = await loadingTask.promise;

  try {
    const numPages = pdfDoc.numPages;
    const pages: PageData[] = [];
    let totalEffectiveChars = 0;

    for (let pageNum = 1; pageNum <= numPages; pageNum++) {
      onProgress?.({
        stage: 'parsing',
        message: `正在解析 PDF 第 ${pageNum} / ${numPages} 頁…`,
        current: pageNum,
        total: numPages,
      });

      const page = await pdfDoc.getPage(pageNum);
      const viewport = page.getViewport({ scale: 1 });
      const textContent = await page.getTextContent();
      const styles = textContent.styles as Record<
        string,
        { fontFamily?: string; vertical?: boolean }
      >;

      const items: RawGlyph[] = [];
      for (const raw of textContent.items) {
        if (!('str' in raw) || !raw.str) continue;
        const cleanStr = raw.str.replace(/\u0000/g, '');
        if (cleanStr.trim().length === 0) continue;

        const [a, b, c, d, tx, ty] = raw.transform;
        const fontSize =
          Math.hypot(a, b) || Math.hypot(c, d) || Math.abs(raw.height) || 12;
        const style = styles?.[raw.fontName];
        const isRotatedVertical =
          Boolean(style?.vertical) ||
          Math.abs(b) + Math.abs(c) > (Math.abs(a) + Math.abs(d)) * 1.2;

        const fontDescriptor = `${raw.fontName ?? ''} ${style?.fontFamily ?? ''}`.toLowerCase();
        const isBold = /bold|black|heavy|semibold|demi|medi/.test(fontDescriptor);

        const width =
          raw.width > 0
            ? raw.width
            : isRotatedVertical
              ? fontSize
              : fontSize * cleanStr.length * 0.55;
        const height = raw.height > 0 ? raw.height : fontSize;

        totalEffectiveChars += cleanStr.replace(/\s+/g, '').length;
        items.push({
          str: cleanStr,
          x: tx,
          y: ty,
          width,
          height,
          fontSize,
          isRotatedVertical,
          isBold,
        });
      }

      pages.push({
        pageNumber: pageNum,
        width: viewport.width,
        height: viewport.height,
        items,
      });
    }

    // §4.3.1 掃描版 PDF 偵測
    const avgCharsPerPage = totalEffectiveChars / Math.max(1, numPages);
    if (totalEffectiveChars < 30 || avgCharsPerPage < 15) {
      throw new Error(SCANNED_PDF_ERROR);
    }

    // §4.3.2 ~ §4.3.4 逐頁方向判定與閱讀順序還原
    const pageLayouts: ('horizontal' | 'vertical')[] = [];
    const allLines: PageLine[] = [];

    for (const page of pages) {
      if (page.items.length === 0) continue;
      const layout = detectPageLayout(page);
      pageLayouts.push(layout);
      const restored =
        layout === 'vertical'
          ? restoreVerticalPage(page)
          : restoreHorizontalPage(page);
      allLines.push(...restored);
    }

    const hasVertical = pageLayouts.includes('vertical');
    const hasHorizontal = pageLayouts.includes('horizontal');
    const detectedLayout: LayoutDirection =
      hasVertical && hasHorizontal
        ? 'mixed'
        : hasVertical
          ? 'vertical'
          : 'horizontal';

    // §4.3.5 跨頁重複頁首／頁尾與獨立頁碼除噪
    markHeaderFooterAndPageNumbers(allLines, numPages);

    // §4.3.6 ~ §4.3.7 字級眾數、斷行合併、連字號修復與標題偵測
    const bodySize = computeBodyFontSize(allLines);
    const blocks = assembleBlocks(allLines, bodySize);

    // 優先使用 PDF 元資料標題，其次首個 H1，最後檔名
    let metaTitle = '';
    try {
      const meta = await pdfDoc.getMetadata();
      const info = meta?.info as { Title?: unknown } | undefined;
      if (typeof info?.Title === 'string' && info.Title.trim()) {
        metaTitle = info.Title.trim();
      }
    } catch {
      // 忽略缺少 metadata 的 PDF
    }

    const firstH1 = blocks.find((b) => !b.skipped && b.role === 'h1');
    const title = metaTitle || firstH1?.text.slice(0, 60) || stripFileExtension(fileName);

    return {
      title,
      sourceFormat: 'pdf',
      sourceRef: fileName,
      detectedLayout,
      blocks,
    };
  } finally {
    await pdfDoc.destroy();
  }
}
