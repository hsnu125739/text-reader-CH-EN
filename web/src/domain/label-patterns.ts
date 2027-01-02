/**
 * 標號樣式單一住所（標號歸位，2027-01-02 裁決）：
 * 獨立成欄／格／行／塊的標號與內容分離時（黏前塊尾端或自成一句），
 * 各路徑（PDF 窄左欄、HTML 系表格、TXT/MD 清理前段）共用同一套
 * 樣式認定與右側正文比例閘門，避免各格式各寫一份 regex 漂移。
 * 同行行首順序正確者不經本模組改動（僅角色認定時讀取）。
 *
 * kind 分類：
 * - verse：章:節（可帶書卷簡稱／全名，章數上限重用 domain/bible
 *   書卷表；禁前導零——擋 09:30 式時刻表記法；三段時間 9:30:15
 *   因整串比對自然排除；無書卷時章 ≤150（詩篇上限）、節 ≤176
 *   （詩篇 119 篇節數上限））。
 * - outline：綱目序號，只收帶標點／括號者（壹、／一、／（一）／
 *   1.／A.），不收裸數字（頁碼、年份、數量不誤認）。
 * - note：節#註（如 12#1，含內容視為正文 body）；要求兩側皆數字，
 *   Markdown 標題（# 開頭）與色碼（#fff）自然排除。
 * - question：Q1／問題一／第1題；不收單字母 A:／B:（選項或對話
 *   標記者眾，誤認代價高）。
 *
 * 認定閘門（evaluateLabelRows）：同 kind ≥2 成欄／成列，且右側
 * 內容達標列比例 ≥60%（單列達標＝非空白 ≥8 字，或 ≥4 字且含
 * 句讀標點）。時刻表（右欄短詞）、規格表（右欄短值）由此擋下，
 * 短節經文（含句讀）放行。
 */
import {
  BIBLE_BOOK_MAX_CHAPTERS,
  BIBLE_FULL_NAME_TO_ABBR,
  COLON_BOOK_FULL_NAMES,
} from './bible';

export type LabelKind = 'verse' | 'outline' | 'note' | 'question';

export interface StandaloneLabel {
  kind: LabelKind;
  /** 標號原文（trim 後） */
  text: string;
  /** verse／note：章（note 無章時 undefined） */
  chapter?: number;
  /** verse：節；note：所屬節號 */
  verse?: number;
  /** note：註號 */
  noteIndex?: number;
}

export interface LeadingLabel extends StandaloneLabel {
  /** 標號之後的內容（trim 後，非空） */
  rest: string;
}

const MAX_CHAPTER_WITHOUT_BOOK = 150;
const MAX_VERSE = 176;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const BOOK_PATTERN = [
  ...Object.keys(COLON_BOOK_FULL_NAMES),
  ...Object.keys(BIBLE_FULL_NAME_TO_ABBR),
]
  .sort((a, b) => b.length - a.length)
  .map(escapeRegExp)
  .join('|');

const VERSE_RE = new RegExp(
  `^(?:(${BOOK_PATTERN})\\s*)?(\\d{1,3})\\s*[:：]\\s*(\\d{1,3})` +
    `(?:\\s*[~～\\-－]\\s*(?:(\\d{1,3})\\s*[:：]\\s*)?(\\d{1,3}))?\\s*[上下中]?$`
);
const NOTE_RE = /^(\d{1,3})\s*[#＃]\s*(\d{1,2})$/;
const QUESTION_RE =
  /^(?:[Qq]\s*\d{1,3}|(?:問題|问题|問|问)\s*(?:\d{1,3}|[一二三四五六七八九十]+)|第\s*(?:\d{1,3}|[一二三四五六七八九十百]+)\s*[題题])\s*[.、．:：)）]?$/;
const OUTLINE_RE =
  /^(?:[壹貳參叁肆伍陸柒捌玖拾]+[、．.]?|[一二三四五六七八九十百]+[、．.]|\d{1,3}\s*[.、．)）]|[（(【[]\s*(?:\d{1,3}|[一二三四五六七八九十百]+|[壹貳參叁肆伍陸柒捌玖拾]+)\s*[）)】\]]|[A-Za-z]\s*[.、．)）]|(?:I{1,3}|IV|V|VI{1,3}|IX|X{1,3})[.、．])$/;

function hasLeadingZero(num: string): boolean {
  return num.length > 1 && num.startsWith('0');
}

function matchVerse(text: string): StandaloneLabel | null {
  const m = text.match(VERSE_RE);
  if (!m) return null;
  const [, book, chRaw, verseRaw, ch2Raw, verse2Raw] = m;
  const nums = [chRaw, verseRaw, ch2Raw, verse2Raw].filter(
    (n): n is string => n !== undefined
  );
  if (nums.some(hasLeadingZero)) return null;
  const chapter = Number.parseInt(chRaw, 10);
  const verse = Number.parseInt(verseRaw, 10);
  const bookKey =
    book === undefined
      ? undefined
      : BIBLE_BOOK_MAX_CHAPTERS[book] !== undefined
        ? book
        : BIBLE_FULL_NAME_TO_ABBR[book];
  const maxChapter =
    bookKey !== undefined
      ? BIBLE_BOOK_MAX_CHAPTERS[bookKey]
      : MAX_CHAPTER_WITHOUT_BOOK;
  if (chapter < 1 || chapter > maxChapter) return null;
  if (verse < 1 || verse > MAX_VERSE) return null;
  if (ch2Raw !== undefined) {
    const ch2 = Number.parseInt(ch2Raw, 10);
    if (ch2 < 1 || ch2 > maxChapter) return null;
  }
  if (verse2Raw !== undefined) {
    const verse2 = Number.parseInt(verse2Raw, 10);
    if (verse2 < 1 || verse2 > MAX_VERSE) return null;
  }
  return { kind: 'verse', text, chapter, verse };
}

function matchNote(text: string): StandaloneLabel | null {
  const m = text.match(NOTE_RE);
  if (!m) return null;
  const [, verseRaw, noteRaw] = m;
  if (hasLeadingZero(verseRaw) || hasLeadingZero(noteRaw)) return null;
  const verse = Number.parseInt(verseRaw, 10);
  const noteIndex = Number.parseInt(noteRaw, 10);
  if (verse < 1 || verse > MAX_VERSE || noteIndex < 1) return null;
  return { kind: 'note', text, verse, noteIndex };
}

/**
 * 整串是否為獨立標號（欄／格／行／塊的全部內容）。
 * 順序：note → verse → question → outline（Q1 先於字母綱目）。
 */
export function matchStandaloneLabel(raw: string): StandaloneLabel | null {
  const text = raw.trim();
  if (!text || text.length > 16) return null;
  const note = matchNote(text);
  if (note) return note;
  const verse = matchVerse(text);
  if (verse) return verse;
  if (QUESTION_RE.test(text)) return { kind: 'question', text };
  if (OUTLINE_RE.test(text)) return { kind: 'outline', text };
  return null;
}

const LEADING_PATTERNS: { kind: LabelKind; re: RegExp }[] = [
  { kind: 'note', re: /^\d{1,3}\s*[#＃]\s*\d{1,2}(?![\d#＃])/ },
  {
    kind: 'verse',
    re: new RegExp(
      `^(?:(?:${BOOK_PATTERN})\\s*)?\\d{1,3}\\s*[:：]\\s*\\d{1,3}` +
        `(?:\\s*[~～\\-－]\\s*(?:\\d{1,3}\\s*[:：]\\s*)?\\d{1,3})?\\s*[上下中]?(?![\\d:：])`
    ),
  },
  {
    kind: 'question',
    re: /^(?:[Qq]\s*\d{1,3}|(?:問題|问题|問|问)\s*(?:\d{1,3}|[一二三四五六七八九十]+)|第\s*(?:\d{1,3}|[一二三四五六七八九十百]+)\s*[題题])\s*[.、．:：)）]?/,
  },
  {
    kind: 'outline',
    re: /^(?:[壹貳參叁肆伍陸柒捌玖拾]+[、．.]|[一二三四五六七八九十百]+[、．.]|\d{1,3}\s*[.、．)）]|[（(【[]\s*(?:\d{1,3}|[一二三四五六七八九十百]+|[壹貳參叁肆伍陸柒捌玖拾]+)\s*[）)】\]]|[A-Za-z]\s*[.、．)）])/,
  },
];

/**
 * 文字開頭的標號＋內容（如「2:7 我們在你們中間…」）。
 * 僅供已通過認定閘門的上下文（成欄／成列、同塊多段）使用；
 * 單獨出現的行首標號不因此被改動。rest 必須非空。
 */
export function matchLeadingLabel(raw: string): LeadingLabel | null {
  const text = raw.trimStart();
  for (const { re } of LEADING_PATTERNS) {
    const m = text.match(re);
    if (!m) continue;
    const labelText = m[0].trim();
    const label = matchStandaloneLabel(labelText);
    if (!label) continue;
    const rest = text.slice(m[0].length).trim();
    if (!rest) continue;
    return { ...label, rest };
  }
  return null;
}

/**
 * 單列右側內容達標：非空白 ≥8 字，或 ≥4 字且含句讀標點（短節放行）。
 * 另要求自然語言字元（字母／CJK）至少 3 個且佔比 ≥25%——純數字
 * 尺寸碼（16:9 配 1920x1080、1024x768）長度與冒號皆達標，
 * 沒有這道檢查會被誤判 verse（Antigravity 審查 2027-01-02）。
 */
export function isSubstantiveLabelContent(text: string): boolean {
  const compact = text.replace(/\s+/g, '');
  const letters = compact.match(/\p{L}/gu)?.length ?? 0;
  if (letters < 3 || letters / Math.max(compact.length, 1) < 0.25) return false;
  if (compact.length >= 8) return true;
  return compact.length >= 4 && /[，。；：！？、,.!?;:]/.test(text);
}

export interface LabelRow {
  label: StandaloneLabel;
  content: string;
}

/**
 * 認定閘門：回傳通過的 kind 集合——同 kind ≥2 列，且該 kind
 * 達標列（右側內容 isSubstantiveLabelContent）比例 ≥60%。
 */
export function evaluateLabelRows(rows: readonly LabelRow[]): Set<LabelKind> {
  const stats = new Map<LabelKind, { count: number; substantive: number }>();
  for (const row of rows) {
    const s = stats.get(row.label.kind) ?? { count: 0, substantive: 0 };
    s.count++;
    if (isSubstantiveLabelContent(row.content)) s.substantive++;
    stats.set(row.label.kind, s);
  }
  const passed = new Set<LabelKind>();
  for (const [kind, s] of stats) {
    if (s.count >= 2 && s.substantive / s.count >= 0.6) passed.add(kind);
  }
  return passed;
}

/** 標號歸位後的區塊角色：verse 標 verse，其餘（outline/question/note）標 body */
export function labelBlockRole(kind: LabelKind): 'verse' | 'body' {
  return kind === 'verse' ? 'verse' : 'body';
}
