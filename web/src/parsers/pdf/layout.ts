// pdf.ts 解構階段 2（M 前置）＋階段 3（G）：版面方向判定、虛擬切頁、
// Recursive XY-Cut、多欄切分、子頁重排。
// detectPageLayout 原屬 G 區，因階段 2 M 區 extractPdfFingerprintSignature
// 依賴它，提前搬入本檔以避免 sample 反向 import pdf.ts 循環、或以參數
// 注入改變函式簽名；階段 3 其餘 G 區（countEffectiveChars／
// detectRegionLayout／findVerticalMultiColYCut／splitPageIntoRegions／
// reorderSubPagesByContinuity 與就近常數 REGION_LAYOUT_MIN_CHARS）續搬入。
// 自 parsers/pdf.ts 逐字搬移（僅加上 export，註解隨程式搬），
// XY-Cut 門檻、切頁與重排分支等調試知識零改變。
// STRICT_SENTENCE_END_RE 為跨模組共用，置於 ./constants。
import { isStyleCompatible } from '../../core/structure/style';
import { getBand, isStandalonePageNumber } from './band';
import { STRICT_SENTENCE_END_RE } from './constants';
import { lineStyleView } from './font-style';
import { analyzePatternRects } from './pattern-rects';
import {
  analyzeRecursiveCut,
  detectFramedRegions,
  type FramedKind,
} from './recursive-cut';
import { PURE_PAGE_NUM_TOKEN_RE, median } from './text-join';
import type { NoisedLine, PageData, PageLine, RawGlyph } from './types';

/**
 * §4.3.2 逐頁判定直排 / 橫排：
 * 結合旋轉矩陣、相鄰位移向量（|dy| > |dx| * 1.4 vs |dx| > |dy| * 1.4）與軸向群聚度驗證（colRun vs rowRun）。
 */
export function detectPageLayout(page: PageData): 'horizontal' | 'vertical' {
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

const REGION_LAYOUT_MIN_CHARS = 30;

function countEffectiveChars(items: readonly RawGlyph[]): number {
  let sum = 0;
  for (const it of items) sum += it.str.replace(/\s+/g, '').length;
  return sum;
}

/**
 * 逐區判定方向：有效字數達門檻才覆寫 docLayout，避免短橫排註解誤翻整頁。
 */
function detectRegionLayout(
  region: PageData,
  fallbackDocLayout: 'horizontal' | 'vertical'
): 'horizontal' | 'vertical' {
  if (countEffectiveChars(region.items) < REGION_LAYOUT_MIN_CHARS) {
    return fallbackDocLayout;
  }
  return detectPageLayout(region);
}

interface VirtualPageSplitResult {
  regions: {
    page: PageData;
    layout: 'horizontal' | 'vertical';
    subPage?: number;
    /**
     * 修法 C 線框原子標記（table 整表一區塊／image 跳過／text 側欄）：
     * 版面層標記，assemble 尚未消費（避免擴大衝突面改共用型別），
     * 目前由 restore 依 region 內分隔線重判表格原子性把關。
     */
    framedKind?: FramedKind;
  }[];
  topMarginItems: RawGlyph[];
  bottomMarginItems: RawGlyph[];
}

/**
 * 偵測直排區域內「多欄共同出現」的水平斷層（解決雙層直排頁因個別小標凸起吃掉全寬空白溝而漏切的問題）。
 */
function findVerticalMultiColYCut(
  items: readonly RawGlyph[],
  medianFs: number,
  regionHeight: number
): number | null {
  const xTol = 0.6 * medianFs;
  const cols: { centerX: number; items: RawGlyph[] }[] = [];
  for (const it of items) {
    let target = cols.find((c) => Math.abs(c.centerX - it.x) <= xTol);
    if (!target) {
      target = { centerX: it.x, items: [] };
      cols.push(target);
    }
    target.items.push(it);
    target.centerX = target.items.reduce((s, g) => s + g.x, 0) / target.items.length;
  }
  const multiCols = cols.filter((c) => c.items.length >= 4);
  if (multiCols.length < 3) return null;

  const minColGap = Math.max(medianFs * 0.45, 7);
  const gapHits: { midY: number; colIdx: number }[] = [];
  for (let cIdx = 0; cIdx < multiCols.length; cIdx++) {
    const sorted = [...multiCols[cIdx].items].sort((a, b) => b.y - a.y);
    for (let i = 1; i < sorted.length; i++) {
      const upperBottom = sorted[i - 1].y;
      const lowerTop = sorted[i].y + Math.max(sorted[i].fontSize, 1);
      const gap = upperBottom - lowerTop;
      if (gap >= minColGap) {
        gapHits.push({ midY: (upperBottom + lowerTop) / 2, colIdx: cIdx });
      }
    }
  }
  if (gapHits.length < 3) return null;

  // 群聚相近 Y 座標的欄內斷層（容差 24pt，涵蓋個別小標凸起偏移）
  gapHits.sort((a, b) => a.midY - b.midY);
  let bestMidYs: number[] = [];
  let bestColCount = 0;
  let curMidYs: number[] = [gapHits[0].midY];
  let curCols = new Set<number>([gapHits[0].colIdx]);
  for (let i = 1; i <= gapHits.length; i++) {
    if (
      i < gapHits.length &&
      gapHits[i].midY - curMidYs[curMidYs.length - 1] <= Math.max(medianFs * 1.4, 24)
    ) {
      curMidYs.push(gapHits[i].midY);
      curCols.add(gapHits[i].colIdx);
    } else {
      if (curCols.size > bestColCount) {
        bestColCount = curCols.size;
        bestMidYs = curMidYs;
      }
      if (i < gapHits.length) {
        curMidYs = [gapHits[i].midY];
        curCols = new Set<number>([gapHits[i].colIdx]);
      }
    }
  }

  if (bestColCount < Math.max(3, Math.ceil(multiCols.length * 0.6))) {
    return null;
  }
  const cutY = median(bestMidYs);
  const topCount = items.filter((it) => it.y + it.fontSize * 0.5 >= cutY).length;
  const botCount = items.length - topCount;
  if (topCount < 15 || botCount < 15) return null;
  const minY = Math.min(...items.map((it) => it.y));
  const maxY = Math.max(...items.map((it) => it.y + Math.max(it.fontSize, 1)));
  if (maxY - cutY < regionHeight * 0.1 || cutY - minY < regionHeight * 0.1) return null;
  return cutY;
}

/**
 * Recursive XY-Cut 遞迴矩形切頁：
 * 1. 先依實體頁 height 隔離頁眉頁腳（極端上下 6% 或頂／底 10% 偏小／獨立頁碼），維持跨頁去噪與奇偶頁碼。
 * 2. 優先以 opList 水平／垂直分隔線切開（右導言｜左正文、左橫方框｜右直正文、上橫導言—下直正文），
 *    再以全寬 Y 軸空白溝與直排多欄共同斷層（抗小標凸起）切開雙層直排頁。
 * 3. 嚴格依切割樹輸出順序（橫切：上→下；直切：直排右→左、橫排左→右），各葉節點正規化座標後各自判定方向。
 */
export function splitPageIntoRegions(
  page: PageData,
  docLayout: 'horizontal' | 'vertical',
  options?: {
    /**
     * 類別排除法（歌譜不切）：呼叫端應傳入
     * getPdfLayoutPolicy(category).enableTwoColumnSplit；
     * 未傳入時遞迴切分以記譜啟發式＋四護欄把關，restore 層
     * 仍以政策最終把關（雙欄 A 排除法）。
     */
    enableTwoColumnSplit?: boolean;
  }
): VirtualPageSplitResult {
  const wholeLayout = detectRegionLayout(page, docLayout);
  const singleResult: VirtualPageSplitResult = {
    regions: [{ page, layout: wholeLayout }],
    topMarginItems: [],
    bottomMarginItems: [],
  };
  if (page.items.length < 20 || page.height <= 0) return singleResult;

  const medianFs = median(page.items.map((i) => i.fontSize)) || 12;
  const topMarginItems: RawGlyph[] = [];
  const bottomMarginItems: RawGlyph[] = [];
  const bodyItems: RawGlyph[] = [];

  for (const item of page.items) {
    const band = getBand(item.y, page.height);
    const isExtremeMargin =
      (item.y >= page.height * 0.94 || item.y <= page.height * 0.06) &&
      item.fontSize < medianFs * 0.95;
    const isSmallMargin =
      isExtremeMargin ||
      ((band === 'top' || band === 'bottom') &&
        (isStandalonePageNumber(item.str, band) || item.fontSize <= medianFs * 0.85));
    if (isSmallMargin) {
      if (item.y >= page.height * 0.5) topMarginItems.push(item);
      else bottomMarginItems.push(item);
    } else {
      bodyItems.push(item);
    }
  }

  if (bodyItems.length < 20 || countEffectiveChars(bodyItems) < 40) return singleResult;

  const pageDividers = page.dividers ?? [];

  // 葉節點虛擬子頁建立（正規化座標；分隔線一併平移保留，
  // 供 restore 線框表格原子判定與框內遞迴使用）
  const buildRegions = (
    groups: {
      items: RawGlyph[];
      bbox?: { x0: number; x1: number; y0: number; y1: number };
      framedKind?: FramedKind;
    }[]
  ): VirtualPageSplitResult['regions'] =>
    groups.map((group, idx) => {
      const { items } = group;
      const pad = medianFs * 0.5;
      const xLo = Math.min(group.bbox?.x0 ?? Infinity, ...items.map((it) => it.x));
      const xHi = Math.max(
        group.bbox?.x1 ?? -Infinity,
        ...items.map((it) => it.x + it.width)
      );
      const yLo = Math.min(group.bbox?.y0 ?? Infinity, ...items.map((it) => it.y));
      const yHi = Math.max(
        group.bbox?.y1 ?? -Infinity,
        ...items.map((it) => it.y + Math.max(it.fontSize, 1))
      );
      const baseX = Math.max(0, xLo - pad);
      const baseY = Math.max(0, yLo - pad);
      const width = Math.max(medianFs * 2, xHi + pad - baseX);
      const height = Math.max(medianFs * 2, yHi + pad - baseY);
      const regionDividers = pageDividers
        .filter((d) =>
          d.orientation === 'h'
            ? d.pos >= yLo - pad && d.pos <= yHi + pad && d.end >= xLo - pad && d.start <= xHi + pad
            : d.pos >= xLo - pad && d.pos <= xHi + pad && d.end >= yLo - pad && d.start <= yHi + pad
        )
        .map((d) =>
          d.orientation === 'h'
            ? { ...d, pos: d.pos - baseY, start: d.start - baseX, end: d.end - baseX }
            : { ...d, pos: d.pos - baseX, start: d.start - baseY, end: d.end - baseY }
        );
      // 圖樣路徑一併平移保留（restore 圖樣框原子判定、框內獨立
      // 滿行基準用）；僅保留與區域 bbox 相交者
      const regionPatternPaths = (page.patternPaths ?? [])
        .filter(
          (p) =>
            p.x1 >= xLo - pad && p.x0 <= xHi + pad && p.y1 >= yLo - pad && p.y0 <= yHi + pad
        )
        .map((p) => ({
          ...p,
          x0: p.x0 - baseX,
          x1: p.x1 - baseX,
          y0: p.y0 - baseY,
          y1: p.y1 - baseY,
        }));
      const normPage: PageData = {
        pageNumber: page.pageNumber,
        width,
        height,
        items: items.map((it) => ({ ...it, x: it.x - baseX, y: it.y - baseY })),
        ...(regionDividers.length > 0 ? { dividers: regionDividers } : {}),
        ...(regionPatternPaths.length > 0
          ? { patternPaths: regionPatternPaths }
          : {}),
      };
      return {
        page: normPage,
        layout: detectRegionLayout(normPage, docLayout),
        subPage: idx,
        ...(group.framedKind ? { framedKind: group.framedKind } : {}),
      };
    });

  // 修法 C：橫排頁先 shadow 計算遞迴切分，僅版面超出 restore
  // 四段模型（多雙欄帶／部分高度帶／線框原子）時採用；
  // 其餘完全沿用下方既有 cutNode＋restore 路徑（零回歸）。
  // 直排路徑不動。
  if (docLayout === 'horizontal' && wholeLayout === 'horizontal') {
    const analysis = analyzeRecursiveCut(bodyItems, {
      pageWidth: page.width,
      pageHeight: page.height,
      dividers: pageDividers,
      patternPaths: page.patternPaths ?? [],
      layout: docLayout,
      enableTwoColumnSplit: options?.enableTwoColumnSplit ?? true,
    });
    if (analysis.adopted && analysis.leaves.length >= 2) {
      return {
        regions: buildRegions(
          analysis.leaves.map((leaf) => ({
            items: leaf.items,
            bbox: leaf.bbox,
            framedKind: leaf.framedKind,
          }))
        ),
        topMarginItems,
        bottomMarginItems,
      };
    }
  }

  // 修法 C：線框內部分隔線（表格網格）不得作為切頁分隔線，
  // 否則高表格會被既有 cutNode 沿內部直線誤切成欄序
  const framedBoxes = [
    ...(pageDividers.length >= 4
      ? detectFramedRegions(bodyItems, pageDividers, page.width, page.height)
      : []),
    // 圖樣框（圓角框等）內部分隔線同樣不得作為切頁分隔線
    ...(page.patternPaths && page.patternPaths.length > 0
      ? analyzePatternRects(bodyItems, page.patternPaths, page.width, page.height, {
          layout: docLayout,
        }).frames
      : []),
  ];
  const isFrameInternalDivider = (d: (typeof pageDividers)[number]): boolean =>
    framedBoxes.some((box) =>
      d.orientation === 'v'
        ? d.pos > box.x0 + 2 && d.pos < box.x1 - 2 && d.start >= box.y0 - 2 && d.end <= box.y1 + 2
        : d.pos > box.y0 + 2 && d.pos < box.y1 - 2 && d.start >= box.x0 - 2 && d.end <= box.x1 + 2
    );

  const isPurePageNumGroup = (items: RawGlyph[]): boolean =>
    items.every((it) => PURE_PAGE_NUM_TOKEN_RE.test(it.str.replace(/\s+/g, '')));

  let usedVerticalDivider = false;
  const cutNode = (items: RawGlyph[], depth: number): RawGlyph[][] => {
    if (countEffectiveChars(items) < 30 || depth >= 5) {
      return [items];
    }
    const minX = Math.min(...items.map((it) => it.x));
    const maxX = Math.max(...items.map((it) => it.x + it.width));
    const minY = Math.min(...items.map((it) => it.y));
    const maxY = Math.max(...items.map((it) => it.y + Math.max(it.fontSize, 1)));
    const regW = maxX - minX;
    const regH = maxY - minY;
    const regFs = median(items.map((it) => it.fontSize)) || medianFs;

    const trySplitPair = (
      axis: 'h' | 'v',
      pos: number,
      allowPureNum = false
    ): [RawGlyph[], RawGlyph[]] | null => {
      const first: RawGlyph[] = [];
      const second: RawGlyph[] = [];
      for (const it of items) {
        if (axis === 'h') {
          const cy = it.y + Math.max(it.fontSize, 1) * 0.5;
          if (cy >= pos) first.push(it);
          else second.push(it);
        } else {
          const cx = it.x + it.width * 0.5;
          if (cx < pos) first.push(it);
          else second.push(it);
        }
      }
      if (countEffectiveChars(first) < 15 || countEffectiveChars(second) < 15) return null;
      if (!allowPureNum && (isPurePageNumGroup(first) || isPurePageNumGroup(second))) return null;
      const firstH =
        Math.max(...first.map((i) => i.y + i.fontSize)) - Math.min(...first.map((i) => i.y));
      const secondH =
        Math.max(...second.map((i) => i.y + i.fontSize)) - Math.min(...second.map((i) => i.y));
      if (axis === 'h' && (firstH < regFs * 2 || secondH < regFs * 2)) return null;
      return axis === 'h'
        ? [first, second] // 上 → 下
        : docLayout === 'vertical'
          ? [second, first] // 直排：右 → 左
          : [first, second]; // 橫排：左 → 右
    };

    // 1. 優先以 opList 垂直分隔線切開（如直排右導言｜左正文、左橫方框｜右直正文）
    let bestVDiv: { pos: number; score: number } | null = null;
    for (const d of pageDividers) {
      if (d.orientation !== 'v' || isFrameInternalDivider(d)) continue;
      if (d.pos <= minX + regFs * 2 || d.pos >= maxX - regFs * 2) continue;
      const overlap = Math.min(d.end, maxY) - Math.max(d.start, minY);
      if (overlap < regH * 0.55) continue;
      const pair = trySplitPair('v', d.pos);
      if (!pair) continue;
      const balance = Math.min(pair[0].length, pair[1].length);
      const score = overlap * 10 + balance;
      if (!bestVDiv || score > bestVDiv.score) bestVDiv = { pos: d.pos, score };
    }
    if (bestVDiv) {
      const pair = trySplitPair('v', bestVDiv.pos)!;
      usedVerticalDivider = true;
      return [...cutNode(pair[0], depth + 1), ...cutNode(pair[1], depth + 1)];
    }

    // 2. 次優先以 opList 水平分隔線切開（如上橫導言—下直正文、上直正文—下橫方框）
    let bestHDiv: { pos: number; score: number } | null = null;
    for (const d of pageDividers) {
      if (d.orientation !== 'h' || isFrameInternalDivider(d)) continue;
      if (d.pos <= minY + regFs * 2 || d.pos >= maxY - regFs * 2) continue;
      const overlap = Math.min(d.end, maxX) - Math.max(d.start, minX);
      if (overlap < regW * 0.55) continue;
      const pair = trySplitPair('h', d.pos);
      if (!pair) continue;
      if (docLayout === 'horizontal') {
        const l0 = detectRegionLayout({ pageNumber: page.pageNumber, width: regW, height: regH, items: pair[0] }, docLayout);
        const l1 = detectRegionLayout({ pageNumber: page.pageNumber, width: regW, height: regH, items: pair[1] }, docLayout);
        if (l0 === l1) continue; // 橫排文件不依一般分隔線／譜線／底線誤切同向內容
      }
      const balance = Math.min(pair[0].length, pair[1].length);
      const score = overlap * 10 + balance;
      if (!bestHDiv || score > bestHDiv.score) bestHDiv = { pos: d.pos, score };
    }
    if (bestHDiv) {
      const pair = trySplitPair('h', bestHDiv.pos)!;
      return [...cutNode(pair[0], depth + 1), ...cutNode(pair[1], depth + 1)];
    }

    // 3. 全寬 Y 軸空白溝偵測（雙層直排與無分隔線之上橫下直混排）
    const intervals = items
      .map((it) => [it.y, it.y + Math.max(it.fontSize, 1)] as [number, number])
      .sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const [lo, hi] of intervals) {
      if (merged.length === 0 || lo > merged[merged.length - 1][1]) {
        merged.push([lo, hi]);
      } else {
        merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], hi);
      }
    }
    const minGutter = Math.max(regFs * 1.2, page.height * 0.025);
    let bestGap: { pos: number; size: number } | null = null;
    for (let i = 1; i < merged.length; i++) {
      const lo = merged[i - 1][1];
      const hi = merged[i][0];
      const size = hi - lo;
      if (size < minGutter) continue;
      const pos = (lo + hi) / 2;
      const pair = trySplitPair('h', pos);
      if (!pair) continue;
      const topH = Math.max(...pair[0].map((it) => it.y + it.fontSize)) - Math.min(...pair[0].map((it) => it.y));
      const botH = Math.max(...pair[1].map((it) => it.y + it.fontSize)) - Math.min(...pair[1].map((it) => it.y));
      if (topH < page.height * 0.08 || botH < page.height * 0.08) continue;
      if (!bestGap || size > bestGap.size) bestGap = { pos, size };
    }
    if (bestGap) {
      const pair = trySplitPair('h', bestGap.pos)!;
      const l0 = detectRegionLayout({ pageNumber: page.pageNumber, width: page.width, height: regH, items: pair[0] }, docLayout);
      const l1 = detectRegionLayout({ pageNumber: page.pageNumber, width: page.width, height: regH, items: pair[1] }, docLayout);
      // 橫排文件若上下皆為橫排，視為一般段落間距，不切頁
      if (docLayout === 'vertical' || l0 !== l1) {
        return [...cutNode(pair[0], depth + 1), ...cutNode(pair[1], depth + 1)];
      }
    }

    // 4. 直排多欄共同斷層（解決個別大字級小標凸起吃掉全寬空白溝；排除直排目錄頁與切後變橫排的薄帶）
    const nodeLayout = detectRegionLayout(
      { pageNumber: page.pageNumber, width: page.width, height: page.height, items },
      docLayout
    );
    if (nodeLayout === 'vertical') {
      let tocLeaderChars = 0;
      for (const it of items) {
        if (/[…⋯·‧]/.test(it.str)) tocLeaderChars += it.str.length;
      }
      if (tocLeaderChars < 4) {
        const colCutY = findVerticalMultiColYCut(items, regFs, regH);
        if (colCutY !== null) {
          const pair = trySplitPair('h', colCutY);
          if (pair) {
            const l0 = detectRegionLayout(
              { pageNumber: page.pageNumber, width: page.width, height: page.height, items: pair[0] },
              docLayout
            );
            const l1 = detectRegionLayout(
              { pageNumber: page.pageNumber, width: page.width, height: page.height, items: pair[1] },
              docLayout
            );
            if (l0 === 'vertical' && l1 === 'vertical') {
              return [...cutNode(pair[0], depth + 1), ...cutNode(pair[1], depth + 1)];
            }
          }
        }
      }
    }

    return [items];
  };

  const leafGroups = cutNode(bodyItems, 0);
  if (leafGroups.length < 2) {
    // 僅直排文件在未切出多子頁時仍隔離頂／底邊緣頁眉頁腳（橫排交由 restoreHorizontalPage 原生 band 處理，避免誤拆同行小字如 "G 大調 3/4" 或日期頁眉數字）
    if (docLayout === 'vertical' && (topMarginItems.length > 0 || bottomMarginItems.length > 0)) {
      return {
        regions: [
          {
            page: { pageNumber: page.pageNumber, width: page.width, height: page.height, items: bodyItems },
            layout: detectRegionLayout(
              { pageNumber: page.pageNumber, width: page.width, height: page.height, items: bodyItems },
              docLayout
            ),
          },
        ],
        topMarginItems,
        bottomMarginItems,
      };
    }
    return singleResult;
  }

  const regions = buildRegions(leafGroups.map((items) => ({ items })));

  // 橫排文件若全部子頁仍為橫排且未實際使用垂直分隔線切頁，交給 restoreHorizontalPage 雙欄切分處理
  const hasMixedDirection = regions.some((r) => r.layout !== regions[0].layout);
  if (docLayout === 'horizontal' && !hasMixedDirection && !usedVerticalDivider) {
    return singleResult;
  }

  return { regions, topMarginItems, bottomMarginItems };
}

/**
 * 依跨頁延續性調整「同一實體頁內」的多子頁順序：
 * 若前頁末段非句末結尾，依序將與前段同方向且段落樣式相容的延續子頁提前相接，
 * 並以該子頁末段繼續鏈式尋找下一段延續內容；其餘不相關區塊（如補充方框）自然延後至該頁末尾。
 */
export function reorderSubPagesByContinuity(lines: NoisedLine[]): NoisedLine[] {
  const byPage = new Map<number, PageLine[]>();
  const pageOrder: number[] = [];
  for (const l of lines) {
    let arr = byPage.get(l.pageNumber);
    if (!arr) {
      arr = [];
      byPage.set(l.pageNumber, arr);
      pageOrder.push(l.pageNumber);
    }
    arr.push(l);
  }

  const result: PageLine[] = [];
  let prevLastLine: PageLine | undefined;
  let nextVirtualPage = 0;

  const isContinuable = (prev: PageLine, next: PageLine): boolean => {
    if (prev.layout !== next.layout) return false;
    const prevEnd = prev.text.trimEnd();
    if (!prevEnd || STRICT_SENTENCE_END_RE.test(prevEnd) || /[.!?]$/.test(prevEnd)) {
      return false;
    }
    return isStyleCompatible(lineStyleView(prev), lineStyleView(next), {
      fontSizeTol: 1.5,
      checkBold: true,
      checkFont: true,
      checkColor: true,
    });
  };

  for (const pageNum of pageOrder) {
    const pLines = byPage.get(pageNum)!;
    const topLines = pLines.filter((l) => l.band === 'top');
    const bottomLines = pLines.filter((l) => l.band === 'bottom');
    const middleLines = pLines.filter((l) => l.band === 'middle');

    const subIds = [...new Set(middleLines.filter((l) => !l.isNoise && l.subPage !== undefined).map((l) => l.subPage!))];
    if (subIds.length >= 2 && prevLastLine) {
      // 依原有幾何順序切出子頁單元
      const units: { subPage: number; lines: PageLine[] }[] = [];
      for (const l of middleLines) {
        const sp = l.subPage ?? -1;
        const lastUnit = units[units.length - 1];
        if (!lastUnit || lastUnit.subPage !== sp) {
          units.push({ subPage: sp, lines: [l] });
        } else {
          lastUnit.lines.push(l);
        }
      }

      const remaining = [...units];
      const ordered: typeof units = [];
      let cursor: PageLine | undefined = prevLastLine;

      while (cursor && remaining.length > 0) {
        const matchIdx = remaining.findIndex((u) => {
          const firstContent = u.lines.find((l) => !l.isNoise);
          return firstContent !== undefined && isContinuable(cursor!, firstContent);
        });
        if (matchIdx === -1) break;
        const [picked] = remaining.splice(matchIdx, 1);
        ordered.push(picked);
        const pickedContent = picked.lines.filter((l) => !l.isNoise);
        cursor = pickedContent[pickedContent.length - 1];
      }

      const finalUnits = [...ordered, ...remaining];
      const reorderedMiddle: PageLine[] = [];
      let newSub = 0;
      for (const u of finalUnits) {
        const vp = nextVirtualPage++;
        const spIdx = u.subPage >= 0 ? newSub++ : undefined;
        for (const l of u.lines) {
          l.virtualPage = vp;
          if (spIdx !== undefined) l.subPage = spIdx;
        }
        reorderedMiddle.push(...u.lines);
      }
      for (const l of topLines) l.virtualPage = reorderedMiddle[0]?.virtualPage ?? nextVirtualPage;
      for (const l of bottomLines) l.virtualPage = reorderedMiddle[reorderedMiddle.length - 1]?.virtualPage ?? nextVirtualPage;
      result.push(...topLines, ...reorderedMiddle, ...bottomLines);
      const lastContent = [...reorderedMiddle].reverse().find((l) => !l.isNoise);
      if (lastContent) prevLastLine = lastContent;
    } else {
      // 未重排：維持原順序並更新 prevLastLine
      result.push(...pLines);
      const lastContent = [...middleLines].reverse().find((l) => !l.isNoise);
      if (lastContent) prevLastLine = lastContent;
      nextVirtualPage += Math.max(1, subIds.length);
    }
  }
  return result;
}
