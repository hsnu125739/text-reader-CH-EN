// pdf.ts 解構階段 2（D）：字型解析、operator list 樣式擷取
// （Fake Bold Tr=2、文字填色、分隔線、大面積圖片）與矩陣運算。
// 自 parsers/pdf.ts D 區逐字搬移（僅加上 export，註解隨程式搬），
// Fake Bold 判定等調試知識零改變。extractTextOpStyles 簽名原用
// pdf.ts 內 PdfjsModule 型別，改 import core/pdfjs-loader 同名型別
// （定義同為 typeof pdfjs-dist，型別層零差異；執行期載入合併見階段 2 E）。
// 搬移前已補填色／矩陣 characterization 測試
// （web/test/pdf-font-style.test.ts）。
import type { StyleFingerprint } from '@reader/shared';
import type { PdfjsModule } from '../../core/pdfjs-loader';
import { pickModeKey } from '../../core/structure/style';
import type { DividerLine, PageLine, PatternPath, RawGlyph } from './types';

const BOLD_FONT_NAME_RE = /bold|black|heavy|semibold|demi|medi/i;
const FONT_WEIGHT_SUFFIX_RE =
  /(?:[-_,](?:bolditalic|boldoblique|semibold|demibold|extrabold|ultrabold|extralight|ultralight|bold|regular|normal|medium|light|thin|black|heavy|italic|oblique|roman|mt|ps))+$/i;
const FONT_CAMEL_WEIGHT_SUFFIX_RE =
  /(?:BoldItalic|BoldOblique|SemiBold|DemiBold|ExtraBold|UltraBold|ExtraLight|UltraLight|Regular|Medium|Italic|Oblique|Light|Heavy|Black|Bold|Thin)$/;

export function resolvePdfFontInfo(
  fontName: string | undefined,
  styleFamily: string | undefined,
  commonObj: unknown
): { fontFamily: string; isBold: boolean } {
  const obj =
    commonObj && typeof commonObj === 'object'
      ? (commonObj as { name?: unknown; bold?: unknown; black?: unknown })
      : null;
  const realName = typeof obj?.name === 'string' && obj.name.trim() ? obj.name.trim() : '';
  const stripped = realName.replace(/^[A-Z]{6}\+/, '');
  const isBold = Boolean(
    obj?.bold ||
      obj?.black ||
      BOLD_FONT_NAME_RE.test(stripped || fontName || '') ||
      BOLD_FONT_NAME_RE.test(styleFamily ?? '')
  );

  let base = stripped
    .replace(FONT_WEIGHT_SUFFIX_RE, '')
    .replace(FONT_CAMEL_WEIGHT_SUFFIX_RE, '')
    .replace(/[\s_-]+/g, '')
    .toLowerCase();
  if (!base && styleFamily) {
    base = styleFamily.trim().toLowerCase();
  }
  return { fontFamily: base, isBold };
}

function toHexByte(v: number): string {
  const n = Math.max(0, Math.min(255, Math.round(v)));
  return n.toString(16).padStart(2, '0');
}

function rgbArgsToHex(args: unknown[] | undefined): string | undefined {
  if (!args || args.length < 3) return undefined;
  const r = Number(args[0]);
  const g = Number(args[1]);
  const b = Number(args[2]);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return undefined;
  // 印刷用近黑墨色（如 #010101）視為預設黑字，避免無意義膨脹指紋儲存
  if (r <= 8 && g <= 8 && b <= 8) return undefined;
  return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
}

function mulMatrix(ctm: readonly number[], m: readonly number[]): number[] {
  return [
    m[0] * ctm[0] + m[1] * ctm[2],
    m[0] * ctm[1] + m[1] * ctm[3],
    m[2] * ctm[0] + m[3] * ctm[2],
    m[2] * ctm[1] + m[3] * ctm[3],
    m[4] * ctm[0] + m[5] * ctm[2] + ctm[4],
    m[4] * ctm[1] + m[5] * ctm[3] + ctm[5],
  ];
}

function applyMatrix(ctm: readonly number[], x: number, y: number): [number, number] {
  return [
    x * ctm[0] + y * ctm[2] + ctm[4],
    x * ctm[1] + y * ctm[3] + ctm[5],
  ];
}

/**
 * 單次掃描 operatorList，同時追蹤 Fake Bold（Tr = 2）、文字填色（setFillRGBColor）、純水平／垂直分隔線（constructPath）與大面積圖片。
 */
export function extractTextOpStyles(
  opList: { fnArray: number[]; argsArray: unknown[] },
  ops: PdfjsModule['OPS'],
  pageArea = 0
): {
  fakeBold: boolean[] | null;
  colors: (string | undefined)[] | null;
  dividers: DividerLine[];
  hasLargeImage: boolean;
  /** 圖樣矩形路徑（pattern-rects v3.1）：含曲線／填色路徑與圖片 bbox */
  patternPaths: PatternPath[];
} {
  let hasFakeBold = false;
  let hasNonBlackColor = false;
  let hasPaths = false;
  let hasImages = false;
  for (let i = 0; i < opList.fnArray.length; i++) {
    const fn = opList.fnArray[i];
    if (fn === ops.setTextRenderingMode && (opList.argsArray[i] as unknown[])?.[0] === 2) {
      hasFakeBold = true;
    } else if (fn === ops.setFillRGBColor && rgbArgsToHex(opList.argsArray[i] as unknown[])) {
      hasNonBlackColor = true;
    } else if (fn === ops.constructPath) {
      hasPaths = true;
    } else if (fn === ops.paintImageXObject || fn === ops.paintInlineImageXObject) {
      hasImages = true;
    }
    if (hasFakeBold && hasNonBlackColor && hasPaths && hasImages) break;
  }
  if (!hasFakeBold && !hasNonBlackColor && !hasPaths && !hasImages) {
    return { fakeBold: null, colors: null, dividers: [], hasLargeImage: false, patternPaths: [] };
  }

  const fakeBold: boolean[] | null = hasFakeBold ? [] : null;
  const colors: (string | undefined)[] | null = hasNonBlackColor ? [] : null;
  const dividers: DividerLine[] = [];
  const patternPaths: PatternPath[] = [];
  let hasLargeImage = false;
  const stateStack: {
    tr: number;
    color: string | undefined;
    strokeColor: string | undefined;
    ctm: number[];
  }[] = [];
  let tr = 0;
  let color: string | undefined;
  let strokeColor: string | undefined;
  let ctm: number[] = [1, 0, 0, 1, 0, 0];

  const pushSegment = (x1: number, y1: number, x2: number, y2: number) => {
    const [tx1, ty1] = applyMatrix(ctm, x1, y1);
    const [tx2, ty2] = applyMatrix(ctm, x2, y2);
    const dx = Math.abs(tx2 - tx1);
    const dy = Math.abs(ty2 - ty1);
    if (dy <= 2 && dx >= 40) {
      dividers.push({
        orientation: 'h',
        pos: (ty1 + ty2) / 2,
        start: Math.min(tx1, tx2),
        end: Math.max(tx1, tx2),
      });
    } else if (dx <= 2 && dy >= 40) {
      dividers.push({
        orientation: 'v',
        pos: (tx1 + tx2) / 2,
        start: Math.min(ty1, ty2),
        end: Math.max(ty1, ty2),
      });
    }
  };

  for (let i = 0; i < opList.fnArray.length; i++) {
    const fn = opList.fnArray[i];
    const args = opList.argsArray[i] as unknown[];
    if (fn === ops.save) {
      stateStack.push({ tr, color, strokeColor, ctm });
    } else if (fn === ops.restore) {
      const prev = stateStack.pop();
      tr = prev?.tr ?? 0;
      color = prev?.color;
      strokeColor = prev?.strokeColor;
      ctm = prev?.ctm ?? [1, 0, 0, 1, 0, 0];
    } else if (fn === ops.transform && Array.isArray(args) && args.length >= 6) {
      ctm = mulMatrix(ctm, args as number[]);
    } else if (fn === ops.setTextRenderingMode && typeof args?.[0] === 'number') {
      tr = args[0];
    } else if (fn === ops.setFillRGBColor) {
      color = rgbArgsToHex(args);
    } else if (fn === ops.setStrokeRGBColor) {
      strokeColor = rgbArgsToHex(args);
    } else if (hasPaths && fn === ops.constructPath && Array.isArray(args)) {
      // 分隔線僅收集真正會描邊繪製的線條／外框，排除 eoClip / clip /
      // endPath 等不可見裁切框；圖樣矩形（pattern-rects v3.1）另收
      // 填色與含曲線路徑的 bbox——圓角問題框即因貝茲曲線被分隔線
      // 收集的 straightOnly 丟棄，改由圖樣矩形強邊界看見。
      const nextFn = opList.fnArray[i + 1];
      const isStrokePaint =
        nextFn === ops.stroke ||
        nextFn === ops.closeStroke ||
        nextFn === ops.fillStroke ||
        nextFn === ops.eoFillStroke ||
        nextFn === ops.closeFillStroke ||
        nextFn === ops.closeEOFillStroke;
      const isFillPaint =
        nextFn === ops.fill ||
        nextFn === ops.eoFill ||
        nextFn === ops.fillStroke ||
        nextFn === ops.eoFillStroke ||
        nextFn === ops.closeFillStroke ||
        nextFn === ops.closeEOFillStroke;
      if (!isStrokePaint && !isFillPaint) continue;
      const subOps = args[0] as number[] | undefined;
      const coords = args[1] as ArrayLike<number> | undefined;
      if (!subOps || !coords) continue;

      // 圖樣矩形：所有可見路徑（含曲線，控制點 bbox 近似）一律矩形化，
      // 不做形狀分類；雜訊過濾與合併在 pattern-rects 階段 1–2。
      if (patternPaths.length < 8000) {
        let px0 = Infinity;
        let px1 = -Infinity;
        let py0 = Infinity;
        let py1 = -Infinity;
        let closed = false;
        let pci = 0;
        const addPoint = (x: number, y: number) => {
          const [tx, ty] = applyMatrix(ctm, x, y);
          if (tx < px0) px0 = tx;
          if (tx > px1) px1 = tx;
          if (ty < py0) py0 = ty;
          if (ty > py1) py1 = ty;
        };
        for (const op of subOps) {
          if (op === ops.moveTo || op === ops.lineTo) {
            if (pci + 1 < coords.length) addPoint(coords[pci], coords[pci + 1]);
            pci += 2;
          } else if (op === ops.curveTo) {
            for (let k = 0; k < 3; k++) {
              if (pci + 2 * k + 1 < coords.length) {
                addPoint(coords[pci + 2 * k], coords[pci + 2 * k + 1]);
              }
            }
            pci += 6;
          } else if (op === ops.curveTo2 || op === ops.curveTo3) {
            for (let k = 0; k < 2; k++) {
              if (pci + 2 * k + 1 < coords.length) {
                addPoint(coords[pci + 2 * k], coords[pci + 2 * k + 1]);
              }
            }
            pci += 4;
          } else if (op === ops.rectangle) {
            if (pci + 3 < coords.length) {
              const rx = coords[pci];
              const ry = coords[pci + 1];
              const rw = coords[pci + 2];
              const rh = coords[pci + 3];
              addPoint(rx, ry);
              addPoint(rx + rw, ry + rh);
            }
            pci += 4;
            closed = true;
          } else if (op === ops.closePath) {
            closed = true;
          }
        }
        if (Number.isFinite(px0) && Number.isFinite(py0)) {
          const paint: PatternPath['paint'] =
            isStrokePaint && isFillPaint
              ? 'fillStroke'
              : isFillPaint
                ? 'fill'
                : 'stroke';
          const pathColor = paint === 'stroke' ? strokeColor : color;
          patternPaths.push({
            x0: px0,
            x1: px1,
            y0: py0,
            y1: py1,
            source: 'vector',
            closed,
            paint,
            ...(pathColor ? { color: pathColor } : {}),
            segmentCount: subOps.length,
          });
        }
      }

      if (!isStrokePaint) continue;
      // 分隔線僅處理直線與矩形（跳過含曲線的圖示／QR／字形路徑）
      const straightOnly = subOps.every(
        (op) =>
          op === ops.moveTo ||
          op === ops.lineTo ||
          op === ops.closePath ||
          op === ops.rectangle
      );
      if (!straightOnly) continue;
      let ci = 0;
      let curX = 0;
      let curY = 0;
      let startX = 0;
      let startY = 0;
      for (const op of subOps) {
        if (op === ops.moveTo && ci + 1 < coords.length) {
          curX = coords[ci++];
          curY = coords[ci++];
          startX = curX;
          startY = curY;
        } else if (op === ops.lineTo && ci + 1 < coords.length) {
          const nx = coords[ci++];
          const ny = coords[ci++];
          pushSegment(curX, curY, nx, ny);
          curX = nx;
          curY = ny;
        } else if (op === ops.closePath) {
          pushSegment(curX, curY, startX, startY);
          curX = startX;
          curY = startY;
        } else if (op === ops.rectangle && ci + 3 < coords.length) {
          const rx = coords[ci++];
          const ry = coords[ci++];
          const rw = coords[ci++];
          const rh = coords[ci++];
          pushSegment(rx, ry, rx + rw, ry);
          pushSegment(rx, ry + rh, rx + rw, ry + rh);
          pushSegment(rx, ry, rx, ry + rh);
          pushSegment(rx + rw, ry, rx + rw, ry + rh);
        }
      }
    } else if (
      hasImages &&
      (fn === ops.paintImageXObject || fn === ops.paintInlineImageXObject)
    ) {
      if (!hasLargeImage && pageArea > 0) {
        const area = Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]);
        if (area >= pageArea * 0.15) hasLargeImage = true;
      }
      // 圖片直接矩形化（pattern-rects 階段 1）：單位正方形經 CTM 映射
      if (patternPaths.length < 8000) {
        const corners = [
          applyMatrix(ctm, 0, 0),
          applyMatrix(ctm, 1, 0),
          applyMatrix(ctm, 0, 1),
          applyMatrix(ctm, 1, 1),
        ];
        patternPaths.push({
          x0: Math.min(...corners.map((c) => c[0])),
          x1: Math.max(...corners.map((c) => c[0])),
          y0: Math.min(...corners.map((c) => c[1])),
          y1: Math.max(...corners.map((c) => c[1])),
          source: 'image',
          closed: true,
          paint: 'fill',
          segmentCount: 1,
        });
      }
    } else if (
      (fakeBold || colors) &&
      (fn === ops.showText ||
        fn === ops.showSpacedText ||
        fn === ops.nextLineShowText ||
        fn === ops.nextLineSetSpacingShowText)
    ) {
      const glyphs = args?.[0];
      if (!Array.isArray(glyphs)) continue;
      const isFake = tr === 2;
      for (const g of glyphs) {
        if (g && typeof g === 'object' && 'unicode' in g && typeof g.unicode === 'string') {
          // eslint-disable-next-line no-control-regex -- 逐字搬移保留原 regex（pdf.ts 原排除 lint）
          const nonWs = g.unicode.replace(/[\s\u0000]+/g, '');
          for (let k = 0; k < nonWs.length; k++) {
            if (fakeBold) fakeBold.push(isFake);
            if (colors) colors.push(color);
          }
        }
      }
    }
  }

  // 去重重疊線段（如填色方框繪製兩次同邊）
  const deduped: DividerLine[] = [];
  for (const d of dividers) {
    const dup = deduped.some(
      (e) =>
        e.orientation === d.orientation &&
        Math.abs(e.pos - d.pos) <= 2 &&
        Math.abs(e.start - d.start) <= 4 &&
        Math.abs(e.end - d.end) <= 4
    );
    if (!dup) deduped.push(d);
  }
  return { fakeBold, colors, dividers: deduped, hasLargeImage, patternPaths };
}

export function pickDominantFontFamily(
  cjkWeights: Map<string, number>,
  allWeights: Map<string, number>
): string {
  return pickModeKey(cjkWeights.size > 0 ? cjkWeights : allWeights) ?? '';
}

export function lineStyleView(line: PageLine): StyleFingerprint {
  return {
    fontSize: line.fontSize,
    isBold: line.isBold,
    fontFamily: line.fontFamily || undefined,
    color: line.color,
  };
}

export function isDistinctGlyphStyle(a: RawGlyph, b: RawGlyph): boolean {
  const maxFs = Math.max(a.fontSize, b.fontSize);
  if (maxFs > 0 && Math.abs(a.fontSize - b.fontSize) > maxFs * 0.2) return true;
  if (a.isBold !== b.isBold) return true;
  if (a.fontFamily && b.fontFamily && a.fontFamily !== b.fontFamily) return true;
  return false;
}
