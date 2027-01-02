// 修法 C（2027-01-02 設計）：線框原子化＋遞迴最大溝切分＋護欄保留。
//
// 背景：現行橫排雙欄由 restore.restoreHorizontalPage 以單一空白溝掃描
// 處理（四段模型：跨欄頂標→左欄→右欄→跨欄底標）。混合版面（中段
// 雙欄＋上下全寬、兩個雙欄帶夾全寬段、圖說侵入欄溝）與部分高度
// 雙欄帶（跨度未達 restore 門檻）會順序錯位或漏切。本模組以遞迴
// 切分樹泛化四段模型：每一節點依序嘗試分隔線、投影最大空白溝
// （X/Y 競爭）、被阻擋欄溝的帶狀抽取，葉交既有 restore 還原。
//
// 採用策略（superset／零回歸優先）：遞迴結果先以 shadow 方式計算
// （analyzeRecursiveCut），僅當版面結構超出 restore 四段模型能正確
// 處理的範圍時才採用（adopted）：多個雙欄帶、部分高度雙欄帶、
// 線框表格／圖片原子化、線框側欄與正文並排。其餘頁面（單欄、
// 單一雙欄帶、直排、歌譜）完全沿用既有路徑，baseline 零差異。
//
// 演算法概念參考 Adaptive XY-Cut（投影區間找最寬空白溝、中心分區
// 遞迴、進展保證），依本專案量測修正：不設密度門檻（glyph 級失效）、
// 門檻字級相對、X 刀全過既有四護欄（欄內字距／行尾逗號／頁碼／
// 窄欄）與歌譜記譜啟發式排除。程式為依演算法重寫，非移植。
import { PURE_PAGE_NUM_TOKEN_RE, TOC_TAIL_PAGE_NUM_RE, median } from './text-join';
import type { DividerLine, RawGlyph } from './types';

export type FramedKind = 'table' | 'image' | 'text';

export interface FramedRegion {
  kind: FramedKind;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  items: RawGlyph[];
  chars: number;
  /** 框內部分隔線數（表格網格證據） */
  internalDividers: number;
}

export interface CutLeaf {
  items: RawGlyph[];
  /** 葉為單一線框原子時標記其判定；一般流動葉為 undefined */
  framedKind?: FramedKind;
  bbox: { x0: number; x1: number; y0: number; y1: number };
}

export interface RecursiveCutStats {
  xCuts: number;
  yCuts: number;
  bandCuts: number;
  dividerCuts: number;
  framed: FramedKind[];
  /** X 切分時任一側含線框原子（側欄／表格與正文並排） */
  framedSeparatedByX: boolean;
  /** 存在跨度未達 restore 單溝門檻的雙欄帶（部分高度漏切形狀） */
  hasPartialBand: boolean;
}

export interface RecursiveCutAnalysis {
  leaves: CutLeaf[];
  stats: RecursiveCutStats;
  /** 是否超出 restore 四段模型、應採用遞迴結果（shadow 判定） */
  adopted: boolean;
  reasons: string[];
}

export interface RecursiveCutOptions {
  pageWidth: number;
  pageHeight: number;
  dividers?: DividerLine[];
  /** 類別排除法：歌譜（sheet_music）傳 false 完全不切 X 刀 */
  enableTwoColumnSplit?: boolean;
  minRowsPerSide?: number;
}

function effectiveChars(items: readonly RawGlyph[]): number {
  let sum = 0;
  for (const it of items) sum += it.str.replace(/\s+/g, '').length;
  return sum;
}

/** 依 y 分列（容差同建行 0.45×字級），列內依 x 排序 */
function clusterRows(
  items: readonly RawGlyph[],
  medianFs: number
): { y: number; items: RawGlyph[] }[] {
  const yTol = 0.45 * medianFs;
  const rows: { y: number; items: RawGlyph[] }[] = [];
  for (const item of [...items].sort((a, b) => b.y - a.y || a.x - b.x)) {
    let target = rows.find((r) => Math.abs(r.y - item.y) <= yTol);
    if (!target) {
      target = { y: item.y, items: [] };
      rows.push(target);
    }
    target.items.push(item);
    target.y = target.items.reduce((s, g) => s + g.y, 0) / target.items.length;
  }
  for (const row of rows) row.items.sort((a, b) => a.x - b.x);
  return rows.sort((a, b) => b.y - a.y);
}

// ── 線框原子化 ────────────────────────────────────────────────────

/**
 * 由 opList 分隔線找閉合矩形框：上下水平邊起訖對齊、左右垂直邊
 * 起訖對齊（容差 4pt，涵蓋 rectangle op 與四線段繪製）。
 * 誤判把關：閉合性（四邊齊全且覆蓋整邊）、面積（寬 ≥5×字級、
 * 高 ≥2.2×字級、≤80% 頁面、非全頁邊框）、內容量（圖片判定除外
 * 框內 ≥15 字）。巢狀框（表格儲存格）只保留最外層。
 */
export function detectFramedRegions(
  items: readonly RawGlyph[],
  dividers: readonly DividerLine[],
  pageWidth: number,
  pageHeight: number,
  options?: {
    /**
     * 區域已由 layout 隔離時（restore 收到線框葉 region），框可佔滿
     * 區域，放寬面積／全頁邊框把關；整頁偵測維持嚴格把關。
     */
    allowFullBleed?: boolean;
  }
): FramedRegion[] {
  if (dividers.length < 4 || pageWidth <= 0 || pageHeight <= 0) return [];
  // 分隔線異常多（複雜向量圖）時跳過線框偵測，保守回退既有流動處理，
  // 避免邊配對組合爆炸拖慢解析
  if (dividers.length > 400) return [];
  const medianFs = median(items.map((i) => i.fontSize)) || 12;
  const hLines = dividers.filter((d) => d.orientation === 'h');
  const vLines = dividers.filter((d) => d.orientation === 'v');
  const tol = 4;

  interface Candidate {
    x0: number;
    x1: number;
    y0: number;
    y1: number;
  }
  const candidates: Candidate[] = [];
  for (const top of hLines) {
    for (const bottom of hLines) {
      if (top.pos - bottom.pos < medianFs * 2.2) continue;
      if (Math.abs(top.start - bottom.start) > tol) continue;
      if (Math.abs(top.end - bottom.end) > tol) continue;
      const x0 = (top.start + bottom.start) / 2;
      const x1 = (top.end + bottom.end) / 2;
      if (x1 - x0 < medianFs * 5) continue;
      const hasSide = (x: number): boolean =>
        vLines.some(
          (v) =>
            Math.abs(v.pos - x) <= tol &&
            Math.abs(v.start - bottom.pos) <= tol &&
            Math.abs(v.end - top.pos) <= tol
        );
      if (!hasSide(x0) || !hasSide(x1)) continue;
      candidates.push({ x0, x1, y0: bottom.pos, y1: top.pos });
    }
  }
  if (candidates.length === 0) return [];

  // 面積大者優先；被已接受框包覆或大幅重疊者（儲存格／重複描邊）捨棄
  candidates.sort((a, b) => (b.x1 - b.x0) * (b.y1 - b.y0) - (a.x1 - a.x0) * (a.y1 - a.y0));
  const accepted: Candidate[] = [];
  for (const cand of candidates) {
    const w = cand.x1 - cand.x0;
    const h = cand.y1 - cand.y0;
    if (!options?.allowFullBleed) {
      if (w * h > pageWidth * pageHeight * 0.8) continue;
      if (w > pageWidth * 0.92 && h > pageHeight * 0.92) continue; // 全頁邊框
    }
    const overlaps = accepted.some((acc) => {
      const ix = Math.min(cand.x1, acc.x1) - Math.max(cand.x0, acc.x0);
      const iy = Math.min(cand.y1, acc.y1) - Math.max(cand.y0, acc.y0);
      return ix > 0 && iy > 0 && ix * iy > w * h * 0.2;
    });
    if (!overlaps) accepted.push(cand);
  }

  const regions: FramedRegion[] = [];
  for (const box of accepted) {
    const inside = items.filter((it) => {
      const cx = it.x + it.width / 2;
      const cy = it.y + Math.max(it.fontSize, 1) / 2;
      return cx > box.x0 && cx < box.x1 && cy > box.y0 && cy < box.y1;
    });
    const chars = effectiveChars(inside);
    const internalDividers = dividers.filter((d) => {
      if (d.orientation === 'h') {
        return d.pos > box.y0 + tol && d.pos < box.y1 - tol && d.end > box.x0 && d.start < box.x1;
      }
      return d.pos > box.x0 + tol && d.pos < box.x1 - tol && d.end > box.y0 && d.start < box.y1;
    }).length;
    const kind = classifyFramed(inside, chars, internalDividers, medianFs, box);
    if (kind === null) continue;
    regions.push({ kind, ...box, items: inside, chars, internalDividers });
  }
  return regions;
}

/**
 * 框內判定：圖片（極少文字）／表格（內部網格或短欄位對齊列）／
 * 文字（長段落，框內遞迴）。內容量不足又非圖片者回 null（不原子化，
 * 維持既有流動處理，避免裝飾框誤判吞內容）。
 */
function classifyFramed(
  inside: readonly RawGlyph[],
  chars: number,
  internalDividers: number,
  medianFs: number,
  box: { x0: number; x1: number; y0: number; y1: number }
): FramedKind | null {
  const area = (box.x1 - box.x0) * (box.y1 - box.y0);
  if (chars <= 8 && inside.length <= 3 && area >= (medianFs * 10) ** 2) {
    return 'image';
  }
  if (chars < 15) return null;

  const rows = clusterRows(inside, medianFs);
  const rowChars = rows.map((r) => effectiveChars(r.items));
  const medianRowChars = median(rowChars);

  // 短欄位對齊：多數列由 ≥2 個短欄位簇組成（欄位間距 >1.5×字級），
  // 且欄位起始 x 至少兩欄在多列重複對齊
  let shortFieldRows = 0;
  const clusterStarts: number[] = [];
  for (const row of rows) {
    const clusters: RawGlyph[][] = [[]];
    for (const it of row.items) {
      const curr = clusters[clusters.length - 1];
      const prev = curr[curr.length - 1];
      if (prev && it.x - (prev.x + prev.width) > medianFs * 1.5) {
        clusters.push([it]);
      } else {
        curr.push(it);
      }
    }
    if (
      clusters.length >= 2 &&
      clusters.every((c) => effectiveChars(c) <= 14)
    ) {
      shortFieldRows++;
      for (const c of clusters) clusterStarts.push(c[0].x);
    }
  }
  const alignedColumns = clusterStarts.filter(
    (x) => clusterStarts.filter((other) => Math.abs(other - x) <= medianFs).length >= 2
  ).length;
  const isShortFieldTable =
    rows.length >= 3 &&
    shortFieldRows >= rows.length * 0.6 &&
    alignedColumns >= 4 &&
    medianRowChars <= 28;

  if (internalDividers >= 3 || isShortFieldTable) return 'table';
  return 'text';
}

// ── 護欄（與 restore 雙欄掃描同一組門檻） ────────────────────────

const JIANPU_ITEM_RE = /^[\d|｜·・.\s]+$/;
const CHORD_ITEM_RE = /^[A-G](?:#|b)?(?:m|maj|min|dim|aug|sus|add)?\d*(?:\/[A-G](?:#|b)?)?$/;

/**
 * 歌譜記譜啟發式（類別排除法的版面層防線）：簡譜數字／和弦 token
 * 佔比高時不切 X 刀。splitPageIntoRegions 未收到類別時（index 尚未
 * 傳入 policy）靠此把關；收到 enableTwoColumnSplit=false 時更早擋下。
 */
function looksLikeSheetMusic(items: readonly RawGlyph[]): boolean {
  if (items.length < 8) return false;
  let notation = 0;
  for (const it of items) {
    const text = it.str.trim();
    if ((JIANPU_ITEM_RE.test(text) && /\d/.test(text)) || CHORD_ITEM_RE.test(text)) {
      notation++;
    }
  }
  return notation >= 6 && notation / items.length >= 0.25;
}

/**
 * X 刀四護欄：窄欄（任一側欄寬 <3×字級）、欄內字距（多數列寬字距
 * 且中位欄內間距 >0.45×欄溝）、行尾逗號（配對列 ≥4 且 ≥50% 左列
 * 以逗號／頓號收尾）、頁碼（配對列 ≥2 且右列 ≥70% 為純頁碼）。
 * 門檻與 restore.restoreHorizontalPage 一致（雙欄 B 定案值）。
 */
export function passesColumnGuards(
  leftItems: readonly RawGlyph[],
  rightItems: readonly RawGlyph[],
  clearance: number,
  medianFs: number,
  minRowsPerSide: number
): boolean {
  const leftWidth =
    Math.max(...leftItems.map((it) => it.x + it.width)) -
    Math.min(...leftItems.map((it) => it.x));
  const rightWidth =
    Math.max(...rightItems.map((it) => it.x + it.width)) -
    Math.min(...rightItems.map((it) => it.x));
  if (leftWidth < medianFs * 3 || rightWidth < medianFs * 3) return false;

  const leftRows = clusterRows(leftItems, medianFs);
  const rightRows = clusterRows(rightItems, medianFs);
  if (leftRows.length < minRowsPerSide || rightRows.length < minRowsPerSide) {
    return false;
  }

  const intraGaps: number[] = [];
  for (const row of [...leftRows, ...rightRows]) {
    for (let i = 1; i < row.items.length; i++) {
      const gap = row.items[i].x - (row.items[i - 1].x + row.items[i - 1].width);
      if (gap > 0) intraGaps.push(gap);
    }
  }
  const totalRows = leftRows.length + rightRows.length;
  if (intraGaps.length >= totalRows * 0.5 && median(intraGaps) > clearance * 0.45) {
    return false;
  }

  const yTol = 0.45 * medianFs;
  const paired = leftRows.filter((lRow) =>
    rightRows.some((rRow) => Math.abs(rRow.y - lRow.y) <= yTol)
  );
  if (paired.length === 0) return true;
  const rowText = (row: { items: RawGlyph[] }): string =>
    row.items.map((it) => it.str).join('').trimEnd();
  const commaRows = paired.filter((lRow) => /[，、]$/.test(rowText(lRow))).length;
  if (paired.length >= 4 && commaRows / paired.length >= 0.5) return false;
  const pageNumRows = paired.filter((lRow) => {
    const rRow = rightRows.find((r) => Math.abs(r.y - lRow.y) <= yTol);
    return (
      rRow !== undefined &&
      TOC_TAIL_PAGE_NUM_RE.test(rowText(rRow).replace(/\s+/g, ''))
    );
  }).length;
  if (paired.length >= 2 && pageNumRows / paired.length >= 0.7) return false;
  return true;
}

// ── 遞迴切分 ──────────────────────────────────────────────────────

/** 切分單位：一般 glyph 或線框佔位符（bbox＋字數，內容不參與切分） */
interface CutUnit {
  items: RawGlyph[];
  framedKind?: FramedKind;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  chars: number;
}

interface CutContext {
  pageWidth: number;
  pageHeight: number;
  dividers: DividerLine[];
  enableTwoColumnSplit: boolean;
  minRowsPerSide: number;
  stats: RecursiveCutStats;
}

function unitBBox(units: readonly CutUnit[]): CutLeaf['bbox'] {
  return {
    x0: Math.min(...units.map((u) => u.x0)),
    x1: Math.max(...units.map((u) => u.x1)),
    y0: Math.min(...units.map((u) => u.y0)),
    y1: Math.max(...units.map((u) => u.y1)),
  };
}

function toLeaf(units: CutUnit[]): CutLeaf {
  const single = units.length === 1 ? units[0] : undefined;
  return {
    items: units.flatMap((u) => u.items),
    ...(single?.framedKind ? { framedKind: single.framedKind } : {}),
    bbox: unitBBox(units),
  };
}

/**
 * 護欄檢視用展開：表格／圖片線框以單一佔位 glyph 代表（不洩漏框內
 * 欄溝）；文字線框（側欄）展開真實行，列數／逗號護欄才有意義。
 */
function guardItems(units: readonly CutUnit[], medianFs: number): RawGlyph[] {
  const out: RawGlyph[] = [];
  for (const unit of units) {
    if (unit.framedKind && unit.framedKind !== 'text') {
      out.push({
        str: '框'.repeat(Math.min(40, Math.max(15, unit.chars))),
        x: unit.x0,
        y: unit.y1 - medianFs,
        width: unit.x1 - unit.x0,
        height: medianFs,
        fontSize: medianFs,
        fontFamily: '',
        isRotatedVertical: false,
        isBold: false,
      });
    } else {
      out.push(...unit.items);
    }
  }
  return out;
}

function isPurePageNumUnits(units: readonly CutUnit[]): boolean {
  return units.every(
    (u) =>
      !u.framedKind &&
      u.items.every((it) => PURE_PAGE_NUM_TOKEN_RE.test(it.str.replace(/\s+/g, '')))
  );
}

/** 投影區間的最大空白溝（回傳溝中心與寬度），無達門檻者回 null */
function projectionGaps(
  intervals: [number, number][],
  minGap: number
): { pos: number; size: number }[] {
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [lo, hi] of sorted) {
    if (merged.length === 0 || lo > merged[merged.length - 1][1]) {
      merged.push([lo, hi]);
    } else {
      merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], hi);
    }
  }
  const gaps: { pos: number; size: number }[] = [];
  for (let i = 1; i < merged.length; i++) {
    const size = merged[i][0] - merged[i - 1][1];
    if (size >= minGap) {
      gaps.push({ pos: (merged[i - 1][1] + merged[i][0]) / 2, size });
    }
  }
  return gaps.sort((a, b) => b.size - a.size);
}

function splitUnits(
  units: readonly CutUnit[],
  axis: 'x' | 'y',
  pos: number
): [CutUnit[], CutUnit[]] {
  const first: CutUnit[] = [];
  const second: CutUnit[] = [];
  for (const unit of units) {
    const center = axis === 'x' ? (unit.x0 + unit.x1) / 2 : (unit.y0 + unit.y1) / 2;
    if (axis === 'x' ? center < pos : center >= pos) first.push(unit);
    else second.push(unit);
  }
  return [first, second]; // x：左→右；y：上→下
}

function sideChars(units: readonly CutUnit[]): number {
  return units.reduce((sum, u) => sum + u.chars, 0);
}

/** X 刀候選驗證：字數、頁碼側、歌譜排除、四護欄 */
function tryXCut(
  units: readonly CutUnit[],
  pos: number,
  clearance: number,
  medianFs: number,
  ctx: CutContext
): [CutUnit[], CutUnit[]] | null {
  if (!ctx.enableTwoColumnSplit) return null;
  const [left, right] = splitUnits(units, 'x', pos);
  if (left.length === 0 || right.length === 0) return null;
  if (sideChars(left) < 15 || sideChars(right) < 15) return null;
  if (isPurePageNumUnits(left) || isPurePageNumUnits(right)) return null;
  const plainItems = units.filter((u) => !u.framedKind).flatMap((u) => u.items);
  if (looksLikeSheetMusic(plainItems)) return null;
  if (
    !passesColumnGuards(
      guardItems(left, medianFs),
      guardItems(right, medianFs),
      clearance,
      medianFs,
      ctx.minRowsPerSide
    )
  ) {
    return null;
  }
  return [left, right];
}

/** Y 刀候選驗證：字數、頁碼側、每側高 ≥2×字級且 ≥8% 頁高 */
function tryYCut(
  units: readonly CutUnit[],
  pos: number,
  medianFs: number,
  ctx: CutContext
): [CutUnit[], CutUnit[]] | null {
  const [top, bottom] = splitUnits(units, 'y', pos);
  if (top.length === 0 || bottom.length === 0) return null;
  if (sideChars(top) < 15 || sideChars(bottom) < 15) return null;
  if (isPurePageNumUnits(top) || isPurePageNumUnits(bottom)) return null;
  const topBox = unitBBox(top);
  const bottomBox = unitBBox(bottom);
  // 線框原子分離屬結構切分，不受 8% 頁高薄帶限制（短前段＋大表格）
  const separatesFramed = [...top, ...bottom].some(
    (u) => u.framedKind === 'table' || u.framedKind === 'image'
  );
  const minSideH = separatesFramed
    ? medianFs * 2
    : Math.max(medianFs * 2, ctx.pageHeight * 0.08);
  if (topBox.y1 - topBox.y0 < minSideH || bottomBox.y1 - bottomBox.y0 < minSideH) {
    return null;
  }
  return [top, bottom];
}

/**
 * 被阻擋欄溝的帶狀抽取（泛化 restore 四段模型）：欄溝被全寬內容
 * （標題／圖說／全寬段）阻擋、投影無全高 X 溝時，找無阻擋跨度達
 * 門檻的垂直空白帶，切成上／帶／下三段遞迴。跨度門檻低於 restore
 * 單溝門檻（部分高度雙欄帶亦可切），誤切由四護欄把關。
 */
function extractColumnBand(
  units: readonly CutUnit[],
  medianFs: number,
  ctx: CutContext
): { top: CutUnit[]; band: [CutUnit[], CutUnit[]]; bottom: CutUnit[] } | null {
  if (!ctx.enableTwoColumnSplit) return null;
  const box = unitBBox(units);
  const contentWidth = box.x1 - box.x0;
  const minGutter = 1.1 * medianFs;
  if (contentWidth <= minGutter * 3) return null;
  const plainItems = units.filter((u) => !u.framedKind).flatMap((u) => u.items);
  if (looksLikeSheetMusic(plainItems)) return null;

  const halfMin = minGutter / 2;
  const scanStart = box.x0 + contentWidth * 0.2;
  const scanEnd = box.x1 - contentWidth * 0.2;
  const minSpan = Math.max(medianFs * 3.5, ctx.pageHeight * 0.08);
  // restore 單溝跨度門檻（部分高度判定用，公式同 restore B 定案）
  const restoreRequired = Math.min(
    ctx.pageHeight * 0.35,
    Math.max((box.y1 - box.y0) * 0.5, medianFs * 4)
  );

  let best: {
    gx: number;
    yLow: number;
    yHigh: number;
    clearance: number;
    score: number;
    span: number;
  } | null = null;

  for (let gx = scanStart; gx <= scanEnd; gx += 2) {
    const blockers = units
      .filter((u) => u.x0 < gx + halfMin && u.x1 > gx - halfMin)
      .sort((a, b) => a.y0 - b.y0);
    const intervals: [number, number][] = [];
    let cursor = box.y0 - 1;
    for (const blocker of blockers) {
      if (blocker.y0 > cursor) intervals.push([cursor, blocker.y0]);
      cursor = Math.max(cursor, blocker.y1);
    }
    if (box.y1 + 1 > cursor) intervals.push([cursor, box.y1 + 1]);

    for (const [yLow, yHigh] of intervals) {
      const span = yHigh - yLow;
      if (span < minSpan) continue;
      const inBand = units.filter((u) => {
        const cy = (u.y0 + u.y1) / 2;
        return cy >= yLow && cy <= yHigh;
      });
      const left = inBand.filter((u) => u.x1 <= gx);
      const right = inBand.filter((u) => u.x0 >= gx);
      if (left.length === 0 || right.length === 0) continue;
      if (sideChars(left) < 15 || sideChars(right) < 15) continue;
      const clearance =
        Math.min(...right.map((u) => u.x0)) - Math.max(...left.map((u) => u.x1));
      if (clearance < minGutter) continue;
      const score = (left.length + right.length) * 10000 + span * 10 + clearance;
      // 先比 score 再跑護欄（護欄含分列排序，掃描步進下成本最高）
      if (best && score <= best.score) continue;
      if (
        !passesColumnGuards(
          guardItems(left, medianFs),
          guardItems(right, medianFs),
          clearance,
          medianFs,
          ctx.minRowsPerSide
        )
      ) {
        continue;
      }
      best = { gx, yLow, yHigh, clearance, score, span };
    }
  }
  if (!best) return null;

  const top: CutUnit[] = [];
  const bottom: CutUnit[] = [];
  const bandUnits: CutUnit[] = [];
  for (const unit of units) {
    const cy = (unit.y0 + unit.y1) / 2;
    if (cy > best.yHigh) top.push(unit);
    else if (cy < best.yLow) bottom.push(unit);
    else bandUnits.push(unit);
  }
  const band = tryXCut(bandUnits, best.gx, best.clearance, medianFs, ctx);
  if (!band) return null;
  ctx.stats.bandCuts++;
  if (best.span < restoreRequired) ctx.stats.hasPartialBand = true;
  return { top, band, bottom };
}

function cutNode(units: CutUnit[], depth: number, ctx: CutContext): CutLeaf[] {
  const totalChars = sideChars(units);
  if (units.length <= 1 || totalChars < 30 || depth >= 5) {
    return [toLeaf(units)];
  }
  const plainItems = units.filter((u) => !u.framedKind).flatMap((u) => u.items);
  const medianFs =
    median((plainItems.length > 0 ? plainItems : units.flatMap((u) => u.items)).map((i) => i.fontSize)) || 12;
  const box = unitBBox(units);
  const regW = box.x1 - box.x0;
  const regH = box.y1 - box.y0;

  const recursePair = (
    pair: [CutUnit[], CutUnit[]],
    kind: 'x' | 'y' | 'divider'
  ): CutLeaf[] => {
    if (kind === 'x') {
      ctx.stats.xCuts++;
      const hasFramed = (side: CutUnit[]) => side.some((u) => u.framedKind);
      if (hasFramed(pair[0]) !== hasFramed(pair[1])) {
        ctx.stats.framedSeparatedByX = true;
      }
      // Y 切分後 X 帶高度 <22% 頁高：restore 單溝跨度（含帶外間距）
      // 仍難達其 35% 頁高門檻，屬部分高度漏切；帶高 22–35% 者
      // restore 多半已能切分，不採用以免無謂改變座標／band 正規化
      if (regH < ctx.pageHeight * 0.22 && depth > 0) {
        ctx.stats.hasPartialBand = true;
      }
    } else if (kind === 'y') {
      ctx.stats.yCuts++;
    } else {
      ctx.stats.dividerCuts++;
    }
    return [...cutNode(pair[0], depth + 1, ctx), ...cutNode(pair[1], depth + 1, ctx)];
  };

  // 1. 分隔線優先（強證據）：垂直分隔線覆蓋節點高 ≥55% 者先切；
  //    線框內部線段（落在佔位符內）不參與，避免表格網格誤切。
  let bestDivider: { pos: number; score: number } | null = null;
  for (const d of ctx.dividers) {
    if (d.orientation !== 'v') continue;
    if (d.pos <= box.x0 + medianFs * 2 || d.pos >= box.x1 - medianFs * 2) continue;
    const overlap = Math.min(d.end, box.y1) - Math.max(d.start, box.y0);
    if (overlap < regH * 0.55) continue;
    const insideFrame = units.some(
      (u) =>
        u.framedKind &&
        d.pos > u.x0 + 2 &&
        d.pos < u.x1 - 2 &&
        d.start >= u.y0 - 2 &&
        d.end <= u.y1 + 2
    );
    if (insideFrame) continue;
    const pair = splitUnits(units, 'x', d.pos);
    if (sideChars(pair[0]) < 15 || sideChars(pair[1]) < 15) continue;
    const score = overlap * 10 + Math.min(pair[0].length, pair[1].length);
    if (!bestDivider || score > bestDivider.score) {
      bestDivider = { pos: d.pos, score };
    }
  }
  if (bestDivider) {
    const pair = tryXCut(units, bestDivider.pos, medianFs * 1.1, medianFs, ctx);
    // 分隔線為強證據：護欄擋下時仍依既有 layout 行為切分（parity），
    // 但歌譜排除與字數／頁碼側檢查不豁免
    if (pair) return recursePair(pair, 'divider');
    if (ctx.enableTwoColumnSplit && !looksLikeSheetMusic(plainItems)) {
      const raw = splitUnits(units, 'x', bestDivider.pos);
      if (
        sideChars(raw[0]) >= 15 &&
        sideChars(raw[1]) >= 15 &&
        !isPurePageNumUnits(raw[0]) &&
        !isPurePageNumUnits(raw[1])
      ) {
        return recursePair(raw, 'divider');
      }
    }
  }

  // 2. 投影最大空白溝 X/Y 競爭：X 溝 1.1×字級、Y 溝 max(1.2×字級,
  //    2.5% 頁高)。X 溝貫穿節點全高時欄連續性優先，Y 溝須達其
  //    正規化分數 2 倍才搶先（避免雙欄在對齊段落間距被橫切錯序）；
  //    護欄擋下 X 刀時改試 Y 刀，再改帶狀抽取。
  const xGaps = projectionGaps(
    units.map((u) => [u.x0, u.x1] as [number, number]),
    medianFs * 1.1
  );
  const yThreshold = Math.max(medianFs * 1.2, ctx.pageHeight * 0.025);
  const yGaps = projectionGaps(
    units.map((u) => [u.y0, u.y1] as [number, number]),
    yThreshold
  );

  let xPair: [CutUnit[], CutUnit[]] | null = null;
  let xScore = 0;
  for (const gap of xGaps.slice(0, 4)) {
    // 欄溝中心須在內容寬中央 12–88%（75/25 側欄約 77%），
    // 更靠邊者為標籤欄，由窄欄護欄與此範圍共同排除
    const rel = (gap.pos - box.x0) / Math.max(1, regW);
    if (rel < 0.12 || rel > 0.88) continue;
    xPair = tryXCut(units, gap.pos, gap.size, medianFs, ctx);
    if (xPair) {
      xScore = gap.size / (medianFs * 1.1);
      break;
    }
  }
  let yPair: [CutUnit[], CutUnit[]] | null = null;
  let yScore = 0;
  for (const gap of yGaps.slice(0, 4)) {
    yPair = tryYCut(units, gap.pos, medianFs, ctx);
    if (yPair) {
      yScore = gap.size / yThreshold;
      break;
    }
  }

  if (xPair && (!yPair || yScore <= xScore * 2)) {
    return recursePair(xPair, 'x');
  }
  if (yPair) {
    return recursePair(yPair, 'y');
  }
  if (xPair) {
    return recursePair(xPair, 'x');
  }

  // 3. 欄溝被全寬內容阻擋：帶狀抽取後遞迴上／帶／下
  const band = extractColumnBand(units, medianFs, ctx);
  if (band) {
    const leaves: CutLeaf[] = [];
    if (band.top.length > 0) leaves.push(...cutNode(band.top, depth + 1, ctx));
    leaves.push(...recursePair(band.band, 'x'));
    if (band.bottom.length > 0) leaves.push(...cutNode(band.bottom, depth + 1, ctx));
    return leaves;
  }

  // 進展保證：無候選通過即為葉（每刀兩側皆 ≥15 字、深度 ≤5，
  // 切分必然終止）；葉交 restore 單欄溝掃描與建行還原。
  return [toLeaf(units)];
}

/**
 * Shadow 分析：計算遞迴切分結果與採用判定，不改變既有路徑。
 * 採用條件（超出 restore 四段模型者）：
 * - 多個雙欄帶（bandCuts ≥2，或 X 切分 ≥2 且其間夾全寬葉）
 * - 部分高度雙欄帶（跨度未達 restore 單溝門檻，現行漏切）
 * - 線框表格／圖片原子葉與其他內容分離（整表一區塊／圖片跳過標記）
 * - 線框側欄與正文 X 並排分離
 */
export function analyzeRecursiveCut(
  items: readonly RawGlyph[],
  options: RecursiveCutOptions
): RecursiveCutAnalysis {
  const dividers = options.dividers ?? [];
  const frames = detectFramedRegions(
    items,
    dividers,
    options.pageWidth,
    options.pageHeight
  );
  const framedItemSet = new Set(frames.flatMap((f) => f.items));
  const units: CutUnit[] = [
    ...items
      .filter((it) => !framedItemSet.has(it))
      .map((it) => ({
        items: [it],
        x0: it.x,
        x1: it.x + it.width,
        y0: it.y,
        y1: it.y + Math.max(it.fontSize, 1),
        chars: it.str.replace(/\s+/g, '').length,
      })),
    ...frames.map((f) => ({
      items: f.items,
      framedKind: f.kind,
      x0: f.x0,
      x1: f.x1,
      y0: f.y0,
      y1: f.y1,
      chars: Math.max(f.chars, f.kind === 'image' ? 15 : 0),
    })),
  ];

  const stats: RecursiveCutStats = {
    xCuts: 0,
    yCuts: 0,
    bandCuts: 0,
    dividerCuts: 0,
    framed: frames.map((f) => f.kind),
    framedSeparatedByX: false,
    hasPartialBand: false,
  };
  const ctx: CutContext = {
    pageWidth: options.pageWidth,
    pageHeight: options.pageHeight,
    dividers,
    enableTwoColumnSplit: options.enableTwoColumnSplit ?? true,
    minRowsPerSide: options.minRowsPerSide ?? 3,
    stats,
  };

  let leaves = units.length > 0 ? cutNode(units, 0, ctx) : [];

  // 線框文字葉（側欄／引文框）：框內遞迴切分後攤平
  leaves = leaves.flatMap((leaf) => {
    if (leaf.framedKind !== 'text' || leaf.items.length === 0) return [leaf];
    const inner = analyzeRecursiveCut(leaf.items, {
      ...options,
      dividers: dividers.filter((d) =>
        d.orientation === 'v'
          ? d.pos > leaf.bbox.x0 &&
            d.pos < leaf.bbox.x1 &&
            d.start >= leaf.bbox.y0 - 4 &&
            d.end <= leaf.bbox.y1 + 4
          : d.pos > leaf.bbox.y0 &&
            d.pos < leaf.bbox.y1 &&
            d.start >= leaf.bbox.x0 - 4 &&
            d.end <= leaf.bbox.x1 + 4
      ),
    });
    return inner.leaves.length > 1
      ? inner.leaves.map((innerLeaf) => ({ ...innerLeaf, framedKind: 'text' as const }))
      : [leaf];
  });

  const reasons: string[] = [];
  if (leaves.length >= 2) {
    if (stats.bandCuts >= 2) reasons.push('multi-band');
    if (stats.hasPartialBand && (stats.bandCuts >= 1 || stats.xCuts >= 1)) {
      reasons.push('partial-height-band');
    }
    const contentWidth =
      Math.max(...leaves.map((l) => l.bbox.x1)) -
      Math.min(...leaves.map((l) => l.bbox.x0));
    const hasFullWidthLeafBetween = leaves.some(
      (leaf, idx) =>
        idx > 0 &&
        idx < leaves.length - 1 &&
        leaf.bbox.x1 - leaf.bbox.x0 >= contentWidth * 0.8 &&
        effectiveChars(leaf.items) >= 15
    );
    if (stats.xCuts >= 2 && hasFullWidthLeafBetween) {
      reasons.push('multi-column-band');
    }
    if (
      leaves.some(
        (leaf) => leaf.framedKind === 'table' || leaf.framedKind === 'image'
      )
    ) {
      reasons.push('framed-atomic');
    }
    if (stats.framedSeparatedByX) reasons.push('framed-sidebar');
  }

  return { leaves, stats, adopted: reasons.length > 0, reasons };
}
