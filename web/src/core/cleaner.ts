import type { BlockRole } from '@reader/shared';
import {
  BIBLE_FULL_NAME_TO_ABBR,
  isValidBibleChapter,
  parseChineseNumber,
  SIMPLIFIED_BOOK_ABBR_TO_TRAD,
} from './features';

/** 純裝飾分隔線（= - * _ ~ ─ ━ • · 等符號組成） */
const DECORATIVE_LINE_RE = /^[\s=\-*_~─━•·—–＝－＊＿～・]{3,}$/;

/** 目錄導引線接頁碼（如 14.6 Databases . . . . . . 141、第一章 …… 12、第一節 …… 一四） */
const TOC_LEADER_RE =
  /(?:(?:\.[ \t]*){4,}|[…·•・]{2,})[ \t]*(?:\d{1,5}|[一二三四五六七八九十百零○〇]{1,5})(?:[ \t]*頁)?$/;

/** 無點線目錄條目：文字（無結尾標點）+ 保留的寬空白 \t + 中／阿頁碼 */
const TOC_TAB_ENTRY_RE =
  /^[^\t]*[^\s\t。！？!?；;，,、：:]\t(?:\d{1,5}|[一二三四五六七八九十百零○〇]{1,5})(?:[ \t]*頁)?$/;

/** 單一標準和弦記號（G、Em、G7、D/F#、Cmaj7 等） */
const CHORD_TOKEN_RE =
  /^[A-G](?:#|b|♯|♭)?(?:m|maj|min|dim|aug|sus|add)?\d*(?:\/[A-G](?:#|b|♯|♭)?)?$/;

/** 調號／拍號行（例如 G 大調 3/4、1=G 4/4、Key: C） */
const KEY_SIG_RE =
  /^(?:[A-G][#b♯♭]?\s*[大小]調(?:\s+\d+\/\d+)?|1\s*=\s*[A-G][#b♯♭]?(?:\s+\d+\/\d+)?|(?:Key|調號)\s*[:：]\s*[A-G][#b♯♭]?\s*(?:maj|min|m)?(?:\s+\d+\/\d+)?)$/i;

/** 簡譜／節奏記號行（僅含 0-7、小節線與延音/附點等符號） */
const JIANPU_CHARS_RE = /^[\s0-7|｜\-–—._/()（）•·~]+$/;

/** CJK 字元或常見全形中文標點 */
const CJK_OR_PUNCT_CLASS =
  '[\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uF900-\\uFAFF，。！？；：、（）「」『』《》【】—…]';
const CJK_GAP_RE = new RegExp(`(${CJK_OR_PUNCT_CLASS})[ \\t\\u3000]+(${CJK_OR_PUNCT_CLASS})`, 'g');

/** 裸網址（超過 30 字元時於朗讀文字中移除） */
export const BARE_URL_RE = /https?:\/\/[^\s<>()[\]{}"'「」『』，。！？；：、]+/gi;

/** 句中註腳標記：[1]、[12]、[註1]、[注 2] */
export const FOOTNOTE_RE = /\[\s*(?:[註注]\s*)?\d+\s*\]/g;

/** 常見中文與英文章節標題樣式 */
export const CHAPTER_HEADING_RE =
  /^(?:第.{1,5}[部篇卷章節节回]|Chapter\s+\d+|Part\s+\d+|[一二三四五六七八九十百]+[、.]|\d+(?:\.\d+)*\s+\S)/i;

/**
 * 判斷是否為純裝飾分隔線（例如 `---`、`===`、`────`）。
 */
export function isDecorativeSeparator(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return DECORATIVE_LINE_RE.test(trimmed);
}

/** 獨立目錄標題行（支援繁簡中文與英文） */
const TOC_HEADING_RE = /^(?:目\s*[錄录]|table\s+of\s+contents|contents)$/i;

/** 網頁列印殘留導覽列詞彙 */
const NAV_TOKEN_SET = new Set([
  '上一篇',
  '下一篇',
  '上一章',
  '下一章',
  '上一節',
  '上一节',
  '下一節',
  '下一节',
  '上一頁',
  '上一页',
  '下一頁',
  '下一页',
  '回目錄',
  '回目录',
  '返回目錄',
  '返回目录',
  '回首頁',
  '回首页',
  'prev',
  'previous',
  'next',
  'home',
  'contents',
]);
const NAV_SPLIT_RE = /[\s|｜/／·•・>＞<＜\-–—]+/;

/**
 * 判斷是否為目錄點狀／刪節號導引線接頁碼行。
 */
export function isTocLeaderLine(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (TOC_LEADER_RE.test(trimmed)) return true;
  if (!TOC_TAB_ENTRY_RE.test(trimmed)) return false;
  // 前綴須含文字／CJK 字元，避免將圖表座標軸刻度（如 "20\t20"、"10\t10"）誤判為目錄
  const prefix = trimmed.slice(0, trimmed.indexOf('\t'));
  return /[A-Za-z\u3400-\u9FFF\uF900-\uFAFF]/.test(prefix);
}

/**
 * 判斷是否為獨立的目錄標題行（如「目錄」「目录」「Table of Contents」）。
 */
export function isTocHeadingLine(text: string): boolean {
  return TOC_HEADING_RE.test(text.trim());
}

/**
 * 判斷是否為網頁列印轉 PDF 殘留的純導覽列（如「上一篇 回目錄 下一篇」「回目錄 下一篇」）。
 */
export function isNavLinkLine(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 40) return false;
  const tokens = trimmed
    .split(NAV_SPLIT_RE)
    .map((t) => t.toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) return false;
  if (!tokens.every((t) => NAV_TOKEN_SET.has(t))) return false;
  return tokens.some((t) => t !== 'contents');
}

/**
 * 判斷是否為樂譜雜訊（純和弦行、調號／拍號行、簡譜／節奏記號行）。
 * 避免誤殺英文冠詞 `A`：單一 token 為 `'A'` 時回傳 false。
 */
export function isMusicalNotationNoise(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;

  if (KEY_SIG_RE.test(trimmed)) return true;

  if (JIANPU_CHARS_RE.test(trimmed)) {
    const markerCount = (trimmed.match(/[0-7|｜]/g) ?? []).length;
    if (markerCount >= 2) return true;
  }

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length > 0 && tokens.every((tok) => CHORD_TOKEN_RE.test(tok))) {
    if (tokens.length === 1 && tokens[0] === 'A') return false;
    return true;
  }

  return false;
}

/**
 * 移除中文字／全形中文標點彼此之間的多餘對齊空白（如「神 渴 望」→「神渴望」），
 * 完整保留英文單字間與中英交界空白。
 */
export function collapseCjkSpaces(text: string): string {
  let prev = text;
  while (true) {
    const next = prev.replace(CJK_GAP_RE, '$1$2');
    if (next === prev) return next;
    prev = next;
  }
}

/**
 * 清理即將送往 TTS 的朗讀文字：
 * - 移除長度 > 30 字元的裸網址
 * - 移除上標式註腳編號（如 [1]、[註1]）
 * - 整理多餘空白
 */
export function cleanTextForSpeech(text: string): string {
  const withoutLongUrls = text.replace(BARE_URL_RE, (match) =>
    match.length > 30 ? '' : match
  );
  const withoutFootnotes = withoutLongUrls.replace(FOOTNOTE_RE, '');
  return withoutFootnotes.replace(/[ \t]+/g, ' ').trim();
}

/** 簡易 Markdown 標題前綴（# / ## / ###） */
const MD_HEADING_PREFIX_RE = /^(#{1,3})\s+(.+?)\s*#*\s*$/;

/**
 * 依純文字行內容偵測簡易標題角色與層級（供 txt / paste 與輔助判斷使用）。
 */
export function detectSimpleHeadingRole(text: string): BlockRole {
  return parseSimpleHeading(text).role;
}

/**
 * 解析純文字行的簡易標題角色、層級與淨化文字（若是 `# / ## / ###` 前綴則去除前導 `#` 與空白）。
 */
export function parseSimpleHeading(text: string): {
  role: BlockRole;
  level?: number;
  text: string;
} {
  const trimmed = text.trim();
  if (!trimmed) return { role: 'body', text: '' };

  const mdMatch = trimmed.match(MD_HEADING_PREFIX_RE);
  if (mdMatch) {
    return {
      role: 'heading',
      level: mdMatch[1].length,
      text: mdMatch[2].trim(),
    };
  }

  if (trimmed.length <= 60 && !/[。！？!?]$/.test(trimmed)) {
    if (/^(?:第.{1,5}[部篇卷章回]|Chapter\s+\d+|Part\s+\d+)/i.test(trimmed)) {
      return { role: 'numbered', level: 1, text: trimmed };
    }
    if (/^(?:第.{1,5}節|[一二三四五六七八九十百]+[、.])/.test(trimmed)) {
      return { role: 'numbered', level: 2, text: trimmed };
    }
    if (/^\d+(?:\.\d+)+\s+\S/.test(trimmed)) {
      return { role: 'numbered', level: 3, text: trimmed };
    }
  }
  return { role: 'body', text: trimmed };
}

/** 學術論文常見非正文資訊行（DOI / arXiv / 收稿日期 / 通訊作者） */
const ACADEMIC_META_RE =
  /^(?:doi\s*[:：]\s*\S+|arXiv\s*[:：]\s*\S+|(?:Received|Accepted|Revised|Published)\b.{0,80}\b(?:20\d{2}|19\d{2})\b|Corresponding\s+author\s*[:：])/i;

/** 簡報行首孤立項目符號 */
const BULLET_PREFIX_RE = /^[•▪▫▸►➢➤◆◇●○■□]\s+/;

/** 版權聲明行（© 2026 ... / Copyright ...） */
const COPYRIGHT_LINE_RE = /^(?:©\s*\d{4}|Copyright\b)/i;

/** 短圖表說明行（圖1：…、表 2.1 …、Figure 3: …、Fig. 1 …、Table 2 …） */
const CAPTION_LINE_RE =
  /^(?:圖|表|附圖|附表|Figure|Fig\.?|Table)\s*[一二三四五六七八九十\d]+(?:[.\-]\d+)?(?:\s*[:：.\s]\s*\S|\s*$)/i;

/** 歌譜作者與中繼資訊行（詞：…、曲：…、調：… 等） */
const SHEET_MUSIC_META_RE = /^(?:詞|曲|詞曲|作詞|作曲|編曲|譯詞|原曲|調)\s*[:：]/;

/** 聖經 66 卷繁體中文標準簡稱與全名對照表（含異體字「啓」） */
export const BIBLE_BOOK_FULL_NAMES: Record<string, string> = {
  // 舊約 39 卷
  創: '創世記',
  出: '出埃及記',
  利: '利未記',
  民: '民數記',
  申: '申命記',
  書: '約書亞記',
  士: '士師記',
  得: '路得記',
  撒上: '撒母耳記上',
  撒下: '撒母耳記下',
  王上: '列王紀上',
  王下: '列王紀下',
  代上: '歷代志上',
  代下: '歷代志下',
  拉: '以斯拉記',
  尼: '尼希米記',
  斯: '以斯帖記',
  伯: '約伯記',
  詩: '詩篇',
  箴: '箴言',
  傳: '傳道書',
  歌: '雅歌',
  賽: '以賽亞書',
  耶: '耶利米書',
  哀: '耶利米哀歌',
  結: '以西結書',
  但: '但以理書',
  何: '何西阿書',
  珥: '約珥書',
  摩: '阿摩司書',
  俄: '俄巴底亞書',
  拿: '約拿書',
  彌: '彌迦書',
  鴻: '那鴻書',
  哈: '哈巴谷書',
  番: '西番雅書',
  該: '哈該書',
  亞: '撒迦利亞書',
  瑪: '瑪拉基書',
  // 新約 27 卷
  太: '馬太福音',
  可: '馬可福音',
  路: '路加福音',
  約: '約翰福音',
  徒: '使徒行傳',
  羅: '羅馬書',
  林前: '哥林多前書',
  林後: '哥林多後書',
  加: '加拉太書',
  弗: '以弗所書',
  腓: '腓立比書',
  西: '歌羅西書',
  帖前: '帖撒羅尼迦前書',
  帖後: '帖撒羅尼迦後書',
  提前: '提摩太前書',
  提後: '提摩太後書',
  多: '提多書',
  門: '腓利門書',
  來: '希伯來書',
  雅: '雅各書',
  彼前: '彼得前書',
  彼後: '彼得後書',
  約壹: '約翰壹書',
  約貳: '約翰貳書',
  約參: '約翰參書',
  猶: '猶大書',
  啟: '啟示錄',
  啓: '啟示錄',
};

/** 僅用於「書卷 章:節」冒號格式的和合本約翰一二三書簡稱，避免把「約一1」誤判為約翰一書 */
const COLON_ONLY_BOOK_NAMES: Record<string, string> = {
  約一: '約翰一書',
  約二: '約翰二書',
  約三: '約翰三書',
  约一: '約翰一書',
  约二: '約翰二書',
  约三: '約翰三書',
};

// 由 SIMPLIFIED_BOOK_ABBR_TO_TRAD 掛載簡體書卷簡稱至對應中文全名（避免重複維護兩張表）
for (const [simp, trad] of Object.entries(SIMPLIFIED_BOOK_ABBR_TO_TRAD)) {
  if (BIBLE_BOOK_FULL_NAMES[trad] !== undefined) {
    BIBLE_BOOK_FULL_NAMES[simp] = BIBLE_BOOK_FULL_NAMES[trad];
  }
}

export const COLON_BOOK_FULL_NAMES: Record<string, string> = {
  ...COLON_ONLY_BOOK_NAMES,
  ...BIBLE_BOOK_FULL_NAMES,
};

/** 聖經 66 卷中文簡稱（長詞優先避免誤切，如撒上/林前/約壹優先於撒/林/約） */
export const BIBLE_BOOK_ABBR_PATTERN = Object.keys(BIBLE_BOOK_FULL_NAMES)
  .sort((a, b) => b.length - a.length)
  .join('|');

const COLON_BOOK_ABBR_PATTERN = Object.keys(COLON_BOOK_FULL_NAMES)
  .sort((a, b) => b.length - a.length)
  .join('|');

const FULL_BOOK_NAME_PATTERN = Object.keys(BIBLE_FULL_NAME_TO_ABBR)
  .sort((a, b) => b.length - a.length)
  .join('|');

/** 縮排附經文或讀經行開頭 */
export const BIBLE_VERSE_LINE_RE = new RegExp(
  `^(?:讀經\\s*[:：]|(?:${BIBLE_BOOK_ABBR_PATTERN})\\s*\\d+:\\d+(?:\\s*[上下中])?)`
);

/** 判斷單段是否為純聖經引用出處片段（如「參約七 17～18」「四 34」「12」「18～20」「3～6 節」） */
const CITATION_SEGMENT_RE = new RegExp(
  `^(?:[參参見见]?\\s*(?:${BIBLE_BOOK_ABBR_PATTERN})?\\s*[一二三四五六七八九十百零\\d]+(?:\\s*[:：]\\s*\\d+)?(?:\\s+[一二三四五六七八九十百零\\d]+(?:\\s*[:：]\\s*\\d+)?)?(?:\\s*[～~\\-－]\\s*(?:[一二三四五六七八九十百零\\d]+(?:\\s*[:：]\\s*\\d+)?(?:\\s+[一二三四五六七八九十百零\\d]+)?))?(?:\\s*[章節节上下中])?)$`
);

const HAS_BOOK_AND_NUM_RE = new RegExp(
  `(?:${BIBLE_BOOK_ABBR_PATTERN})\\s*[一二三四五六七八九十百零\\d]`
);
export const HAS_CITATION_CUE_RE = new RegExp(
  `(?:${BIBLE_BOOK_ABBR_PATTERN})|[一二三四五六七八九十百零]+\\s*\\d+|\\d+\\s*[:：]\\s*\\d+|[～~\\-－節节]`
);

export const TRAILING_DASH_CITATION_RE = /[—─━－]{1,2}\s*([^—─━－。：？！?!]+?)([。：？！?!]?)$/;
export const INLINE_DASH_CITATION_RE = /[—─━－]{1,2}\s*([^—─━－。：？！?!]+?)([。：？！?!])/g;
export const PAREN_CITATION_RE = /[（(]([^（）()]+?)[）)]([，,。；;：:？?！!]?)/g;
const SPEAKABLE_CHAR_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFFA-Za-z0-9]/;

const REF_LEFT_BOUNDARY = '[\\s（(「『—─━－，,、；;：:參参見见]';
/** 全名＋冒號章節（如「參看羅馬書8:28」「詩篇23:1」，全名為無歧義專名故不要求左邊界） */
export const FULL_COLON_BIBLE_REF_RE = new RegExp(
  `(${FULL_BOOK_NAME_PATTERN})\\s*(\\d+)\\s*[:：]\\s*(\\d+)(?:\\s*[～~\\-－]\\s*(?:(\\d+)\\s*[:：]\\s*)?(\\d+))?(\\s*[上下中](?![\\u4E00-\\u9FFF]))?`,
  'g'
);
export const COLON_BIBLE_REF_RE = new RegExp(
  `(^|${REF_LEFT_BOUNDARY})(${COLON_BOOK_ABBR_PATTERN})\\s*(\\d+)\\s*[:：]\\s*(\\d+)(?:\\s*[～~\\-－]\\s*(?:(\\d+)\\s*[:：]\\s*)?(\\d+))?(\\s*[上下中](?![\\u4E00-\\u9FFF]))?`,
  'g'
);
const VERSE_RANGE_SUFFIX =
  '(?:\\s*[～~\\-－]\\s*\\d+)?(?:\\s*(?:[節节](?:\\s*[上下中](?![\\u4E00-\\u9FFF]))?|[上下中](?![\\u4E00-\\u9FFF])))?';
const CH_VERSE_SEG_SOURCE = `(?:(?:${BIBLE_BOOK_ABBR_PATTERN})\\s*)?[一二三四五六七八九十百零]+\\s*\\d+${VERSE_RANGE_SUFFIX}|\\d+${VERSE_RANGE_SUFFIX}`;
export const CH_VERSE_RUN_RE = new RegExp(
  `(^|${REF_LEFT_BOUNDARY})((?:${BIBLE_BOOK_ABBR_PATTERN})\\s*[一二三四五六七八九十百零]+\\s*\\d+${VERSE_RANGE_SUFFIX}(?:\\s*[，,、]\\s*(?:[參参見见]\\s*)?(?:${CH_VERSE_SEG_SOURCE}))*)`,
  'g'
);
const CH_VERSE_PART_RE = new RegExp(
  `^((?:[參参見见]\\s*)?)(?:(${BIBLE_BOOK_ABBR_PATTERN})\\s*)?(?:([一二三四五六七八九十百零]+)\\s*)?(\\d+)(?:\\s*[～~\\-－]\\s*(\\d+))?(\\s*[節节])?(\\s*[上下中])?$`
);

export function getBibleUnit(book: string): '篇' | '章' {
  return book === '詩' || book === '诗' || book === '詩篇' ? '篇' : '章';
}

export function isPureCitationList(raw: string): boolean {
  const cleaned = raw.trim().replace(/[，,、；;。：\s]+$/g, '');
  if (!cleaned) return false;
  const parts = cleaned.split(/[，,、；;]/).map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return false;
  // 排除純中文序號（如「（一）」「（二）」），需含阿拉伯數字、書卷+數字或明確章／節單位
  const hasDigit = /\d/.test(cleaned);
  const hasBookAndNum = HAS_BOOK_AND_NUM_RE.test(cleaned);
  const hasChapterOrVerseUnit = /[章節]/.test(cleaned);
  if (!hasDigit && !hasBookAndNum && !hasChapterOrVerseUnit) return false;
  return parts.every((part) => CITATION_SEGMENT_RE.test(part));
}

/**
 * 判斷是否為獨立版權聲明行。
 */
export function isCopyrightLineNoise(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 120) return false;
  return COPYRIGHT_LINE_RE.test(trimmed);
}

/**
 * 檢查去除標點與空白後是否仍有可朗讀文字／英數字。
 */
export function hasSpeakableContent(text: string): boolean {
  return SPEAKABLE_CHAR_RE.test(text);
}

/**
 * 朗讀時省略經文綱目內的「引用經文出處串」（不影響畫面原文）：
 * - 移除句尾／句中破折號引出的純出處串（如「—帖後三 9：」、「——四25。」、「─約六 57，賽七 14～15，…」）
 * - 移除括號內的純出處（如「（林後一 9，）」、「（12，）」、「（18～20。）」）
 * - 保留中文序號括號（如「信徒（二）」）、非出處破折號正文及縮排附經文行首的經節編號
 */
export function stripBibleCitationsForSpeech(text: string): string {
  // 1. 移除括號內純出處，保留未重複的句讀
  let result = text.replace(
    PAREN_CITATION_RE,
    (full, inner: string, afterPunct: string, offset: number, source: string) => {
      if (!isPureCitationList(inner)) return full;
      const prevChar = source.slice(0, offset).trimEnd().slice(-1);
      if (afterPunct) return prevChar === afterPunct ? '' : afterPunct;
      const innerEnd = inner.trim().match(/[，。；：？！]$/)?.[0] ?? '';
      return prevChar === innerEnd ? '' : innerEnd;
    }
  );

  // 2. 移除破折號引出的純出處串（含後面接著紅字短筆記的情況，保留句末標點）
  result = result.replace(
    INLINE_DASH_CITATION_RE,
    (full, candidate: string, trailingPunct: string) =>
      HAS_CITATION_CUE_RE.test(candidate) && isPureCitationList(candidate)
        ? trailingPunct
        : full
  );

  const dashMatch = result.match(TRAILING_DASH_CITATION_RE);
  if (dashMatch && dashMatch.index !== undefined) {
    const candidate = dashMatch[1];
    const trailingPunct = dashMatch[2];
    if (HAS_CITATION_CUE_RE.test(candidate) && isPureCitationList(candidate)) {
      result = result.slice(0, dashMatch.index).trimEnd() + trailingPunct;
    }
  }

  return result.replace(/\s{2,}/g, ' ').trim();
}

export function isValidColonBibleRef(abbr: string, ch1: string, ch2?: string): boolean {
  const n1 = Number.parseInt(ch1, 10);
  if (!isValidBibleChapter(abbr, n1)) return false;
  if (ch2 !== undefined && !isValidBibleChapter(abbr, Number.parseInt(ch2, 10))) {
    return false;
  }
  return true;
}

export function isValidChVerseRun(run: string): boolean {
  let currentAbbr = '';
  let checkedAtLeastOne = false;
  const parts = run.split(/[，,、]/);
  for (const rawPart of parts) {
    const trimmed = rawPart.trim();
    if (!trimmed) continue;
    const m = trimmed.match(CH_VERSE_PART_RE);
    if (!m) return false;
    const [, , abbr, ch] = m;
    if (abbr) currentAbbr = abbr;
    if (ch) {
      if (!currentAbbr) return false;
      const chNum = parseChineseNumber(ch);
      if (chNum === null || !isValidBibleChapter(currentAbbr, chNum)) return false;
      checkedAtLeastOne = true;
    }
  }
  return checkedAtLeastOne;
}

export function formatColonBibleRef(
  book: string,
  ch1: string,
  v1: string,
  ch2?: string,
  v2?: string,
  part?: string
): string {
  const bookName = COLON_BOOK_FULL_NAMES[book] ?? book;
  const unit = getBibleUnit(book);
  const partText = part ? part.trim() : '';
  if (ch2 && v2) {
    return `${bookName}${ch1}${unit}${v1}節到${ch2}${unit}${v2}節${partText}`;
  }
  if (v2) {
    return `${bookName}${ch1}${unit}${v1}到${v2}節${partText}`;
  }
  return `${bookName}${ch1}${unit}${v1}節${partText}`;
}

export function formatChVerseRun(run: string): string {
  let currentUnit: '篇' | '章' = '章';
  return run.replace(
    /([^，,、]+)([，,、]\s*|$)/g,
    (segFull, rawPart: string, sep: string) => {
      const trimmed = rawPart.trim();
      const m = trimmed.match(CH_VERSE_PART_RE);
      if (!m) return segFull;
      const [, refPrefix, abbr, ch, v1, v2, , part] = m;
      if (abbr) currentUnit = getBibleUnit(abbr);
      const bookText = abbr ? BIBLE_BOOK_FULL_NAMES[abbr] : '';
      const chText = ch ? `${ch}${currentUnit}` : '';
      const verseText = v2 ? `${v1}到${v2}節` : `${v1}節`;
      const partText = part ? part.trim() : '';
      return `${refPrefix.trim()}${bookText}${chText}${verseText}${partText}${sep}`;
    }
  );
}

/**
 * 朗讀前將聖經書卷簡稱與章節展開為自然中文口語（不影響畫面原文）：
 * - 冒號格式：「羅5:12」→「羅馬書5章12節」、「詩 19:1～6」→「詩篇19篇1到6節」、「約一 1:9」→「約翰一書1章9節」
 * - 中文章節串：「讀經：羅一1，15，五1～11」→「讀經：羅馬書一章1節，15節，五章1到11節」
 */
export function expandBibleReferencesForSpeech(text: string): string {
  let result = text.replace(
    FULL_COLON_BIBLE_REF_RE,
    (
      full,
      fullBook: string,
      ch1: string,
      v1: string,
      ch2: string | undefined,
      v2: string | undefined,
      part: string | undefined
    ) =>
      isValidColonBibleRef(fullBook, ch1, ch2)
        ? formatColonBibleRef(fullBook, ch1, v1, ch2, v2, part)
        : full
  );

  result = result.replace(
    COLON_BIBLE_REF_RE,
    (
      full,
      prefix: string,
      abbr: string,
      ch1: string,
      v1: string,
      ch2: string | undefined,
      v2: string | undefined,
      part: string | undefined
    ) =>
      isValidColonBibleRef(abbr, ch1, ch2)
        ? `${prefix}${formatColonBibleRef(abbr, ch1, v1, ch2, v2, part)}`
        : full
  );

  result = result.replace(CH_VERSE_RUN_RE, (full, prefix: string, run: string) =>
    isValidChVerseRun(run) ? `${prefix}${formatChVerseRun(run)}` : full
  );

  return result;
}

/**
 * 判斷是否為學術論文常見的出版／引用中繼資訊雜訊。
 */
export function isAcademicMetadataNoise(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 160) return false;
  return ACADEMIC_META_RE.test(trimmed);
}

/**
 * 移除簡報條列開頭的裝飾性項目符號（避免 TTS 唸出符號名稱）。
 */
export function stripBulletPrefix(text: string): string {
  return text.replace(BULLET_PREFIX_RE, '').trim();
}

/**
 * 判斷是否為短圖表說明行（<= 140 字）。
 */
export function isCaptionLine(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 140) return false;
  return CAPTION_LINE_RE.test(trimmed);
}

/**
 * 判斷是否為歌譜作者／曲調等中繼資訊行。
 */
export function isSheetMusicMetaLine(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return SHEET_MUSIC_META_RE.test(trimmed);
}
