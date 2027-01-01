/// <reference types="vite/client" />
import type {
  BlockAlignment,
  BlockRole,
  DocCategory,
  DocStyleState,
  FingerprintSignature,
  ImportProgress,
  LayoutDirection,
  StyleFingerprint,
  TemplateFingerprintRecord,
  TextBlock,
} from '@reader/shared';
import type * as PdfjsType from 'pdfjs-dist';
import {
  BIBLE_BOOK_ABBR_PATTERN,
  BIBLE_VERSE_LINE_RE,
  CHAPTER_HEADING_RE,
  collapseCjkSpaces,
  isNavLinkLine,
  isTocHeadingLine,
  isTocLeaderLine,
} from '../core/cleaner';
import { LOW_CONFIDENCE_THRESHOLD } from '../core/confidence';
import { parseChineseNumber } from '../core/features';
import { getPdfLayoutPolicy } from '../core/rule-registry';
import { isFakeHeading, structureBlocks, type WebParseResult } from '../core/structure/hierarchy';
import {
  isStyleCompatible,
  mergeStyleFingerprints,
  pickModeKey,
  quantizeFontSize,
} from '../core/structure/style';
import type { BlockLayoutHint } from '../core/structure/numbering';
import type { PdfTemplateSignature } from '../core/templates';
import { stripFileExtension } from './txt';

const SCANNED_PDF_ERROR =
  '此 PDF 疑似為掃描圖片檔（無內嵌文字層），目前不支援 OCR，請改用可選取文字的 PDF 或其他格式。';

const CJK_CHAR_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;
const CJK_OR_PUNCT_RE =
  /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF，。！？；：、（）「」『』《》【】—…]/;
const SENTENCE_END_RE = /[。！？…!?.;:：]$/;
const STRICT_SENTENCE_END_RE = /[。！？!?.](?:[」』”"'）)\]]+)?$/;
const SHORT_LINE_BREAK_RE =
  /(?:[。！？!?.:：]|[（(][^（）()]{1,24}\d[^（）()]{0,8}[）)])(?:[」』”"'）)\]]+)?$/;
const HEADING_DISALLOWED_END_RE = /[。！？!?.]$/;
const HEADING_DISALLOWED_END_ALLOW_Q_RE = /[。！!.]$/;
const SECTION_MARKER_RE = /^[（(][一二三四五六七八九十副\d]+[）)]/;
const LIST_ITEM_START_RE =
  /^(?:[a-zａ-ｚ](?:(?:[、，]\s*|[.．](?![A-Za-z0-9.．])\s*|,(?!\d)\s*)|\s+)\S|\d{1,2}(?:(?:[、)]\s*|[.．](?!\d)\s*)|\s+)\S|[壹貳參叁叄肆伍陸柒捌玖拾一二三四五六七八九十]+(?:(?:[、]\s*|[.．]\s*)|\s+)\S|[（(][壹貳參叁叄肆伍陸柒捌玖拾一二三四五六七八九十\d]+[）)]\s*\S)/;
const SLIDE_BULLET_START_RE = /^[•▪▫▸►➢➤◆◇●○■□\-–—*]\s+\S/;
const SLIDE_KEY_VALUE_START_RE = /^[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]{1,6}\s*[：:]/;
const SLIDE_VERSE_START_RE = new RegExp(
  `^(?:(?:${BIBLE_BOOK_ABBR_PATTERN})\\s*[一二三四五六七八九十百零\\d]+(?:\\s*[:：]?\\s*\\d+)|[一二三四五六七八九十]+\\s*\\d+\\s+\\S|\\d+:\\d+\\s+\\S)`
);
const ANY_TRAILING_PUNCT_RE = /[，、；：。！？,.!?;:—─━－」』”"'）)\]]$|…$/;
const SLIDE_BOLD_HEADING_MAX_LEN = 25;
const OUTLINE_MAJOR_RE = /^[壹貳參叁肆伍陸柒捌玖拾]+(?:[、，,.．]\s*|\s+)\S/;
const OUTLINE_MID_RE = /^[一二三四五六七八九十]+(?:[、，,.．]\s*|\s+(?!\d))\S/;
const LEADING_OUTLINE_NUM_RE = /^(?:[壹貳參叁肆伍陸柒捌玖拾]+|[一二三四五六七八九十]+|\d{1,2}|[a-zａ-ｚ])$/;
const OUTLINE_SMALL_RE = /^\d{1,2}(?:(?:[、，]\s*|[.．,](?!\d)\s*)|\s+)\S/;
const OUTLINE_SUB_RE = /^[a-zａ-ｚ](?:(?:[、，]\s*|[.．](?![A-Za-z0-9.．])\s*|,(?!\d)\s*)|\s+)\S/;
const OUTLINE_WEEKDAY_RE = /^週\s*[一二三四五六日]$/;
const BOPOMOFO_OR_EMPHASIS_RE = /^(?:[\u3105-\u312F\u02CA\u02C7\u02CB\u02D9\s]+|[•·・●○、。]+)$/;
const BAD_META_TITLE_RE =
  /^(?:<[0-9A-Fa-f\s]+>|(?:Microsoft Word|PowerPoint)\b.*|.*\.(?:docx?|pptx?|rtf|pdf|txt|pub)|.*\s*-\s*Google\s*(?:文件|簡報|試算表|Docs|Slides|Sheets))$/i;

interface PdfOutlineHint {
  pageNumber: number;
  titleNorm: string;
  level: number;
}

interface PdfStructHint {
  pageNumber: number;
  textNorm: string;
  role: BlockRole;
  level?: number;
}

function normalizeStructureText(text: string): string {
  return text.replace(/[\s\u00A0\u3000.,;:!?，。；：！？、（）()「」『』《》—–-]+/g, '').toLowerCase();
}

function mapStructRole(structRole: string): { role: BlockRole; level?: number } | null {
  const r = structRole.toUpperCase();
  const hMatch = r.match(/^H([1-6])$/);
  if (hMatch) return { role: 'heading', level: Number.parseInt(hMatch[1], 10) };
  if (r === 'CAPTION') return { role: 'caption' };
  if (r === 'NOTE') return { role: 'footnote' };
  if (r === 'TOC' || r === 'TOCI') return { role: 'toc' };
  if (r === 'ARTIFACT') return { role: 'noise' };
  return null;
}

async function extractPdfOutlineHints(
  pdfDoc: PdfjsType.PDFDocumentProxy
): Promise<PdfOutlineHint[]> {
  let outline: Awaited<ReturnType<PdfjsType.PDFDocumentProxy['getOutline']>>;
  try {
    outline = await pdfDoc.getOutline();
  } catch {
    return [];
  }
  if (!outline || outline.length === 0) return [];

  const hints: PdfOutlineHint[] = [];
  const walk = async (nodes: typeof outline, depth: number) => {
    const level = Math.max(1, depth + 1);
    for (const item of nodes) {
      try {
        const titleNorm = normalizeStructureText(item.title ?? '');
        if (titleNorm && item.dest) {
          const dest =
            typeof item.dest === 'string'
              ? await pdfDoc.getDestination(item.dest)
              : item.dest;
          if (Array.isArray(dest) && dest[0]) {
            const pageIndex = await pdfDoc.getPageIndex(dest[0] as never);
            if (Number.isInteger(pageIndex) && pageIndex >= 0) {
              hints.push({ pageNumber: pageIndex + 1, titleNorm, level });
            }
          }
        }
      } catch {
        // 單一書籤目標解析失敗時安全忽略
      }
      if (item.items && item.items.length > 0) {
        await walk(item.items, depth + 1);
      }
    }
  };
  await walk(outline, 0);
  return hints;
}

type PdfStructNode = Awaited<ReturnType<PdfjsType.PDFPageProxy['getStructTree']>>;
type PdfStructChild = PdfStructNode['children'][number];

async function extractPageStructHints(
  page: PdfjsType.PDFPageProxy,
  pageNumber: number
): Promise<PdfStructHint[]> {
  let tree: PdfStructNode | null = null;
  try {
    tree = await page.getStructTree();
  } catch {
    return [];
  }
  if (!tree || !tree.children || tree.children.length === 0) return [];

  const mcidText = new Map<string, string>();
  try {
    const mc = await page.getTextContent({ includeMarkedContent: true });
    let activeId: string | null = null;
    for (const item of mc.items) {
      if ('type' in item) {
        if (item.type === 'beginMarkedContentProps' || item.type === 'beginMarkedContent') {
          activeId = 'id' in item && typeof item.id === 'string' ? item.id : null;
        } else if (item.type === 'endMarkedContent') {
          activeId = null;
        }
      } else if (activeId && 'str' in item && item.str) {
        mcidText.set(activeId, (mcidText.get(activeId) ?? '') + item.str);
      }
    }
  } catch {
    return [];
  }

  const hints: PdfStructHint[] = [];
  const collectText = (node: PdfStructChild): string => {
    if ('type' in node) {
      return node.type === 'content' && node.id ? (mcidText.get(node.id) ?? '') : '';
    }
    return (node.children ?? []).map(collectText).join('');
  };

  const walk = (node: PdfStructChild) => {
    if ('type' in node) return;
    const mapped = mapStructRole(node.role ?? '');
    if (mapped) {
      const textNorm = normalizeStructureText(collectText(node));
      if (textNorm) {
        hints.push({
          pageNumber,
          textNorm,
          role: mapped.role,
          ...(mapped.level !== undefined ? { level: mapped.level } : {}),
        });
      }
    }
    for (const child of node.children ?? []) {
      walk(child);
    }
  };
  walk(tree);
  return hints;
}

function applyPdfStructureHints(
  blocks: TextBlock[],
  hintsById: Map<string, BlockLayoutHint>,
  outlineHints: readonly PdfOutlineHint[],
  structHints: readonly PdfStructHint[],
  category: DocCategory = 'prose',
  pageCategories?: Record<number, DocCategory>
): TextBlock[] {
  if (outlineHints.length === 0 && structHints.length === 0) return blocks;

  const outlineByPage = new Map<number, Map<string, number>>();
  for (const h of outlineHints) {
    let map = outlineByPage.get(h.pageNumber);
    if (!map) {
      map = new Map();
      outlineByPage.set(h.pageNumber, map);
    }
    if (!map.has(h.titleNorm)) map.set(h.titleNorm, h.level);
  }

  const structByPage = new Map<number, Map<string, { role: BlockRole; level?: number }>>();
  for (const s of structHints) {
    let map = structByPage.get(s.pageNumber);
    if (!map) {
      map = new Map();
      structByPage.set(s.pageNumber, map);
    }
    if (!map.has(s.textNorm)) map.set(s.textNorm, { role: s.role, level: s.level });
  }

  return blocks.map((block) => {
    if (block.pageNumber === undefined) return block;
    const norm = normalizeStructureText(block.text);
    if (!norm) return block;

    // 書籤真值優先鎖定標題與明確層級（但不覆寫已辨識的 verse / noise / toc），並同步寫入 block.style
    const withExplicitLevel = (block: TextBlock, level: number): StyleFingerprint => {
      const prevHint = hintsById.get(block.id) ?? block.style ?? {};
      const nextHint = { ...prevHint, explicitHeadingLevel: level };
      hintsById.set(block.id, nextHint);
      return { ...(block.style ?? {}), explicitHeadingLevel: level };
    };
    const outlineLevel = outlineByPage.get(block.pageNumber)?.get(norm);
    if (outlineLevel !== undefined) {
      if (block.role === 'verse' || block.role === 'noise' || block.role === 'toc') {
        return block;
      }
      return {
        ...block,
        role: 'heading' as BlockRole,
        ruleRole: 'heading' as BlockRole,
        style: withExplicitLevel(block, outlineLevel),
        skipped: false,
      };
    }

    const structHit = structByPage.get(block.pageNumber)?.get(norm);
    if (structHit) {
      if (block.role === 'verse' || block.role === 'noise' || block.role === 'toc') {
        return block;
      }
      const isStructHeading = structHit.role === 'heading';
      const pageCat = pageCategories?.[block.pageNumber] ?? category;
      if (isStructHeading && (pageCat === 'bible_outline' || block.role === 'heading')) {
        if (block.role === 'heading' && structHit.level !== undefined) {
          const prevHint = hintsById.get(block.id);
          if (prevHint?.explicitHeadingLevel === undefined) {
            return { ...block, style: withExplicitLevel(block, structHit.level) };
          }
        }
        return block;
      }
      const style =
        isStructHeading && structHit.level !== undefined
          ? withExplicitLevel(block, structHit.level)
          : block.style;
      const skipped =
        structHit.role === 'noise' || structHit.role === 'toc' || structHit.role === 'footnote'
          ? true
          : block.skipped;
      return {
        ...block,
        role: structHit.role,
        ruleRole: structHit.role,
        ...(style ? { style } : {}),
        skipped,
      };
    }

    return block;
  });
}

interface RawGlyph {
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

interface DividerLine {
  orientation: 'h' | 'v';
  /** 橫線為 Y 座標，直線為 X 座標 */
  pos: number;
  start: number;
  end: number;
}

interface PageData {
  pageNumber: number;
  width: number;
  height: number;
  items: RawGlyph[];
  dividers?: DividerLine[];
}

interface PageLine {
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

const BOLD_FONT_NAME_RE = /bold|black|heavy|semibold|demi|medi/i;
const FONT_WEIGHT_SUFFIX_RE =
  /(?:[-_,](?:bolditalic|boldoblique|semibold|demibold|extrabold|ultrabold|extralight|ultralight|bold|regular|normal|medium|light|thin|black|heavy|italic|oblique|roman|mt|ps))+$/i;
const FONT_CAMEL_WEIGHT_SUFFIX_RE =
  /(?:BoldItalic|BoldOblique|SemiBold|DemiBold|ExtraBold|UltraBold|ExtraLight|UltraLight|Regular|Medium|Italic|Oblique|Light|Heavy|Black|Bold|Thin)$/;

function resolvePdfFontInfo(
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
function extractTextOpStyles(
  opList: { fnArray: number[]; argsArray: unknown[] },
  ops: PdfjsModule['OPS'],
  pageArea = 0
): {
  fakeBold: boolean[] | null;
  colors: (string | undefined)[] | null;
  dividers: DividerLine[];
  hasLargeImage: boolean;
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
    return { fakeBold: null, colors: null, dividers: [], hasLargeImage: false };
  }

  const fakeBold: boolean[] | null = hasFakeBold ? [] : null;
  const colors: (string | undefined)[] | null = hasNonBlackColor ? [] : null;
  const dividers: DividerLine[] = [];
  let hasLargeImage = false;
  const stateStack: { tr: number; color: string | undefined; ctm: number[] }[] = [];
  let tr = 0;
  let color: string | undefined;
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
      stateStack.push({ tr, color, ctm });
    } else if (fn === ops.restore) {
      const prev = stateStack.pop();
      tr = prev?.tr ?? 0;
      color = prev?.color;
      ctm = prev?.ctm ?? [1, 0, 0, 1, 0, 0];
    } else if (fn === ops.transform && Array.isArray(args) && args.length >= 6) {
      ctm = mulMatrix(ctm, args as number[]);
    } else if (fn === ops.setTextRenderingMode && typeof args?.[0] === 'number') {
      tr = args[0];
    } else if (fn === ops.setFillRGBColor) {
      color = rgbArgsToHex(args);
    } else if (hasPaths && fn === ops.constructPath && Array.isArray(args)) {
      // 僅收集真正會描邊繪製的線條／外框，排除 eoClip / clip / fill / endPath 等不可見裁切框
      const nextFn = opList.fnArray[i + 1];
      if (
        nextFn !== ops.stroke &&
        nextFn !== ops.closeStroke &&
        nextFn !== ops.fillStroke &&
        nextFn !== ops.eoFillStroke &&
        nextFn !== ops.closeFillStroke &&
        nextFn !== ops.closeEOFillStroke
      ) {
        continue;
      }
      const subOps = args[0] as number[] | undefined;
      const coords = args[1] as ArrayLike<number> | undefined;
      if (!subOps || !coords) continue;
      // 僅處理直線與矩形（跳過含曲線的圖示／QR／字形路徑）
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
      !hasLargeImage &&
      pageArea > 0 &&
      (fn === ops.paintImageXObject || fn === ops.paintInlineImageXObject)
    ) {
      const area = Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]);
      if (area >= pageArea * 0.15) hasLargeImage = true;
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
  return { fakeBold, colors, dividers: deduped, hasLargeImage };
}

function pickDominantFontFamily(
  cjkWeights: Map<string, number>,
  allWeights: Map<string, number>
): string {
  return pickModeKey(cjkWeights.size > 0 ? cjkWeights : allWeights) ?? '';
}

function lineStyleView(line: PageLine): StyleFingerprint {
  return {
    fontSize: line.fontSize,
    isBold: line.isBold,
    fontFamily: line.fontFamily || undefined,
    color: line.color,
  };
}

function isDistinctGlyphStyle(a: RawGlyph, b: RawGlyph): boolean {
  const maxFs = Math.max(a.fontSize, b.fontSize);
  if (maxFs > 0 && Math.abs(a.fontSize - b.fontSize) > maxFs * 0.2) return true;
  if (a.isBold !== b.isBold) return true;
  if (a.fontFamily && b.fontFamily && a.fontFamily !== b.fontFamily) return true;
  return false;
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
        const workerMod = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
        mod.GlobalWorkerOptions.workerSrc = workerMod.default;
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

function isStandalonePageNumber(
  text: string,
  band: 'top' | 'bottom' | 'middle',
  layout: 'horizontal' | 'vertical' = 'horizontal'
): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/^[-–—·•]\s*\d+\s*[-–—·•]$/.test(t)) return true;
  if (/^\d+\s*\/\s*\d+$/.test(t)) return true;
  if (/^第\s*\d+\s*[頁页]$/.test(t)) return true;
  if (/^(?:Page|P\.?)\s*\d+(?:\s*(?:of|\/)\s*\d+)?$/i.test(t)) return true;
  if (band === 'top' || band === 'bottom') {
    if (/^\d{1,5}$/.test(t)) return true;
    if (layout === 'vertical' && /^[一二三四五六七八九十百零○〇]{1,5}$/.test(t)) return true;
  }
  return false;
}

const BAND_TRAILING_CN_NUM_RE = /[ \t　]+([一二三四五六七八九十百零○〇]{1,5})$/;

function normalizeBandText(text: string): string {
  return text.trim().replace(/\d+/g, '{N}').replace(BAND_TRAILING_CN_NUM_RE, ' {N}');
}

function extractBandPageNumberValue(line: PageLine): number | null {
  const trimmed = line.text.trim();
  const arabic = extractBandHeaderNumber(trimmed);
  if (arabic !== null) return Number.parseInt(arabic, 10);
  if (line.layout === 'vertical') {
    const cnMatch = trimmed.match(BAND_TRAILING_CN_NUM_RE);
    if (cnMatch) return parseChineseNumber(cnMatch[1].replace(/○/g, '〇'));
  }
  return null;
}

function buildBandSlotKey(line: PageLine): string {
  const pos = line.layout === 'vertical' ? Math.round(line.x / 6) : Math.round(line.y / 6);
  const fs = Math.round(line.fontSize * 2) / 2;
  return `${line.band}|${line.layout}|${pos}|${fs}|${line.fontFamily}`;
}

function getBand(y: number, pageHeight: number): 'top' | 'bottom' | 'middle' {
  if (pageHeight <= 0) return 'middle';
  if (y >= pageHeight * 0.9) return 'top';
  if (y <= pageHeight * 0.1) return 'bottom';
  return 'middle';
}

const PURE_PAGE_NUM_TOKEN_RE = /^[\d一二三四五六七八九十百零○〇]+$/;
const TOC_TAIL_PAGE_NUM_RE = /^(?:\d{1,5}|[一二三四五六七八九十百零○〇]{1,5})頁?$/;

function isTrailingPageNumber(items: readonly RawGlyph[], startIdx: number): boolean {
  let tail = '';
  for (let i = startIdx; i < items.length; i++) {
    tail += items[i].str.replace(/\s+/g, '');
    if (tail.length > 6) return false;
  }
  return TOC_TAIL_PAGE_NUM_RE.test(tail);
}

/**
 * 依同行／同欄所有相鄰間距計算「真空白」遮罩（保留為 \t，供無點線目錄辨識且避免誤傷左右對齊）。
 * - ≥ 2 個間距：gap >= max(p25SmallGap * 2.5, fontSize * 0.8)
 * - 僅 1 個間距：退回絕對門檻 gap >= fontSize * 1.5
 */
function computeWideGapMask(gaps: number[], fontSize: number): boolean[] {
  if (gaps.length === 0) return [];
  if (gaps.length === 1) return [gaps[0] >= fontSize * 1.5];
  const sorted = gaps.map((g) => Math.max(0, g)).sort((a, b) => a - b);
  const smallGap = sorted[Math.floor((sorted.length - 1) * 0.25)];
  const threshold = Math.max(smallGap * 2.5, fontSize * 0.7);
  return gaps.map((g) => g >= threshold);
}

function joinTokens(
  prev: string,
  next: string,
  gap: number,
  fontSize: number,
  isWideGap = false
): string {
  if (!prev) return next;
  if (!next) return prev;
  if (isWideGap) {
    const left = prev.trimEnd();
    const right = next.trimStart();
    return left && right ? `${left}\t${right}` : `${prev}${next}`;
  }
  const lastChar = prev[prev.length - 1];
  const firstChar = next[0];
  if (/\s/.test(lastChar) || /\s/.test(firstChar)) {
    return `${prev}${next}`;
  }
  if (CJK_CHAR_RE.test(lastChar) && CJK_CHAR_RE.test(firstChar)) {
    const threshold = LEADING_OUTLINE_NUM_RE.test(prev.trim()) ? fontSize * 0.5 : fontSize * 0.8;
    return gap > threshold ? `${prev} ${next}` : `${prev}${next}`;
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
  if (CJK_OR_PUNCT_RE.test(lastChar) && CJK_OR_PUNCT_RE.test(firstChar)) {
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
  regions: { page: PageData; layout: 'horizontal' | 'vertical'; subPage?: number }[];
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
function splitPageIntoRegions(
  page: PageData,
  docLayout: 'horizontal' | 'vertical'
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
      if (d.orientation !== 'v') continue;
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
      if (d.orientation !== 'h') continue;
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

  // 建立葉節點虛擬子頁並正規化 X/Y 座標與寬／高
  const regions = leafGroups.map((items, idx) => {
    const pad = medianFs * 0.5;
    const xLo = Math.min(...items.map((it) => it.x));
    const xHi = Math.max(...items.map((it) => it.x + it.width));
    const yLo = Math.min(...items.map((it) => it.y));
    const yHi = Math.max(...items.map((it) => it.y + Math.max(it.fontSize, 1)));
    const baseX = Math.max(0, xLo - pad);
    const baseY = Math.max(0, yLo - pad);
    const width = Math.max(medianFs * 2, xHi + pad - baseX);
    const height = Math.max(medianFs * 2, yHi + pad - baseY);
    const normPage: PageData = {
      pageNumber: page.pageNumber,
      width,
      height,
      items: items.map((it) => ({ ...it, x: it.x - baseX, y: it.y - baseY })),
    };
    return {
      page: normPage,
      layout: detectRegionLayout(normPage, docLayout),
      subPage: idx,
    };
  });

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
function reorderSubPagesByContinuity(lines: PageLine[]): PageLine[] {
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
function buildHorizontalLines(
  items: RawGlyph[],
  pageNumber: number,
  pageWidth: number,
  pageHeight: number,
  colId: number,
  medianFontSize: number,
  category: DocCategory
): PageLine[] {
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

  const lines: PageLine[] = [];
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

const BAND_NUMBERED_HEADER_START_RE = /^(\d{1,4})\s+\S/;
const BAND_NUMBERED_HEADER_END_RE = /\S\s+(\d{1,4})$/;

function extractBandHeaderNumber(text: string): string | null {
  const t = text.trim();
  if (!t || t.length > 90 || /[。！？!?]$/.test(t)) return null;
  const startMatch = t.match(BAND_NUMBERED_HEADER_START_RE);
  if (startMatch) return startMatch[1];
  const endMatch = t.match(BAND_NUMBERED_HEADER_END_RE);
  if (endMatch) return endMatch[1];
  return null;
}

/**
 * §4.3.4 橫排文字順序還原（隔離 90° 旋轉頁邊浮水印，並偵測垂直空白溝區分單欄／雙欄）。
 */
function restoreHorizontalPage(
  page: PageData,
  enableTwoColumnSplit: boolean,
  category: DocCategory
): PageLine[] {
  const { items: rawItems, pageNumber, height: pageHeight, width: pageWidth } = page;
  if (rawItems.length === 0) return [];

  // 隔離 90° 旋轉文字（如 arXiv 頁邊直向浮水印），避免阻塞雙欄空白溝或黏入橫排正文
  const items = rawItems.filter((it) => !it.isRotatedVertical);
  const rotatedLines: PageLine[] = rawItems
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
  const tagSubPage = (colLines: PageLine[]): PageLine[] => {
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
function restoreVerticalPage(
  page: PageData,
  category: DocCategory,
  isSubPage = false
): PageLine[] {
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

  const colLines: PageLine[] = [];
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

/**
 * §4.3.5 跨頁重複／交替帶頁碼頁首頁尾、樣式槽位一致性與循序頁碼除噪標記。
 */
function markHeaderFooterAndPageNumbers(
  lines: PageLine[],
  totalPages: number
): void {
  // 以非邊緣行估算主體字級，供判斷頁首／頁尾是否為偏小輔助樣式
  const middleFontSizes = lines
    .filter((l) => l.band === 'middle' && !l.isNoise)
    .map((l) => l.fontSize);
  const middleBodySize = median(middleFontSizes) || median(lines.map((l) => l.fontSize)) || 12;
  const isSmallStyled = (line: PageLine): boolean => line.fontSize <= middleBodySize * 0.85;
  const isSlightlySmallStyled = (line: PageLine): boolean => line.fontSize < middleBodySize * 0.95;
  const isHeaderCandidate = (text: string): boolean =>
    text.length <= 80 && !/[。！？!?]$/.test(text);

  const bandPageStats = new Map<
    string,
    {
      pages: Set<number>;
      maxLen: number;
      hasSentenceEnd: boolean;
      allSmall: boolean;
      allSlightlySmall: boolean;
      allMutedColor: boolean;
    }
  >();
  const bandNumbered: Record<
    'top' | 'bottom',
    { lines: PageLine[]; pages: Set<number>; numbers: Set<string> }
  > = {
    top: { lines: [], pages: new Set(), numbers: new Set() },
    bottom: { lines: [], pages: new Set(), numbers: new Set() },
  };
  const slotEntries = new Map<
    string,
    { lines: PageLine[]; numbered: { page: number; num: number }[]; allSmall: boolean }
  >();

  // 統計每頁中段含 \t 的無點線目錄候選筆數：單頁需 ≥ 2 筆才視作目錄，避免誤殺詩歌頁標題＋曲號
  const tabTocCountByPage = new Map<number, number>();
  for (const line of lines) {
    if (line.band === 'middle' && line.text.includes('\t') && isTocLeaderLine(line.text)) {
      tabTocCountByPage.set(line.pageNumber, (tabTocCountByPage.get(line.pageNumber) ?? 0) + 1);
    }
  }

  for (const line of lines) {
    const extraNoise = getPdfLayoutPolicy(line.category).isExtraNoiseLine;
    const isLineToc =
      isTocLeaderLine(line.text) &&
      (!line.text.includes('\t') ||
        (line.band === 'middle' && (tabTocCountByPage.get(line.pageNumber) ?? 0) >= 2));
    if (
      isStandalonePageNumber(line.text, line.band, line.layout) ||
      isLineToc ||
      isNavLinkLine(line.text) ||
      extraNoise?.(line.text)
    ) {
      line.isNoise = true;
      continue;
    }
    if (line.band === 'top' || line.band === 'bottom') {
      const trimmed = line.text.trim();
      const normalized = normalizeBandText(trimmed);
      if (!normalized) continue;
      const small = isSmallStyled(line);
      const slightlySmall = isSlightlySmallStyled(line);
      const mutedColor = isLineMutedColor(line.color);
      const key = `${line.band}:${normalized}`;
      let stats = bandPageStats.get(key);
      if (!stats) {
        stats = {
          pages: new Set<number>(),
          maxLen: 0,
          hasSentenceEnd: false,
          allSmall: true,
          allSlightlySmall: true,
          allMutedColor: true,
        };
        bandPageStats.set(key, stats);
      }
      stats.pages.add(line.pageNumber);
      stats.maxLen = Math.max(stats.maxLen, trimmed.length);
      if (/[。！？!?]$/.test(trimmed)) stats.hasSentenceEnd = true;
      if (!small) stats.allSmall = false;
      if (!slightlySmall) stats.allSlightlySmall = false;
      if (!mutedColor) stats.allMutedColor = false;

      const headerNum = extractBandHeaderNumber(trimmed);
      if (headerNum !== null) {
        bandNumbered[line.band].lines.push(line);
        bandNumbered[line.band].pages.add(line.pageNumber);
        bandNumbered[line.band].numbers.add(headerNum);
      }

      if (isHeaderCandidate(trimmed)) {
        const sKey = buildBandSlotKey(line);
        let slot = slotEntries.get(sKey);
        if (!slot) {
          slot = { lines: [], numbered: [], allSmall: true };
          slotEntries.set(sKey, slot);
        }
        slot.lines.push(line);
        if (!small) slot.allSmall = false;
        const pageNumVal = extractBandPageNumberValue(line);
        if (pageNumVal !== null) {
          slot.numbered.push({ page: line.pageNumber, num: pageNumVal });
        }
      }
    }
  }

  // 信號 1：固定文字跨頁重複（章節級頁眉須具備輔助樣式：字級偏小或異色淡化，避免誤殺置中大標題如「問答／參讀」）
  const repeatingKeys = new Set<string>();
  for (const [key, stats] of bandPageStats) {
    const ratio = stats.pages.size / Math.max(1, totalPages);
    const isChapterScopedHeader =
      (stats.allSmall || stats.allMutedColor) &&
      totalPages >= 10 &&
      stats.pages.size >= 3 &&
      stats.maxLen <= 80 &&
      !stats.hasSentenceEnd;
    const isSmallRepeatingHeader =
      stats.allSmall &&
      totalPages >= 4 &&
      stats.pages.size >= 2 &&
      stats.maxLen <= 80 &&
      !stats.hasSentenceEnd;
    const isSectionRunningHeader =
      stats.allSlightlySmall &&
      totalPages >= 10 &&
      stats.pages.size >= 5 &&
      stats.maxLen <= 20 &&
      !stats.hasSentenceEnd;
    if (
      (stats.pages.size >= 3 && ratio >= 0.4) ||
      isChapterScopedHeader ||
      isSmallRepeatingHeader ||
      isSectionRunningHeader
    ) {
      repeatingKeys.add(key);
    }
  }

  // 信號 2：循序頁碼規律（同偏小邊緣槽位至少一對跨頁同步遞增：n2 - n1 === p2 - p1）
  const confirmedSlotKeys = new Set<string>();
  for (const [sKey, slot] of slotEntries) {
    if (!slot.allSmall || slot.numbered.length < 2) continue;
    const sorted = [...slot.numbered].sort((a, b) => a.page - b.page);
    for (let i = 1; i < sorted.length; i++) {
      const dp = sorted[i].page - sorted[i - 1].page;
      const dn = sorted[i].num - sorted[i - 1].num;
      if (dp > 0 && dn === dp) {
        confirmedSlotKeys.add(sKey);
        break;
      }
    }
  }

  for (const line of lines) {
    if (line.isNoise) continue;
    if (line.band === 'top' || line.band === 'bottom') {
      const normalized = normalizeBandText(line.text);
      if (repeatingKeys.has(`${line.band}:${normalized}`)) {
        line.isNoise = true;
        if (isSmallStyled(line) && isHeaderCandidate(line.text.trim())) {
          confirmedSlotKeys.add(buildBandSlotKey(line));
        }
      }
    }
  }

  // 信號 3：已確認的偏小邊緣槽位，連帶清除同槽位中僅出現 1 次的頁眉／頁腳（如「目 錄 一」）
  for (const sKey of confirmedSlotKeys) {
    const slot = slotEntries.get(sKey);
    if (!slot || !slot.allSmall) continue;
    for (const line of slot.lines) {
      line.isNoise = true;
    }
  }

  if (totalPages >= 3) {
    for (const band of ['top', 'bottom'] as const) {
      const info = bandNumbered[band];
      if (info.numbers.size >= 3 && info.pages.size / Math.max(1, totalPages) >= 0.3) {
        for (const line of info.lines) {
          line.isNoise = true;
        }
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
 * 修正表格左欄垂直置中短標籤（如聖經節數 2:7、2:10）夾在右欄折行之間的問題：
 * 將短標籤歸回行首，並將右欄兩行合併成完整一句。
 */
function normalizeCenteredTableRows(lines: PageLine[]): PageLine[] {
  const result: PageLine[] = [];
  let i = 0;
  while (i < lines.length) {
    if (i + 2 < lines.length) {
      const prev = lines[i];
      const mid = lines[i + 1];
      const next = lines[i + 2];
      const samePageH =
        prev.pageNumber === mid.pageNumber &&
        mid.pageNumber === next.pageNumber &&
        prev.category === mid.category &&
        mid.category === next.category &&
        prev.layout === 'horizontal' &&
        mid.layout === 'horizontal' &&
        next.layout === 'horizontal' &&
        !prev.isNoise &&
        !mid.isNoise &&
        !next.isNoise;

      const isCenteredLabel =
        samePageH &&
        mid.text.trim().length <= 12 &&
        mid.x + mid.width < prev.x - prev.fontSize * 0.5 &&
        Math.abs(prev.x - next.x) <= prev.fontSize * 0.8 &&
        prev.y > mid.y &&
        mid.y > next.y &&
        prev.y - next.y <= prev.fontSize * 2.4 &&
        !SENTENCE_END_RE.test(prev.text.trimEnd()) &&
        Math.abs(prev.fontSize - next.fontSize) <= 1.5;

      if (isCenteredLabel) {
        result.push({
          ...prev,
          text: `${mid.text.trim()} ${joinLinesSmart(prev.text, next.text)}`,
          x: mid.x,
          y: prev.y,
          width: Math.max(prev.x + prev.width, next.x + next.width) - mid.x,
        });
        i += 3;
        continue;
      }
    }
    result.push(lines[i]);
    i++;
  }
  return result;
}

function isLineMutedColor(color: string | undefined): boolean {
  if (!color || color.length !== 7 || !color.startsWith('#')) return false;
  const r = parseInt(color.slice(1, 3), 16);
  const g = parseInt(color.slice(3, 5), 16);
  const b = parseInt(color.slice(5, 7), 16);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return false;
  return r * 0.299 + g * 0.587 + b * 0.114 >= 120;
}

/**
 * §4.3.7 依字級眾數、粗細、顏色與上下句樣式指紋判定標題角色。
 */
function classifyPdfHeadingRole(
  line: PageLine,
  bodySize: number,
  allowQuestionHeading = false,
  prevLine?: PageLine,
  nextLine?: PageLine,
  hasBoldContrast = false
): BlockRole {
  const trimmed = line.text.trim();
  if (!trimmed || trimmed.length > 60 || isFakeHeading(trimmed, line.fontSize, bodySize)) {
    return 'body';
  }
  const endRe = allowQuestionHeading
    ? HEADING_DISALLOWED_END_ALLOW_Q_RE
    : HEADING_DISALLOWED_END_RE;
  if (endRe.test(trimmed)) return 'body';

  // 若前後句為同頁、同樣式、正常行距的長正文，抑制短斷行誤升格為 heading（如「第四節以『然而神』開頭…」）
  const isChapter = CHAPTER_HEADING_RE.test(trimmed);
  if (!isChapter && line.fontSize < bodySize * 1.18) {
    const isNeighborBody = (nb: PageLine | undefined, gapRatio: number | undefined): boolean => {
      if (!nb || nb.isNoise || nb.pageNumber !== line.pageNumber || nb.layout !== line.layout) {
        return false;
      }
      if (gapRatio !== undefined && gapRatio > 2.2) return false;
      const nbText = nb.text.trim();
      const looksLikeProse =
        nbText.length > 40 || STRICT_SENTENCE_END_RE.test(nbText);
      if (!looksLikeProse) return false;
      return isStyleCompatible(lineStyleView(line), lineStyleView(nb), {
        fontSizeTol: Math.max(0.8, bodySize * 0.08),
      });
    };
    if (
      isNeighborBody(prevLine, line.gapBeforeRatio) ||
      isNeighborBody(nextLine, line.gapAfterRatio)
    ) {
      return 'body';
    }
  }

  if (line.fontSize >= bodySize * 1.2) return 'heading';
  if (line.fontSize >= bodySize * 1.08 && (line.isBold || isChapter)) {
    return 'heading';
  }
  // 同字級獨立粗體短小標（如「讀經」「註解」「討論」「信息選讀：」），須有非粗體對比且相鄰行非同字級粗體
  if (
    hasBoldContrast &&
    line.isBold &&
    line.fontSize >= bodySize * 0.95 &&
    trimmed.length <= 16 &&
    !/[，、；,;]$/.test(trimmed) &&
    !LIST_ITEM_START_RE.test(trimmed) &&
    !BIBLE_VERSE_LINE_RE.test(trimmed)
  ) {
    const isSameSizeBoldNeighbor = (nb: PageLine | undefined): boolean =>
      Boolean(
        nb &&
          !nb.isNoise &&
          nb.pageNumber === line.pageNumber &&
          nb.subPage === line.subPage &&
          nb.colId === line.colId &&
          nb.layout === line.layout &&
          nb.isBold &&
          Math.abs(nb.fontSize - line.fontSize) <= 0.8
      );
    if (!isSameSizeBoldNeighbor(prevLine) && !isSameSizeBoldNeighbor(nextLine)) {
      return 'heading';
    }
  }
  return 'body';
}

function inferLineAlignment(line: PageLine): BlockAlignment {
  if (line.layout === 'vertical') {
    if (line.pageHeight <= 0) return 'left';
    const topMargin = Math.max(0, line.pageHeight - line.y);
    const bottomMargin = Math.max(0, line.y - line.width);
    const tol = Math.max(line.fontSize * 0.8, line.pageHeight * 0.02);
    if (
      line.width < line.pageHeight * 0.85 &&
      topMargin >= line.pageHeight * 0.08 &&
      Math.abs(topMargin - bottomMargin) <= tol
    ) {
      return 'center';
    }
    if (topMargin >= line.pageHeight * 0.55 && bottomMargin <= line.pageHeight * 0.15) {
      return 'right';
    }
    return 'left';
  }
  if (line.pageWidth <= 0) return 'left';
  const center = line.x + line.width / 2;
  if (
    line.x >= line.pageWidth * 0.1 &&
    Math.abs(center - line.pageWidth / 2) <= line.pageWidth * 0.1 &&
    line.width < line.pageWidth * 0.85
  ) {
    return 'center';
  }
  if (line.x >= line.pageWidth * 0.55 && line.x + line.width >= line.pageWidth * 0.78) {
    return 'right';
  }
  return 'left';
}

function resolveBlockAlignment(
  firstLine: PageLine,
  lastLine: PageLine,
  nextLine: PageLine | undefined,
  bodyFontSize: number
): BlockAlignment {
  const alignment = inferLineAlignment(firstLine);
  if (
    alignment !== 'center' ||
    !nextLine ||
    nextLine.isNoise ||
    nextLine.pageNumber !== lastLine.pageNumber ||
    nextLine.layout !== lastLine.layout
  ) {
    return alignment;
  }
  const sameStyle = isStyleCompatible(lineStyleView(lastLine), lineStyleView(nextLine), {
    fontSizeTol: Math.max(1.5, bodyFontSize * 0.12),
  });
  const gap =
    lastLine.layout === 'vertical'
      ? Math.abs(lastLine.x - nextLine.x)
      : Math.abs(lastLine.y - nextLine.y);
  const normalSpacing = gap <= Math.max(lastLine.fontSize, nextLine.fontSize) * 2.5;
  if (sameStyle && normalSpacing && inferLineAlignment(nextLine) !== 'center') {
    return 'left';
  }
  return alignment;
}

function computeDominantCategory(
  nonEmptyPages: PageData[],
  fallback: DocCategory,
  pageCategories?: Record<number, DocCategory>
): DocCategory {
  if (!pageCategories) return fallback;
  const counts = new Map<DocCategory, number>();
  for (const page of nonEmptyPages) {
    const cat = pageCategories[page.pageNumber] ?? fallback;
    counts.set(cat, (counts.get(cat) ?? 0) + 1);
  }
  let best: DocCategory = fallback;
  let bestCount = -1;
  for (const [cat, count] of counts) {
    if (count > bestCount) {
      bestCount = count;
      best = cat;
    }
  }
  return best;
}

/**
 * §4.3.6 智慧斷行合併、英文行尾連字號修復與標題區塊輸出。
 */
function assembleBlocks(
  lines: PageLine[],
  bodySize: number,
  fallbackCategory: DocCategory,
  pageCategories?: Record<number, DocCategory>
): { blocks: TextBlock[]; hintsById: Map<string, BlockLayoutHint> } {
  const pageBodySizes = new Map<number, number>();
  const categoryBodySizes = new Map<DocCategory, number>();
  const pageKey = (l: PageLine): number => l.virtualPage ?? l.pageNumber;
  const byPage = new Map<number, PageLine[]>();
  const byCategory = new Map<DocCategory, PageLine[]>();

  for (const line of lines) {
    if (line.isNoise) continue;
    const pKey = pageKey(line);
    let pArr = byPage.get(pKey);
    if (!pArr) {
      pArr = [];
      byPage.set(pKey, pArr);
    }
    pArr.push(line);

    if (pageCategories) {
      let cArr = byCategory.get(line.category);
      if (!cArr) {
        cArr = [];
        byCategory.set(line.category, cArr);
      }
      cArr.push(line);
    }
  }

  const slidePageHasBoldContrast = new Set<number>();
  const physicalPageHasBoldContrast = new Set<number>();
  for (const [pageNum, pageLines] of byPage) {
    const pagePolicy = getPdfLayoutPolicy(pageLines[0].category);
    if (pagePolicy.perPageHeadingScale) {
      pageBodySizes.set(pageNum, computeBodyFontSize(pageLines));
    }
    if (pagePolicy.styleAwareSlideMerge) {
      const hasBold = pageLines.some((l) => l.isBold);
      const hasRegular = pageLines.some((l) => !l.isBold);
      if (hasBold && hasRegular) {
        slidePageHasBoldContrast.add(pageNum);
      }
    }
  }
  const physBoldState = new Map<number, { bold: boolean; regular: boolean }>();
  for (const line of lines) {
    if (line.isNoise) continue;
    let st = physBoldState.get(line.pageNumber);
    if (!st) {
      st = { bold: false, regular: false };
      physBoldState.set(line.pageNumber, st);
    }
    if (line.isBold) st.bold = true;
    else st.regular = true;
  }
  for (const [pNum, st] of physBoldState) {
    if (st.bold && st.regular) physicalPageHasBoldContrast.add(pNum);
  }
  if (pageCategories) {
    for (const [cat, catLines] of byCategory) {
      categoryBodySizes.set(cat, computeBodyFontSize(catLines));
    }
  }

  const firstOutlineCandidate = lines.find(
    (l) => !l.isNoise && l.category === 'bible_outline'
  )?.pageNumber;
  // 僅當第 1 頁即為綱目（或明確逐頁混排切換至綱目）時視為封面，避免分段解析第 11–20 頁誤判第 11 頁為封面
  const firstOutlinePage =
    firstOutlineCandidate === 1 || pageCategories ? firstOutlineCandidate : undefined;

  // 計算每種 (page, colId) 的行長基準（第 75 百分位）與右緣基準（第 85 百分位）
  const colLengths = new Map<string, number[]>();
  const colRightEdges = new Map<string, number[]>();
  for (const line of lines) {
    if (line.isNoise || line.layout !== 'horizontal') continue;
    const key = `${pageKey(line)}:${line.colId}`;
    let arr = colLengths.get(key);
    if (!arr) {
      arr = [];
      colLengths.set(key, arr);
    }
    arr.push(line.text.length);
    if (line.width > 0) {
      let edges = colRightEdges.get(key);
      if (!edges) {
        edges = [];
        colRightEdges.set(key, edges);
      }
      edges.push(line.x + line.width);
    }
  }

  const colRefLen = new Map<string, number>();
  for (const [key, arr] of colLengths) {
    const sorted = [...arr].sort((a, b) => a - b);
    const p75 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.75))];
    colRefLen.set(key, p75);
  }

  const colRightEdge = new Map<string, number>();
  for (const [key, arr] of colRightEdges) {
    const sorted = [...arr].sort((a, b) => a - b);
    const p85 = sorted[Math.floor((sorted.length - 1) * 0.85)];
    colRightEdge.set(key, p85);
  }

  const isLineFilled = (line: PageLine): boolean => {
    if (line.layout === 'vertical') return true;
    const key = `${pageKey(line)}:${line.colId}`;
    const rightEdge = colRightEdge.get(key);
    if (rightEdge !== undefined && line.width > 0) {
      return line.x + line.width >= rightEdge - Math.max(line.fontSize * 2.5, 22);
    }
    const refLen = colRefLen.get(key) ?? 0;
    return refLen === 0 || line.text.length >= refLen * 0.78;
  };

  const isFirstLineIndent = (idx: number): boolean => {
    const line = lines[idx];
    if (line.isNoise || line.layout !== 'horizontal') return false;
    // 若與前一行左緣相同，表示仍在同一段落或清單折行中
    for (let j = idx - 1; j >= 0; j--) {
      const prev = lines[j];
      if (prev.isNoise) continue;
      if (pageKey(prev) !== pageKey(line) || prev.colId !== line.colId) break;
      if (Math.abs(prev.x - line.x) <= line.fontSize * 0.5) return false;
      break;
    }
    // 下一行須為同字級非綱目折行且左緣明顯更靠左，才視為中文段首縮排
    for (let j = idx + 1; j < lines.length; j++) {
      const next = lines[j];
      if (next.isNoise) continue;
      if (pageKey(next) !== pageKey(line) || next.colId !== line.colId) return false;
      if (Math.abs(next.fontSize - line.fontSize) > 1.2) return false;
      const nextTrimmed = next.text.trim();
      if (
        OUTLINE_MAJOR_RE.test(nextTrimmed) ||
        OUTLINE_MID_RE.test(nextTrimmed) ||
        OUTLINE_SMALL_RE.test(nextTrimmed) ||
        OUTLINE_SUB_RE.test(nextTrimmed) ||
        BIBLE_VERSE_LINE_RE.test(nextTrimmed)
      ) {
        return false;
      }
      const indentDelta = line.x - next.x;
      return indentDelta >= line.fontSize * 1.1 && indentDelta <= line.fontSize * 3.5;
    }
    return false;
  };

  const isSlideCenteredLine = (line: PageLine): boolean => {
    if (line.pageWidth <= 0) return false;
    const centerX = line.x + line.width / 2;
    return Math.abs(centerX - line.pageWidth / 2) <= line.pageWidth * 0.08;
  };

  const isSlideShortStandaloneCentered = (line: PageLine): boolean => {
    if (line.pageWidth <= 0) return false;
    const compactLen = line.text.replace(/\s+/g, '').length;
    return compactLen <= 4 && line.width < line.pageWidth * 0.45 && isSlideCenteredLine(line);
  };

  const isSlideCenteredPair = (prev: PageLine, curr: PageLine): boolean => {
    if (prev.pageWidth <= 0 || curr.pageWidth <= 0) return false;
    if (!isSlideCenteredLine(prev) || !isSlideCenteredLine(curr)) return false;
    const prevCenter = prev.x + prev.width / 2;
    const currCenter = curr.x + curr.width / 2;
    if (Math.abs(prevCenter - currCenter) > Math.max(prev.fontSize, curr.fontSize) * 1.5) {
      return false;
    }
    // 兩行左緣緊貼且寬度明顯不同屬於左對齊而非置中
    if (
      Math.abs(prev.x - curr.x) <= Math.max(prev.fontSize, curr.fontSize) * 0.5 &&
      Math.abs(prev.width - curr.width) > prev.fontSize * 1.5
    ) {
      return false;
    }
    return true;
  };

  const hasSlideAlignmentShift = (prev: PageLine, curr: PageLine): boolean => {
    if (prev.pageWidth <= 0 || curr.pageWidth <= 0) return false;
    const pw = prev.pageWidth;
    // 左對齊接靠右對齊出處（例如右下角「（以弗所書生命讀經…）」）
    if (
      prev.x < pw * 0.35 &&
      curr.x - prev.x >= prev.fontSize * 3.5 &&
      curr.x + curr.width >= pw * 0.72 &&
      !isSlideCenteredLine(curr) &&
      STRICT_SENTENCE_END_RE.test(prev.text.trimEnd())
    ) {
      return true;
    }
    // 置中行與明確偏左區塊切換（寬度 >= 65% 時需左右留白對稱，避免誤傷 2 字首行縮排滿行接左對齊短行）
    const indentGap = Math.max(prev.fontSize, curr.fontSize) * 1.5;
    const isStrongCentered = (line: PageLine): boolean =>
      isSlideCenteredLine(line) &&
      (line.width < pw * 0.65 ||
        Math.abs(line.x - (pw - (line.x + line.width))) <= line.fontSize * 0.5);
    const prevCentered = isSlideCenteredLine(prev);
    const currCentered = isSlideCenteredLine(curr);
    if (isStrongCentered(prev) && !currCentered && prev.x - curr.x >= indentGap) return true;
    if (isStrongCentered(curr) && !prevCentered && curr.x - prev.x >= indentGap) return true;
    return false;
  };

  const isSlideExplicitItemStart = (text: string): boolean => {
    const trimmed = text.trim();
    return (
      SLIDE_BULLET_START_RE.test(trimmed) ||
      LIST_ITEM_START_RE.test(trimmed) ||
      OUTLINE_MAJOR_RE.test(trimmed) ||
      SLIDE_KEY_VALUE_START_RE.test(trimmed) ||
      BIBLE_VERSE_LINE_RE.test(trimmed) ||
      SLIDE_VERSE_START_RE.test(trimmed)
    );
  };

  const blocks: TextBlock[] = [];
  const hintsById = new Map<string, BlockLayoutHint>();
  let seq = 0;

  interface DraftBlock {
    text: string;
    firstLine: PageLine;
    lastLine: PageLine;
    lines: PageLine[];
    role: BlockRole;
    pageNumber: number;
    subPage?: number;
    bodyFontSize: number;
    isCover?: boolean;
    isOutlineItem?: boolean;
    isBoldPromotedHeading?: boolean;
    isContinuingLine?: boolean;
    lastLineWasFirstIndent?: boolean;
  }

  let current: DraftBlock | null = null;
  let pendingNoise: PageLine[] = [];
  let inOutlineCover = false;
  let outlineCoverInitialized = false;

  const lineToStyle = (
    ln: PageLine,
    bodyFontSize: number,
    alignment?: BlockAlignment
  ): StyleFingerprint => ({
    fontSize: quantizeFontSize(ln.fontSize),
    bodyFontSize: quantizeFontSize(bodyFontSize),
    isBold: ln.isBold,
    ...(ln.color ? { color: ln.color } : {}),
    ...(ln.fontFamily ? { fontFamily: ln.fontFamily } : {}),
    ...(alignment ? { alignment } : {}),
    // 直排欄位的縮排為天頭退格（pageHeight - topY），橫排為左側 X 座標
    leftIndent:
      ln.layout === 'vertical' ? Math.max(0, ln.pageHeight - ln.y) : ln.x,
    indentStep: 2,
    ...(ln.gapBeforeRatio !== undefined ? { gapBeforeRatio: ln.gapBeforeRatio } : {}),
    ...(ln.gapAfterRatio !== undefined ? { gapAfterRatio: ln.gapAfterRatio } : {}),
    ...(ln.leadingGapRatio !== undefined ? { leadingGapRatio: ln.leadingGapRatio } : {}),
    weight: ln.weight,
    pageNumber: ln.pageNumber,
  });

  const emitNoise = (noiseLine: PageLine) => {
    const text = noiseLine.text.trim();
    if (!text) return;
    seq++;
    const role: BlockRole =
      isTocLeaderLine(text) && (noiseLine.band === 'middle' || !text.includes('\t'))
        ? 'toc'
        : 'noise';
    const displayText = role === 'toc' ? text : text.replace(/\t+/g, ' ');
    const id = `b-${String(seq).padStart(3, '0')}`;
    const style = mergeStyleFingerprints([
      lineToStyle(noiseLine, bodySize, inferLineAlignment(noiseLine)),
    ]);
    blocks.push({
      id,
      order: seq - 1,
      role,
      ruleRole: role,
      text: displayText,
      pageNumber: noiseLine.pageNumber,
      ...(noiseLine.subPage !== undefined ? { subPage: noiseLine.subPage } : {}),
      skipped: true,
      ...(style ? { style } : {}),
    });
    if (style) hintsById.set(id, { ...style });
  };

  const emitPendingNoise = () => {
    if (pendingNoise.length > 0) {
      for (const n of pendingNoise) emitNoise(n);
      pendingNoise = [];
    }
  };

  let curLineIdx = 0;
  const findNextContentLine = (fromIdx: number): PageLine | undefined => {
    for (let k = fromIdx; k < lines.length; k++) {
      if (!lines[k].isNoise) return lines[k];
    }
    return undefined;
  };

  const flush = () => {
    if (current) {
      const text = current.text.trim();
      if (text) {
        seq++;
        const currentPolicy = getPdfLayoutPolicy(current.lastLine.category);
        // 若為合併後的多行短標題，再確認一次字數上限（經文綱目模式保留大點／中點／小點層級）
        const baseRole: BlockRole =
          !currentPolicy.bibleOutlineMode &&
          current.role !== 'body' &&
          current.role !== 'noise' &&
          text.length > 60
            ? 'body'
            : current.role;
        // 獨立成塊且符合章標題格式的同字級短行升格為 heading（但抑制與相鄰同指紋正常行距正文相接的敘事短句，如「第四節以『然而神』開頭」）
        const nextLineForFlush = findNextContentLine(curLineIdx);
        const matchesSameStyleProse = (nb: PageLine | undefined, gapRatio: number | undefined): boolean => {
          if (!nb || nb.isNoise || nb.pageNumber !== current!.pageNumber || nb.layout !== current!.firstLine.layout) {
            return false;
          }
          if (gapRatio !== undefined && gapRatio > 2.0) return false;
          const nbText = nb.text.trim();
          if (nbText.length <= 40 && !STRICT_SENTENCE_END_RE.test(nbText)) return false;
          return isStyleCompatible(lineStyleView(current!.firstLine), lineStyleView(nb), {
            fontSizeTol: Math.max(0.8, current!.bodyFontSize * 0.08),
          });
        };
        const isEmbeddedProseChapterRef =
          current.firstLine.fontSize < current.bodyFontSize * 1.08 &&
          (matchesSameStyleProse(nextLineForFlush, current.lastLine.gapAfterRatio) ||
            (blocks.length > 0 &&
              blocks[blocks.length - 1].pageNumber === current.pageNumber &&
              blocks[blocks.length - 1].role === 'body' &&
              (current.firstLine.gapBeforeRatio ?? Infinity) <= 2.0 &&
              isStyleCompatible(lineStyleView(current.firstLine), blocks[blocks.length - 1].style, {
                fontSizeTol: Math.max(0.8, current.bodyFontSize * 0.08),
              })));
        const finalRole: BlockRole =
          baseRole === 'body' &&
          !currentPolicy.bibleOutlineMode &&
          !isEmbeddedProseChapterRef &&
          text.length <= 60 &&
          !HEADING_DISALLOWED_END_RE.test(text) &&
          CHAPTER_HEADING_RE.test(text)
            ? 'heading'
            : baseRole;
        const id = `b-${String(seq).padStart(3, '0')}`;
        const alignment = resolveBlockAlignment(
          current.firstLine,
          current.lastLine,
          findNextContentLine(curLineIdx),
          current.bodyFontSize
        );
        const mergedStyle = mergeStyleFingerprints(
          current.lines.map((ln, idx) =>
            lineToStyle(ln, current!.bodyFontSize, idx === 0 ? alignment : undefined)
          )
        );
        const style: StyleFingerprint | undefined = mergedStyle
          ? {
              ...mergedStyle,
              ...(current.isCover ? { explicitHeadingLevel: 1 } : {}),
            }
          : undefined;
        const displayText = finalRole === 'toc' ? text : text.replace(/\t+/g, ' ');
        blocks.push({
          id,
          order: seq - 1,
          role: finalRole,
          ruleRole: finalRole,
          text: displayText,
          pageNumber: current.pageNumber,
          ...(current.subPage !== undefined ? { subPage: current.subPage } : {}),
          skipped: finalRole === 'noise',
          ...(style ? { style } : {}),
        });
        hintsById.set(id, {
          ...(style ?? {}),
          ...(current.isContinuingLine ? { isContinuingLine: true } : {}),
          pageNumber: current.pageNumber,
        });
      }
      current = null;
    }
    emitPendingNoise();
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    curLineIdx = lineIdx;
    const line = lines[lineIdx];
    const policy = getPdfLayoutPolicy(line.category);

    if (line.isNoise) {
      const isHardBoundaryNoise = isNavLinkLine(line.text) || isTocLeaderLine(line.text);
      // 歌譜的和弦行位於頁中（middle band），需跨和弦接回斷行歌詞；其他類別僅跨頁眉／頁腳／頁碼
      const isBridgeableNoiseBand =
        policy.splitOnSectionMarkers || line.band === 'top' || line.band === 'bottom';
      if (
        !isHardBoundaryNoise &&
        isBridgeableNoiseBand &&
        policy.mergeAcrossNoise &&
        current &&
        current.lastLine.category === line.category &&
        (current.role === 'body' || (policy.bibleOutlineMode && !current.isCover)) &&
        (isLineFilled(current.lastLine) ||
          (policy.splitOnSectionMarkers && !STRICT_SENTENCE_END_RE.test(current.text.trimEnd())))
      ) {
        pendingNoise.push(line);
      } else {
        flush();
        emitNoise(line);
      }
      continue;
    }

    const categoryBaseSize: number = categoryBodySizes.get(line.category) ?? bodySize;

    // 禁止跨類別合併區塊，確保各頁專屬規則完全獨立
    if (current && current.lastLine.category !== line.category) {
      flush();
    }

    const firstLineIndent = isFirstLineIndent(lineIdx);

    if (policy.bibleOutlineMode) {
      if (!outlineCoverInitialized) {
        inOutlineCover = line.pageNumber === firstOutlinePage;
        outlineCoverInitialized = true;
      }
      const trimmed = line.text.trim();
      const isVerseStart = BIBLE_VERSE_LINE_RE.test(trimmed);
      const isWeekday = OUTLINE_WEEKDAY_RE.test(trimmed);
      const isOutlineSize = !isVerseStart && line.fontSize >= categoryBaseSize * 0.98;
      const isContinuingSameFont: boolean = Boolean(
        current &&
          !line.isParagraphBreak &&
          !firstLineIndent &&
          !OUTLINE_WEEKDAY_RE.test(current.text.trim()) &&
          (line.x > current.lastLine.x - line.fontSize * 0.8 ||
            (current.lastLineWasFirstIndent &&
              current.lastLine.x - line.x <= line.fontSize * 3.5)) &&
          !(!isLineFilled(current.lastLine) && SHORT_LINE_BREAK_RE.test(current.lastLine.text.trimEnd())) &&
          !SENTENCE_END_RE.test(current.text.trimEnd()) &&
          Math.abs(line.fontSize - current.lastLine.fontSize) <= 1.0
      );
      const isMajorStart: boolean =
        isOutlineSize &&
        OUTLINE_MAJOR_RE.test(trimmed) &&
        (!isContinuingSameFont || !/^[壹貳參叁肆伍陸柒捌玖拾]+[，,]/.test(trimmed));
      const isMidStart: boolean = isOutlineSize && !isContinuingSameFont && OUTLINE_MID_RE.test(trimmed);
      const isSmallStart: boolean = isOutlineSize && !isContinuingSameFont && OUTLINE_SMALL_RE.test(trimmed);
      const isSubStart: boolean = isOutlineSize && !isContinuingSameFont && OUTLINE_SUB_RE.test(trimmed);

      if (
        isVerseStart ||
        isMajorStart ||
        isWeekday ||
        trimmed.length > 40 ||
        STRICT_SENTENCE_END_RE.test(trimmed)
      ) {
        inOutlineCover = false;
      }

      const isCenteredShortCover =
        line.subPage === undefined &&
        line.x >= line.pageWidth * 0.12 &&
        Math.abs(line.x + line.width / 2 - line.pageWidth / 2) <= line.pageWidth * 0.15 &&
        trimmed.length <= 40 &&
        !STRICT_SENTENCE_END_RE.test(trimmed) &&
        !isWeekday;
      const isCoverLine: boolean =
        inOutlineCover &&
        line.pageNumber === firstOutlinePage &&
        (line.fontSize >= categoryBaseSize * 1.15 || isCenteredShortCover);
      const isItemStart =
        isCoverLine ||
        isWeekday ||
        isVerseStart ||
        isMajorStart ||
        isMidStart ||
        isSmallStart ||
        isSubStart ||
        firstLineIndent;

      let lineRole: BlockRole = 'body';
      if (isCoverLine || isWeekday) lineRole = 'heading';
      else if (isVerseStart) lineRole = 'verse';
      const isOutlineItem: boolean = isMajorStart || isMidStart || isSmallStart || isSubStart;

      if (!current) {
        current = {
          text: line.text,
          firstLine: line,
          lastLine: line,
          lines: [line],
          role: lineRole,
          pageNumber: line.pageNumber,
          ...(line.subPage !== undefined ? { subPage: line.subPage } : {}),
          bodyFontSize: categoryBaseSize,
          isCover: isCoverLine,
          isOutlineItem,
          isContinuingLine: isContinuingSameFont,
          lastLineWasFirstIndent: firstLineIndent,
        };
        continue;
      }

      const prevLine = current.lastLine;
      const sameFont =
        Math.abs(line.fontSize - prevLine.fontSize) <= Math.max(1.2, categoryBaseSize * 0.12);
      const prevLineFilled = isLineFilled(prevLine);
      const prevEndedBlock =
        !prevLineFilled && SHORT_LINE_BREAK_RE.test(prevLine.text.trimEnd());
      const isHeadingToBodyBreak =
        (current.role === 'heading' || current.isOutlineItem) &&
        (line.isParagraphBreak || firstLineIndent);
      const withinLimit =
        current.role === 'body' ||
        current.role === 'verse' ||
        current.text.length + line.text.length <= 320;
      const canContinue =
        !isItemStart &&
        !current.isCover &&
        !isHeadingToBodyBreak &&
        sameFont &&
        !prevEndedBlock &&
        !line.isParagraphBreak &&
        withinLimit;

      if (canContinue) {
        emitPendingNoise();
        current.text = joinLinesSmart(current.text, line.text);
        current.lastLine = line;
        current.lines.push(line);
        current.lastLineWasFirstIndent = false;
      } else {
        flush();
        current = {
          text: line.text,
          firstLine: line,
          lastLine: line,
          lines: [line],
          role: lineRole,
          pageNumber: line.pageNumber,
          ...(line.subPage !== undefined ? { subPage: line.subPage } : {}),
          bodyFontSize: categoryBaseSize,
          isCover: isCoverLine,
          isOutlineItem,
          isContinuingLine: isContinuingSameFont,
          lastLineWasFirstIndent: firstLineIndent,
        };
      }
      continue;
    }

    const effectiveBodySize =
      policy.perPageHeadingScale
        ? (pageBodySizes.get(pageKey(line)) ?? categoryBaseSize)
        : categoryBaseSize;
    let prevNonNoise: PageLine | undefined;
    for (let k = lineIdx - 1; k >= 0; k--) {
      if (!lines[k].isNoise) {
        prevNonNoise = lines[k];
        break;
      }
    }
    const nextNonNoise = findNextContentLine(lineIdx + 1);
    let lineRole = classifyPdfHeadingRole(
      line,
      effectiveBodySize,
      Boolean(policy.allowQuestionHeading),
      prevNonNoise,
      nextNonNoise,
      physicalPageHasBoldContrast.has(line.pageNumber)
    );
    let isBoldPromotedHeading = false;
    if (
      policy.styleAwareSlideMerge &&
      lineRole === 'body' &&
      line.isBold &&
      slidePageHasBoldContrast.has(pageKey(line))
    ) {
      const trimmedLine = line.text.trim();
      if (
        trimmedLine.length > 0 &&
        trimmedLine.length <= SLIDE_BOLD_HEADING_MAX_LEN &&
        !HEADING_DISALLOWED_END_ALLOW_Q_RE.test(trimmedLine)
      ) {
        lineRole = 'heading';
        isBoldPromotedHeading = true;
      }
    }

    if (!current) {
      current = {
        text: line.text,
        firstLine: line,
        lastLine: line,
        lines: [line],
        role: lineRole,
        pageNumber: line.pageNumber,
        ...(line.subPage !== undefined ? { subPage: line.subPage } : {}),
        bodyFontSize: effectiveBodySize,
        isBoldPromotedHeading,
      };
      continue;
    }

    const prevLine = current.lastLine;
    const isSectionStart =
      policy.splitOnSectionMarkers && SECTION_MARKER_RE.test(line.text.trim());
    const hadPendingNoise = pendingNoise.length > 0;
    const sameFontStyle = isStyleCompatible(lineStyleView(prevLine), lineStyleView(line), {
      fontSizeTol: Math.max(1.5, categoryBaseSize * 0.12),
    });
    const sameFlow =
      line.layout === prevLine.layout &&
      (line.layout === 'vertical'
        ? line.band === 'middle' && prevLine.band === 'middle'
        : true) &&
      (pageKey(line) === pageKey(prevLine) ? line.colId === prevLine.colId : true);

    // 標題、目錄標題、章節條目、段首標記與正文不合併（允許同字級章標題自身折行續接）
    const isTocOrChapterBoundary =
      isTocHeadingLine(current.text) ||
      isTocHeadingLine(line.text) ||
      CHAPTER_HEADING_RE.test(line.text.trim()) ||
      (CHAPTER_HEADING_RE.test(current.text.trim()) &&
        (current.role !== 'heading' || lineRole !== 'heading'));
    const alignmentShift = hasSlideAlignmentShift(prevLine, line);
    if (current.role !== 'body' || lineRole !== 'body' || isSectionStart) {
      const headingMaxLen =
        current.isBoldPromotedHeading || isBoldPromotedHeading ? SLIDE_BOLD_HEADING_MAX_LEN : 60;
      const blockedSlideHeadingMerge =
        Boolean(policy.styleAwareSlideMerge) &&
        (isSlideExplicitItemStart(line.text) ||
          isSlideShortStandaloneCentered(prevLine) ||
          isSlideShortStandaloneCentered(line));
      if (
        !isSectionStart &&
        !isTocOrChapterBoundary &&
        !hadPendingNoise &&
        !alignmentShift &&
        !blockedSlideHeadingMerge &&
        current.role === lineRole &&
        sameFontStyle &&
        (current.role !== 'heading' ||
          (Math.abs(line.fontSize - prevLine.fontSize) <= 0.6 &&
            !LIST_ITEM_START_RE.test(line.text.trim()))) &&
        !line.isParagraphBreak &&
        pageKey(line) === pageKey(prevLine) &&
        current.text.length + line.text.length <= headingMaxLen
      ) {
        current.text = joinLinesSmart(current.text, line.text);
        current.lastLine = line;
        current.lines.push(line);
      } else {
        flush();
        current = {
          text: line.text,
          firstLine: line,
          lastLine: line,
          lines: [line],
          role: lineRole,
          pageNumber: line.pageNumber,
          ...(line.subPage !== undefined ? { subPage: line.subPage } : {}),
          bodyFontSize: effectiveBodySize,
          isBoldPromotedHeading,
        };
      }
      continue;
    }

    // 正文智慧斷行合併（滿行折行即使行尾遇句號／分號／冒號仍續接；短行結尾或段首縮排才換段）
    const isHyphenWrap =
      /[A-Za-z]-$/.test(prevLine.text.trimEnd()) && /^[a-z]/.test(line.text.trimStart());
    const prevLineFilled = isLineFilled(prevLine);
    const prevEndedSentence = STRICT_SENTENCE_END_RE.test(prevLine.text.trimEnd());

    const isListStart =
      LIST_ITEM_START_RE.test(line.text.trim()) || isTocOrChapterBoundary;
    const canBridgeNoise =
      policy.mergeAcrossNoise &&
      hadPendingNoise &&
      (policy.splitOnSectionMarkers
        ? !prevEndedSentence
        : !line.isParagraphBreak && (isHyphenWrap || prevLineFilled));

    let shouldMerge = false;
    let joinWithSpace = false;

    if (policy.styleAwareSlideMerge) {
      const sameSlidePage = pageKey(line) === pageKey(prevLine);
      const centeredPair = sameSlidePage && isSlideCenteredPair(prevLine, line);
      const isLeftParagraphIndent = !centeredPair && firstLineIndent;
      const blocked =
        !sameSlidePage ||
        hadPendingNoise ||
        line.isParagraphBreak ||
        isLeftParagraphIndent ||
        isSlideExplicitItemStart(line.text) ||
        isSlideShortStandaloneCentered(prevLine) ||
        isSlideShortStandaloneCentered(line) ||
        alignmentShift;

      if (!blocked && sameFlow && sameFontStyle) {
        if (centeredPair) {
          shouldMerge = !prevEndedSentence;
          if (
            shouldMerge &&
            prevLine.width < prevLine.pageWidth * 0.72 &&
            !ANY_TRAILING_PUNCT_RE.test(prevLine.text.trimEnd())
          ) {
            joinWithSpace = true;
          }
        } else {
          // 左對齊與懸掛縮排續行：未以句末強標點結尾，或已近滿行折行
          shouldMerge = isHyphenWrap || !prevEndedSentence || prevLineFilled;
        }
      }
    } else {
      const crossPageSentenceEnd =
        pageKey(line) !== pageKey(prevLine) && prevEndedSentence;
      shouldMerge =
        !isListStart &&
        !firstLineIndent &&
        !alignmentShift &&
        !crossPageSentenceEnd &&
        sameFlow &&
        sameFontStyle &&
        (hadPendingNoise
          ? canBridgeNoise
          : !policy.preserveShortLines &&
            !line.isParagraphBreak &&
            (isHyphenWrap || prevLineFilled));
    }

    if (shouldMerge) {
      emitPendingNoise();
      current.text = joinWithSpace
        ? `${current.text.trimEnd()} ${line.text.trimStart()}`
        : joinLinesSmart(current.text, line.text);
      current.lastLine = line;
      current.lines.push(line);
      if (line.subPage !== undefined && line.pageNumber === current.pageNumber) {
        current.subPage = line.subPage;
      }
    } else {
      flush();
      current = {
        text: line.text,
        firstLine: line,
        lastLine: line,
        lines: [line],
        role: lineRole,
        pageNumber: line.pageNumber,
        ...(line.subPage !== undefined ? { subPage: line.subPage } : {}),
        bodyFontSize: effectiveBodySize,
      };
    }
  }

  curLineIdx = lines.length;
  flush();
  return { blocks, hintsById };
}

export interface PdfDocumentSample {
  sampleText: string;
  imageBase64?: string;
  imageMimeType?: 'image/jpeg';
}

/**
 * 中間層 PageLine 摘要（pdf.ts 解構階段 0 T3 黃金快照專用）：
 * assembleBlocks 之前、除噪與子頁重排之後的最終行序列之唯讀複本欄位。
 */
export interface PdfPageLineSnapshot {
  text: string;
  pageNumber: number;
  virtualPage?: number;
  subPage?: number;
  band: 'top' | 'bottom' | 'middle';
  colId: number;
  layout: 'horizontal' | 'vertical';
  category: DocCategory;
  isNoise: boolean;
  isParagraphBreak: boolean;
  fontSize: number;
  isBold: boolean;
  x: number;
  y: number;
  width: number;
  gapBeforeRatio?: number;
}

export interface PdfParseOptions {
  /** 直接指定互斥類別（跳過 AI 分類） */
  category?: DocCategory;
  /** 直接指定各頁互斥類別（跳過 AI 分類） */
  pageCategories?: Record<number, DocCategory>;
  /** 強制每一頁獨立判定類別（true 時直接呼叫 classifyPages；false 時僅於低信心自動升級） */
  perPageClassify?: boolean;
  /** 比對已確認之本機範本指紋，命中時跳過 AI 分類呼叫 */
  matchTemplate?: (candidate: FingerprintSignature) => TemplateFingerprintRecord | null;
  /** 單次解碼後以全書前 2 頁摘要（及選用首頁縮圖）判定類別 */
  classify?: (sample: PdfDocumentSample) => Promise<{ category: DocCategory; confidence: number }>;
  /** 單次解碼後以每頁文字摘要批次判定各頁類別 */
  classifyPages?: (
    pages: { pageNumber: number; sampleText: string }[]
  ) => Promise<{ categories: Record<number, DocCategory>; confidences: Record<number, number> }>;
  /** 僅解析指定頁碼範圍（1-based 含端點，供長 PDF 分段解析使用） */
  pageRange?: { start: number; end: number };
  /** 強制指定整份文件的直／橫排方向（供長 PDF 分段續載沿用首段判定） */
  layoutDirection?: 'horizontal' | 'vertical';
  /** 前段已確立的文件級樣式接續狀態（供分段續載固定既有層級） */
  priorStyleState?: DocStyleState;
  /**
   * 測試專用中間層 observer（階段 0 T3）：於 assembleBlocks 前以 PageLine
   * 摘要複本呼叫一次。生產路徑不得傳入；未傳入時行為與既往完全相同。
   */
  onPageLinesForTest?: (lines: readonly PdfPageLineSnapshot[]) => void;
}

/** 快速讀取 PDF 總頁數（不提取文字層，供決定是否啟用分段解析） */
export async function getPdfPageCount(buffer: ArrayBuffer): Promise<number> {
  const pdfjs = await getPdfjs();
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(buffer.slice(0)),
    disableFontFace: true,
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: 0,
  });
  const pdfDoc = await loadingTask.promise;
  try {
    return pdfDoc.numPages;
  } finally {
    await pdfDoc.destroy();
  }
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function extractPdfFingerprintSignature(
  nonEmptyPages: readonly PageData[],
  producer: string | undefined,
  fileName: string
): FingerprintSignature {
  const pageWidth = round1(median(nonEmptyPages.map((p) => p.width)));
  const pageHeight = round1(median(nonEmptyPages.map((p) => p.height)));

  const fontBuckets = new Map<number, number>();
  const leftMargins: number[] = [];
  const headerFooterSet = new Set<string>();
  const markerSet = new Set<string>();

  for (const page of nonEmptyPages) {
    const isVertical = detectPageLayout(page) === 'vertical';
    const pageBodySize = median(page.items.map((it) => it.fontSize)) || 12;
    const midXs: number[] = [];
    const topParts: string[] = [];
    const bottomParts: string[] = [];
    const rowBuckets = new Map<number, string[]>();

    for (const it of page.items) {
      const weight = it.str.replace(/\s+/g, '').length || 1;
      const sz = Math.round(it.fontSize * 2) / 2;
      fontBuckets.set(sz, (fontBuckets.get(sz) ?? 0) + weight);

      if (isVertical) {
        const relX = page.width > 0 ? it.x / page.width : 0.5;
        const isSmallEdge = it.fontSize <= pageBodySize * 0.85;
        if (isSmallEdge && relX >= 0.82) {
          topParts.push(it.str);
        } else if (isSmallEdge && relX <= 0.18) {
          bottomParts.push(it.str);
        } else {
          midXs.push(it.x);
        }
      } else {
        const relY = page.height > 0 ? it.y / page.height : 0.5;
        if (relY >= 0.9) {
          topParts.push(it.str);
        } else if (relY <= 0.1) {
          bottomParts.push(it.str);
        } else {
          midXs.push(it.x);
        }
      }

      const rowKey = Math.round(it.y / Math.max(4, it.fontSize * 0.6));
      const row = rowBuckets.get(rowKey);
      if (row) row.push(it.str);
      else rowBuckets.set(rowKey, [it.str]);
    }

    if (midXs.length > 0) {
      midXs.sort((a, b) => a - b);
      leftMargins.push(midXs[Math.floor(midXs.length * 0.1)]);
    }

    const topNorm = normalizeBandText(collapseCjkSpaces(topParts.join(' ').trim()));
    if (topNorm && headerFooterSet.size < 12) headerFooterSet.add(`top:${topNorm}`);
    const bottomNorm = normalizeBandText(collapseCjkSpaces(bottomParts.join(' ').trim()));
    if (bottomNorm && headerFooterSet.size < 12) headerFooterSet.add(`bottom:${bottomNorm}`);

    for (const parts of rowBuckets.values()) {
      const line = collapseCjkSpaces(parts.join(' ').trim());
      if (!line) continue;
      if (OUTLINE_MAJOR_RE.test(line)) markerSet.add('major');
      if (OUTLINE_MID_RE.test(line)) markerSet.add('mid');
      if (OUTLINE_SMALL_RE.test(line)) markerSet.add('small');
      if (BIBLE_VERSE_LINE_RE.test(line)) markerSet.add('verse');
    }
  }

  let bodyFontSize = 12;
  let bestWeight = -1;
  for (const [sz, w] of fontBuckets) {
    if (w > bestWeight) {
      bestWeight = w;
      bodyFontSize = sz;
    }
  }

  const signature: PdfTemplateSignature = {
    pageWidth,
    pageHeight,
    bodyFontSize,
    leftMargin: round1(median(leftMargins)),
    headerFooterTokens: Array.from(headerFooterSet).sort(),
    ...(producer ? { producer } : {}),
    outlineMarkers: Array.from(markerSet).sort(),
  };

  return {
    sourceKind: 'pdf',
    name: stripFileExtension(fileName),
    signature,
  };
}

function sampleTextFromPage(page: PageData, maxChars?: number): string {
  const joined = collapseCjkSpaces(
    page.items.map((it) => it.str).join(' ').replace(/\s{2,}/g, ' ').trim()
  );
  return maxChars !== undefined ? joined.slice(0, maxChars) : joined;
}

function buildDocumentClassifySample(pages: PageData[], maxTotalChars = 1500): string {
  const picked = pages.slice(0, 3);
  if (picked.length === 0) return '';
  const parts: string[] = [];
  let remaining = maxTotalChars;
  for (let i = 0; i < picked.length && remaining > 0; i++) {
    const cap = i === 0 && picked.length >= 2 ? Math.min(750, remaining) : remaining;
    const text = sampleTextFromPage(picked[i], cap);
    if (!text) continue;
    parts.push(text);
    remaining -= text.length + 1;
  }
  return parts.join('\n').slice(0, maxTotalChars);
}

async function renderFirstPageThumbnail(
  pdfDoc: PdfjsType.PDFDocumentProxy
): Promise<{ imageBase64: string; imageMimeType: 'image/jpeg' } | null> {
  if (
    pdfDoc.numPages < 1 ||
    typeof document === 'undefined' ||
    import.meta.env.MODE === 'test'
  ) {
    return null;
  }
  try {
    const page = await pdfDoc.getPage(1);
    const rawViewport = page.getViewport({ scale: 1 });
    const scale = Math.min(1, 480 / Math.max(1, rawViewport.width));
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    await page.render({ canvasContext: ctx, viewport }).promise;
    const dataUrl = canvas.toDataURL('image/jpeg', 0.65);
    const b64 = dataUrl.split(',')[1];
    if (b64 && b64.length <= 200_000) {
      return { imageBase64: b64, imageMimeType: 'image/jpeg' };
    }
  } catch {
    // 無 canvas 或渲染失敗時自動降級為純文字分類
  }
  return null;
}

/**
 * 解析本機 PDF 檔案（單次解碼提取文字層，並按需執行單類別或逐頁 AI 分類與對應專屬規則）。
 */
export async function parsePdfFile(
  buffer: ArrayBuffer,
  fileName: string,
  onProgress?: (p: ImportProgress) => void,
  options?: PdfParseOptions
): Promise<WebParseResult> {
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
    const isRanged = Boolean(options?.pageRange);
    const rangeStart = isRanged ? Math.max(1, options!.pageRange!.start) : 1;
    const rangeEnd = isRanged ? Math.min(numPages, options!.pageRange!.end) : numPages;
    const pages: PageData[] = [];
    const structHints: PdfStructHint[] = [];
    const largeImagePageSet = new Set<number>();
    let totalEffectiveChars = 0;

    for (let pageNum = rangeStart; pageNum <= rangeEnd; pageNum++) {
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

      // 載入頁面字型物件以讀取真實字族／粗細、Fake Bold（Tr = 2）與文字填色
      let fakeBoldFlags: boolean[] | null = null;
      let fillColorFlags: (string | undefined)[] | null = null;
      let pageDividers: DividerLine[] = [];
      const resolvedFonts = new Map<string, { fontFamily: string; isBold: boolean }>();
      try {
        const opList = await page.getOperatorList();
        const opStyles = extractTextOpStyles(opList, pdfjs.OPS, viewport.width * viewport.height);
        fakeBoldFlags = opStyles.fakeBold;
        fillColorFlags = opStyles.colors;
        pageDividers = opStyles.dividers;
        if (opStyles.hasLargeImage) largeImagePageSet.add(pageNum);
        for (const fname of Object.keys(styles ?? {})) {
          const commonObj = page.commonObjs.has(fname) ? page.commonObjs.get(fname) : null;
          resolvedFonts.set(fname, resolvePdfFontInfo(fname, styles[fname]?.fontFamily, commonObj));
        }
      } catch {
        // 個別頁面 operatorList 不可用時安全退回 styles 資訊
      }

      const items: RawGlyph[] = [];
      let opCursor = 0;
      for (const raw of textContent.items) {
        if (!('str' in raw) || !raw.str) continue;
        const cleanStr = raw.str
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

        totalEffectiveChars += nonWsCount;
        items.push({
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
        });
      }

      pages.push({
        pageNumber: pageNum,
        width: viewport.width,
        height: viewport.height,
        items,
        ...(pageDividers.length > 0 ? { dividers: pageDividers } : {}),
      });

      const pageStruct = await extractPageStructHints(page, pageNum);
      if (pageStruct.length > 0) {
        structHints.push(...pageStruct);
      }
    }

    // §4.3.1 掃描版 PDF 偵測（建檔首段 rangeStart === 1 仍須擋下純掃描 PDF）
    const scannedPageCount = Math.max(1, rangeEnd - rangeStart + 1);
    const avgCharsPerPage = totalEffectiveChars / scannedPageCount;
    if ((!isRanged || rangeStart === 1) && (totalEffectiveChars < 30 || avgCharsPerPage < 15)) {
      throw new Error(SCANNED_PDF_ERROR);
    }

    const nonEmptyPages = pages.filter((p) => p.items.length > 0);
    const skippedImagePages = pages.filter((p) => p.items.length === 0).map((p) => p.pageNumber);
    const largeImagePages = nonEmptyPages
      .map((p) => p.pageNumber)
      .filter((n) => largeImagePageSet.has(n));

    // 預先讀取 PDF 元資料（兼供範本指紋 Producer 與最終文件標題使用）
    let metaTitle = '';
    let metaProducer: string | undefined;
    try {
      const meta = await pdfDoc.getMetadata();
      const info = meta?.info as { Title?: unknown; Producer?: unknown; Creator?: unknown } | undefined;
      if (typeof info?.Title === 'string') {
        const candidate = info.Title.trim();
        if (candidate && !BAD_META_TITLE_RE.test(candidate)) {
          metaTitle = candidate;
        }
      }
      const rawProducer =
        typeof info?.Producer === 'string' && info.Producer.trim()
          ? info.Producer.trim()
          : typeof info?.Creator === 'string' && info.Creator.trim()
            ? info.Creator.trim()
            : undefined;
      metaProducer = rawProducer;
    } catch {
      // 忽略缺少 metadata 的 PDF
    }

    const fingerprintSignature = extractPdfFingerprintSignature(
      nonEmptyPages,
      metaProducer,
      fileName
    );

    // 單次解碼後直接自已提取的 PageData[] 產出摘要，先比對已確認範本，再按需呼叫 AI 分類
    let category: DocCategory = options?.category ?? 'prose';
    let categorySource: 'ai' | 'fingerprint' | 'default' = 'default';
    let categoryConfidence: number | undefined;
    let templateId: string | undefined;
    let pageCategories: Record<number, DocCategory> | undefined = options?.pageCategories;
    let pageCategoryConfidences: Record<number, number> | undefined;

    const runPerPageClassify = async () => {
      if (!options?.classifyPages) return;
      onProgress?.({ stage: 'analyzing', message: '正在逐頁辨識文件類別…' });
      const samples = nonEmptyPages
        .map((p) => ({ pageNumber: p.pageNumber, sampleText: sampleTextFromPage(p, 350) }))
        .filter((s) => s.sampleText.length > 0);
      if (samples.length === 0) return;
      try {
        const res = await options.classifyPages(samples);
        pageCategories = res.categories;
        pageCategoryConfidences = res.confidences;
        categorySource = 'ai';
      } catch (err) {
        console.warn('PDF 逐頁分類失敗，降級為一般文章規則：', err);
        pageCategories = undefined;
        pageCategoryConfidences = undefined;
      }
    };

    // Q-03（S7 唯一觸碰行）：長 PDF 首段（rangeStart===1）亦可比對範本；續載段不比對
    const matchedTemplate =
      (!isRanged || rangeStart === 1) && !options?.category && !pageCategories && options?.matchTemplate
        ? options.matchTemplate(fingerprintSignature)
        : null;

    if (isRanged && options?.category) {
      // 後續分段沿用骨架階段判定之分類，不重複消耗 AI 額度
      category = options.category;
      categorySource = 'default';
    } else if (matchedTemplate) {
      category = matchedTemplate.category;
      categorySource = 'fingerprint';
      templateId = matchedTemplate.id;
    } else if (
      !options?.category &&
      !pageCategories &&
      options?.classifyPages &&
      (!options?.classify || options?.perPageClassify)
    ) {
      await runPerPageClassify();
    } else if (!options?.category && !pageCategories && options?.classify) {
      onProgress?.({ stage: 'analyzing', message: '正在辨識文件類別…' });
      const sampleText = buildDocumentClassifySample(nonEmptyPages, 1500);
      if (sampleText) {
        try {
          const thumb = await renderFirstPageThumbnail(pdfDoc);
          const res = await options.classify({
            sampleText,
            ...(thumb ?? {}),
          });
          category = res.category;
          categoryConfidence = res.confidence;
          categorySource = 'ai';
          // 自適應逐頁升級：低信心且多頁時自動呼叫 classifyPages，高信心維持單次呼叫
          if (
            res.confidence < LOW_CONFIDENCE_THRESHOLD &&
            nonEmptyPages.length >= 2 &&
            options?.classifyPages
          ) {
            await runPerPageClassify();
          }
        } catch (err) {
          console.warn('PDF 文件分類失敗，降級為一般文章規則：', err);
          category = 'prose';
          categoryConfidence = undefined;
          categorySource = 'default';
        }
      }
    }

    // §4.3.2 ~ §4.3.4 整份文件統一判定方向（依非空頁字數加權多數決），避免短欄頁單頁誤判
    let docLayout: 'horizontal' | 'vertical';
    if (options?.layoutDirection) {
      docLayout = options.layoutDirection;
    } else {
      let verticalWeight = 0;
      let horizontalWeight = 0;
      for (const page of nonEmptyPages) {
        const weight = page.items.reduce(
          (sum, it) => sum + Math.max(0, it.str.replace(/\s+/g, '').length),
          0
        );
        if (detectPageLayout(page) === 'vertical') verticalWeight += weight;
        else horizontalWeight += weight;
      }
      docLayout = verticalWeight > horizontalWeight ? 'vertical' : 'horizontal';
    }

    const allLines: PageLine[] = [];
    let nextVirtualPage = 0;
    for (const page of nonEmptyPages) {
      const pageCat = pageCategories?.[page.pageNumber] ?? category;
      const pagePolicy = getPdfLayoutPolicy(pageCat);
      const split = splitPageIntoRegions(page, docLayout);
      const medianFs = median(page.items.map((i) => i.fontSize)) || 12;

      if (split.topMarginItems.length > 0) {
        const topLines = buildHorizontalLines(
          split.topMarginItems,
          page.pageNumber,
          page.width,
          page.height,
          98,
          medianFs,
          pageCat
        );
        for (const l of topLines) {
          l.band = 'top';
          l.virtualPage = nextVirtualPage;
        }
        allLines.push(...topLines);
      }

      const isMultiRegion = split.regions.length > 1;
      let pageSubSeq = 0;
      for (const region of split.regions) {
        const restored =
          region.layout === 'vertical'
            ? restoreVerticalPage(region.page, pageCat, isMultiRegion)
            : restoreHorizontalPage(region.page, pagePolicy.enableTwoColumnSplit, pageCat);
        const internalSubVp = new Map<number, { vp: number; subPage: number }>();
        const hasInternalSubPages = restored.some((l) => l.subPage !== undefined);
        const baseVp = hasInternalSubPages ? -1 : nextVirtualPage++;
        const baseSubPage = pageSubSeq;
        if (!hasInternalSubPages && isMultiRegion) pageSubSeq++;

        for (const l of restored) {
          if (hasInternalSubPages) {
            if (l.subPage !== undefined) {
              let mapped = internalSubVp.get(l.subPage);
              if (!mapped) {
                mapped = { vp: nextVirtualPage++, subPage: pageSubSeq++ };
                internalSubVp.set(l.subPage, mapped);
              }
              l.virtualPage = mapped.vp;
              l.subPage = mapped.subPage;
            } else {
              // 旋轉邊緣浮水印等未歸屬子頁之行，掛回同頁最新虛擬頁
              l.virtualPage = Math.max(0, nextVirtualPage - 1);
            }
          } else {
            if (isMultiRegion) {
              l.band = 'middle';
              l.subPage = baseSubPage;
            }
            l.virtualPage = baseVp;
          }
        }
        allLines.push(...restored);
      }

      if (split.bottomMarginItems.length > 0) {
        const bottomLines = buildHorizontalLines(
          split.bottomMarginItems,
          page.pageNumber,
          page.width,
          page.height,
          99,
          medianFs,
          pageCat
        );
        for (const l of bottomLines) {
          l.band = 'bottom';
          l.virtualPage = nextVirtualPage - 1;
        }
        allLines.push(...bottomLines);
      }
    }

    const dominantCategory = computeDominantCategory(nonEmptyPages, category, pageCategories);
    const detectedLayout: LayoutDirection = docLayout;

    // §4.3.5 跨頁重複頁首／頁尾與獨立頁碼除噪（分段解析以實際解析頁數計算比例，避免 200 頁分母失真）
    markHeaderFooterAndPageNumbers(allLines, scannedPageCount);

    // 依跨頁延續性調整同實體頁內多子頁順序（將延續前頁未完句且樣式相容之區塊提前相接，不相關區塊延後）
    const continuityLines = reorderSubPagesByContinuity(allLines);

    const normalizedLines = normalizeCenteredTableRows(continuityLines);

    // 階段 0 T3 測試專用 observer：傳摘要複本，observer 無法回寫影響解析
    options?.onPageLinesForTest?.(
      normalizedLines.map((l) => ({
        text: l.text,
        pageNumber: l.pageNumber,
        ...(l.virtualPage !== undefined ? { virtualPage: l.virtualPage } : {}),
        ...(l.subPage !== undefined ? { subPage: l.subPage } : {}),
        band: l.band,
        colId: l.colId,
        layout: l.layout,
        category: l.category,
        isNoise: l.isNoise,
        isParagraphBreak: l.isParagraphBreak,
        fontSize: l.fontSize,
        isBold: l.isBold,
        x: l.x,
        y: l.y,
        width: l.width,
        ...(l.gapBeforeRatio !== undefined ? { gapBeforeRatio: l.gapBeforeRatio } : {}),
      }))
    );

    // §4.3.6 ~ §4.3.7 字級眾數、斷行合併、連字號修復與標題偵測 + 區塊專屬規則 + 跨格式結構分析
    const bodySize = computeBodyFontSize(normalizedLines);
    const { blocks: assembledBlocks, hintsById } = assembleBlocks(
      normalizedLines,
      bodySize,
      dominantCategory,
      pageCategories
    );
    const outlineHints = await extractPdfOutlineHints(pdfDoc);
    const hintedBlocks = applyPdfStructureHints(
      assembledBlocks,
      hintsById,
      outlineHints,
      structHints,
      dominantCategory,
      pageCategories
    );
    const { blocks, alignedHints } = structureBlocks(
      hintedBlocks,
      hintedBlocks.map((b) => hintsById.get(b.id)),
      dominantCategory,
      pageCategories,
      options?.priorStyleState
    );

    const firstH1 = blocks.find(
      (b) => !b.skipped && (b.role === 'heading' || b.role === 'numbered') && b.level === 1
    );
    const firstHeading =
      firstH1 ??
      blocks.find((b) => !b.skipped && (b.role === 'heading' || b.role === 'numbered'));
    const title =
      dominantCategory === 'slides'
        ? firstHeading?.text.slice(0, 60) || metaTitle || stripFileExtension(fileName)
        : dominantCategory === 'bible_outline' && firstHeading && !CJK_CHAR_RE.test(metaTitle)
          ? firstHeading?.text.slice(0, 60)
          : metaTitle || firstHeading?.text.slice(0, 60) || stripFileExtension(fileName);

    return {
      title,
      sourceFormat: 'pdf',
      sourceRef: fileName,
      detectedLayout,
      category: dominantCategory,
      categorySource,
      ...(categoryConfidence !== undefined ? { categoryConfidence } : {}),
      ...(pageCategories ? { pageCategories } : {}),
      ...(pageCategoryConfidences ? { pageCategoryConfidences } : {}),
      ...(skippedImagePages.length > 0 ? { skippedImagePages } : {}),
      ...(largeImagePages.length > 0 ? { largeImagePages } : {}),
      fingerprintSignature,
      ...(templateId ? { templateId } : {}),
      blocks,
      layoutHints: alignedHints,
    };
  } finally {
    await pdfDoc.destroy();
  }
}
