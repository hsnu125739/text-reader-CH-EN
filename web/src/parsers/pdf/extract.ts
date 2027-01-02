// pdf.ts 解構階段 4：逐頁 glyph 擷取迴圈與掃描偵測
// （規劃 §4 階段 4、§2 extract.ts 職責）。
// 自 parsers/pdf.ts N 區 parsePdfFile 逐字搬移：迴圈本體、opCursor
// 對齊、Fake Bold／填色判讀、structHints 收集與 §4.3.1 掃描門檻
// （30 字／頁均 15 字、range 首段閘門）零改變，僅以參數
// （pdfDoc／range／options）取代原閉包變數，註解隨程式搬。
// 明示不做：分類／範本／逐頁決策段與縮圖觸發點留在 pdf/index.ts
// 編排層原地，決策順序與樣本不變；開檔（getDocument）與 destroy
// 亦留編排層，因 metadata／縮圖／書籤提示後續共用同一 pdfDoc。
// D-P4：掃描版偵測拋 PipelineError（EMPTY_CONTENT＋友善訊息），不再是裸 Error。
import type { ImportProgress } from '@reader/shared';
import { PipelineError } from '../../domain/errors';
import type * as PdfjsType from 'pdfjs-dist';
import type { PdfjsModule } from '../../core/pdfjs-loader';
import { pickModeKey } from '../../core/structure/style';
import {
  isPuaCodePoint,
  recordPuaFont,
  type PuaFontRecord,
} from '../../core/glyph-map';
import { extractTextOpStyles, resolvePdfFontInfo } from './font-style';
import { createGlyphDeduper } from './glyph-dedupe';
import { extractPageStructHints, type PdfStructHint } from './structure-hints';
import type { DividerLine, PageData, PatternPath, RawGlyph } from './types';

const SCANNED_PDF_ERROR =
  '此 PDF 疑似為掃描圖片檔（無內嵌文字層），目前不支援 OCR，請改用可選取文字的 PDF 或其他格式。';

export interface ExtractPagesOptions {
  /** pdfjs operator 常數表（原編排層 pdfjs.OPS，Fake Bold／填色判讀用） */
  ops: PdfjsModule['OPS'];
  /** 是否為分段解析（掃描偵測閘門：非分段或首段才擋純掃描檔） */
  isRanged: boolean;
  onProgress?: (p: ImportProgress) => void;
}

export interface ExtractPagesResult {
  pages: PageData[];
  structHints: PdfStructHint[];
  largeImagePageSet: Set<number>;
  /** 實際解析頁數（掃描偵測分母；編排層除噪比例計算續用同一值） */
  scannedPageCount: number;
  /**
   * F3：PUA 字元逐字字體紀錄（抽取層是唯一知道每字實際字體之處；
   * 行／區塊層只剩主導字體）。字體不可用記 '' 哨兵，歧義降級不猜。
   */
  puaFonts: PuaFontRecord;
}

/**
 * 逐頁擷取 glyph（range 為編排層正規化後之 1-based 含端點頁碼），
 * 並於擷取後執行掃描版偵測（命中即拋 PipelineError EMPTY_CONTENT，D-P4）。
 */
export async function extractPages(
  pdfDoc: PdfjsType.PDFDocumentProxy,
  range: { start: number; end: number },
  { ops, isRanged, onProgress }: ExtractPagesOptions
): Promise<ExtractPagesResult> {
  const numPages = pdfDoc.numPages;
  const rangeStart = range.start;
  const rangeEnd = range.end;
  const pages: PageData[] = [];
  const structHints: PdfStructHint[] = [];
  const largeImagePageSet = new Set<number>();
  let totalEffectiveChars = 0;
  const puaFonts: PuaFontRecord = {};

  for (let pageNum = rangeStart; pageNum <= rangeEnd; pageNum++) {
    onProgress?.({
      stage: 'parsing',
      message: `正在解析 PDF 第 ${pageNum} / ${numPages} 頁…`,
      current: pageNum,
      total: numPages,
    });

    const page = await pdfDoc.getPage(pageNum);
    try {
    const viewport = page.getViewport({ scale: 1 });
    const textContent = await page.getTextContent();
    const styles = textContent.styles as Record<
      string,
      { fontFamily?: string; vertical?: boolean }
    >;

    // 載入頁面字型物件以讀取真實字族／粗細、Fake Bold（Tr = 2）與文字填色
    let fakeBoldFlags: boolean[] | null = null;
    let fillColorFlags: (string | undefined)[] | null = null;
    let pageDividers: DividerLine[] = [];
    let pagePatternPaths: PatternPath[] = [];
    const resolvedFonts = new Map<string, { fontFamily: string; isBold: boolean }>();
    try {
      const opList = await page.getOperatorList();
      const opStyles = extractTextOpStyles(opList, ops, viewport.width * viewport.height);
      fakeBoldFlags = opStyles.fakeBold;
      fillColorFlags = opStyles.colors;
      pageDividers = opStyles.dividers;
      pagePatternPaths = opStyles.patternPaths;
      if (opStyles.hasLargeImage) largeImagePageSet.add(pageNum);
      for (const fname of Object.keys(styles ?? {})) {
        const commonObj = page.commonObjs.has(fname) ? page.commonObjs.get(fname) : null;
        resolvedFonts.set(fname, resolvePdfFontInfo(fname, styles[fname]?.fontFamily, commonObj));
      }
    } catch {
      // 個別頁面 operatorList 不可用時安全退回 styles 資訊
    }

    const items: RawGlyph[] = [];
    // 字元層去重（雙重繪製）：opCursor 對齊照常推進，僅不收重複 item
    const deduper = createGlyphDeduper();
    let opCursor = 0;
    for (const raw of textContent.items) {
      if (!('str' in raw) || !raw.str) continue;
      const cleanStr = raw.str
        // eslint-disable-next-line no-control-regex -- 逐字搬移保留原 regex（pdf.ts 原排除 lint）
        .replace(/\u0000/g, '')
        .replace(/[\u2F00-\u2FDF]/g, (ch) => ch.normalize('NFKC'));
      const nonWsCount = cleanStr.replace(/\s+/g, '').length;
      if (nonWsCount === 0) continue;

      let isFakeBold = false;
      let glyphColor: string | undefined;
      if (fakeBoldFlags || fillColorFlags) {
        let boldHits = 0;
        const colorCounts = new Map<string, number>();
        for (let k = 0; k < nonWsCount; k++) {
          const idx = opCursor + k;
          if (fakeBoldFlags && idx < fakeBoldFlags.length && fakeBoldFlags[idx]) boldHits++;
          if (fillColorFlags && idx < fillColorFlags.length) {
            const c = fillColorFlags[idx];
            if (c) colorCounts.set(c, (colorCounts.get(c) ?? 0) + 1);
          }
        }
        isFakeBold = boldHits >= nonWsCount * 0.5;
        glyphColor = pickModeKey(colorCounts);
        opCursor += nonWsCount;
      }

      const [a, b, c, d, tx, ty] = raw.transform;
      const fontSize =
        Math.hypot(a, b) || Math.hypot(c, d) || Math.abs(raw.height) || 12;
      const style = styles?.[raw.fontName];
      const isRotatedVertical =
        Boolean(style?.vertical) ||
        Math.abs(b) + Math.abs(c) > (Math.abs(a) + Math.abs(d)) * 1.2;

      const fontInfo =
        resolvedFonts.get(raw.fontName) ??
        resolvePdfFontInfo(raw.fontName, style?.fontFamily, null);
      const isBold = fontInfo.isBold || isFakeBold;

      const width =
        raw.width > 0
          ? raw.width
          : isRotatedVertical
            ? fontSize
            : fontSize * cleanStr.length * 0.55;
      const height = raw.height > 0 ? raw.height : fontSize;

      const item: RawGlyph = {
        str: cleanStr,
        x: tx,
        y: ty,
        width,
        height,
        fontSize,
        fontFamily: fontInfo.fontFamily,
        isRotatedVertical,
        isBold,
        ...(glyphColor ? { color: glyphColor } : {}),
      };
      if (deduper.isDuplicate(item)) continue;
      totalEffectiveChars += nonWsCount;
      // F3：PUA 造字逐字記錄實際字體（fontInfo 已正規化字族名）
      for (const ch of cleanStr) {
        const cp = ch.codePointAt(0);
        if (cp !== undefined && isPuaCodePoint(cp)) {
          recordPuaFont(puaFonts, ch, fontInfo.fontFamily);
        }
      }
      items.push(item);
    }

    pages.push({
      pageNumber: pageNum,
      width: viewport.width,
      height: viewport.height,
      items,
      ...(pageDividers.length > 0 ? { dividers: pageDividers } : {}),
      ...(pagePatternPaths.length > 0 ? { patternPaths: pagePatternPaths } : {}),
    });

    const pageStruct = await extractPageStructHints(page, pageNum);
    if (pageStruct.length > 0) {
      structHints.push(...pageStruct);
    }
    } finally {
      page.cleanup?.();
    }
  }

  // §4.3.1 掃描版 PDF 偵測（建檔首段 rangeStart === 1 仍須擋下純掃描 PDF）
  const scannedPageCount = Math.max(1, rangeEnd - rangeStart + 1);
  const avgCharsPerPage = totalEffectiveChars / scannedPageCount;
  if ((!isRanged || rangeStart === 1) && (totalEffectiveChars < 30 || avgCharsPerPage < 15)) {
    throw new PipelineError('EMPTY_CONTENT', 'extract', SCANNED_PDF_ERROR);
  }

  return { pages, structHints, largeImagePageSet, scannedPageCount, puaFonts };
}
