import type JSZip from 'jszip';
import type { BlockRole, TextBlock } from '@reader/shared';
import type { WebParseResult } from '../core/structure/hierarchy';
import type { BlockAlignment, BlockLayoutHint, NativeListInfo } from '../core/structure/numbering';
import { extractBlocksWithHintsFromElement } from './html';
import { stripFileExtension } from './txt';
import { PipelineError } from '../domain/errors';

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const QUOTE_STYLE_NAME_RE = /^(?:經文|经文|引文|強調引文|强调引文|Quote|Intense Quote)$/i;
const HEADING_STYLE_NAME_RE = /^(?:heading\s*([1-6])|標題\s*([1-6])|标题\s*([1-6]))$/i;
const CAPTION_STYLE_NAME_RE = /^(?:caption|圖表標題|图表标题|題註|题注)$/i;
const TOC_STYLE_NAME_RE = /^(?:toc\s*(?:[1-9]|heading)|目錄|目录)$/i;
/**
 * F4：core.xml creator 若為產生工具／通用佔位名（python-docx 等程式庫
 * 預設值）而非真實作者，不產生 meta 區塊，避免「已跳過：作者
 * python-docx」之類無意義提示；真實作者名仍保留 meta 區塊（預設略過）。
 */
const GENERIC_CREATOR_RE =
  /^(?:microsoft(?:\s+office|\s+word)?|office|word|user|admin|administrator|author|unknown|anonymous|python-docx|python|docx|pandoc|mammoth|libreoffice|openoffice(?:\.org)?|wps(?:\s+office)?|google(?:\s+docs)?|pages|keynote)$/i;
const SKIP_XML_ELEMENTS = new Set(['del', 'instrText', 'fldChar', 'pPr', 'rPr']);
const CHINESE_LEGAL_DIGITS = ['零', '壹', '貳', '參', '肆', '伍', '陸', '柒', '捌', '玖'];
const CHINESE_SIMPLE_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
const HEAVENLY_STEMS = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸'];
const EARTHLY_BRANCHES = ['子', '丑', '寅', '卯', '辰', '巳', '午', '未', '申', '酉', '戌', '亥'];
const ROMAN_NUMERALS: readonly [number, string][] = [
  [1000, 'M'],
  [900, 'CM'],
  [500, 'D'],
  [400, 'CD'],
  [100, 'C'],
  [90, 'XC'],
  [50, 'L'],
  [40, 'XL'],
  [10, 'X'],
  [9, 'IX'],
  [5, 'V'],
  [4, 'IV'],
  [1, 'I'],
];

interface StyleDef {
  name?: string;
  basedOn?: string;
  numId?: string;
  ilvl?: number;
  outlineLvl?: number;
}

interface LvlDef {
  start: number;
  numFmt: string;
  lvlText: string;
  lvlRestart?: number;
  bulletFont?: string;
}

interface NumDef {
  abstractNumId: string;
  startOverrides: Map<number, number>;
  isMultiLevel: boolean;
}

interface DocxParagraphMeta {
  text: string;
  listPrefix: string;
  inferredRole: BlockRole | null;
  hint: BlockLayoutHint;
}

function getWAttr(el: Element | null, local: string): string | undefined {
  if (!el) return undefined;
  if (el.hasAttribute(`w:${local}`)) return el.getAttribute(`w:${local}`) ?? undefined;
  if (el.hasAttributeNS(W_NS, local)) return el.getAttributeNS(W_NS, local) ?? undefined;
  return undefined;
}

function firstChildByLocal(el: Element | null, local: string): Element | null {
  if (!el) return null;
  for (const child of Array.from(el.children)) {
    if (child.localName === local) return child;
  }
  return null;
}

function childrenByLocal(el: Element | null, local: string): Element[] {
  if (!el) return [];
  return Array.from(el.children).filter((child) => child.localName === local);
}

function parseIntAttr(val: string | undefined): number | undefined {
  if (val === undefined) return undefined;
  const n = Number.parseInt(val, 10);
  return Number.isFinite(n) ? n : undefined;
}

function formatAlpha(n: number, upper: boolean): string {
  if (n <= 0) return '';
  const base = upper ? 65 : 97;
  let x = n;
  let out = '';
  while (x > 0) {
    x--;
    out = String.fromCharCode(base + (x % 26)) + out;
    x = Math.floor(x / 26);
  }
  return out;
}

function formatRoman(n: number, upper: boolean): string {
  if (n <= 0) return '';
  let rem = n;
  let out = '';
  for (const [value, symbol] of ROMAN_NUMERALS) {
    while (rem >= value) {
      out += symbol;
      rem -= value;
    }
  }
  return upper ? out : out.toLowerCase();
}

function formatChineseCount(n: number, digits: readonly string[], ten: string, hundred: string): string {
  if (n <= 0) return '';
  if (n < 10) return digits[n];
  if (n < 100) {
    const t = Math.floor(n / 10);
    const o = n % 10;
    return `${t === 1 ? '' : digits[t]}${ten}${o === 0 ? '' : digits[o]}`;
  }
  if (n < 1000) {
    const h = Math.floor(n / 100);
    const rem = n % 100;
    if (rem === 0) return `${digits[h]}${hundred}`;
    if (rem < 10) return `${digits[h]}${hundred}${digits[0]}${digits[rem]}`;
    const t = Math.floor(rem / 10);
    const o = rem % 10;
    return `${digits[h]}${hundred}${digits[t]}${ten}${o === 0 ? '' : digits[o]}`;
  }
  return String(n);
}

function formatNumberingValue(n: number, fmt: string): string {
  if (n <= 0) return '';
  switch (fmt) {
    case 'decimal':
      return String(n);
    case 'decimalZero':
      return n < 10 ? `0${n}` : String(n);
    case 'lowerLetter':
      return formatAlpha(n, false);
    case 'upperLetter':
      return formatAlpha(n, true);
    case 'lowerRoman':
      return formatRoman(n, false);
    case 'upperRoman':
      return formatRoman(n, true);
    case 'chineseLegalSimplified':
      return formatChineseCount(n, CHINESE_LEGAL_DIGITS, '拾', '佰');
    case 'taiwaneseCountingThousand':
    case 'taiwaneseCounting':
    case 'chineseCounting':
    case 'chineseCountingThousand':
    case 'ideographDigital':
      return formatChineseCount(n, CHINESE_SIMPLE_DIGITS, '十', '百');
    case 'ideographTraditional':
      return HEAVENLY_STEMS[(n - 1) % HEAVENLY_STEMS.length];
    case 'ideographZodiac':
      return EARTHLY_BRANCHES[(n - 1) % EARTHLY_BRANCHES.length];
    case 'ideographEnclosedCircle':
      return n <= 20 ? String.fromCharCode(0x2460 + n - 1) : `(${n})`;
    case 'bullet':
    case 'none':
    default:
      return '';
  }
}

function parseStylesXml(xml: string | undefined): Map<string, StyleDef> {
  const styles = new Map<string, StyleDef>();
  if (!xml) return styles;
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  for (const el of Array.from(doc.getElementsByTagNameNS('*', 'style'))) {
    const type = getWAttr(el, 'type');
    if (type && type !== 'paragraph') continue;
    const styleId = getWAttr(el, 'styleId');
    if (!styleId) continue;

    const name = getWAttr(firstChildByLocal(el, 'name'), 'val');
    const basedOn = getWAttr(firstChildByLocal(el, 'basedOn'), 'val');
    const pPr = firstChildByLocal(el, 'pPr');
    const numPr = firstChildByLocal(pPr, 'numPr');
    const numId = getWAttr(firstChildByLocal(numPr, 'numId'), 'val');
    const ilvl = parseIntAttr(getWAttr(firstChildByLocal(numPr, 'ilvl'), 'val'));
    const outlineLvl = parseIntAttr(getWAttr(firstChildByLocal(pPr, 'outlineLvl'), 'val'));

    styles.set(styleId, { name, basedOn, numId, ilvl, outlineLvl });
  }
  return styles;
}

function resolveStyle(styles: Map<string, StyleDef>, styleId: string | undefined) {
  let name: string | undefined;
  let numId: string | undefined;
  let ilvl: number | undefined;
  let outlineLvl: number | undefined;
  const visited = new Set<string>();
  let current = styleId;
  while (current && !visited.has(current)) {
    visited.add(current);
    const s = styles.get(current);
    if (!s) break;
    if (name === undefined && s.name !== undefined) name = s.name;
    if (numId === undefined && s.numId !== undefined) numId = s.numId;
    if (ilvl === undefined && s.ilvl !== undefined) ilvl = s.ilvl;
    if (outlineLvl === undefined && s.outlineLvl !== undefined) outlineLvl = s.outlineLvl;
    current = s.basedOn;
  }
  return { name, numId, ilvl, outlineLvl };
}

function parseNumberingXml(xml: string | undefined): {
  abstractNums: Map<string, Map<number, LvlDef>>;
  nums: Map<string, NumDef>;
} {
  const abstractNums = new Map<string, Map<number, LvlDef>>();
  const nums = new Map<string, NumDef>();
  if (!xml) return { abstractNums, nums };

  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const multiAbsIds = new Set<string>();
  for (const absEl of Array.from(doc.getElementsByTagNameNS('*', 'abstractNum'))) {
    const absId = getWAttr(absEl, 'abstractNumId');
    if (!absId) continue;
    const mlType = getWAttr(firstChildByLocal(absEl, 'multiLevelType'), 'val');
    if (mlType === 'multilevel') multiAbsIds.add(absId);
    const levels = new Map<number, LvlDef>();
    for (const lvlEl of childrenByLocal(absEl, 'lvl')) {
      const ilvl = parseIntAttr(getWAttr(lvlEl, 'ilvl'));
      if (ilvl === undefined) continue;
      const lvlRPr = firstChildByLocal(lvlEl, 'rPr');
      const rFonts = firstChildByLocal(lvlRPr, 'rFonts');
      const bulletFont =
        getWAttr(rFonts, 'ascii') ?? getWAttr(rFonts, 'hAnsi') ?? getWAttr(rFonts, 'cs');
      levels.set(ilvl, {
        start: parseIntAttr(getWAttr(firstChildByLocal(lvlEl, 'start'), 'val')) ?? 1,
        numFmt: getWAttr(firstChildByLocal(lvlEl, 'numFmt'), 'val') ?? '',
        lvlText: getWAttr(firstChildByLocal(lvlEl, 'lvlText'), 'val') ?? '',
        lvlRestart: parseIntAttr(getWAttr(firstChildByLocal(lvlEl, 'lvlRestart'), 'val')),
        ...(bulletFont ? { bulletFont } : {}),
      });
    }
    abstractNums.set(absId, levels);
  }

  for (const numEl of Array.from(doc.getElementsByTagNameNS('*', 'num'))) {
    const numId = getWAttr(numEl, 'numId');
    const abstractNumId = getWAttr(firstChildByLocal(numEl, 'abstractNumId'), 'val');
    if (!numId || !abstractNumId) continue;
    const startOverrides = new Map<number, number>();
    for (const ov of childrenByLocal(numEl, 'lvlOverride')) {
      const ilvl = parseIntAttr(getWAttr(ov, 'ilvl'));
      const startOverride = parseIntAttr(getWAttr(firstChildByLocal(ov, 'startOverride'), 'val'));
      if (ilvl !== undefined && startOverride !== undefined) {
        startOverrides.set(ilvl, startOverride);
      }
    }
    nums.set(numId, {
      abstractNumId,
      startOverrides,
      isMultiLevel: multiAbsIds.has(abstractNumId),
    });
  }

  return { abstractNums, nums };
}

function extractParagraphText(p: Element): string {
  let out = '';
  const walk = (node: Node) => {
    if (node.nodeType !== 1) return;
    const el = node as Element;
    const local = el.localName;
    if (SKIP_XML_ELEMENTS.has(local)) return;
    if (local === 't') {
      out += el.textContent ?? '';
      return;
    }
    if (local === 'tab') {
      out += ' ';
      return;
    }
    for (const child of Array.from(el.childNodes)) {
      walk(child);
    }
  };
  for (const child of Array.from(p.childNodes)) {
    walk(child);
  }
  return out.replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
}

function parseBoolToggle(el: Element | null): boolean {
  if (!el) return false;
  const val = getWAttr(el, 'val');
  return val !== '0' && val !== 'false' && val !== 'off';
}

function mapDocxAlignment(val: string | undefined): BlockAlignment | undefined {
  if (val === 'center') return 'center';
  if (val === 'right' || val === 'end') return 'right';
  if (val === 'both' || val === 'distribute') return 'justify';
  if (val === 'left' || val === 'start') return 'left';
  return undefined;
}

function pickWeightedMode<T>(weights: Map<T, number>): T | undefined {
  let best: T | undefined;
  let bestW = -1;
  for (const [k, w] of weights) {
    if (w > bestW) {
      bestW = w;
      best = k;
    }
  }
  return best;
}

function extractParagraphRunStats(p: Element, pPr: Element | null): {
  fontEastAsia?: string;
  fontAscii?: string;
  fontSize?: number;
  isBold: boolean;
  isItalic: boolean;
  underline: boolean;
  color?: string;
} {
  const eaW = new Map<string, number>();
  const asW = new Map<string, number>();
  const szW = new Map<number, number>();
  const colorW = new Map<string, number>();
  let totalW = 0;
  let boldW = 0;
  let italicW = 0;
  let underlineW = 0;

  for (const r of Array.from(p.getElementsByTagNameNS('*', 'r'))) {
    const rText = childrenByLocal(r, 't')
      .map((t) => t.textContent ?? '')
      .join('')
      .replace(/\s+/g, '');
    if (!rText) continue;
    const w = rText.length;
    totalW += w;
    const rPr = firstChildByLocal(r, 'rPr');
    const rFonts = firstChildByLocal(rPr, 'rFonts');
    const ea = getWAttr(rFonts, 'eastAsia');
    const asc = getWAttr(rFonts, 'ascii') ?? getWAttr(rFonts, 'hAnsi');
    const cjkCount = (rText.match(/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/g) ?? []).length;
    const asciiCount = (rText.match(/[\x21-\x7E]/g) ?? []).length;
    if (ea && cjkCount > 0) eaW.set(ea, (eaW.get(ea) ?? 0) + cjkCount);
    if (asc && asciiCount > 0) asW.set(asc, (asW.get(asc) ?? 0) + asciiCount);

    const szHalf = parseIntAttr(getWAttr(firstChildByLocal(rPr, 'sz'), 'val'));
    if (szHalf !== undefined && szHalf > 0) {
      const pt = szHalf / 2;
      szW.set(pt, (szW.get(pt) ?? 0) + w);
    }
    if (parseBoolToggle(firstChildByLocal(rPr, 'b'))) boldW += w;
    if (parseBoolToggle(firstChildByLocal(rPr, 'i'))) italicW += w;
    const uVal = getWAttr(firstChildByLocal(rPr, 'u'), 'val');
    if (firstChildByLocal(rPr, 'u') && uVal !== 'none') underlineW += w;
    const color = getWAttr(firstChildByLocal(rPr, 'color'), 'val')?.toLowerCase();
    if (color && color !== 'auto') colorW.set(color, (colorW.get(color) ?? 0) + w);
  }

  const pSzHalf = parseIntAttr(getWAttr(firstChildByLocal(firstChildByLocal(pPr, 'rPr'), 'sz'), 'val'));
  const fontSize = pickWeightedMode(szW) ?? (pSzHalf !== undefined ? pSzHalf / 2 : undefined);
  return {
    fontEastAsia: pickWeightedMode(eaW),
    fontAscii: pickWeightedMode(asW),
    fontSize,
    isBold: totalW > 0 && boldW >= totalW * 0.5,
    isItalic: totalW > 0 && italicW >= totalW * 0.5,
    underline: totalW > 0 && underlineW >= totalW * 0.5,
    color: pickWeightedMode(colorW),
  };
}

function stripSpaces(text: string): string {
  return text.replace(/[\s\u00A0\u3000]+/g, '');
}

async function enrichBlocksFromDocxXml(
  zip: JSZip,
  blocks: TextBlock[],
  existingHints: (BlockLayoutHint | undefined)[]
): Promise<{ blocks: TextBlock[]; layoutHints: (BlockLayoutHint | undefined)[] }> {
  const documentXml = await zip.file('word/document.xml')?.async('string');
  if (!documentXml) return { blocks, layoutHints: existingHints };

  const styles = parseStylesXml(await zip.file('word/styles.xml')?.async('string'));
  const { abstractNums, nums } = parseNumberingXml(
    await zip.file('word/numbering.xml')?.async('string')
  );

  const doc = new DOMParser().parseFromString(documentXml, 'application/xml');
  const counters = new Map<string, Map<number, number>>();
  const rawMetas: {
    text: string;
    listPrefix: string;
    listFmt: string;
    nativeList?: NativeListInfo;
    outlineLvl?: number;
    styleId?: string;
    styleName?: string;
    alignment?: BlockAlignment;
    leftIndent?: number;
    rightIndent?: number;
    firstLineOffset?: number;
    keepNext: boolean;
    runStats: ReturnType<typeof extractParagraphRunStats>;
  }[] = [];

  for (const p of Array.from(doc.getElementsByTagNameNS('*', 'p'))) {
    const text = extractParagraphText(p);
    if (!text) continue;

    const pPr = firstChildByLocal(p, 'pPr');
    const styleId = getWAttr(firstChildByLocal(pPr, 'pStyle'), 'val');
    const resolvedStyle = resolveStyle(styles, styleId);

    const pNumPr = firstChildByLocal(pPr, 'numPr');
    const numId = getWAttr(firstChildByLocal(pNumPr, 'numId'), 'val') ?? resolvedStyle.numId;
    const ilvl =
      parseIntAttr(getWAttr(firstChildByLocal(pNumPr, 'ilvl'), 'val')) ?? resolvedStyle.ilvl ?? 0;

    let listPrefix = '';
    let listFmt = '';
    let nativeList: NativeListInfo | undefined;
    if (numId && numId !== '0') {
      const numDef = nums.get(numId);
      const absMap = numDef ? abstractNums.get(numDef.abstractNumId) : undefined;
      const lvlDef = absMap?.get(ilvl);
      if (numDef && absMap && lvlDef) {
        let numCounters = counters.get(numId);
        if (!numCounters) {
          numCounters = new Map<number, number>();
          counters.set(numId, numCounters);
        }
        const start = numDef.startOverrides.get(ilvl) ?? lvlDef.start;
        const nextVal = (numCounters.get(ilvl) ?? start - 1) + 1;
        numCounters.set(ilvl, nextVal);
        for (const [subIlvl, subDef] of absMap.entries()) {
          if (subIlvl > ilvl && subDef.lvlRestart !== 0) {
            numCounters.delete(subIlvl);
          }
        }
        listFmt = lvlDef.numFmt;
        if (lvlDef.numFmt && lvlDef.numFmt !== 'bullet' && lvlDef.numFmt !== 'none') {
          listPrefix = lvlDef.lvlText
            .replace(/%([1-9])/g, (_, d: string) => {
              const targetIdx = Number(d) - 1;
              const targetDef = absMap.get(targetIdx);
              if (!targetDef) return '';
              const targetVal =
                numCounters!.get(targetIdx) ??
                numDef.startOverrides.get(targetIdx) ??
                targetDef.start;
              return formatNumberingValue(targetVal, targetDef.numFmt);
            })
            .trim();
        }
        nativeList = {
          numId,
          ilvl,
          numFmt: lvlDef.numFmt,
          lvlText: lvlDef.lvlText,
          ...(lvlDef.bulletFont ? { bulletFont: lvlDef.bulletFont } : {}),
          ...(lvlDef.numFmt === 'bullet' && lvlDef.lvlText ? { bulletChar: lvlDef.lvlText } : {}),
          isMultiLevel: numDef.isMultiLevel,
        };
      }
    }

    const outlineLvl =
      parseIntAttr(getWAttr(firstChildByLocal(pPr, 'outlineLvl'), 'val')) ??
      resolvedStyle.outlineLvl;
    const alignment = mapDocxAlignment(getWAttr(firstChildByLocal(pPr, 'jc'), 'val'));
    const indEl = firstChildByLocal(pPr, 'ind');
    const leftTwips = parseIntAttr(getWAttr(indEl, 'left')) ?? parseIntAttr(getWAttr(indEl, 'start'));
    const rightTwips = parseIntAttr(getWAttr(indEl, 'right')) ?? parseIntAttr(getWAttr(indEl, 'end'));
    const firstTwips = parseIntAttr(getWAttr(indEl, 'firstLine')) ?? 0;
    const hangTwips = parseIntAttr(getWAttr(indEl, 'hanging')) ?? 0;
    const keepNext = Boolean(firstChildByLocal(pPr, 'keepNext'));
    const runStats = extractParagraphRunStats(p, pPr);

    rawMetas.push({
      text,
      listPrefix,
      listFmt,
      nativeList,
      outlineLvl,
      styleId,
      styleName: resolvedStyle.name,
      alignment,
      leftIndent: leftTwips !== undefined ? leftTwips / 20 : undefined,
      rightIndent: rightTwips !== undefined ? rightTwips / 20 : undefined,
      firstLineOffset: (firstTwips - hangTwips) / 20,
      keepNext,
      runStats,
    });
  }

  const sizes = rawMetas
    .map((m) => m.runStats.fontSize)
    .filter((s): s is number => s !== undefined && s > 0)
    .sort((a, b) => a - b);
  const medianFontSize = sizes.length > 0 ? sizes[Math.floor(sizes.length / 2)] : undefined;

  const metas: DocxParagraphMeta[] = rawMetas.map((m, idx) => {
    const trimmedStyle = m.styleName?.trim() ?? '';
    const headingStyleMatch = trimmedStyle ? trimmedStyle.match(HEADING_STYLE_NAME_RE) : null;
    const headingStyleLvl = headingStyleMatch
      ? Number.parseInt(headingStyleMatch[1] || headingStyleMatch[2] || headingStyleMatch[3], 10)
      : undefined;

    let inferredRole: BlockRole | null = null;
    let explicitHeadingLevel: number | undefined;
    if (m.outlineLvl !== undefined && m.outlineLvl >= 0 && m.outlineLvl <= 8) {
      inferredRole = 'heading';
      explicitHeadingLevel = m.outlineLvl + 1;
    } else if (headingStyleLvl !== undefined) {
      inferredRole = 'heading';
      explicitHeadingLevel = headingStyleLvl;
    } else if (trimmedStyle && TOC_STYLE_NAME_RE.test(trimmedStyle)) {
      inferredRole = 'toc';
    } else if (trimmedStyle && CAPTION_STYLE_NAME_RE.test(trimmedStyle)) {
      inferredRole = 'caption';
    } else if (trimmedStyle && QUOTE_STYLE_NAME_RE.test(trimmedStyle)) {
      inferredRole = 'quote';
    } else if (
      idx < 3 &&
      m.alignment === 'center' &&
      m.text.length <= 40 &&
      !/[。！？!?]$/.test(m.text) &&
      m.runStats.fontSize !== undefined &&
      medianFontSize !== undefined &&
      m.runStats.fontSize >= medianFontSize * 1.25
    ) {
      inferredRole = 'heading';
      explicitHeadingLevel = 1;
    }

    const hint: BlockLayoutHint = {
      styleId: m.styleId,
      fontEastAsia: m.runStats.fontEastAsia,
      fontAscii: m.runStats.fontAscii,
      fontSize: m.runStats.fontSize,
      bodyFontSize: medianFontSize,
      isBold: m.runStats.isBold,
      isItalic: m.runStats.isItalic,
      underline: m.runStats.underline,
      color: m.runStats.color,
      alignment: m.alignment,
      leftIndent: m.leftIndent,
      rightIndent: m.rightIndent,
      firstLineOffset: m.firstLineOffset,
      keepNext: m.keepNext,
      outlineLvl: m.outlineLvl,
      ...(explicitHeadingLevel !== undefined ? { explicitHeadingLevel } : {}),
      ...(m.nativeList ? { nativeList: m.nativeList } : {}),
    };
    return { text: m.text, listPrefix: m.listPrefix, inferredRole, hint };
  });

  let cursor = 0;
  const outHints: (BlockLayoutHint | undefined)[] = [...existingHints];
  const outBlocks = blocks.map((block, bIdx) => {
    if (block.role === 'table' || block.role === 'footnote' || block.role === 'code') {
      return block;
    }
    const target = stripSpaces(block.text);
    if (!target) return block;
    let matched: DocxParagraphMeta | undefined;
    for (let i = cursor; i < metas.length; i++) {
      if (stripSpaces(metas[i].text) === target) {
        matched = metas[i];
        cursor = i + 1;
        break;
      }
    }
    if (!matched) return block;

    outHints[bIdx] = { ...(outHints[bIdx] ?? {}), ...matched.hint };

    let text = block.text;
    if (matched.listPrefix && !text.startsWith(matched.listPrefix)) {
      text = matched.listPrefix.endsWith('、')
        ? `${matched.listPrefix}${text}`
        : `${matched.listPrefix} ${text}`;
    }
    const promoteRole = block.role === 'body' && matched.inferredRole !== null;
    const role = promoteRole ? matched.inferredRole! : block.role;
    const ruleRole = promoteRole ? matched.inferredRole! : block.ruleRole;
    const skipped = role === 'toc' ? true : block.skipped;
    return text === block.text && role === block.role && skipped === block.skipped
      ? block
      : { ...block, text, role, ruleRole, skipped };
  });
  return { blocks: outBlocks, layoutHints: outHints };
}

function extractNotesFromXml(
  xml: string | undefined,
  tagName: 'footnote' | 'endnote',
  startSeq: number
): TextBlock[] {
  if (!xml) return [];
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const out: TextBlock[] = [];
  let seq = startSeq;
  let fallbackIdx = 0;

  for (const el of Array.from(doc.getElementsByTagNameNS('*', tagName))) {
    const type = getWAttr(el, 'type');
    if (type === 'separator' || type === 'continuationSeparator') continue;
    const text = childrenByLocal(el, 'p')
      .map((p) => extractParagraphText(p))
      .filter(Boolean)
      .join(' ')
      .trim();
    if (!text) continue;

    fallbackIdx++;
    const rawId = getWAttr(el, 'id');
    const label = rawId && /^\d+$/.test(rawId) && Number(rawId) >= 1 ? rawId : String(fallbackIdx);
    seq++;
    out.push({
      id: `b-${String(seq).padStart(3, '0')}`,
      order: seq - 1,
      role: 'footnote',
      ruleRole: 'footnote',
      text: `[${label}] ${text}`,
      skipped: true,
    });
  }
  return out;
}

async function extractDocxNotes(zip: JSZip, startSeq: number): Promise<TextBlock[]> {
  const footnotesXml = await zip.file('word/footnotes.xml')?.async('string');
  const endnotesXml = await zip.file('word/endnotes.xml')?.async('string');
  const footnotes = extractNotesFromXml(footnotesXml, 'footnote', startSeq);
  const endnotes = extractNotesFromXml(endnotesXml, 'endnote', startSeq + footnotes.length);
  return [...footnotes, ...endnotes];
}

async function extractDocxMetaBlock(zip: JSZip): Promise<TextBlock | null> {
  const coreXml = await zip.file('docProps/core.xml')?.async('string');
  if (!coreXml) return null;
  const doc = new DOMParser().parseFromString(coreXml, 'application/xml');
  const creator =
    doc.getElementsByTagNameNS('*', 'creator')[0]?.textContent?.trim() ?? '';
  if (!creator || GENERIC_CREATOR_RE.test(creator)) return null;

  const rawDate =
    doc.getElementsByTagNameNS('*', 'created')[0]?.textContent?.trim() ||
    doc.getElementsByTagNameNS('*', 'modified')[0]?.textContent?.trim() ||
    '';
  const dateMatch = rawDate.match(/^(\d{4}-\d{2}-\d{2})/);
  const text = dateMatch ? `作者：${creator}（${dateMatch[1]}）` : `作者：${creator}`;
  return {
    id: '',
    order: 0,
    role: 'meta',
    ruleRole: 'meta',
    text,
    skipped: true,
  };
}

const OLD_DOC_ERROR =
  '不支援舊版 .doc 格式，請先另存為 .docx 後再匯入。';

function isOle2LegacyDoc(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 4) return false;
  const header = new Uint8Array(buffer, 0, 4);
  return (
    header[0] === 0xd0 &&
    header[1] === 0xcf &&
    header[2] === 0x11 &&
    header[3] === 0xe0
  );
}

function promoteBoldParagraphHeadings(body: HTMLElement): void {
  let hasH1 = Boolean(body.querySelector('h1'));
  for (const p of Array.from(body.querySelectorAll('p'))) {
    const text = (p.textContent ?? '').trim();
    if (!text || text.length > 40 || /[。！？!?]$/.test(text)) continue;
    if (/^[（(].+[）)]$/.test(text)) continue;
    if (!p.querySelector('strong, b')) continue;

    const clone = p.cloneNode(true) as HTMLElement;
    for (const el of Array.from(clone.querySelectorAll('strong, b'))) {
      el.remove();
    }
    if ((clone.textContent ?? '').trim().length > 0) continue;

    const heading = body.ownerDocument.createElement(hasH1 ? 'h2' : 'h1');
    heading.textContent = text;
    p.replaceWith(heading);
    hasH1 = true;
  }
}

/**
 * 解析 Word `.docx` 檔案（使用 mammoth 轉語意 HTML 保留 h1-h3 / blockquote / p，
 * 並將全粗體短段升格為 h1/h2）。
 * 若為舊版 `.doc` 立即回傳友善提示。
 */
export async function parseDocxFile(
  buffer: ArrayBuffer,
  fileName: string
): Promise<WebParseResult> {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.doc') || isOle2LegacyDoc(buffer)) {
    throw new PipelineError('LEGACY_DOC', 'probe', OLD_DOC_ERROR);
  }

  // 瀏覽器版 mammoth 接受 { arrayBuffer }，Node/Vitest 版 mammoth 接受 { buffer }
  const g = globalThis as {
    Buffer?: { from(ab: ArrayBuffer): unknown };
    process?: { versions?: { node?: string } };
  };
  const [{ default: mammoth }, { default: JSZip }] = await Promise.all([
    import('mammoth'),
    import('jszip'),
  ]);
  const input =
    typeof g.process?.versions?.node === 'string' && g.Buffer
      ? ({ buffer: g.Buffer.from(buffer) } as Parameters<typeof mammoth.convertToHtml>[0])
      : { arrayBuffer: buffer };

  const result = await mammoth.convertToHtml(input, {
    styleMap: [
      "p[style-name='Quote'] => blockquote:fresh",
      "p[style-name='Intense Quote'] => blockquote:fresh",
      "p[style-name='Block Text'] => blockquote:fresh",
      "p[style-name='引文'] => blockquote:fresh",
      "p[style-name='強調引文'] => blockquote:fresh",
    ],
  });
  const doc = new DOMParser().parseFromString(result.value, 'text/html');
  // 移除 mammoth 內文註腳參照標記（避免破壞 XML 段落比對）及文末註腳清單，改由 XML 擷取
  for (const a of Array.from(doc.body.querySelectorAll('a[href^="#footnote-"], a[href^="#endnote-"]'))) {
    const parent = a.parentElement;
    a.remove();
    if (parent && parent.tagName === 'SUP' && !parent.textContent?.trim()) {
      parent.remove();
    }
  }
  for (const li of Array.from(doc.body.querySelectorAll('li[id^="footnote-"], li[id^="endnote-"]'))) {
    const parent = li.parentElement;
    li.remove();
    if (parent && (parent.tagName === 'OL' || parent.tagName === 'UL') && parent.children.length === 0) {
      parent.remove();
    }
  }
  promoteBoldParagraphHeadings(doc.body);
  const { blocks: extractedBlocks, layoutHints: extractedHints } = extractBlocksWithHintsFromElement(doc.body);

  const zip = await JSZip.loadAsync(buffer);
  const enriched = await enrichBlocksFromDocxXml(zip, extractedBlocks, extractedHints);
  const metaBlock = await extractDocxMetaBlock(zip);
  const noteBlocks = await extractDocxNotes(zip, enriched.blocks.length);
  const combined = noteBlocks.length > 0 ? [...enriched.blocks, ...noteBlocks] : enriched.blocks;
  let layoutHints: (BlockLayoutHint | undefined)[] =
    noteBlocks.length > 0
      ? [...enriched.layoutHints, ...noteBlocks.map(() => undefined)]
      : enriched.layoutHints;
  let blocks = combined;
  if (metaBlock) {
    const insertAt =
      combined[0]?.role === 'heading' && (combined[0]?.level === undefined || combined[0]?.level === 1)
        ? 1
        : 0;
    blocks = [
      ...combined.slice(0, insertAt),
      metaBlock,
      ...combined.slice(insertAt),
    ].map((b, idx) => ({
      ...b,
      id: `b-${String(idx + 1).padStart(3, '0')}`,
      order: idx,
    }));
    layoutHints = [
      ...layoutHints.slice(0, insertAt),
      undefined,
      ...layoutHints.slice(insertAt),
    ];
  }

  if (blocks.length === 0) {
    throw new PipelineError('EMPTY_CONTENT', 'extract', '此 .docx 檔案未包含可讀取的文字內容。');
  }

  const firstHeading =
    blocks.find((b) => !b.skipped && (b.role === 'heading' || b.role === 'numbered') && b.level === 1) ??
    blocks.find((b) => !b.skipped && b.role === 'heading');
  return {
    title: firstHeading?.text.slice(0, 60) || stripFileExtension(fileName),
    sourceFormat: 'docx',
    sourceRef: fileName,
    detectedLayout: 'horizontal',
    blocks,
    layoutHints,
  };
}
