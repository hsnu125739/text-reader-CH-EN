import type { BlockNumberingMeta, DocCategory } from '@reader/shared';
import { isPureCitationList } from '../cleaner';
import { parseChineseNumber } from '../features';

export type NumberingTokenType =
  | 'CHAPTER'
  | 'MULTI_DECIMAL'
  | 'DECIMAL'
  | 'CJK_LOWER'
  | 'CJK_UPPER'
  | 'STEM'
  | 'ALPHA_LOWER'
  | 'ALPHA_UPPER'
  | 'ROMAN_LOWER'
  | 'ROMAN_UPPER'
  | 'CIRCLED'
  | 'CHORUS'
  | 'BULLET_SOLID'
  | 'BULLET_OPEN';

export type DelimClass =
  | 'wrap'
  | 'none'
  | 'dun'
  | 'dot'
  | 'comma'
  | 'rparen'
  | 'tab'
  | 'fullspace'
  | 'space2'
  | 'space1'
  | 'gap';

export type BlockAlignment = 'left' | 'center' | 'right' | 'justify';

export interface NativeListInfo {
  numId: string;
  ilvl: number;
  numFmt: string;
  lvlText: string;
  bulletFont?: string;
  bulletChar?: string;
  isMultiLevel?: boolean;
}

/** 各格式解析器提供的暫態版面與原生結構資訊（不寫入 IndexedDB） */
export interface BlockLayoutHint {
  styleId?: string;
  fontEastAsia?: string;
  fontAscii?: string;
  fontFamily?: string;
  fontSize?: number;
  bodyFontSize?: number;
  isBold?: boolean;
  isItalic?: boolean;
  underline?: boolean;
  color?: string;
  alignment?: BlockAlignment;
  /** 左縮排（pt） */
  leftIndent?: number;
  /** 右縮排（pt） */
  rightIndent?: number;
  /** 首行／凸排淨偏移 firstLine - hanging（pt） */
  firstLineOffset?: number;
  keepNext?: boolean;
  outlineLvl?: number;
  /** 原生明確標題層級（HTML h1-h6、MD #、EPUB TOC、PDF 書籤） */
  explicitHeadingLevel?: number;
  /** PDF 行首序號與下字的視覺間距比例（gap / fontSize） */
  leadingGapRatio?: number;
  /** PDF 判斷為前一段的折行續行（如段首縮排回歸或滿行句末標點續行） */
  isContinuingLine?: boolean;
  /** 原生清單資訊（DOCX numbering.xml、HTML/EPUB ol/ul、MD list） */
  nativeList?: NativeListInfo;
  /** 預計算的行首縮排槽位 */
  indentSlot?: number;
  pageNumber?: number;
}

export interface NumberingInputItem {
  text: string;
  /** 已知非正文區塊（noise / toc / code / table / footnote / verse / caption / meta / sidenote） */
  skip?: boolean;
  hint?: BlockLayoutHint;
}

export interface ParsedNumbering {
  source: 'native' | 'text';
  sig: string;
  tokenType: NumberingTokenType;
  /** 多層數字深度（DECIMAL=1、1.1=2、1.2.3=3；其餘為 1） */
  depth: number;
  /** 當前序號數值（多層數字取最後一段；項目符號固定為 1） */
  value: number;
  /** 完整數值元組（用於區間遞增比較） */
  values: number[];
  /** 同 sig 在全文每次重新起算的區間編號（由 1 起算） */
  interval: number;
  /** 手打前綴（含前導與後方空白）字元長度；原生清單為 0 */
  prefixLen: number;
  /** 原始前綴文字（不含前導空白） */
  prefixText: string;
  /** 無序項目符號（目錄與速覽模式排除） */
  isBullet: boolean;
  delimClass: DelimClass;
  hasParen: boolean;
  indentSlot: number;
  rawToken: string;
  nativeNumId?: string;
  nativeIlvl?: number;
  nativeIsMultiLevel?: boolean;
}

interface NumberingPolicy {
  /** 僅允許括號包夾的節次標記（如歌譜（一）、(1)、（副）） */
  parenOnly: boolean;
  /** 是否允許全形／半形逗點作為非續行編號切割符 */
  allowCommaDelim: boolean;
  /** 允許單半形空白直接視為強佔位的 token 類型 */
  strongSingleSpaceTokens: ReadonlySet<NumberingTokenType>;
}

const DEFAULT_POLICY: NumberingPolicy = {
  parenOnly: false,
  allowCommaDelim: false,
  strongSingleSpaceTokens: new Set(['CHAPTER', 'CJK_UPPER']),
};

export const NUMBERING_POLICIES: Record<DocCategory, NumberingPolicy> = {
  prose: DEFAULT_POLICY,
  academic: DEFAULT_POLICY,
  slides: DEFAULT_POLICY,
  bible_outline: {
    parenOnly: false,
    allowCommaDelim: true,
    strongSingleSpaceTokens: new Set(['CHAPTER', 'DECIMAL', 'CJK_UPPER', 'CJK_LOWER']),
  },
  sheet_music: {
    parenOnly: true,
    allowCommaDelim: false,
    strongSingleSpaceTokens: new Set(),
  },
};

const SOLID_BULLETS = new Set([
  '•', '●', '◆', '■', '❖', '➢', '➤', '▸', '►', '★', '※', '✓', '✔', '✦', '✧', '◉', '◈', '▶', '♦', '♠', '♣', '♥',
]);
const STANDALONE_OPEN_BULLETS = new Set(['○', '◇', '□', '▪', '▫', '☆', '◎', '◯', '◻', '▹', '▷']);
const DELIMITED_BULLETS = new Set(['-', '*', '+', '·', '‧', '–', '—']);
const SENTENCE_END_PUNCT_RE = /^[。！？!?.，、；：,:;）)】』」]/;
const INLINE_WS_RE = /[ \t\u00A0\u3000]/;

const PUA_BULLET_MAP: Record<number, string> = {
  0xf0b7: '•', 0xf0a7: '▪', 0xf06e: '■', 0xf06f: '○', 0xf076: '◆', 0xf075: '◆',
  0xf0d8: '➢', 0xf0fc: '✓', 0xf02d: '-', 0xf0a8: '□', 0xf0b0: '°',
};

const LEGAL_DIGITS: Record<string, number> = {
  壹: 1, 貳: 2, 參: 3, 叁: 3, 叄: 3, 肆: 4, 伍: 5, 陸: 6, 柒: 7, 捌: 8, 玖: 9,
};
const STEMS: Record<string, number> = {
  甲: 1, 乙: 2, 丙: 3, 丁: 4, 戊: 5, 己: 6, 庚: 7, 辛: 8, 壬: 9, 癸: 10,
};
const ROMAN_PAIRS: readonly [number, string][] = [
  [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I'],
];
const ROMAN_VALUES: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100 };
const AMBIGUOUS_ROMAN_LETTERS = new Set(['i', 'v', 'x', 'l', 'I', 'V', 'X', 'L']);

const CIRCLED_START = 0x2460; // ①
const CIRCLED_END = 0x2473; // ⑳

const PAREN_WRAP_RE = /^([（(])([^\s()（）]{1,4})([）)])/;
const CHAPTER_RE =
  /^(?:第([1-9]\d?|[一二三四五六七八九十]+)[章篇節段回部卷]|(?:Chapter|Part|Section)\s+([1-9]\d?))/i;
const MULTI_DECIMAL_RE = /^[1-9]\d?(?:\.[1-9]\d?)+/;
const DECIMAL_RE = /^[1-9]\d?(?![\d])/;
const CJK_UPPER_RE = /^[壹貳參叁叄肆伍陸柒捌玖拾]{1,3}/;
const CJK_LOWER_RE = /^[一二三四五六七八九十]{1,3}/;
const STRICT_CJK_LOWER_RE = /^(?:十[一二三四五六七八九]?|[二三四五六七八九]十[一二三四五六七八九]?|[一二三四五六七八九])$/;
const STEM_RE = /^[甲乙丙丁戊己庚辛壬癸]/;
const ROMAN_RE = /^(?:[ivxlc]+|[IVXLC]+)/;
const ALPHA_RE = /^[a-zA-Zａ-ｚＡ-Ｚ]/;

const INLINE_STOP_PUNCT_RE = /[，、。！？；：,.!?;:]/;
const NON_ALNUM_RE = /[^A-Za-z0-9]/;
const PAIR_SKIP_CLOSE: Record<string, string> = { '「': '」', '『': '』', '[': ']', '【': '】', '“': '”' };

function skipInlineWs(text: string, idx: number): number {
  let i = idx;
  while (i < text.length && INLINE_WS_RE.test(text[i])) i++;
  return i;
}

function toRomanUpper(n: number): string {
  let rem = n;
  let out = '';
  for (const [val, sym] of ROMAN_PAIRS) {
    while (rem >= val) {
      out += sym;
      rem -= val;
    }
  }
  return out;
}

function parseStrictRoman(raw: string): number | null {
  if (!raw) return null;
  if (raw !== raw.toLowerCase() && raw !== raw.toUpperCase()) return null;
  const upper = raw.toUpperCase();
  if (!/^[IVXLC]+$/.test(upper)) return null;
  let total = 0;
  for (let i = 0; i < upper.length; i++) {
    const curr = ROMAN_VALUES[upper[i]];
    const next = i + 1 < upper.length ? ROMAN_VALUES[upper[i + 1]] : 0;
    total += curr < next ? -curr : curr;
  }
  return total >= 1 && total <= 99 && toRomanUpper(total) === upper ? total : null;
}

function parseCjkUpper(raw: string): number | null {
  const s = raw.replace(/[叁叄]/g, '參');
  if (!s.includes('拾')) {
    return s.length === 1 ? (LEGAL_DIGITS[s] ?? null) : null;
  }
  const idx = s.indexOf('拾');
  const tensPart = s.slice(0, idx);
  const onesPart = s.slice(idx + 1);
  const tens = tensPart === '' ? 1 : LEGAL_DIGITS[tensPart];
  if (!tens) return null;
  if (!onesPart) return tens * 10;
  const ones = LEGAL_DIGITS[onesPart];
  if (!ones) return null;
  const total = tens * 10 + ones;
  return total >= 1 && total <= 99 ? total : null;
}

function parseCjkLower(raw: string): number | null {
  // 嚴格驗證標準 1..99，防止 features.ts 逐位數字模式將「一一」「一二」誤判為 11/12
  return STRICT_CJK_LOWER_RE.test(raw) ? parseChineseNumber(raw) : null;
}

function normalizeFullwidthAlpha(raw: string): string {
  if (raw.length !== 1) return raw;
  const code = raw.charCodeAt(0);
  return (code >= 0xff21 && code <= 0xff3a) || (code >= 0xff41 && code <= 0xff5a)
    ? String.fromCharCode(code - 0xfee0)
    : raw;
}

function parseSimpleOrdinal(raw: string): {
  tokenType: NumberingTokenType;
  value: number;
  isAmbiguousRoman?: boolean;
} | null {
  if (/^[1-9]\d?$/.test(raw)) {
    return { tokenType: 'DECIMAL', value: Number.parseInt(raw, 10) };
  }
  const cjkUp = parseCjkUpper(raw);
  if (cjkUp !== null) return { tokenType: 'CJK_UPPER', value: cjkUp };
  const cjkLo = parseCjkLower(raw);
  if (cjkLo !== null) return { tokenType: 'CJK_LOWER', value: cjkLo };
  if (raw.length === 1 && STEMS[raw] !== undefined) {
    return { tokenType: 'STEM', value: STEMS[raw] };
  }
  const roman = parseStrictRoman(raw);
  if (roman !== null) {
    return {
      tokenType: raw === raw.toUpperCase() ? 'ROMAN_UPPER' : 'ROMAN_LOWER',
      value: roman,
      isAmbiguousRoman: raw.length === 1 && AMBIGUOUS_ROMAN_LETTERS.has(raw),
    };
  }
  const normAlpha = normalizeFullwidthAlpha(raw);
  if (/^[a-z]$/.test(normAlpha)) return { tokenType: 'ALPHA_LOWER', value: normAlpha.charCodeAt(0) - 96 };
  if (/^[A-Z]$/.test(normAlpha)) return { tokenType: 'ALPHA_UPPER', value: normAlpha.charCodeAt(0) - 64 };
  return null;
}

/** 計算行首連續空白寬度並量化為縮排槽位 ceil(units / 2) */
export function computeIndentSlot(text: string): { leadingLen: number; indentSlot: number } {
  let units = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\t') units += 4;
    else if (ch === '\u3000') units += 2;
    else if (ch === ' ' || ch === '\u00A0') units += 1;
    else break;
    i++;
  }
  return { leadingLen: i, indentSlot: Math.ceil(units / 2) };
}

/** 將完整 ParsedNumbering 精簡為持久化至 TextBlock 的 BlockNumberingMeta */
export function toBlockNumberingMeta(num: ParsedNumbering): BlockNumberingMeta {
  return {
    sig: num.sig,
    tokenType: num.tokenType,
    value: num.value,
    interval: num.interval,
    prefixLen: num.prefixLen,
    rawToken: num.rawToken,
    isBullet: num.isBullet,
  };
}

/** 將 Symbol / Wingdings 私用區項目符號轉為標準 Unicode */
export function normalizeBulletChar(ch: string): string {
  if (!ch) return '•';
  const code = ch.charCodeAt(0);
  return code >= 0xf000 && code <= 0xf0ff ? (PUA_BULLET_MAP[code] ?? '•') : ch;
}

function mapNativeTokenType(numFmt: string, bulletChar: string): NumberingTokenType {
  switch (numFmt) {
    case 'decimal':
    case 'decimalZero':
      return 'DECIMAL';
    case 'chineseLegalSimplified':
      return 'CJK_UPPER';
    case 'taiwaneseCountingThousand':
    case 'taiwaneseCounting':
    case 'chineseCounting':
    case 'chineseCountingThousand':
    case 'ideographDigital':
      return 'CJK_LOWER';
    case 'ideographTraditional':
      return 'STEM';
    case 'lowerLetter':
      return 'ALPHA_LOWER';
    case 'upperLetter':
      return 'ALPHA_UPPER';
    case 'lowerRoman':
      return 'ROMAN_LOWER';
    case 'upperRoman':
      return 'ROMAN_UPPER';
    case 'ideographEnclosedCircle':
      return 'CIRCLED';
    case 'bullet':
      return SOLID_BULLETS.has(normalizeBulletChar(bulletChar)) ? 'BULLET_SOLID' : 'BULLET_OPEN';
    default:
      return 'DECIMAL';
  }
}

interface MatchedToken {
  tokenType: NumberingTokenType;
  depth: number;
  value: number;
  values: number[];
  delimClass: DelimClass;
  hasParen: boolean;
  strong: boolean;
  isBullet: boolean;
  rawToken: string;
  isAmbiguousRoman: boolean;
  consumed: number;
}

interface RawCandidate extends Omit<MatchedToken, 'consumed'> {
  prefixLen: number;
  prefixText: string;
  indentSlot: number;
}

function makeMatch(
  tokenType: NumberingTokenType,
  value: number,
  rawToken: string,
  consumed: number,
  opts: Partial<Pick<MatchedToken, 'depth' | 'values' | 'delimClass' | 'hasParen' | 'strong' | 'isBullet' | 'isAmbiguousRoman'>> = {}
): MatchedToken {
  return {
    tokenType,
    depth: opts.depth ?? 1,
    value,
    values: opts.values ?? [value],
    delimClass: opts.delimClass ?? 'none',
    hasParen: opts.hasParen ?? false,
    strong: opts.strong ?? true,
    isBullet: opts.isBullet ?? false,
    rawToken,
    isAmbiguousRoman: opts.isAmbiguousRoman ?? false,
    consumed,
  };
}

function parseDelimiter(
  rest: string,
  startIdx: number,
  tokenType: NumberingTokenType,
  rawToken: string,
  policy: NumberingPolicy
): { delimClass: DelimClass; strong: boolean; endIdx: number } | null {
  if (startIdx >= rest.length) return null;
  const ch = rest[startIdx];
  const next = rest[startIdx + 1] ?? '';
  const strongAfter = (delimClass: DelimClass) => ({
    delimClass,
    strong: true,
    endIdx: skipInlineWs(rest, startIdx + 1),
  });

  if (ch === '、') return strongAfter('dun');
  if (ch === '.' || ch === '．') {
    // 排除小數點（3.14）與英文縮寫／網域（e.g.、a.m.、x.com）
    if (/\d/.test(next)) return null;
    const isSingleAlphaLike =
      rawToken.length === 1 &&
      (tokenType === 'ALPHA_LOWER' || tokenType === 'ALPHA_UPPER' ||
        tokenType === 'ROMAN_LOWER' || tokenType === 'ROMAN_UPPER');
    if (isSingleAlphaLike && /[A-Za-z0-9.]/.test(next)) return null;
    return strongAfter('dot');
  }
  if ((ch === '，' || ch === ',') && policy.allowCommaDelim) {
    if (ch === ',' && /\d/.test(next)) return null; // 排除千分位數字（1,000）
    return strongAfter('comma');
  }
  if (ch === ')' || ch === '）') return strongAfter('rparen');
  if (ch === '\t') return strongAfter('tab');
  if (ch === '\u3000') return strongAfter('fullspace');
  if (ch === ' ' || ch === '\u00A0') {
    let endIdx = startIdx;
    while (endIdx < rest.length && (rest[endIdx] === ' ' || rest[endIdx] === '\u00A0')) endIdx++;
    const spaceCount = endIdx - startIdx;
    endIdx = skipInlineWs(rest, endIdx);
    if (spaceCount >= 2) return { delimClass: 'space2', strong: true, endIdx };
    if (endIdx < rest.length) {
      return { delimClass: 'space1', strong: policy.strongSingleSpaceTokens.has(tokenType), endIdx };
    }
  }
  return null;
}

function matchTokenAt(
  slice: string,
  policy: NumberingPolicy,
  allowParenOnly: boolean
): MatchedToken | null {
  if (!slice) return null;

  // 1. 括號包夾：(1)、（一）、(a)、(iv)，歌譜模式下額外支援（副）
  const parenMatch = slice.match(PAREN_WRAP_RE);
  if (parenMatch) {
    const inner = parenMatch[2];
    let consumed = parenMatch[0].length;
    if (slice[consumed] === '、' || slice[consumed] === '.' || slice[consumed] === '．') {
      consumed++;
    }
    consumed = skipInlineWs(slice, consumed);
    if (policy.parenOnly && inner === '副') {
      return makeMatch('CHORUS', 1, '副', consumed, { delimClass: 'wrap', hasParen: true });
    }
    const ord = parseSimpleOrdinal(inner);
    if (ord) {
      return makeMatch(ord.tokenType, ord.value, inner, consumed, {
        delimClass: 'wrap',
        hasParen: true,
        isAmbiguousRoman: Boolean(ord.isAmbiguousRoman),
      });
    }
  }

  if (allowParenOnly) return null;

  const first = slice[0];
  const second = slice[1] ?? '';

  // 2. 圓圈數字：①–⑳
  const code = first.charCodeAt(0);
  if (code >= CIRCLED_START && code <= CIRCLED_END) {
    return makeMatch('CIRCLED', code - CIRCLED_START + 1, first, skipInlineWs(slice, 1));
  }

  // 3. 獨立項目符號（不可連續重複，後方可接空白或直接接非句末標點內文）
  if (SOLID_BULLETS.has(first) || STANDALONE_OPEN_BULLETS.has(first)) {
    if (second === first) return null;
    const consumed = skipInlineWs(slice, 1);
    if (consumed < slice.length && SENTENCE_END_PUNCT_RE.test(slice.slice(consumed))) return null;
    return makeMatch(SOLID_BULLETS.has(first) ? 'BULLET_SOLID' : 'BULLET_OPEN', 1, first, consumed, { isBullet: true });
  }

  // 4. 分隔型項目符號（不可連續重複；* 若後文含 * 則視為強調排除）
  if (DELIMITED_BULLETS.has(first)) {
    if (second === first || DELIMITED_BULLETS.has(second)) return null;
    const delim = parseDelimiter(slice, 1, 'BULLET_OPEN', first, policy);
    if (!delim || (first === '*' && slice.slice(delim.endIdx).includes('*'))) return null;
    return makeMatch('BULLET_OPEN', 1, first, delim.endIdx, {
      delimClass: delim.delimClass,
      strong: delim.strong,
      isBullet: true,
    });
  }

  // 5. 章節編號：第[1-99 或標準中文數字][章篇節段回部卷]
  const chMatch = slice.match(CHAPTER_RE);
  if (chMatch) {
    const chRaw = chMatch[1] ?? chMatch[2];
    const val = /^\d+$/.test(chRaw) ? Number.parseInt(chRaw, 10) : parseCjkLower(chRaw);
    if (val !== null && val >= 1 && val <= 99) {
      const delim = parseDelimiter(slice, chMatch[0].length, 'CHAPTER', chMatch[0], policy);
      if (delim) {
        return makeMatch('CHAPTER', val, chMatch[0], delim.endIdx, {
          delimClass: delim.delimClass,
          strong: delim.strong,
        });
      }
    }
  }

  // 6. 多層數字：1.1、1.2.3
  const multiMatch = slice.match(MULTI_DECIMAL_RE);
  if (multiMatch) {
    const raw = multiMatch[0];
    const parts = raw.split('.').map((p) => Number.parseInt(p, 10));
    if (parts.length >= 2 && parts.every((n) => n >= 1 && n <= 99)) {
      const delim = parseDelimiter(slice, raw.length, 'MULTI_DECIMAL', raw, policy);
      if (delim) {
        return makeMatch('MULTI_DECIMAL', parts[parts.length - 1], raw, delim.endIdx, {
          depth: parts.length,
          values: parts,
          delimClass: delim.delimClass,
          strong: delim.strong,
        });
      }
    }
  }

  // 7. 簡單序號（數字、大寫中文、小寫中文、天干、嚴格羅馬數字、單字母英文）
  const trySimple = (re: RegExp): MatchedToken | null => {
    const m = slice.match(re);
    if (!m) return null;
    const raw = m[0];
    const ord = parseSimpleOrdinal(raw);
    if (!ord) return null;
    const delim = parseDelimiter(slice, raw.length, ord.tokenType, raw, policy);
    if (!delim) return null;
    return makeMatch(ord.tokenType, ord.value, raw, delim.endIdx, {
      delimClass: delim.delimClass,
      strong: delim.strong,
      isAmbiguousRoman: Boolean(ord.isAmbiguousRoman),
    });
  };

  return (
    trySimple(DECIMAL_RE) ??
    trySimple(CJK_UPPER_RE) ??
    trySimple(CJK_LOWER_RE) ??
    trySimple(STEM_RE) ??
    trySimple(ROMAN_RE) ??
    trySimple(ALPHA_RE)
  );
}

function isNextValues(prev: readonly number[], curr: readonly number[]): boolean {
  if (prev.length !== curr.length || prev.length === 0) return false;
  for (let i = 0; i < prev.length - 1; i++) {
    if (prev[i] !== curr[i]) return false;
  }
  return curr[curr.length - 1] === prev[prev.length - 1] + 1;
}

function compareTuples(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

function hasTwoNonWsBeforeStop(text: string, fromIdx: number): boolean {
  let count = 0;
  for (let i = fromIdx; i < text.length; i++) {
    const ch = text[i];
    if (INLINE_STOP_PUNCT_RE.test(ch)) break;
    if (!/\s/.test(ch) && ++count >= 2) return true;
  }
  return false;
}

function isInlineNextOf(cand: RawCandidate, inline: MatchedToken): boolean {
  if (inline.isBullet || inline.hasParen !== cand.hasParen || inline.depth !== cand.depth) {
    return false;
  }
  if (inline.tokenType === cand.tokenType) return isNextValues(cand.values, inline.values);
  // 處理如「h. 甲方案 i. 乙方案」時行內 i. 被優先判為 ROMAN_LOWER 的情況
  if (
    inline.isAmbiguousRoman &&
    ((cand.tokenType === 'ALPHA_LOWER' && inline.tokenType === 'ROMAN_LOWER') ||
      (cand.tokenType === 'ALPHA_UPPER' && inline.tokenType === 'ROMAN_UPPER'))
  ) {
    return inline.rawToken.toLowerCase().charCodeAt(0) - 96 === cand.value + 1;
  }
  return false;
}

/**
 * 規則 b：偵測段內是否出現與行首候選同類型、同括號且序號 +1 的行內列舉（如「1. 甲方案 2. 乙方案」）。
 */
function hasInlineContinuation(
  text: string,
  cand: RawCandidate,
  policy: NumberingPolicy
): boolean {
  if (cand.isBullet) return false;
  const start = cand.prefixLen;
  // 排除句尾破折號引出的純聖經出處（如「—五 1～3。」「—帖前二 7～8：」），避免出處章節誤判為行內續號
  let scanEnd = text.length;
  for (let d = start; d < text.length; d++) {
    if (text[d] !== '—' && text[d] !== '─' && text[d] !== '━' && text[d] !== '－') continue;
    const tail = text.slice(d + 1).trim().replace(/[：:。；;]+$/, '');
    if (tail && isPureCitationList(tail)) {
      scanEnd = d;
      break;
    }
  }
  for (let i = start; i < scanEnd; i++) {
    const ch = text[i];
    const closeCh = PAIR_SKIP_CLOSE[ch];
    if (closeCh) {
      const end = text.indexOf(closeCh, i + 1);
      if (end === -1) return false;
      i = end;
      continue;
    }
    const isParen = ch === '(' || ch === '（';
    if (!isParen && i !== start && !NON_ALNUM_RE.test(text[i - 1])) continue;
    const inline = matchTokenAt(text.slice(i, scanEnd), policy, isParen ? true : policy.parenOnly);
    if (inline && isInlineNextOf(cand, inline) && hasTwoNonWsBeforeStop(text, i + inline.consumed)) {
      return true;
    }
  }
  return false;
}

/**
 * 階段一：跨全格式編號辨認（原生清單優先 → 手打 7 道檢核 → 區間 interval 追蹤）。
 * 回傳與輸入等長的陣列，非編號區塊為 `null`。
 */
export function detectNumberings(
  items: readonly NumberingInputItem[],
  category: DocCategory = 'prose'
): (ParsedNumbering | null)[] {
  const policy = NUMBERING_POLICIES[category];
  const results: (ParsedNumbering | null)[] = new Array(items.length).fill(null);

  interface Slot {
    index: number;
    kind: 'native' | 'text';
    native?: ParsedNumbering;
    cand?: RawCandidate;
    valid: boolean;
  }

  const slots: Slot[] = [];
  let prevResolved: {
    delimClass: DelimClass;
    hasParen: boolean;
    alphaLowerValue: number | null;
    isUpper: boolean;
  } | null = null;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    // skip 區塊（含經文附行、頁首頁尾雜訊）不中斷 h. → i. 字母歧義上下文
    if (item.skip || !item.text.trim()) continue;
    const hint = item.hint;

    // 路徑 A：原生清單優先於手打解析
    if (hint?.nativeList) {
      const nl = hint.nativeList;
      const bulletChar = nl.bulletChar ? normalizeBulletChar(nl.bulletChar) : '';
      const tokenType = mapNativeTokenType(nl.numFmt, bulletChar);
      const parsed: ParsedNumbering = {
        source: 'native',
        sig: `native|${nl.numFmt}|${nl.lvlText}|${nl.ilvl}|${nl.bulletFont ?? ''}`,
        tokenType,
        depth: nl.ilvl + 1,
        value: 1,
        values: [1],
        interval: 1,
        prefixLen: 0,
        prefixText: '',
        isBullet: tokenType === 'BULLET_SOLID' || tokenType === 'BULLET_OPEN',
        delimClass: 'none',
        hasParen: false,
        indentSlot: hint.indentSlot ?? 0,
        rawToken: bulletChar || nl.lvlText,
        nativeNumId: nl.numId,
        nativeIlvl: nl.ilvl,
        nativeIsMultiLevel: nl.isMultiLevel,
      };
      slots.push({ index: i, kind: 'native', native: parsed, valid: true });
      prevResolved = null;
      continue;
    }

    // PDF 明確判定為前段續行時不匹配手打編號（防「一切點」「一，就必須」誤切）
    if (hint?.isContinuingLine) continue;

    // 路徑 B：手打編號 7 道檢核
    const { leadingLen, indentSlot: textIndent } = computeIndentSlot(item.text);
    const matched = matchTokenAt(item.text.slice(leadingLen), policy, policy.parenOnly);
    if (!matched) continue;

    const prefixLen = leadingLen + matched.consumed;
    // 步驟 4：扣除前綴後有效內文去空白須 >= 2 字元
    if (item.text.slice(prefixLen).replace(/\s+/g, '').length < 2) continue;

    // PDF 視覺間距 > 0.5×字級 或三層以上多層數字（如 1.1.1）視為強佔位
    const strong =
      matched.strong ||
      (matched.tokenType === 'MULTI_DECIMAL' && matched.depth >= 3) ||
      (matched.delimClass === 'space1' && (hint?.leadingGapRatio ?? 0) > 0.5);

    const cand: RawCandidate = {
      ...matched,
      strong,
      prefixLen,
      prefixText: item.text.slice(leadingLen, prefixLen).trimEnd(),
      indentSlot: hint?.indentSlot ?? textIndent,
    };

    // 步驟 5：規則 b（段內同類接續排除）
    if (hasInlineContinuation(item.text, cand, policy)) continue;

    // 排除句首並列中文數字範圍（如「一、二章」「三、四節」）
    if (
      cand.tokenType === 'CJK_LOWER' &&
      !cand.hasParen &&
      cand.delimClass === 'dun' &&
      /^[一二三四五六七八九十]{1,3}[章節篇回卷天年月人處點個項條次]/.test(item.text.slice(prefixLen))
    ) {
      continue;
    }

    // 步驟 6：羅馬數字 vs 英文字母歧義消解（預設羅馬，前驅為同分隔符前一個字母時改判字母）
    if (
      cand.isAmbiguousRoman &&
      prevResolved &&
      prevResolved.delimClass === cand.delimClass &&
      prevResolved.hasParen === cand.hasParen &&
      prevResolved.alphaLowerValue !== null
    ) {
      const isUpper = cand.rawToken === cand.rawToken.toUpperCase();
      const currAlpha = cand.rawToken.toLowerCase().charCodeAt(0) - 96;
      if (prevResolved.isUpper === isUpper && prevResolved.alphaLowerValue === currAlpha - 1) {
        cand.tokenType = isUpper ? 'ALPHA_UPPER' : 'ALPHA_LOWER';
        cand.value = currAlpha;
        cand.values = [currAlpha];
      }
    }

    const currIsAlphaLike: boolean =
      cand.tokenType === 'ALPHA_LOWER' || cand.tokenType === 'ALPHA_UPPER' || cand.isAmbiguousRoman;
    const normRaw = normalizeFullwidthAlpha(cand.rawToken);
    prevResolved = {
      delimClass: cand.delimClass,
      hasParen: cand.hasParen,
      alphaLowerValue:
        currIsAlphaLike && /^[a-zA-Z]$/.test(normRaw)
          ? normRaw.toLowerCase().charCodeAt(0) - 96
          : null,
      isUpper: normRaw === normRaw.toUpperCase(),
    };

    slots.push({ index: i, kind: 'text', cand, valid: cand.strong });
  }

  // 步驟 7：規則 7（弱佔位接續鏈驗證；三層以上 MULTI_DECIMAL 視為內層子項不截斷外層弱鏈）
  const isHardBoundary = (slot: Slot): boolean =>
    slot.valid &&
    !(slot.kind === 'text' && slot.cand!.tokenType === 'MULTI_DECIMAL' && slot.cand!.depth >= 3);

  for (let segStart = 0; segStart < slots.length; ) {
    if (isHardBoundary(slots[segStart])) {
      segStart++;
      continue;
    }
    let segEnd = segStart;
    while (segEnd < slots.length && !isHardBoundary(slots[segEnd])) segEnd++;
    const byKey = new Map<string, Slot[]>();
    for (let j = segStart; j < segEnd; j++) {
      if (slots[j].valid) continue;
      const c = slots[j].cand!;
      const k = `${c.hasParen ? 1 : 0}|${c.tokenType}|${c.depth}`;
      const list = byKey.get(k);
      if (list) list.push(slots[j]);
      else byKey.set(k, [slots[j]]);
    }
    for (const groupSlots of byKey.values()) {
      for (let j = 0; j < groupSlots.length - 1; j++) {
        const a = groupSlots[j].cand!;
        const b = groupSlots[j + 1].cand!;
        if ((a.isBullet && a.rawToken === b.rawToken) || isNextValues(a.values, b.values)) {
          groupSlots[j].valid = true;
          groupSlots[j + 1].valid = true;
        }
      }
    }
    segStart = segEnd;
  }

  // 寫入結果並追蹤區間編號 interval
  const nativeStates = new Map<string, Map<number, { sig: string; count: number; interval: number }>>();
  const nativeMaxInterval = new Map<string, number>();
  const textStates = new Map<string, { lastVals: number[]; lastInterval: number }>();

  for (const slot of slots) {
    if (!slot.valid) continue;

    if (slot.kind === 'native' && slot.native) {
      const p = slot.native;
      const numId = p.nativeNumId!;
      const ilvl = p.nativeIlvl!;
      let levels = nativeStates.get(numId);
      if (!levels) {
        levels = new Map();
        nativeStates.set(numId, levels);
      }
      for (const k of Array.from(levels.keys())) {
        if (k > ilvl) levels.delete(k);
      }
      const existing = levels.get(ilvl);
      if (existing && existing.sig === p.sig) {
        existing.count += 1;
        p.value = existing.count;
        p.values = [existing.count];
        p.interval = existing.interval;
      } else {
        const nextInterval = (nativeMaxInterval.get(p.sig) ?? 0) + 1;
        nativeMaxInterval.set(p.sig, nextInterval);
        levels.set(ilvl, { sig: p.sig, count: 1, interval: nextInterval });
        p.value = 1;
        p.values = [1];
        p.interval = nextInterval;
      }
      results[slot.index] = p;
      continue;
    }

    const c = slot.cand!;
    const typeKey = c.tokenType === 'MULTI_DECIMAL' ? `MULTI_DECIMAL_${c.depth}` : c.tokenType;
    const sig = `text|${typeKey}|${c.delimClass}|${c.hasParen ? 1 : 0}|${c.indentSlot}`;
    let interval = 1;
    if (!c.isBullet) {
      const prev = textStates.get(sig);
      interval = prev && compareTuples(c.values, prev.lastVals) > 0
        ? prev.lastInterval
        : (prev?.lastInterval ?? 0) + 1;
      textStates.set(sig, { lastVals: c.values, lastInterval: interval });
    }
    results[slot.index] = {
      source: 'text',
      sig,
      tokenType: c.tokenType,
      depth: c.depth,
      value: c.value,
      values: c.values,
      interval,
      prefixLen: c.prefixLen,
      prefixText: c.prefixText,
      isBullet: c.isBullet,
      delimClass: c.delimClass,
      hasParen: c.hasParen,
      indentSlot: c.indentSlot,
      rawToken: c.rawToken,
    };
  }

  return results;
}
