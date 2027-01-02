// pdf.ts 解構階段 1：內部型別與 PageLine 階段狀態（規劃 §4 階段 1）。
//
// 本檔為管線各模組的共同語言，屬葉模組：只依賴 @reader/shared 型別，
// 不 import pdf/* 其他模組（葉模組，eslint 邊界規則強制），避免循環依賴。
// RawGlyph / DividerLine / PageData / PageLine 四個介面自 parsers/pdf.ts
// C 區（原 296–353 行）逐字搬移，僅加上 export；欄位、型別、可變性零改變。
//
// 資料流：RawGlyph[]（逐頁擷取）→ PageData → PageLine[]（還原）→ TextBlock[]（組裝）。
// PageLine 是單一可變型別，欄位在不同階段被填入／改寫；下方階段別名
// （RestoredLine / SequencedLine / NoisedLine / AssembleInputLine）皆為
// PageLine 的同義別名，只標註「到此階段為止哪些欄位已定案」，
// 不改欄位可變性、不加 readonly、不以判別聯合或交集型別強制保證——
// 保證是文件約定而非型別強制，後續階段搬移時以此為交接契約核對。
import type { DocCategory } from '@reader/shared';

export interface RawGlyph {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize: number;
  fontFamily: string;
  isRotatedVertical: boolean;
  isBold: boolean;
  /** 非預設黑色之填色（#rrggbb 小寫）；預設黑色為 undefined */
  color?: string;
}

export interface DividerLine {
  orientation: 'h' | 'v';
  /** 橫線為 Y 座標，直線為 X 座標 */
  pos: number;
  start: number;
  end: number;
}

export interface PageData {
  pageNumber: number;
  width: number;
  height: number;
  items: RawGlyph[];
  dividers?: DividerLine[];
  /** 圖樣路徑（v3.1 pattern-rects 輸入）：含曲線路徑的幾何矩形化 bbox */
  patternPaths?: PatternPath[];
}

/**
 * 非文字圖樣路徑的幾何矩形（pattern-rects v3.1 階段 1 輸入）：
 * 不做形狀分類，圓角框／表格網格／填色塊／圖片一律以 bbox 表示，
 * 曲線以控制點 bbox 近似（圓角矩形控制點即落在框邊，bbox 精確）。
 * 座標與 RawGlyph 同系（PDF 座標，y 向上）。
 */
export interface PatternPath {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  source: 'vector' | 'image';
  /** 路徑是否閉合（closePath／rectangle／圖片恆 true） */
  closed: boolean;
  /** 繪製方式：描邊／填色／兩者（背景與高亮過濾判讀用） */
  paint: 'stroke' | 'fill' | 'fillStroke';
  /** 填色（fill／fillStroke）或描邊色（stroke）；預設黑／未知為 undefined */
  color?: string;
  /** 路徑子操作數（圖表密度判讀用） */
  segmentCount: number;
}

export interface PageLine {
  text: string;
  pageNumber: number;
  /** 虛擬切頁序號（僅解析內部使用，供 sameFlow／邊界計算；未切頁時等於 undefined） */
  virtualPage?: number;
  /** 同實體頁內的子頁序號（僅於該頁切出 2 個以上子頁時設置，持久化至 TextBlock.subPage） */
  subPage?: number;
  pageWidth: number;
  pageHeight: number;
  x: number;
  y: number;
  width: number;
  fontSize: number;
  fontFamily: string;
  isBold: boolean;
  color?: string;
  weight: number;
  gapBeforeRatio?: number;
  gapAfterRatio?: number;
  colId: number;
  layout: 'horizontal' | 'vertical';
  band: 'top' | 'bottom' | 'middle';
  category: DocCategory;
  isParagraphBreak: boolean;
  isNoise: boolean;
  /** 行首序號與次字間之視覺間距比例（gap / fontSize） */
  leadingGapRatio?: number;
}

// ── PageLine 階段狀態 ──────────────────────────────────────────────
// 階段順序（parsePdfFile 主編排）：
//   還原（buildHorizontalLines / restoreHorizontalPage / restoreVerticalPage）
//   → 排序定案（parsePdfFile 逐區賦 virtualPage/subPage、覆寫邊緣 band）
//   → 除噪（markHeaderFooterAndPageNumbers）
//   → 子頁重排＋置中表格列正規化（reorderSubPagesByContinuity /
//     normalizeCenteredTableRows）
//   → 組裝（assembleBlocks，只讀不改行欄位）
//
// 各階段保證（欄位一經定案，後續階段除註明者外不再改寫）：

/**
 * 還原完成的行（建行／橫排／直排還原的輸出）。
 * 已定案：text、pageNumber、pageWidth、pageHeight、x、y、width、
 * fontSize、fontFamily、isBold、weight、colId、layout、category
 * 皆於建構時填入且後續不再改寫；band 已依位置初步判定（見下）；isParagraphBreak 已依相鄰行距判定（初始 false，
 * 間距達門檻者改 true）；gapBeforeRatio/gapAfterRatio 僅在與相鄰行
 * 間距 > 0 時填入（首／末行或間距不為正者為 undefined）；
 * leadingGapRatio 僅橫排且行首為綱目序號時填入；color 僅在主導填色
 * 為非預設黑色時填入。
 * 尚未定案：isNoise 僅為初始值（一般行 false；橫排還原隔離出的
 * 旋轉頁邊浮水印行已依邊緣位置預標），最終除噪判定在 NoisedLine 階段；
 * virtualPage 尚未賦值；subPage 僅雙欄橫排還原已預標內部序號，
 * 其餘為 undefined，兩者皆待 SequencedLine 階段定案；
 * band 可能被排序定案階段覆寫（頁邊區強制 top/bottom、多區 middle）。
 */
export type RestoredLine = PageLine;

/**
 * 排序定案的行（parsePdfFile 逐頁／逐區編排後、除噪前）。
 * 在 RestoredLine 之外已定案：virtualPage 每行皆已賦值；
 * subPage 僅同實體頁切出 2 個以上子頁（或雙欄還原內部分段）時
 * 可能設置，邊緣區與旋轉浮水印行維持 undefined；
 * band 已定案（邊緣區與多區覆寫完成），後續不再改寫。
 * 尚未定案：isNoise 仍為初始／預標值，待除噪階段；
 * virtualPage/subPage 之後仍可能被子頁重排階段整體重編（見下）。
 */
export type SequencedLine = PageLine;

/**
 * 除噪完成的行（markHeaderFooterAndPageNumbers 後）。
 * 在 SequencedLine 之外已定案：isNoise 為最終判定——除噪階段
 * 只將行標為 true、從不改回 false，後續階段亦不再改寫 isNoise。
 * 尚未定案：行序與 virtualPage/subPage 可能被子頁重排階段
 * （reorderSubPagesByContinuity）依跨頁延續性重排／重編。
 */
export type NoisedLine = PageLine;

/**
 * 組裝輸入行（子頁重排＋置中表格列正規化後，assembleBlocks 與
 * 階段 0 T3 PageLine 快照 observer 的輸入）。
 * 全部欄位已定案：行序、virtualPage/subPage、band、isNoise 皆為
 * 最終值；正規化合併出的置中表格列為新物件（text/x/width 合併，
 * 其餘欄位承自原首行）。assembleBlocks 只讀取行欄位，不再改寫。
 */
export type AssembleInputLine = PageLine;
