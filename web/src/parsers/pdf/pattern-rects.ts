// 圖樣矩形強邊界演算法 v3.1（2027-01-02 定案）。
//
// 核心原則：不做形狀分類（無 isRoundedRect／isAxisRect／
// mergeTableGrids），非文字圖樣一律幾何矩形化；文字交 XY-cut，
// 本演算法在 XY-cut 之前產出原子框與分隔線，矩形邊為強邊界；
// 無文字區塊捨棄／標記不打斷續接；不考慮 L 形；橫／直排由外部傳入。
//
// 問題案例：Google 文件圓角問題框因路徑含貝茲曲線被分隔線收集
// straightOnly 丟棄，框內窄行與同欄寬註解共用滿行基準逐行切碎。
// 本模組由 font-style 擷取的 PatternPath（含曲線／填色／圖片 bbox）
// 重建框：階段 0 頁碼標記 → 階段 1 雜訊過濾＋Guarded Union-Find
// → 階段 2 鄰近貪婪合併＋細線拆 divider → 階段 3 準包含樹＋
// 字元歸屬＋prune。階段 4（AtomicBox 注入 XY-cut、divider 強切）
// 與階段 5（框內遞迴、獨立滿行基準）在 recursive-cut／layout／
// restore 整合，本檔只產出 PatternFrame 樹與 DividerBar。
//
// 階段 0 與既有除噪的對應：noise.markHeaderFooterAndPageNumbers
// 是行級最終除噪（跨頁重複／循序頁碼／槽位），layout 以邊緣帶
// 隔離頁眉頁腳；本檔 tagMarginNoise 是 glyph 級標記，僅供合併
// 否決與 divider 兩側正文判定排除頁碼，不移除文字、不取代既有
// 除噪（能力 superset）。門檻依 v3.1 規格，corpus 校準處註明。
import { isStandalonePageNumber } from './band';
import { median } from './text-join';
import type { PatternPath, RawGlyph } from './types';

export type PatternLayout = 'horizontal' | 'vertical';

export interface Rect {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

/** 階段 1–2 的工作矩形（合併後 pathCount 累計來源路徑數） */
export interface PatternRect extends Rect {
  source: 'vector' | 'image' | 'box-drawing';
  closed: boolean;
  paint: 'stroke' | 'fill' | 'fillStroke';
  color?: string;
  pathCount: number;
}

/** 階段 2 拆出的細線分隔線（厚度 ≤3pt 的 vector 矩形） */
export interface DividerBar {
  orientation: 'h' | 'v';
  /** 橫線為 Y 座標，直線為 X 座標 */
  pos: number;
  start: number;
  end: number;
  thickness: number;
}

export type PatternFrameKind = 'frame-text' | 'visual-figure' | 'dense-table';

/** 階段 3 包含樹節點：框＋直屬文字＋子框（框中框） */
export interface PatternFrame extends Rect {
  kind: PatternFrameKind;
  /** 直屬＋子孫全部 glyph（供原子葉還原） */
  items: RawGlyph[];
  /** 直屬 glyph（不含子框） */
  directItems: RawGlyph[];
  /** 非頁碼有效字數（直屬＋子孫） */
  chars: number;
  children: PatternFrame[];
  pathCount: number;
  source: PatternRect['source'];
}

export interface PatternAnalysis {
  /** 頂層圖樣框（階段 4 AtomicBox 注入 XY-cut） */
  frames: PatternFrame[];
  /** 細線分隔線（階段 4 divider 三條件強切） */
  dividers: DividerBar[];
  /** 階段 0 標記的頁碼／頁眉頁腳 glyph（否決與 divider 判定排除） */
  marginNoise: Set<RawGlyph>;
  /** 超時降級（僅保留圖片／含字框／大型無字圖表） */
  degraded: boolean;
  stats: {
    inputPaths: number;
    filteredPaths: number;
    rectsAfterMerge: number;
    frames: number;
    dividers: number;
  };
}

export interface PatternOptions {
  layout?: PatternLayout;
  /** 外部已標記的頁碼 glyph（未傳入時以單頁規則標記本頁） */
  marginNoise?: Set<RawGlyph>;
  /** 超時降級預算（預設 150ms；測試注入 0 驗證降級路徑） */
  timeBudgetMs?: number;
}

// ── 幾何工具 ──────────────────────────────────────────────────────

const width = (r: Rect): number => Math.max(0, r.x1 - r.x0);
const height = (r: Rect): number => Math.max(0, r.y1 - r.y0);
/** 有效面積：細線以 1pt 最小厚度計，避免面積 0 使合併門檻失效 */
const effArea = (r: Rect): number => Math.max(width(r), 1) * Math.max(height(r), 1);
const interArea = (a: Rect, b: Rect): number =>
  Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) *
  Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
const unionRect = (a: Rect, b: Rect): Rect => ({
  x0: Math.min(a.x0, b.x0),
  x1: Math.max(a.x1, b.x1),
  y0: Math.min(a.y0, b.y0),
  y1: Math.max(a.y1, b.y1),
});
const bboxDistance = (a: Rect, b: Rect): number => {
  const dx = Math.max(0, Math.max(a.x0 - b.x1, b.x0 - a.x1));
  const dy = Math.max(0, Math.max(a.y0 - b.y1, b.y0 - a.y1));
  return Math.hypot(dx, dy);
};
const touches = (a: Rect, b: Rect, tol: number): boolean =>
  a.x0 - tol <= b.x1 && b.x0 - tol <= a.x1 && a.y0 - tol <= b.y1 && b.y0 - tol <= a.y1;

function glyphRect(it: RawGlyph): Rect {
  return { x0: it.x, x1: it.x + it.width, y0: it.y, y1: it.y + Math.max(it.fontSize, 1) };
}
function effectiveChars(items: readonly RawGlyph[]): number {
  let sum = 0;
  for (const it of items) sum += it.str.replace(/\s+/g, '').length;
  return sum;
}

/** 依 y 分列（橫排）或 x 分欄（直排），列內排序；供階段 0／否決判讀 */
function clusterLines(
  items: readonly RawGlyph[],
  medianFs: number,
  layout: PatternLayout
): { pos: number; items: RawGlyph[] }[] {
  const tol = 0.45 * medianFs;
  const key = (it: RawGlyph): number => (layout === 'vertical' ? it.x : it.y);
  const lines: { pos: number; items: RawGlyph[] }[] = [];
  for (const item of [...items].sort((a, b) => key(b) - key(a))) {
    let target = lines.find((l) => Math.abs(l.pos - key(item)) <= tol);
    if (!target) {
      target = { pos: key(item), items: [] };
      lines.push(target);
    }
    target.items.push(item);
    target.pos = target.items.reduce((s, g) => s + key(g), 0) / target.items.length;
  }
  for (const line of lines) {
    line.items.sort((a, b) =>
      layout === 'vertical' ? b.y - a.y : a.x - b.x
    );
  }
  return lines;
}

// ── 階段 0：頁碼／頁眉頁腳標記 ────────────────────────────────────

const PAGE_NUM_LINE_RE =
  /^(?:\d{1,5}|[-–—·•]\s*\d+\s*[-–—·•]|(?:Page|P\.?)\s*\d+(?:\s*(?:of|\/)\s*\d+)?|第\s*\d+\s*[頁页]|\d+\s*\/\s*\d+)$/i;
const SENTENCE_END_RE = /[。！？!?…；;：:]$/;

interface MarginPage {
  items: readonly RawGlyph[];
  width: number;
  height: number;
}

/**
 * 階段 0 tagMarginNoise：跨頁重複偵測（≥3 頁，上下 10% 邊界、
 * 直排加左右 8%，數字換 # 簽名，出現率 ≥max(2, 40% 頁數) 標記；
 * 多行或 >60 字不標）＋單頁規則（上下 7%、直排左右 6%，頁碼
 * regex，或 ≤40 字無句末標點且字級 ≤0.95 中位或與正文距離
 * ≥1.5 行高）。僅標記不移除；行級最終除噪沿用 noise.ts。
 */
export function tagMarginNoise(
  pages: readonly MarginPage[],
  layout: PatternLayout = 'horizontal'
): Set<RawGlyph> {
  const tagged = new Set<RawGlyph>();
  interface LineInfo {
    items: RawGlyph[];
    text: string;
    pageIdx: number;
    inOuterBand: boolean;
    inInnerBand: boolean;
    fontSize: number;
    pos: number;
  }
  const allLines: LineInfo[] = [];

  pages.forEach((page, pageIdx) => {
    if (page.items.length === 0 || page.height <= 0) return;
    const medianFs = median(page.items.map((i) => i.fontSize)) || 12;
    const lineH = medianFs * 1.5;
    const lines = clusterLines(page.items, medianFs, layout);
    const infos: LineInfo[] = lines.map((line) => {
      const text = line.items.map((it) => it.str).join('').trim();
      const minY = Math.min(...line.items.map((it) => it.y));
      const maxY = Math.max(...line.items.map((it) => it.y + Math.max(it.fontSize, 1)));
      const minX = Math.min(...line.items.map((it) => it.x));
      const maxX = Math.max(...line.items.map((it) => it.x + it.width));
      const outerTB = maxY >= page.height * 0.9 || minY <= page.height * 0.1;
      const innerTB = maxY >= page.height * 0.93 || minY <= page.height * 0.07;
      const outerLR =
        layout === 'vertical' && (minX <= page.width * 0.08 || maxX >= page.width * 0.92);
      const innerLR =
        layout === 'vertical' && (minX <= page.width * 0.06 || maxX >= page.width * 0.94);
      return {
        items: line.items,
        text,
        pageIdx,
        inOuterBand: outerTB || outerLR,
        inInnerBand: innerTB || innerLR,
        fontSize: median(line.items.map((it) => it.fontSize)) || medianFs,
        pos: line.pos,
      };
    });
    allLines.push(...infos);

    // 單頁規則
    const bodyPositions = infos.filter((l) => !l.inOuterBand).map((l) => l.pos);
    for (const info of infos) {
      if (!info.inInnerBand || !info.text) continue;
      const band = info.pos >= page.height * 0.5 ? 'top' : 'bottom';
      if (
        PAGE_NUM_LINE_RE.test(info.text.replace(/\s+/g, '')) ||
        isStandalonePageNumber(info.text, band, layout)
      ) {
        info.items.forEach((it) => tagged.add(it));
        continue;
      }
      const chars = info.text.replace(/\s+/g, '').length;
      if (chars > 40 || SENTENCE_END_RE.test(info.text)) continue;
      const distToBody =
        bodyPositions.length > 0
          ? Math.min(...bodyPositions.map((p) => Math.abs(p - info.pos)))
          : Infinity;
      if (info.fontSize <= medianFs * 0.95 || distToBody >= lineH * 1.5) {
        info.items.forEach((it) => tagged.add(it));
      }
    }
  });

  // 跨頁重複偵測
  if (pages.length >= 3) {
    const bySignature = new Map<string, { pages: Set<number>; lines: LineInfo[] }>();
    for (const info of allLines) {
      if (!info.inOuterBand || !info.text) continue;
      if (info.text.replace(/\s+/g, '').length > 60) continue;
      const signature = info.text.replace(/\d+/g, '#').replace(/\s+/g, '');
      let entry = bySignature.get(signature);
      if (!entry) {
        entry = { pages: new Set(), lines: [] };
        bySignature.set(signature, entry);
      }
      entry.pages.add(info.pageIdx);
      entry.lines.push(info);
    }
    const threshold = Math.max(2, Math.ceil(pages.length * 0.4));
    for (const entry of bySignature.values()) {
      if (entry.pages.size >= threshold) {
        for (const line of entry.lines) line.items.forEach((it) => tagged.add(it));
      }
    }
  }
  return tagged;
}

// ── 合併防呆（階段 1–2 共用） ─────────────────────────────────────

interface MergeContext {
  items: readonly RawGlyph[];
  marginNoise: Set<RawGlyph>;
  medianFs: number;
  lineH: number;
}

function textInsideRect(
  rect: Rect,
  ctx: MergeContext,
  excludeMargin = true
): RawGlyph[] {
  return ctx.items.filter((it) => {
    if (excludeMargin && ctx.marginNoise.has(it)) return false;
    const cx = it.x + it.width / 2;
    const cy = it.y + Math.max(it.fontSize, 1) / 2;
    return cx >= rect.x0 && cx <= rect.x1 && cy >= rect.y0 && cy <= rect.y1;
  });
}

/**
 * 封閉大區候選（防呆 A）：寬高 ≥2 字級、面積 ≥4 字級²，且有
 * 閉合路徑或框內有正文字。兩個此類矩形重疊率 <0.05 禁止合併
 * （相鄰問題框／圖片貼表格不被鄰近合併吞成一區）。
 */
export function isEnclosedAreaCandidate(
  rect: PatternRect,
  items: readonly RawGlyph[],
  medianFs: number,
  marginNoise: Set<RawGlyph> = new Set()
): boolean {
  if (width(rect) < medianFs * 2 || height(rect) < medianFs * 2) return false;
  if (effArea(rect) < medianFs * medianFs * 4) return false;
  if (rect.closed || rect.source === 'image') return true;
  const ctx: MergeContext = { items, marginNoise, medianFs, lineH: medianFs * 1.5 };
  return effectiveChars(textInsideRect(rect, ctx)) >= 3;
}

const PUNCT_ONLY_RE = /^[\s\p{P}\p{S}]+$/u;

/**
 * 文字硬否決（防呆 B）：合併新增吞入的外部非頁碼文字若同行連續
 * ≥3 非標點字，或文字面積／deltaA ≥15%，拒絕合併——框與框之間
 * 的正文不得被矩形合併吞掉。deltaA 為合併新增留白面積。
 */
export function violatesTextHardVeto(
  union: Rect,
  parts: readonly Rect[],
  items: readonly RawGlyph[],
  medianFs: number,
  marginNoise: Set<RawGlyph> = new Set(),
  layout: PatternLayout = 'horizontal'
): boolean {
  const deltaA =
    effArea(union) -
    parts.reduce((sum, p) => sum + effArea(p), 0) +
    (parts.length === 2 ? interArea(parts[0], parts[1]) : 0);
  const swallowed = items.filter((it) => {
    if (marginNoise.has(it)) return false;
    const r = glyphRect(it);
    const cx = (r.x0 + r.x1) / 2;
    const cy = (r.y0 + r.y1) / 2;
    if (cx < union.x0 || cx > union.x1 || cy < union.y0 || cy > union.y1) return false;
    // 已在任一原矩形內者不算新增吞入
    return !parts.some(
      (p) => cx >= p.x0 && cx <= p.x1 && cy >= p.y0 && cy <= p.y1
    );
  });
  if (swallowed.length === 0) return false;

  const textArea = swallowed.reduce((sum, it) => sum + effArea(glyphRect(it)), 0);
  if (deltaA > 0 && textArea / deltaA >= 0.15) return true;

  for (const line of clusterLines(swallowed, medianFs, layout)) {
    // 同行連續：依間距 ≤1.5 字級切段，任一段非標點字 ≥3 即否決
    let runChars = 0;
    let prev: RawGlyph | undefined;
    for (const it of line.items) {
      const gap = prev
        ? layout === 'vertical'
          ? prev.y - (it.y + Math.max(it.fontSize, 1))
          : it.x - (prev.x + prev.width)
        : 0;
      if (prev && gap > medianFs * 1.5) runChars = 0;
      const text = it.str.replace(/\s+/g, '');
      if (!PUNCT_ONLY_RE.test(text)) runChars += text.length;
      if (runChars >= 3) return true;
      prev = it;
    }
  }
  return false;
}

function mergeForbidden(
  a: PatternRect,
  b: PatternRect,
  ctx: MergeContext,
  layout: PatternLayout
): boolean {
  // 準包含（交集/子框 ≥90% 且面積明顯不同）不合併：框中框交
  // 階段 3 包含樹；同 bbox 的 fill+stroke 雙描面積相同，仍合併。
  const containment =
    interArea(a, b) / Math.max(1, Math.min(effArea(a), effArea(b)));
  if (
    containment >= 0.9 &&
    Math.abs(effArea(a) - effArea(b)) > Math.max(effArea(a), effArea(b)) * 0.1
  ) {
    return true;
  }
  // 防呆 A：兩者皆封閉大區且重疊率 <0.05
  const overlapRatio =
    interArea(a, b) / Math.max(1, Math.min(effArea(a), effArea(b)));
  if (
    overlapRatio < 0.05 &&
    isEnclosedAreaCandidate(a, ctx.items, ctx.medianFs, ctx.marginNoise) &&
    isEnclosedAreaCandidate(b, ctx.items, ctx.medianFs, ctx.marginNoise)
  ) {
    return true;
  }
  // 防呆 B：合併新吞外部成行正文。校準：任一側為細線（表格網格
  // 線／分隔線，厚度 ≤3pt）時豁免——網格線逐條合併必然暫時
  // 吞入儲存格文字，那是表格本體而非框間正文。
  const thin = (r: Rect): boolean => Math.min(width(r), height(r)) <= 3;
  if (!thin(a) && !thin(b)) {
    if (
      violatesTextHardVeto(
        unionRect(a, b),
        [a, b],
        ctx.items,
        ctx.medianFs,
        ctx.marginNoise,
        layout
      )
    ) {
      return true;
    }
  }
  return false;
}

// ── 階段 1：雜訊過濾＋Guarded Union-Find ─────────────────────────

const BOX_DRAWING_RE = /[─│┌┐└┘├┤┬┴┼╭╮╰╯═║╔╗╚╝╠╣╦╩╬]/;

function prefilterPaths(
  paths: readonly PatternPath[],
  pageWidth: number,
  pageHeight: number,
  ctx: MergeContext
): { rects: PatternRect[]; filtered: number } {
  const pageArea = pageWidth * pageHeight;
  const { medianFs, lineH } = ctx;
  const lines = clusterLines(
    ctx.items.filter((it) => !ctx.marginNoise.has(it)),
    medianFs,
    'horizontal'
  ).map((line) => ({
    y: line.pos,
    x0: Math.min(...line.items.map((it) => it.x)),
    x1: Math.max(...line.items.map((it) => it.x + it.width)),
    fontSize: median(line.items.map((it) => it.fontSize)) || medianFs,
  }));

  // 同底色背景：大面積填色的主導色
  const largeFillColors = new Map<string, number>();
  for (const p of paths) {
    if (p.paint !== 'stroke' && p.color && effArea(p) >= pageArea * 0.3) {
      largeFillColors.set(p.color, (largeFillColors.get(p.color) ?? 0) + 1);
    }
  }

  // 雜訊 1b：漸層／陰影填色堆疊（量測 f5 p154：69 個近同心
  // fill 矩形漸層色階形成假框吞正文）。≥6 個 fill 路徑互疊
  // ≥80%（以較小者計）視為裝飾堆疊全數捨棄；儲存格底色互不
  // 重疊、問題框 fill+stroke 僅 2 層，不受影響。
  const gradientStack = new Set<PatternPath>();
  if (paths.length <= 2000) {
    const fills = paths.filter((p) => p.paint === 'fill' && p.source === 'vector');
    const uf = new UnionFind(fills.length);
    for (let i = 0; i < fills.length; i++) {
      for (let j = i + 1; j < fills.length; j++) {
        const ratio =
          interArea(fills[i], fills[j]) /
          Math.max(1, Math.min(effArea(fills[i]), effArea(fills[j])));
        if (ratio >= 0.8) uf.union(i, j);
      }
    }
    const groupSizes = new Map<number, number>();
    fills.forEach((_, i) => {
      const root = uf.find(i);
      groupSizes.set(root, (groupSizes.get(root) ?? 0) + 1);
    });
    fills.forEach((p, i) => {
      if ((groupSizes.get(uf.find(i)) ?? 0) >= 6) gradientStack.add(p);
    });
  }

  const rects: PatternRect[] = [];
  let filtered = 0;
  for (const p of paths) {
    if (gradientStack.has(p)) {
      filtered++;
      continue;
    }
    const w = width(p);
    const h = height(p);
    const area = effArea(p);
    // 雜訊 1：全頁／背景（>85% 頁面、同底色大填色、或大幅溢出頁外）
    const overflow =
      p.x0 < -pageWidth * 0.05 ||
      p.x1 > pageWidth * 1.05 ||
      p.y0 < -pageHeight * 0.05 ||
      p.y1 > pageHeight * 1.05;
    if (
      area > pageArea * 0.85 ||
      (p.paint !== 'stroke' && area >= pageArea * 0.5) ||
      (overflow && area > pageArea * 0.4) ||
      (p.paint !== 'stroke' &&
        p.color !== undefined &&
        (largeFillColors.get(p.color) ?? 0) >= 2 &&
        area >= pageArea * 0.3)
    ) {
      filtered++;
      continue;
    }
    // 雜訊 2：底線／刪除線（高 <3pt、貼文字底 <0.35 字級或穿中線）
    if (p.source === 'vector' && h < 3 && w >= medianFs) {
      const cy = (p.y0 + p.y1) / 2;
      const isUnderline = lines.some((line) => {
        const rel = cy - line.y;
        const xOverlap = Math.min(p.x1, line.x1) - Math.max(p.x0, line.x0);
        return (
          rel >= -0.35 * line.fontSize &&
          rel <= 0.45 * line.fontSize &&
          xOverlap >= w * 0.5
        );
      });
      if (isUnderline) {
        filtered++;
        continue;
      }
    }
    // 雜訊 3：行內高亮／徽章（高 <1.8 行高且同行緊鄰正文）。
    // 校準：僅填色高亮與小徽章；描邊儲存格框（框內有字）保留，
    // 避免個别儲存格矩形組成的表格被拆掉。
    if (p.source === 'vector' && h > 0 && h < lineH * 1.8 && w < pageWidth * 0.6) {
      const insideChars = effectiveChars(textInsideRect(p, ctx));
      const sameLineAdjacent = lines.some((line) => {
        const lineTop = line.y + line.fontSize;
        const yOverlap = Math.min(p.y1, lineTop) - Math.max(p.y0, line.y);
        if (yOverlap < Math.min(h, line.fontSize) * 0.5) return false;
        const gapLeft = p.x0 - line.x1;
        const gapRight = line.x0 - p.x1;
        return (
          (gapLeft >= -medianFs && gapLeft <= medianFs) ||
          (gapRight >= -medianFs && gapRight <= medianFs) ||
          (p.x0 >= line.x0 - medianFs && p.x1 <= line.x1 + medianFs)
        );
      });
      const isHighlight = p.paint !== 'stroke' && insideChars > 0 && sameLineAdjacent;
      const isBadge =
        w < medianFs * 3 && h < medianFs * 2 && insideChars <= 2 && sameLineAdjacent;
      if (isHighlight || isBadge) {
        filtered++;
        continue;
      }
    }
    rects.push({
      x0: Math.max(0, p.x0),
      x1: Math.min(pageWidth, p.x1),
      y0: Math.max(0, p.y0),
      y1: Math.min(pageHeight, p.y1),
      source: p.source,
      closed: p.closed,
      paint: p.paint,
      ...(p.color ? { color: p.color } : {}),
      pathCount: 1,
    });
  }

  // 雜訊 4：標題轉外框小路徑（等距成列、無文字覆蓋的裝飾點列）
  const small = rects.filter(
    (r) =>
      r.source === 'vector' &&
      width(r) < medianFs * 2 &&
      height(r) < medianFs * 2 &&
      effectiveChars(textInsideRect(r, ctx)) === 0
  );
  if (small.length >= 4) {
    const rows = new Map<number, PatternRect[]>();
    for (const r of small) {
      const key = Math.round(((r.y0 + r.y1) / 2) / (medianFs * 0.5));
      const row = rows.get(key) ?? [];
      row.push(r);
      rows.set(key, row);
    }
    const decorative = new Set<PatternRect>();
    for (const row of rows.values()) {
      if (row.length < 4) continue;
      const sorted = [...row].sort((a, b) => a.x0 - b.x0);
      const gaps = sorted.slice(1).map((r, i) => r.x0 - sorted[i].x1);
      const mean = gaps.reduce((s, g) => s + g, 0) / gaps.length;
      if (mean <= 0) continue;
      const variance =
        gaps.reduce((s, g) => s + (g - mean) ** 2, 0) / gaps.length;
      if (Math.sqrt(variance) / mean < 0.2) {
        sorted.forEach((r) => decorative.add(r));
      }
    }
    if (decorative.size > 0) {
      filtered += decorative.size;
      return { rects: rects.filter((r) => !decorative.has(r)), filtered };
    }
  }
  return { rects, filtered };
}

class UnionFind {
  private parent: number[];
  constructor(n: number) {
    this.parent = Array.from({ length: n }, (_, i) => i);
  }
  find(i: number): number {
    let root = i;
    while (this.parent[root] !== root) root = this.parent[root];
    while (this.parent[i] !== root) {
      const next = this.parent[i];
      this.parent[i] = root;
      i = next;
    }
    return root;
  }
  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[rb] = ra;
  }
}

function componentRects(rects: PatternRect[], uf: UnionFind): PatternRect[] {
  const groups = new Map<number, PatternRect[]>();
  rects.forEach((r, i) => {
    const root = uf.find(i);
    const group = groups.get(root) ?? [];
    group.push(r);
    groups.set(root, group);
  });
  return [...groups.values()].map((group) => {
    const bbox = group.reduce<Rect>((acc, r) => unionRect(acc, r), group[0]);
    return {
      ...bbox,
      source: group.some((r) => r.source === 'image')
        ? ('image' as const)
        : group[0].source,
      closed: group.some((r) => r.closed),
      paint: group.some((r) => r.paint === 'fillStroke')
        ? ('fillStroke' as const)
        : group[0].paint,
      pathCount: group.reduce((sum, r) => sum + r.pathCount, 0),
    };
  });
}

/**
 * 階段 1 extractPatternRects：前置過濾 4 種雜訊後，Guarded
 * Union-Find 以接觸容差 0.5pt 合併相連路徑（防呆 A／B 把關）。
 * 路徑 >500 走 Cell 代表元 Union-Find（每格只記代表元，
 * O(N·α)；長路徑 splitByCellSpan 上限 50 格後
 * attachLongPathsWithGuard）。圖片與字元框線直接加矩形。
 */
export function extractPatternRects(
  items: readonly RawGlyph[],
  paths: readonly PatternPath[],
  pageWidth: number,
  pageHeight: number,
  options?: PatternOptions
): { rects: PatternRect[]; filtered: number; marginNoise: Set<RawGlyph> } {
  const layout = options?.layout ?? 'horizontal';
  const medianFs = median(items.map((i) => i.fontSize)) || 12;
  const marginNoise =
    options?.marginNoise ??
    tagMarginNoise([{ items, width: pageWidth, height: pageHeight }], layout);
  const ctx: MergeContext = { items, marginNoise, medianFs, lineH: medianFs * 1.5 };

  const { rects: filteredRects, filtered } = prefilterPaths(
    paths,
    pageWidth,
    pageHeight,
    ctx
  );
  const rects = [...filteredRects];
  // 字元框線（box-drawing）直接加矩形
  for (const it of items) {
    if (BOX_DRAWING_RE.test(it.str)) {
      rects.push({
        ...glyphRect(it),
        source: 'box-drawing',
        closed: false,
        paint: 'stroke',
        pathCount: 1,
      });
    }
  }
  if (rects.length === 0) return { rects, filtered, marginNoise };

  const uf = new UnionFind(rects.length);
  const tryUnion = (i: number, j: number): void => {
    if (uf.find(i) === uf.find(j)) return;
    if (!touches(rects[i], rects[j], 0.5)) return;
    if (mergeForbidden(rects[i], rects[j], ctx, layout)) return;
    uf.union(i, j);
  };

  if (rects.length > 500) {
    // Cell 代表元：cellSize=max(4, sqrt(pageArea/20000))，每格只記
    // 一個代表元，矩形與格內代表元嘗試合併後成為新代表元。
    const cellSize = Math.max(4, Math.sqrt((pageWidth * pageHeight) / 20000));
    const maxCells = 50;
    const cellRep = new Map<string, number>();
    const longPaths: number[] = [];
    const cellsOf = (r: Rect): string[] => {
      const cells: string[] = [];
      const cx0 = Math.floor((r.x0 - 0.5) / cellSize);
      const cx1 = Math.floor((r.x1 + 0.5) / cellSize);
      const cy0 = Math.floor((r.y0 - 0.5) / cellSize);
      const cy1 = Math.floor((r.y1 + 0.5) / cellSize);
      for (let cx = cx0; cx <= cx1; cx++) {
        for (let cy = cy0; cy <= cy1; cy++) cells.push(`${cx},${cy}`);
      }
      return cells;
    };
    rects.forEach((rect, i) => {
      const cells = cellsOf(rect);
      if (cells.length > maxCells) {
        // splitByCellSpan：長路徑不逐格登記，留待 attach 階段
        longPaths.push(i);
        return;
      }
      for (const cell of cells) {
        const rep = cellRep.get(cell);
        if (rep !== undefined) tryUnion(i, rep);
        cellRep.set(cell, i);
      }
    });
    // attachLongPathsWithGuard：長路徑與其跨越格的代表元逐一嘗試
    for (const i of longPaths) {
      const reps = new Set<number>();
      for (const cell of cellsOf(rects[i])) {
        const rep = cellRep.get(cell);
        if (rep !== undefined) reps.add(rep);
      }
      for (const rep of reps) tryUnion(i, rep);
      for (const cell of cellsOf(rects[i])) {
        if (!cellRep.has(cell)) cellRep.set(cell, i);
      }
    }
  } else {
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        tryUnion(i, j);
      }
    }
  }
  return { rects: componentRects(rects, uf), filtered, marginNoise };
}

// ── 階段 2：鄰近合併＋細線拆分 ────────────────────────────────────

/**
 * 階段 2 coverAndSplitDividers：鄰近合併（maxMergeGap=1.2 行高）
 * 以貪婪最小增量留白比進行（deltaA=U面積-(a+b-交集)，
 * incrRatio=deltaA/U面積 ≤0.30，deltaA ≤1.5×min(a,b) 防大吃小，
 * violatesTextHardVeto 與防呆 A 否決；準包含關係不合併，交
 * 階段 3 包含樹）。rects>150 先剔極小（保留圖片／含字／
 * 面積 >4 字級²）。最後拆分細線（vector 且厚度 ≤3pt）為
 * dividerBars，其餘為 areaRects。
 */
export function coverAndSplitDividers(
  inputRects: readonly PatternRect[],
  items: readonly RawGlyph[],
  pageWidth: number,
  pageHeight: number,
  options?: PatternOptions & { marginNoise?: Set<RawGlyph> }
): { areaRects: PatternRect[]; dividerBars: DividerBar[] } {
  const layout = options?.layout ?? 'horizontal';
  const medianFs = median(items.map((i) => i.fontSize)) || 12;
  const lineH = medianFs * 1.5;
  const marginNoise =
    options?.marginNoise ??
    tagMarginNoise([{ items, width: pageWidth, height: pageHeight }], layout);
  const ctx: MergeContext = { items, marginNoise, medianFs, lineH };

  let rects = [...inputRects];
  if (rects.length > 150) {
    rects = rects.filter(
      (r) =>
        r.source === 'image' ||
        effArea(r) > medianFs * medianFs * 4 ||
        effectiveChars(textInsideRect(r, ctx)) > 0
    );
  }

  const maxMergeGap = lineH * 1.2;
  let merged = true;
  while (merged && rects.length > 1) {
    merged = false;
    let best: { i: number; j: number; incrRatio: number } | null = null;
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i];
        const b = rects[j];
        if (bboxDistance(a, b) > maxMergeGap) continue;
        // 準包含（交集/子框 ≥90%）不合併：框中框交包含樹
        const inter = interArea(a, b);
        if (inter / Math.max(1, Math.min(effArea(a), effArea(b))) >= 0.9) continue;
        const union = unionRect(a, b);
        const deltaA = effArea(union) - (effArea(a) + effArea(b) - inter);
        const incrRatio = deltaA / Math.max(1, effArea(union));
        if (incrRatio > 0.3) continue;
        if (deltaA > 1.5 * Math.min(effArea(a), effArea(b))) continue;
        if (best && incrRatio >= best.incrRatio) continue;
        if (mergeForbidden(a, b, ctx, layout)) continue;
        best = { i, j, incrRatio };
      }
    }
    if (best) {
      const a = rects[best.i];
      const b = rects[best.j];
      const combined: PatternRect = {
        ...unionRect(a, b),
        source: a.source === 'image' || b.source === 'image' ? 'image' : a.source,
        closed: a.closed || b.closed,
        paint: a.paint === 'fillStroke' || b.paint === 'fillStroke' ? 'fillStroke' : a.paint,
        pathCount: a.pathCount + b.pathCount,
      };
      rects = rects.filter((_, idx) => idx !== best!.i && idx !== best!.j);
      rects.push(combined);
      merged = true;
    }
  }

  const areaRects: PatternRect[] = [];
  const dividerBars: DividerBar[] = [];
  for (const rect of rects) {
    const w = width(rect);
    const h = height(rect);
    if (rect.source === 'vector' && Math.min(w, h) <= 3 && Math.max(w, h) >= medianFs * 2) {
      if (w >= h) {
        dividerBars.push({
          orientation: 'h',
          pos: (rect.y0 + rect.y1) / 2,
          start: rect.x0,
          end: rect.x1,
          thickness: h,
        });
      } else {
        dividerBars.push({
          orientation: 'v',
          pos: (rect.x0 + rect.x1) / 2,
          start: rect.y0,
          end: rect.y1,
          thickness: w,
        });
      }
    } else if (Math.max(w, h) >= medianFs) {
      areaRects.push(rect);
    }
    // 其餘極小碎片視為裝飾捨棄（不打斷續接）
  }
  return { areaRects, dividerBars };
}

// ── 階段 3：準包含樹＋字元歸屬＋prune ─────────────────────────────

interface TreeNode {
  rect: PatternRect;
  parent: TreeNode | null;
  children: TreeNode[];
  directItems: RawGlyph[];
}

function buildContainmentTree(areaRects: PatternRect[]): TreeNode[] {
  const nodes: TreeNode[] = areaRects.map((rect) => ({
    rect,
    parent: null,
    children: [],
    directItems: [],
  }));
  for (const node of nodes) {
    let bestParent: TreeNode | null = null;
    for (const candidate of nodes) {
      if (candidate === node) continue;
      if (effArea(candidate.rect) <= effArea(node.rect)) continue;
      const ratio = interArea(node.rect, candidate.rect) / Math.max(1, effArea(node.rect));
      if (ratio < 0.9) continue;
      if (!bestParent || effArea(candidate.rect) < effArea(bestParent.rect)) {
        bestParent = candidate;
      }
    }
    node.parent = bestParent;
    bestParent?.children.push(node);
  }
  return nodes.filter((n) => n.parent === null);
}

function assignGlyphs(
  roots: TreeNode[],
  items: readonly RawGlyph[],
  medianFs: number,
  layout: PatternLayout
): void {
  const allNodes: TreeNode[] = [];
  const collect = (node: TreeNode): void => {
    allNodes.push(node);
    node.children.forEach(collect);
  };
  roots.forEach(collect);
  if (allNodes.length === 0) return;
  const depthOf = (node: TreeNode): number => {
    let depth = 0;
    let cur: TreeNode | null = node;
    while (cur?.parent) {
      depth++;
      cur = cur.parent;
    }
    return depth;
  };

  // 先以間距 ≤1.5 字級切文字段 runs，再逐字雙判歸屬
  for (const line of clusterLines(items, medianFs, layout)) {
    const runs: RawGlyph[][] = [[]];
    for (const it of line.items) {
      const curr = runs[runs.length - 1];
      const prev = curr[curr.length - 1];
      const gap = prev
        ? layout === 'vertical'
          ? prev.y - (it.y + Math.max(it.fontSize, 1))
          : it.x - (prev.x + prev.width)
        : 0;
      if (prev && gap > medianFs * 1.5) runs.push([it]);
      else curr.push(it);
    }
    for (const run of runs) {
      const assignments = run.map((it) => {
        const r = glyphRect(it);
        const cx = (r.x0 + r.x1) / 2;
        const cy = (r.y0 + r.y1) / 2;
        let best: { node: TreeNode; overlap: number; depth: number } | null = null;
        for (const node of allNodes) {
          const rect = node.rect;
          if (cx < rect.x0 || cx > rect.x1 || cy < rect.y0 || cy > rect.y1) continue;
          const overlap = interArea(r, rect) / Math.max(1, effArea(r));
          if (overlap < 0.6) continue;
          const depth = depthOf(node);
          if (
            !best ||
            depth > best.depth ||
            (depth === best.depth && overlap > best.overlap)
          ) {
            best = { node, overlap, depth };
          }
        }
        return { it, best };
      });
      // 擦邊保護：整段僅 1–2 字擦到框角（重疊 <25% 已被 60% 門檻
      // 擋下）；段內僅 1–2 字進框且重疊未達 75% 者留框外，
      // 避免行尾字被鄰框吞走打斷句子。
      const inside = assignments.filter((a) => a.best);
      const runChars = effectiveChars(run);
      const edgeGraze =
        inside.length > 0 &&
        inside.length <= 2 &&
        runChars >= 3 &&
        inside.every((a) => a.best!.overlap < 0.75) &&
        inside.length < assignments.length;
      if (edgeGraze) continue;
      for (const { it, best } of assignments) {
        best?.node.directItems.push(it);
      }
    }
  }
}

function pruneTree(
  node: TreeNode,
  ctx: MergeContext,
  dividerBars: readonly DividerBar[]
): PatternFrame | null {
  const children = node.children
    .map((child) => pruneTree(child, ctx, dividerBars))
    .filter((c): c is PatternFrame => c !== null);
  const directChars = effectiveChars(
    node.directItems.filter((it) => !ctx.marginNoise.has(it))
  );
  const childChars = children.reduce((sum, c) => sum + c.chars, 0);
  const chars = directChars + childChars;
  const rect = node.rect;

  let kind: PatternFrameKind | null = null;
  if (chars > 0 || children.length > 0) {
    // dense table：內部分隔線 ≥3，或路徑密集（網格逐線繪製）且多列
    const internalDividers = dividerBars.filter((d) =>
      d.orientation === 'h'
        ? d.pos > rect.y0 + 2 && d.pos < rect.y1 - 2 && d.end > rect.x0 && d.start < rect.x1
        : d.pos > rect.x0 + 2 && d.pos < rect.x1 - 2 && d.end > rect.y0 && d.start < rect.y1
    ).length;
    const rows = clusterLines(node.directItems, ctx.medianFs, 'horizontal').length;
    kind =
      internalDividers >= 3 || (rect.pathCount >= 6 && rows >= 3)
        ? 'dense-table'
        : 'frame-text';
  } else if (
    // 無字圖片為 visual-figure 佔位；corpus 校準：寬高皆 ≥3 字級
    // 才佔位，章首小裝飾圖（量測 f6：22×17pt）捨棄不打斷續接，
    // 否則整頁被原子化採用遞迴切分而碎裂（646→866 區塊回歸）。
    (rect.source === 'image' &&
      width(rect) >= ctx.medianFs * 3 &&
      height(rect) >= ctx.medianFs * 3) ||
    (width(rect) >= ctx.medianFs * 3 &&
      height(rect) >= ctx.medianFs * 3 &&
      rect.pathCount >= 4)
  ) {
    kind = 'visual-figure';
  }
  if (kind === null) {
    // 裝飾捨棄；子節點已 prune 者由呼叫端在頂層收集（見 analyze）
    return null;
  }
  const items = [...node.directItems, ...children.flatMap((c) => c.items)];
  return {
    kind,
    x0: rect.x0,
    x1: rect.x1,
    y0: rect.y0,
    y1: rect.y1,
    items,
    directItems: node.directItems,
    chars,
    children,
    pathCount: rect.pathCount,
    source: rect.source,
  };
}

/**
 * 完整分析（階段 0–3）：產出頂層圖樣框樹與分隔線，供階段 4
 * 注入 XY-cut。超時（>150ms）降級：保留圖片、含文字框、大型
 * 無字圖表（≥5% 頁面），其餘捨棄不打斷續接。
 */
const analysisCache = new WeakMap<object, WeakMap<object, Map<string, PatternAnalysis>>>();

/**
 * 同頁 layout shadow 與 framed 判定會以相同 items/paths 參照重算；
 * 純函數結果以參照快取（僅無自訂 marginNoise 時），避免 3x 重算。
 */
export function analyzePatternRects(
  items: readonly RawGlyph[],
  paths: readonly PatternPath[],
  pageWidth: number,
  pageHeight: number,
  options?: PatternOptions
): PatternAnalysis {
  if (options?.marginNoise) {
    return analyzePatternRectsUncached(items, paths, pageWidth, pageHeight, options);
  }
  const key = `${pageWidth}x${pageHeight}:${options?.layout ?? 'horizontal'}`;
  let byPaths = analysisCache.get(items);
  if (!byPaths) { byPaths = new WeakMap(); analysisCache.set(items, byPaths); }
  let byKey = byPaths.get(paths);
  if (!byKey) { byKey = new Map(); byPaths.set(paths, byKey); }
  const hit = byKey.get(key);
  if (hit) return hit;
  const result = analyzePatternRectsUncached(items, paths, pageWidth, pageHeight, options);
  byKey.set(key, result);
  return result;
}

function analyzePatternRectsUncached(
  items: readonly RawGlyph[],
  paths: readonly PatternPath[],
  pageWidth: number,
  pageHeight: number,
  options?: PatternOptions
): PatternAnalysis {
  const startedAt = performance.now();
  const layout = options?.layout ?? 'horizontal';
  const medianFs = median(items.map((i) => i.fontSize)) || 12;
  const marginNoise =
    options?.marginNoise ??
    tagMarginNoise([{ items, width: pageWidth, height: pageHeight }], layout);
  const ctx: MergeContext = { items, marginNoise, medianFs, lineH: medianFs * 1.5 };
  const empty: PatternAnalysis = {
    frames: [],
    dividers: [],
    marginNoise,
    degraded: false,
    stats: {
      inputPaths: paths.length,
      filteredPaths: 0,
      rectsAfterMerge: 0,
      frames: 0,
      dividers: 0,
    },
  };
  if (paths.length === 0 || pageWidth <= 0 || pageHeight <= 0) return empty;

  const { rects, filtered } = extractPatternRects(items, paths, pageWidth, pageHeight, {
    layout,
    marginNoise,
  });
  const { areaRects, dividerBars } = coverAndSplitDividers(
    rects,
    items,
    pageWidth,
    pageHeight,
    { layout, marginNoise }
  );

  const budget = options?.timeBudgetMs ?? 150;
  const degraded = performance.now() - startedAt > budget;

  const roots = buildContainmentTree(areaRects);
  assignGlyphs(roots, items, medianFs, layout);

  const frames: PatternFrame[] = [];
  const collectFrames = (node: TreeNode): void => {
    const frame = pruneTree(node, ctx, dividerBars);
    if (frame) {
      frames.push(frame);
    } else {
      // 裝飾父框捨棄，子框提升為頂層
      node.children.forEach(collectFrames);
    }
  };
  roots.forEach(collectFrames);

  const pageArea = pageWidth * pageHeight;
  const kept = degraded
    ? frames.filter(
        (f) =>
          f.source === 'image' ||
          f.chars > 0 ||
          effArea(f) >= pageArea * 0.05
      )
    : frames;

  return {
    frames: kept,
    dividers: dividerBars,
    marginNoise,
    degraded,
    stats: {
      inputPaths: paths.length,
      filteredPaths: filtered,
      rectsAfterMerge: areaRects.length,
      frames: kept.length,
      dividers: dividerBars.length,
    },
  };
}
