// PDF 字元層去重（2027-01-02 歌譜重字根因修復）：
// 部分 PDF（假粗體／描邊強調的常見手法）將同一字元在幾乎相同位置
// 繪製兩次，文字層因此出現「呼呼召」「終極賽終極賽程」等重字。
// pdftotext 原文乾淨，證實重字是抽取引入；摺疊層（同字相鄰）救不了
// 詞句級重複與 heading／保護表內假疊字，治本點在抽取層。
//
// 判定（同頁內）：str 完全相同＋同字體＋字級相近（±2%），且
// bbox 中心距 < 1pt，或（重疊率 > 80% 且中心距 ≤ 0.25×字級），
// 視為雙重繪製，保留先出現的一份。重疊率須加絕對偏移上限：
// 目錄引導點長 item 寬 268pt、偏移 18.7pt 重疊率仍達 93%，
// 那是裁切後的可見引導線而非雙重繪製（f4 實測誤殺）。
// 真疊字是兩個不同位置（相距約一字級），不可能命中；
// 不限歌譜，任何雙重繪製 PDF 皆受益。
//
// 效能：以 (str, fontFamily) 分組＋8pt 空間格鄰近比對，
// 只與搜尋半徑內已保留者比較，避免同字大量出現時 O(n²)。
import type { RawGlyph } from './types';

const CELL = 8;
/** 中心距門檻（pt）：實測雙重繪製偏移 0.1–0.2pt */
const CENTER_DIST = 1;
/** bbox 重疊率門檻（交集／較小面積） */
const OVERLAP_RATIO = 0.8;

interface KeptGlyph {
  cx: number;
  cy: number;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  fontSize: number;
}

function bboxOf(g: RawGlyph): KeptGlyph {
  const w = Math.max(g.width, 0);
  const h = Math.max(g.height, 0);
  return {
    cx: g.x + w / 2,
    cy: g.y + h / 2,
    x0: g.x,
    x1: g.x + w,
    y0: g.y,
    y1: g.y + h,
    fontSize: g.fontSize,
  };
}

function isDoubleDrawn(a: KeptGlyph, b: KeptGlyph): boolean {
  const sizeRatio = a.fontSize / b.fontSize;
  if (sizeRatio < 0.98 || sizeRatio > 1.02) return false;
  const centerDist = Math.hypot(a.cx - b.cx, a.cy - b.cy);
  if (centerDist < CENTER_DIST) return true;
  if (centerDist > 0.25 * a.fontSize) return false;
  const ix = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const iy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  if (ix <= 0 || iy <= 0) return false;
  const minArea = Math.min((a.x1 - a.x0) * (a.y1 - a.y0), (b.x1 - b.x0) * (b.y1 - b.y0));
  return minArea > 0 && (ix * iy) / minArea > OVERLAP_RATIO;
}

/**
 * 逐頁字元去重器：extract 迴圈逐 item 餵入，isDuplicate 為 true 者
 * 不進 items（但 operator 對齊游標仍須照常推進，由呼叫端負責）。
 * 每頁新建一個實例（去重範圍限同頁）。
 */
export function createGlyphDeduper(): { isDuplicate: (g: RawGlyph) => boolean } {
  const buckets = new Map<string, KeptGlyph[]>();
  return {
    isDuplicate(g: RawGlyph): boolean {
      const box = bboxOf(g);
      // 搜尋半徑：重疊率 >80% 允許的中心偏移上限約 25% 寬／高
      const radius = Math.min(40, Math.max(1.5, (box.x1 - box.x0) * 0.25, (box.y1 - box.y0) * 0.25));
      const prefix = `${g.str}\0${g.fontFamily}\0`;
      const minCellX = Math.floor((box.cx - radius) / CELL);
      const maxCellX = Math.floor((box.cx + radius) / CELL);
      const minCellY = Math.floor((box.cy - radius) / CELL);
      const maxCellY = Math.floor((box.cy + radius) / CELL);
      for (let cx = minCellX; cx <= maxCellX; cx++) {
        for (let cy = minCellY; cy <= maxCellY; cy++) {
          const kept = buckets.get(`${prefix}${cx},${cy}`);
          if (kept?.some((k) => isDoubleDrawn(box, k))) return true;
        }
      }
      const key = `${prefix}${Math.floor(box.cx / CELL)},${Math.floor(box.cy / CELL)}`;
      const list = buckets.get(key);
      if (list) list.push(box);
      else buckets.set(key, [box]);
      return false;
    },
  };
}
