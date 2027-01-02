// 修法 C（2027-01-02 設計）：線框原子化＋遞迴最大溝切分＋護欄保留。
//
// 背景：現行橫排雙欄由 restore.restoreHorizontalPage 以單一空白溝掃描
// 處理（四段模型：跨欄頂標→左欄→右欄→跨欄底標）。混合版面（中段
// 雙欄＋上下全寬、兩個雙欄帶夾全寬段、圖說侵入欄溝）與部分高度
// 雙欄帶（跨度未達 restore 門檻）會順序錯位或漏切。本模組以遞迴
// 切分樹泛化四段模型：每一節點先以圖表強邊界隔離線框表格／圖片
// （四邊必切、不看間距），再依序嘗試分隔線、投影最大空白溝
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
import {
  analyzePatternRects,
  type DividerBar,
  type PatternFrame,
} from './pattern-rects';
import { PURE_PAGE_NUM_TOKEN_RE, TOC_TAIL_PAGE_NUM_RE, median } from './text-join';
import type { DividerLine, PatternPath, RawGlyph } from './types';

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
  /** 來源：既有直線線框偵測或圖樣矩形 v3.1（圓角框／填色框／圖片） */
  source?: 'divider' | 'pattern';
}

export interface CutLeaf {
  items: RawGlyph[];
  /** 葉為單一線框原子時標記其判定；一般流動葉為 undefined */
  framedKind?: FramedKind;
  /** 葉含圖樣矩形 v3.1 框（採用判定用） */
  fromPattern?: boolean;
  bbox: { x0: number; x1: number; y0: number; y1: number };
}

export interface RecursiveCutStats {
  xCuts: number;
  yCuts: number;
  bandCuts: number;
  dividerCuts: number;
  /** 圖表強邊界隔離次數（線框表格／圖片沿四邊切成獨立葉） */
  strongCuts: number;
  framed: FramedKind[];
  /** 圖樣矩形 v3.1 頂層框數（圓角框等直線偵測看不見者） */
  patternFrames: number;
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
  /** 圖樣路徑（v3.1）：產出圖樣框原子與 divider 強邊界，補強直線線框 */
  patternPaths?: PatternPath[];
  /** 版面方向由外部傳入（pattern 階段 0 邊界判讀用） */
  layout?: 'horizontal' | 'vertical';
  /** 框內遞迴深度（內部用，防框中框同框重偵測無限遞迴） */
  frameDepth?: number;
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
 * 圖案區塊：線框表格／圖片在切分與護欄中的佔位型別。只有 bbox 與
 * 判定種類，不造假文字、不參與文字行列；投影以 bbox 實心矩形參與
 * 空白溝計算，護欄列數以高度換算等效列數（見 graphicEquivalentRows）。
 * 真實內容 glyph 另存於 CutUnit.items，葉還原時才展開。
 */
export interface GraphicBlock {
  kind: 'graphic';
  framedKind: 'table' | 'image';
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  chars: number;
}

/** 護欄檢視的一側：真實文字 glyph＋圖案區塊（兩者分開計量） */
export interface ColumnGuardSide {
  items: RawGlyph[];
  graphics: GraphicBlock[];
}

/**
 * 圖案等效列數：表格依框高換算（列距 1.8×字級近似行距，封頂 12
 * 避免單一巨框壓過 minRows 的把關意義）；圖片視為單一圖案，計 1。
 * 量測依據（2027-01-02）：Google 文件經文表框高 228pt、實際 13 列，
 * 單列計量使 minRows 護欄誤擋真雙欄。
 */
function graphicEquivalentRows(graphic: GraphicBlock, medianFs: number): number {
  if (graphic.framedKind !== 'table') return 1;
  return Math.max(
    1,
    Math.min(12, Math.round((graphic.y1 - graphic.y0) / (medianFs * 1.8)))
  );
}

/**
 * X 刀四護欄：窄欄（任一側寬 <3×字級，圖案以 bbox 計寬）、欄內字距
 * （多數文字列寬字距且中位欄內間距 >0.45×欄溝）、行尾逗號（配對
 * 文字列 ≥4 且 ≥50% 左列以逗號／頓號收尾）、頁碼（配對文字列 ≥2
 * 且右列 ≥70% 為純頁碼）。圖案不造列：不參與字距／配對比例，
 * 只以等效列數滿足 minRows。門檻與 restore.restoreHorizontalPage
 * 一致（雙欄 B 定案值）。
 */
export function passesColumnGuards(
  left: ColumnGuardSide,
  right: ColumnGuardSide,
  clearance: number,
  medianFs: number,
  minRowsPerSide: number
): boolean {
  const sideWidth = (side: ColumnGuardSide): number => {
    const lefts = [
      ...side.items.map((it) => it.x),
      ...side.graphics.map((g) => g.x0),
    ];
    const rights = [
      ...side.items.map((it) => it.x + it.width),
      ...side.graphics.map((g) => g.x1),
    ];
    return Math.max(...rights) - Math.min(...lefts);
  };
  if (sideWidth(left) < medianFs * 3 || sideWidth(right) < medianFs * 3) {
    return false;
  }

  const leftRows = clusterRows(left.items, medianFs);
  const rightRows = clusterRows(right.items, medianFs);
  const effectiveRows = (
    rows: { y: number; items: RawGlyph[] }[],
    side: ColumnGuardSide
  ): number =>
    rows.length +
    side.graphics.reduce((sum, g) => sum + graphicEquivalentRows(g, medianFs), 0);
  if (
    effectiveRows(leftRows, left) < minRowsPerSide ||
    effectiveRows(rightRows, right) < minRowsPerSide
  ) {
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

/**
 * 切分單位三型：
 * - glyph：一般文字 glyph，bbox 為字形框
 * - framed-text：線框文字（側欄），bbox 為框，護欄展開真實行
 * - graphic：線框表格／圖片的圖案佔位，bbox 為框實心矩形，
 *   內容 glyph 只在葉還原時展開，切分／護欄不看框內文字
 */
interface CutUnit {
  unitKind: 'glyph' | 'framed-text' | 'graphic';
  items: RawGlyph[];
  framedKind?: FramedKind;
  /** 圖樣矩形 v3.1 來源（採用判定 pattern-frame 用） */
  fromPattern?: boolean;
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
  /** 圖樣細線分隔線（階段 4 divider 三條件強切） */
  patternDividers: DividerBar[];
  /** 階段 0 頁碼標記（divider 兩側正文判定排除） */
  marginNoise: Set<RawGlyph>;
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
    ...(units.some((u) => u.fromPattern) ? { fromPattern: true } : {}),
    bbox: unitBBox(units),
  };
}

/**
 * 護欄檢視組裝：文字單位（glyph／線框文字）展開真實 glyph；
 * 圖案單位以 GraphicBlock 形式交護欄計量，不造假文字。
 */
function guardSide(units: readonly CutUnit[]): ColumnGuardSide {
  const items: RawGlyph[] = [];
  const graphics: GraphicBlock[] = [];
  for (const unit of units) {
    if (unit.unitKind === 'graphic') {
      graphics.push({
        kind: 'graphic',
        framedKind: unit.framedKind === 'image' ? 'image' : 'table',
        x0: unit.x0,
        x1: unit.x1,
        y0: unit.y0,
        y1: unit.y1,
        chars: unit.chars,
      });
    } else {
      items.push(...unit.items);
    }
  }
  return { items, graphics };
}

function isPurePageNumUnits(units: readonly CutUnit[]): boolean {
  return units.every(
    (u) =>
      u.unitKind === 'glyph' &&
      u.items.every((it) => PURE_PAGE_NUM_TOKEN_RE.test(it.str.replace(/\s+/g, '')))
  );
}

/**
 * 投影區間的最大空白溝（回傳溝中心與寬度），無達門檻者回 null。
 * 單位區間取 bbox：圖案佔位以實心矩形參與，框內欄溝不洩漏。
 */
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

/**
 * 類別排除的強證據覆寫：sheet_music 原則不切欄（雙欄狀歌詞逐列
 * 順序），但節點含線框表格（經文表等）且無記譜證據時，版面本質
 * 不是歌譜——多為 AI 誤判類別——仍切欄，避免經文／註解逐列交錯。
 * 無線框的真歌譜維持排除（既有測試護欄）。
 */
function columnSplitAllowed(units: readonly CutUnit[], ctx: CutContext): boolean {
  if (ctx.enableTwoColumnSplit) return true;
  return units.some((u) => u.framedKind === 'table');
}

/** X 刀候選驗證：字數、頁碼側、歌譜排除、四護欄 */
function tryXCut(
  units: readonly CutUnit[],
  pos: number,
  clearance: number,
  medianFs: number,
  ctx: CutContext
): [CutUnit[], CutUnit[]] | null {
  if (!columnSplitAllowed(units, ctx)) return null;
  const [left, right] = splitUnits(units, 'x', pos);
  if (left.length === 0 || right.length === 0) return null;
  if (sideChars(left) < 15 || sideChars(right) < 15) return null;
  if (isPurePageNumUnits(left) || isPurePageNumUnits(right)) return null;
  const plainItems = units.filter((u) => u.unitKind === 'glyph').flatMap((u) => u.items);
  if (looksLikeSheetMusic(plainItems)) return null;
  if (
    !passesColumnGuards(
      guardSide(left),
      guardSide(right),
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
  // 圖表分離由強邊界隔離負責（見 partitionAroundGraphic），
  // Y 刀不另放寬薄帶限制
  const minSideH = Math.max(medianFs * 2, ctx.pageHeight * 0.08);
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
  if (!columnSplitAllowed(units, ctx)) return null;
  const box = unitBBox(units);
  const contentWidth = box.x1 - box.x0;
  const minGutter = 1.1 * medianFs;
  if (contentWidth <= minGutter * 3) return null;
  const plainItems = units.filter((u) => u.unitKind === 'glyph').flatMap((u) => u.items);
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
          guardSide(left),
          guardSide(right),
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

/**
 * 圖表強邊界（2027-01-02 定案）：線框表格／圖片的四邊都是強邊界，
 * 切分不看間距大小、優先於空白溝競爭——先沿圖案上下／左右邊界把
 * 節點分成上／左／圖案／右／下五區，圖案隔離成獨立葉，其餘區域
 * 再遞迴。貼欄邊時只有有內容的一側成區（空區自然略過）。
 *
 * 裝飾框誤判護欄：有實質內容（≥15 字或另一線框單位）跨越圖案
 * 邊界與其重疊時不強切，退回分隔線／空白溝既有邏輯，避免假框
 * 打斷段落；少量跨界字元（貼邊圖說等）併入圖案葉。
 */
function partitionAroundGraphic(
  units: readonly CutUnit[],
  graphic: CutUnit
): {
  above: CutUnit[];
  left: CutUnit[];
  center: CutUnit[];
  right: CutUnit[];
  below: CutUnit[];
} | null {
  const tol = 2;
  const above: CutUnit[] = [];
  const left: CutUnit[] = [];
  const center: CutUnit[] = [graphic];
  const right: CutUnit[] = [];
  const below: CutUnit[] = [];
  const overlapping: CutUnit[] = [];
  for (const unit of units) {
    if (unit === graphic) continue;
    if (unit.y0 >= graphic.y1 - tol) above.push(unit);
    else if (unit.y1 <= graphic.y0 + tol) below.push(unit);
    else if (unit.x1 <= graphic.x0 + tol) left.push(unit);
    else if (unit.x0 >= graphic.x1 - tol) right.push(unit);
    else overlapping.push(unit);
  }
  if (above.length + left.length + right.length + below.length === 0) {
    return null;
  }
  const overlapChars = sideChars(overlapping);
  if (
    overlapChars >= 15 ||
    overlapping.some((u) => u.unitKind !== 'glyph')
  ) {
    return null;
  }
  center.push(...overlapping);
  return { above, left, center, right, below };
}

/**
 * 階段 4 divider 強切（v3.1）：圖樣細線分隔線滿足三條件才優先
 * 強切，否則交既有自適應 XY-cut：
 * 1. 不貫穿文字行／原子盒（tol 1.5pt：無單位跨越線位且與線段
 *    範圍重疊；框內部線段落在原子盒內自然被此條件擋下）
 * 2. 排除頁碼後兩側皆有正文（各 ≥15 字，與其他切分一致）
 * 3. 水平寬 ≥0.6 區寬，或 ≥0.25 區寬且下方字級較小（腳註線）；
 *    垂直高 ≥0.6 區高（無短線特例）
 */
function tryPatternDividerCut(
  units: readonly CutUnit[],
  box: CutLeaf['bbox'],
  medianFs: number,
  ctx: CutContext
): { pair: [CutUnit[], CutUnit[]]; orientation: 'h' | 'v' } | null {
  const regW = box.x1 - box.x0;
  const regH = box.y1 - box.y0;
  const bodyChars = (side: readonly CutUnit[]): number =>
    side.reduce(
      (sum, u) =>
        sum +
        u.items
          .filter((it) => !ctx.marginNoise.has(it))
          .reduce((s, it) => s + it.str.replace(/\s+/g, '').length, 0),
      0
    );
  const sideMedianFs = (side: readonly CutUnit[]): number =>
    median(side.flatMap((u) => u.items.map((it) => it.fontSize))) || medianFs;

  let best: {
    pair: [CutUnit[], CutUnit[]];
    orientation: 'h' | 'v';
    score: number;
  } | null = null;
  for (const d of ctx.patternDividers) {
    const span = d.end - d.start;
    if (d.orientation === 'h') {
      if (d.pos <= box.y0 + medianFs || d.pos >= box.y1 - medianFs) continue;
      const overlapW = Math.min(d.end, box.x1) - Math.max(d.start, box.x0);
      if (overlapW < regW * 0.25) continue;
      const crosses = units.some(
        (u) =>
          u.y0 < d.pos - 1.5 &&
          u.y1 > d.pos + 1.5 &&
          u.x1 > d.start &&
          u.x0 < d.end
      );
      if (crosses) continue;
      const pair = splitUnits(units, 'y', d.pos);
      if (pair[0].length === 0 || pair[1].length === 0) continue;
      if (bodyChars(pair[0]) < 15 || bodyChars(pair[1]) < 15) continue;
      const isFootnoteLine =
        overlapW >= regW * 0.25 && sideMedianFs(pair[1]) < sideMedianFs(pair[0]);
      if (overlapW < regW * 0.6 && !isFootnoteLine) continue;
      const score = span;
      if (!best || score > best.score) best = { pair, orientation: 'h', score };
    } else {
      if (d.pos <= box.x0 + medianFs || d.pos >= box.x1 - medianFs) continue;
      const overlapH = Math.min(d.end, box.y1) - Math.max(d.start, box.y0);
      if (overlapH < regH * 0.6) continue;
      const crosses = units.some(
        (u) =>
          u.x0 < d.pos - 1.5 &&
          u.x1 > d.pos + 1.5 &&
          u.y1 > d.start &&
          u.y0 < d.end
      );
      if (crosses) continue;
      const pair = splitUnits(units, 'x', d.pos);
      if (pair[0].length === 0 || pair[1].length === 0) continue;
      if (bodyChars(pair[0]) < 15 || bodyChars(pair[1]) < 15) continue;
      if (!columnSplitAllowed(units, ctx)) continue;
      const score = span;
      if (!best || score > best.score) best = { pair, orientation: 'v', score };
    }
  }
  return best ? { pair: best.pair, orientation: best.orientation } : null;
}

function cutNode(units: CutUnit[], depth: number, ctx: CutContext): CutLeaf[] {
  if (units.length <= 1) {
    return [toLeaf(units)];
  }

  // 0. 圖表強邊界隔離：優先於分隔線與空白溝競爭，且不受深度／
  //    字數停止條件限制（每隔離一次移除一個圖案，必然終止）。
  //    取最上（同高取最左）圖案先隔離，其餘圖案在子區遞迴處理。
  //    圖樣矩形 v3.1 文字框（圓角問題框等）同為強邊界原子盒：
  //    矩形邊必切，框獨立成葉以獨立滿行基準還原（階段 4–5）；
  //    既有直線線框文字（側欄）維持原行為不強隔離。
  const graphics = units
    .filter(
      (u) =>
        u.unitKind === 'graphic' ||
        (u.unitKind === 'framed-text' && u.fromPattern)
    )
    .sort((a, b) => b.y1 - a.y1 || a.x0 - b.x0);
  if (graphics.length > 0) {
    const partition = partitionAroundGraphic(units, graphics[0]);
    if (partition) {
      ctx.stats.strongCuts++;
      const leaves: CutLeaf[] = [];
      for (const part of [
        partition.above,
        partition.left,
        partition.center,
        partition.right,
        partition.below,
      ]) {
        if (part.length === 0) continue;
        leaves.push(
          ...(part === partition.center
            ? [{ ...toLeaf(part), framedKind: graphics[0].framedKind }]
            : cutNode(part, depth + 1, ctx))
        );
      }
      return leaves;
    }
  }

  const totalChars = sideChars(units);
  // 深度上限 7（量測混合版面：標題／問題／段落 Y 刀先耗 4 層，
  // 經文表＋註解 X 刀在第 6 層，舊上限 5 使其成葉交 restore 錯序）
  if (totalChars < 30 || depth >= 7) {
    return [toLeaf(units)];
  }
  const plainItems = units.filter((u) => u.unitKind === 'glyph').flatMap((u) => u.items);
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
    // 分隔線僅在其 y 範圍內是欄界證據：節點內若有多列全寬文字
    // 連續跨過此 x（列內跨線處字距 <1.1×字級，如表格下方全寬段），
    // 沿線直切會把全寬段劈成左右半，拒絕此刀改走 Y 刀／帶狀抽取。
    const crossingRows = clusterRows(plainItems, medianFs).filter((row) => {
      const sorted = [...row.items].sort((a, b) => a.x - b.x);
      for (let i = 1; i < sorted.length; i++) {
        const prev = sorted[i - 1];
        const curr = sorted[i];
        if (
          prev.x + prev.width / 2 < d.pos &&
          curr.x + curr.width / 2 >= d.pos &&
          curr.x - (prev.x + prev.width) < medianFs * 1.1
        ) {
          return true;
        }
      }
      return false;
    }).length;
    if (crossingRows >= 2) continue;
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
    if (columnSplitAllowed(units, ctx) && !looksLikeSheetMusic(plainItems)) {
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

  // 1.5 圖樣 divider 強切（v3.1 階段 4）：三條件全過才切，
  //     優先於空白溝競爭；不過則落回既有自適應 XY-cut。
  const patternDivider = tryPatternDividerCut(units, box, medianFs, ctx);
  if (patternDivider) {
    return recursePair(patternDivider.pair, 'divider');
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
  // 圖表分離由強邊界隔離負責，不以放寬 Y 溝門檻猜測間距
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
    const candidate = tryYCut(units, gap.pos, medianFs, ctx);
    if (!candidate) continue;
    yPair = candidate;
    yScore = gap.size / yThreshold;
    break;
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

  // 進展保證：無候選通過即為葉（每刀兩側皆 ≥15 字、
  // 切分必然終止，深度上限 7）；葉交 restore 單欄溝掃描與建行還原。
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
  // 圖樣矩形 v3.1（階段 1–3）：圓角框／填色框／圖片等直線線框
  // 看不見的框在此補上；與既有線框大幅重疊者以既有判定優先
  // （護欄不重寫），其餘作為原子盒注入（階段 4）。
  const pattern =
    options.patternPaths && options.patternPaths.length > 0
      ? analyzePatternRects(items, options.patternPaths, options.pageWidth, options.pageHeight, {
          layout: options.layout ?? 'horizontal',
        })
      : null;
  const patternKind = (f: PatternFrame): FramedKind =>
    f.kind === 'dense-table' ? 'table' : f.kind === 'visual-figure' ? 'image' : 'text';
  const patternFrames: FramedRegion[] = (pattern?.frames ?? [])
    // 類別排除法：歌譜（enableTwoColumnSplit=false）記譜路徑會
    // 形成假框吞和弦，不注入圖樣框；dense-table 例外（同
    // columnSplitAllowed 的誤判類別防線，經文表仍須切欄）
    .filter(
      (f) => options.enableTwoColumnSplit !== false || f.kind === 'dense-table'
    )
    .filter((f) => {
      const fArea = Math.max(1, (f.x1 - f.x0) * (f.y1 - f.y0));
      return !frames.some((existing) => {
        const ix = Math.min(f.x1, existing.x1) - Math.max(f.x0, existing.x0);
        const iy = Math.min(f.y1, existing.y1) - Math.max(f.y0, existing.y0);
        if (ix <= 0 || iy <= 0) return false;
        const existingArea = Math.max(
          1,
          (existing.x1 - existing.x0) * (existing.y1 - existing.y0)
        );
        return ix * iy > Math.min(fArea, existingArea) * 0.5;
      });
    })
    .map((f) => ({
      kind: patternKind(f),
      x0: f.x0,
      x1: f.x1,
      y0: f.y0,
      y1: f.y1,
      items: f.items,
      chars: f.chars,
      internalDividers: 0,
      source: 'pattern' as const,
    }));
  const allFrames = [...frames, ...patternFrames];
  const framedItemSet = new Set(allFrames.flatMap((f) => f.items));
  const units: CutUnit[] = [
    ...items
      .filter((it) => !framedItemSet.has(it))
      .map((it) => ({
        unitKind: 'glyph' as const,
        items: [it],
        x0: it.x,
        x1: it.x + it.width,
        y0: it.y,
        y1: it.y + Math.max(it.fontSize, 1),
        chars: it.str.replace(/\s+/g, '').length,
      })),
    ...allFrames.map((f) => ({
      unitKind: f.kind === 'text' ? ('framed-text' as const) : ('graphic' as const),
      items: f.items,
      framedKind: f.kind,
      ...(f.source === 'pattern' ? { fromPattern: true } : {}),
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
    strongCuts: 0,
    framed: allFrames.map((f) => f.kind),
    patternFrames: patternFrames.length,
    framedSeparatedByX: false,
    hasPartialBand: false,
  };
  const ctx: CutContext = {
    pageWidth: options.pageWidth,
    pageHeight: options.pageHeight,
    dividers,
    patternDividers:
      options.enableTwoColumnSplit === false ? [] : (pattern?.dividers ?? []),
    marginNoise: pattern?.marginNoise ?? new Set(),
    enableTwoColumnSplit: options.enableTwoColumnSplit ?? true,
    minRowsPerSide: options.minRowsPerSide ?? 3,
    stats,
  };

  let leaves = units.length > 0 ? cutNode(units, 0, ctx) : [];

  // 線框文字葉（側欄／引文框）：框內遞迴切分後攤平。階段 5：
  // 含文字框內層子節點＋直屬文字獨立 XY-cut（框內圖樣路徑一併
  // 傳入，排除與葉 bbox 幾乎重合的框自身邊界避免無限遞迴）；
  // visual-figure／dense table 為 graphic 葉整體保留不遞迴。
  leaves = leaves.flatMap((leaf) => {
    if (leaf.framedKind !== 'text' || leaf.items.length === 0) return [leaf];
    if ((options.frameDepth ?? 0) >= 3) return [leaf];
    const inner = analyzeRecursiveCut(leaf.items, {
      ...options,
      frameDepth: (options.frameDepth ?? 0) + 1,
      patternPaths: (options.patternPaths ?? []).filter((p) => {
        const cx = (p.x0 + p.x1) / 2;
        const cy = (p.y0 + p.y1) / 2;
        if (cx < leaf.bbox.x0 - 2 || cx > leaf.bbox.x1 + 2) return false;
        if (cy < leaf.bbox.y0 - 2 || cy > leaf.bbox.y1 + 2) return false;
        const leafArea = Math.max(
          1,
          (leaf.bbox.x1 - leaf.bbox.x0) * (leaf.bbox.y1 - leaf.bbox.y0)
        );
        const pathArea = Math.max(0, p.x1 - p.x0) * Math.max(0, p.y1 - p.y0);
        const sameBox =
          (Math.abs(p.x0 - leaf.bbox.x0) <= 2 &&
            Math.abs(p.x1 - leaf.bbox.x1) <= 2 &&
            Math.abs(p.y0 - leaf.bbox.y0) <= 2 &&
            Math.abs(p.y1 - leaf.bbox.y1) <= 2) ||
          pathArea >= leafArea * 0.9;
        return !sameBox;
      }),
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
    // 圖樣文字框（圓角問題框等）已獨立成葉：採用遞迴結果，
    // 使框內以獨立滿行基準還原，不與同欄寬正文逐行切碎
    if (
      leaves.some((leaf) => leaf.fromPattern && leaf.framedKind === 'text')
    ) {
      reasons.push('pattern-frame');
    }
  }

  return { leaves, stats, adopted: reasons.length > 0, reasons };
}
