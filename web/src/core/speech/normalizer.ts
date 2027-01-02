export interface NormalizerMatch {
  start: number;
  end: number;
  replacement: string;
  reason: string;
  priority: number;
}

const DIGIT_ZH = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'] as const;

function digitsToZh(digits: string): string {
  let out = '';
  for (const ch of digits) {
    const code = ch.charCodeAt(0) - 48;
    out += code >= 0 && code <= 9 ? DIGIT_ZH[code] : ch;
  }
  return out;
}

const STRICT_ROMAN_RE =
  /^(?=[MDCLXVI])M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$/;

const ROMAN_VAL: Record<string, number> = {
  I: 1,
  V: 5,
  X: 10,
  L: 50,
  C: 100,
  D: 500,
  M: 1000,
};

function parseRomanNumeral(raw: string): number | null {
  if (!STRICT_ROMAN_RE.test(raw)) return null;
  let total = 0;
  for (let i = 0; i < raw.length; i++) {
    const cur = ROMAN_VAL[raw[i]];
    const next = i + 1 < raw.length ? ROMAN_VAL[raw[i + 1]] : 0;
    total += cur < next ? -cur : cur;
  }
  return total > 0 ? total : null;
}

function numberToZhCardinal(n: number): string {
  if (n <= 0 || n >= 1000) return String(n);
  if (n < 10) return DIGIT_ZH[n];
  if (n < 100) {
    const t = Math.floor(n / 10);
    const o = n % 10;
    return `${t === 1 ? '' : DIGIT_ZH[t]}十${o === 0 ? '' : DIGIT_ZH[o]}`;
  }
  const h = Math.floor(n / 100);
  const rem = n % 100;
  if (rem === 0) return `${DIGIT_ZH[h]}百`;
  if (rem < 10) return `${DIGIT_ZH[h]}百零${DIGIT_ZH[rem]}`;
  const t = Math.floor(rem / 10);
  const o = rem % 10;
  return `${DIGIT_ZH[h]}百${DIGIT_ZH[t]}十${o === 0 ? '' : DIGIT_ZH[o]}`;
}

const NT_CURRENCY_RE = /(?<![A-Za-z])NT\$\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?/g;
const TW_PHONE_RE = /(?<!\d)(0\d{1,3})-(\d{3,4})-(\d{3,4})(?!\d)/g;
const VERSION_RE = /(?<![A-Za-z0-9])v(\d+(?:\.\d+)+)(?![A-Za-z0-9])/gi;
const DURATION_HMS_RE = /(?<!\d)(\d{1,2}):(\d{2}):(\d{2})(?!\d)/g;
const RATIO_SCORE_RE = /((?:比例|勝率|比分|比數|戰績|得分|賠率)\s*)(\d+):(\d+)(?!\d)/g;
const RATING_PREFIX_SLASH_RE =
  /((?:評分|滿分|獲得|得到|打了)\s*)(\d+)\/(\d+)(?!\s*\/\s*\d)/g;
const RATING_SUFFIX_SLASH_RE = /(?<!\d\/)(\d+)\/(\d+)(?=\s*(?:顆星|星|分))/g;
const ORDINAL_ROMAN_RE = /第([IVXLCDM]+)(?=[節章篇部回卷期集冊款項])/g;
const YEAR_2000_RE = /(?<!\d)2000年/g;
const TW_UNIT_RE = /(\d+(?:\.\d+)?)(\s*)(cm²|m²|kg|cm|km)(?![A-Za-z²])/gi;
const CODE_DIGITS_RE =
  /((?:代碼|編號|代號|序號|密碼|驗證碼|帳號|分機|統編)(?:為|是|[：:])?\s*)(\d{3,})(?!\d)/g;
const THOUSAND_COMMA_RE = /(?<!\d)(\d{1,3}(?:,\d{3})+)(?!\d)/g;
const LEGAL_THREE_HEAD_RE = /(^|\s)參(?=[\s、.])/g;
const LEGAL_THREE_AFTER_RE = /([壹貳][\s、，,]*)參/g;
const LEGAL_THREE_BEFORE_RE = /參(?=[\s、，,]*[肆伍])/g;
/** 經節註解編號（如「12#1 註解內容…」→「12節註1，註解內容…」；禁前導零、節數 1..176、避開網址與代碼） */
const VERSE_NOTE_LABEL_RE =
  /(?:^|(?<=[\s，。；：「『（(]))([1-9]\d{0,2})\s*[#＃]\s*([1-9]\d?)([ \t\u00A0\u3000]*)(?![A-Za-z0-9#＃])/g;
const NOTE_FOLLOWING_PUNCT_RE = /^[，,、：:。；;！？!?)）」』]/;

const UNIT_ZH: Record<string, string> = {
  'cm²': '平方公分',
  'm²': '平方公尺',
  kg: '公斤',
  cm: '公分',
  km: '公里',
};

/**
 * 掃描 P0b 聽測實證需要修正的文字口語正規化區間（僅修正實測唸錯項目，不更動已自然項目）。
 */
export function scanNormalizerSpans(text: string): NormalizerMatch[] {
  const out: NormalizerMatch[] = [];

  for (const m of text.matchAll(NT_CURRENCY_RE)) {
    if (m.index === undefined) continue;
    const intPart = m[1].replace(/,/g, '');
    const decPart = m[2] ? `.${m[2]}` : '';
    out.push({
      start: m.index,
      end: m.index + m[0].length,
      replacement: `新台幣${intPart}${decPart}元`,
      reason: '貨幣正規化',
      priority: 9,
    });
  }

  for (const m of text.matchAll(TW_PHONE_RE)) {
    if (m.index === undefined) continue;
    const [, g1, g2, g3] = m;
    out.push({
      start: m.index,
      end: m.index + m[0].length,
      replacement: `${digitsToZh(g1)}，${digitsToZh(g2)}，${digitsToZh(g3)}`,
      reason: '電話號碼正規化',
      priority: 9,
    });
  }

  for (const m of text.matchAll(VERSION_RE)) {
    if (m.index === undefined) continue;
    out.push({
      start: m.index,
      end: m.index + m[0].length,
      replacement: `版本${m[1].replace(/\./g, '點')}`,
      reason: '版本號正規化',
      priority: 9,
    });
  }

  for (const m of text.matchAll(DURATION_HMS_RE)) {
    if (m.index === undefined) continue;
    const [, h, min, sec] = m;
    out.push({
      start: m.index,
      end: m.index + m[0].length,
      replacement: `${Number.parseInt(h, 10)}小時${Number.parseInt(min, 10)}分${Number.parseInt(sec, 10)}秒`,
      reason: '耗時正規化',
      priority: 9,
    });
  }

  for (const m of text.matchAll(RATIO_SCORE_RE)) {
    if (m.index === undefined) continue;
    const [, prefix, a, b] = m;
    out.push({
      start: m.index + prefix.length,
      end: m.index + m[0].length,
      replacement: `${a}比${b}`,
      reason: '比分正規化',
      priority: 8,
    });
  }

  for (const m of text.matchAll(RATING_PREFIX_SLASH_RE)) {
    if (m.index === undefined) continue;
    const [, prefix, a, b] = m;
    out.push({
      start: m.index + prefix.length,
      end: m.index + m[0].length,
      replacement: `${a}斜線${b}`,
      reason: '評分斜線正規化',
      priority: 8,
    });
  }

  for (const m of text.matchAll(RATING_SUFFIX_SLASH_RE)) {
    if (m.index === undefined) continue;
    const [, a, b] = m;
    out.push({
      start: m.index,
      end: m.index + m[0].length,
      replacement: `${a}斜線${b}`,
      reason: '評分斜線正規化',
      priority: 8,
    });
  }

  for (const m of text.matchAll(ORDINAL_ROMAN_RE)) {
    if (m.index === undefined) continue;
    const roman = m[1];
    const num = parseRomanNumeral(roman);
    if (num === null) continue;
    out.push({
      start: m.index + 1,
      end: m.index + 1 + roman.length,
      replacement: numberToZhCardinal(num),
      reason: '羅馬序數正規化',
      priority: 8,
    });
  }

  for (const m of text.matchAll(YEAR_2000_RE)) {
    if (m.index === undefined) continue;
    out.push({
      start: m.index,
      end: m.index + m[0].length,
      replacement: '兩千年',
      reason: '年份正規化',
      priority: 8,
    });
  }

  for (const m of text.matchAll(TW_UNIT_RE)) {
    if (m.index === undefined) continue;
    const [, num, space, unit] = m;
    const zhUnit = UNIT_ZH[unit.toLowerCase()];
    if (!zhUnit) continue;
    out.push({
      start: m.index + num.length,
      end: m.index + num.length + space.length + unit.length,
      replacement: zhUnit,
      reason: '台灣單位正規化',
      priority: 8,
    });
  }

  for (const m of text.matchAll(CODE_DIGITS_RE)) {
    if (m.index === undefined) continue;
    const [, prefix, digits] = m;
    out.push({
      start: m.index + prefix.length,
      end: m.index + m[0].length,
      replacement: digitsToZh(digits),
      reason: '代碼逐位正規化',
      priority: 8,
    });
  }

  for (const m of text.matchAll(THOUSAND_COMMA_RE)) {
    if (m.index === undefined) continue;
    out.push({
      start: m.index,
      end: m.index + m[0].length,
      replacement: m[1].replace(/,/g, ''),
      reason: '千分位正規化',
      priority: 8,
    });
  }

  for (const m of text.matchAll(LEGAL_THREE_HEAD_RE)) {
    if (m.index === undefined) continue;
    const start = m.index + m[1].length;
    out.push({
      start,
      end: start + 1,
      replacement: '三',
      reason: '大寫序號讀音修正',
      priority: 8,
    });
  }

  for (const m of text.matchAll(LEGAL_THREE_AFTER_RE)) {
    if (m.index === undefined) continue;
    const start = m.index + m[1].length;
    out.push({
      start,
      end: start + 1,
      replacement: '三',
      reason: '大寫序號讀音修正',
      priority: 8,
    });
  }

  for (const m of text.matchAll(LEGAL_THREE_BEFORE_RE)) {
    if (m.index === undefined) continue;
    out.push({
      start: m.index,
      end: m.index + 1,
      replacement: '三',
      reason: '大寫序號讀音修正',
      priority: 8,
    });
  }

  for (const m of text.matchAll(VERSE_NOTE_LABEL_RE)) {
    if (m.index === undefined) continue;
    const [, verseRaw, noteRaw, trailingWs] = m;
    const verse = Number.parseInt(verseRaw, 10);
    if (verse < 1 || verse > 176) continue;
    const isLeading = text.slice(0, m.index).trim().length === 0;
    const afterIdx = m.index + m[0].length;
    const afterChar = text[afterIdx];
    const hasContentAfter = Boolean(afterChar && !NOTE_FOLLOWING_PUNCT_RE.test(afterChar));
    const end = isLeading && hasContentAfter ? afterIdx : afterIdx - trailingWs.length;
    const replacement =
      isLeading && hasContentAfter ? `${verse}節註${noteRaw}，` : `${verse}節註${noteRaw}`;
    out.push({
      start: m.index,
      end,
      replacement,
      reason: '經節註解編號正規化',
      priority: 9,
    });
  }

  return out;
}
