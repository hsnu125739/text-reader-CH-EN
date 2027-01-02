/**
 * 聖經領域知識單一住所（S3，架構書 v2 §7.2／P21）：
 * 書卷表（簡稱/全名/章數上限/簡繁對照）、引用解析與朗讀展開。
 * 原散落 cleaner.ts（引用 regex/展開）與 features.ts（書卷表/章數驗證），
 * 兩者互相 import；抽至 domain 後 features 僅 re-export 相容舊入口
 * （cleaner re-export 已於 M3 刪除），消費者一律直 import 本檔。演算法與常數逐字搬移，行為零變更（corpus 守護）。
 */

/** 聖經 66 卷繁體中文簡稱（含異體字「啓」與冒號用約一／約二／約三）各書章數上限表 */
export const BIBLE_BOOK_MAX_CHAPTERS: Record<string, number> = {
  // 舊約 39 卷
  創: 50,
  出: 40,
  利: 27,
  民: 36,
  申: 34,
  書: 24,
  士: 21,
  得: 4,
  撒上: 31,
  撒下: 24,
  王上: 22,
  王下: 25,
  代上: 29,
  代下: 36,
  拉: 10,
  尼: 13,
  斯: 10,
  伯: 42,
  詩: 150,
  箴: 31,
  傳: 12,
  歌: 8,
  賽: 66,
  耶: 52,
  哀: 5,
  結: 48,
  但: 12,
  何: 14,
  珥: 3,
  摩: 9,
  俄: 1,
  拿: 4,
  彌: 7,
  鴻: 3,
  哈: 3,
  番: 3,
  該: 2,
  亞: 14,
  瑪: 4,
  // 新約 27 卷
  太: 28,
  可: 16,
  路: 24,
  約: 21,
  徒: 28,
  羅: 16,
  林前: 16,
  林後: 13,
  加: 6,
  弗: 6,
  腓: 4,
  西: 4,
  帖前: 5,
  帖後: 3,
  提前: 6,
  提後: 4,
  多: 3,
  門: 1,
  來: 13,
  雅: 5,
  彼前: 5,
  彼後: 3,
  約壹: 5,
  約貳: 1,
  約參: 1,
  猶: 1,
  啟: 22,
  啓: 22,
  // 僅用於冒號格式的和合本約翰一二三書簡稱
  約一: 5,
  約二: 1,
  約三: 1,
};

/** 簡體中文聖經書卷簡稱對應繁體標準簡稱（單一真相來源，供章數驗證與朗讀展開共用） */
export const SIMPLIFIED_BOOK_ABBR_TO_TRAD: Record<string, string> = {
  创: '創',
  书: '書',
  诗: '詩',
  传: '傳',
  赛: '賽',
  结: '結',
  弥: '彌',
  鸿: '鴻',
  该: '該',
  亚: '亞',
  玛: '瑪',
  约: '約',
  罗: '羅',
  林后: '林後',
  帖后: '帖後',
  提后: '提後',
  门: '門',
  来: '來',
  彼后: '彼後',
  约壹: '約壹',
  约贰: '約貳',
  约叁: '約參',
  约参: '約參',
  犹: '猶',
  启: '啟',
  约一: '約一',
  约二: '約二',
  约三: '約三',
};

/** 僅冒號格式書卷簡稱（features 偵測用） */
export const COLON_ONLY_ABBRS = new Set(['約一', '約二', '約三', '约一', '约二', '约三']);

for (const [simp, trad] of Object.entries(SIMPLIFIED_BOOK_ABBR_TO_TRAD)) {
  BIBLE_BOOK_MAX_CHAPTERS[simp] = BIBLE_BOOK_MAX_CHAPTERS[trad];
}

/** 聖經 66 卷繁體中文全名對應簡稱（供全名冒號格式如「羅馬書8:28」「詩篇23:1」驗證章數上限） */
export const BIBLE_FULL_NAME_TO_ABBR: Record<string, string> = {
  創世記: '創',
  出埃及記: '出',
  利未記: '利',
  民數記: '民',
  申命記: '申',
  約書亞記: '書',
  士師記: '士',
  路得記: '得',
  撒母耳記上: '撒上',
  撒母耳記下: '撒下',
  列王紀上: '王上',
  列王紀下: '王下',
  歷代志上: '代上',
  歷代志下: '代下',
  以斯拉記: '拉',
  尼希米記: '尼',
  以斯帖記: '斯',
  約伯記: '伯',
  詩篇: '詩',
  箴言: '箴',
  傳道書: '傳',
  雅歌: '歌',
  以賽亞書: '賽',
  耶利米書: '耶',
  耶利米哀歌: '哀',
  以西結書: '結',
  但以理書: '但',
  何西阿書: '何',
  約珥書: '珥',
  阿摩司書: '摩',
  俄巴底亞書: '俄',
  約拿書: '拿',
  彌迦書: '彌',
  那鴻書: '鴻',
  哈巴谷書: '哈',
  西番雅書: '番',
  哈該書: '該',
  撒迦利亞書: '亞',
  瑪拉基書: '瑪',
  馬太福音: '太',
  馬可福音: '可',
  路加福音: '路',
  約翰福音: '約',
  使徒行傳: '徒',
  羅馬書: '羅',
  哥林多前書: '林前',
  哥林多後書: '林後',
  加拉太書: '加',
  以弗所書: '弗',
  腓立比書: '腓',
  歌羅西書: '西',
  帖撒羅尼迦前書: '帖前',
  帖撒羅尼迦後書: '帖後',
  提摩太前書: '提前',
  提摩太後書: '提後',
  提多書: '多',
  腓利門書: '門',
  希伯來書: '來',
  雅各書: '雅',
  彼得前書: '彼前',
  彼得後書: '彼後',
  約翰壹書: '約壹',
  約翰貳書: '約貳',
  約翰參書: '約參',
  約翰一書: '約一',
  約翰二書: '約二',
  約翰三書: '約三',
  猶大書: '猶',
  啟示錄: '啟',
  啓示錄: '啓',
};

const ZH_DIGITS: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

/**
 * 將阿拉伯數字或中文數字（含逐位寫法如「一一九」與計數寫法如「一百一十九」「二十八」）轉為正整數。
 */
export function parseChineseNumber(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    const n = Number.parseInt(s, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  // 純逐位寫法（例如 詩一一九 → 119、詩一零三 → 103）
  if (!s.includes('十') && !s.includes('百')) {
    let val = 0;
    for (const ch of s) {
      const d = ZH_DIGITS[ch];
      if (d === undefined) return null;
      val = val * 10 + d;
    }
    return val > 0 ? val : null;
  }

  let total = 0;
  let rest = s;
  const hIdx = rest.indexOf('百');
  if (hIdx !== -1) {
    const hPart = rest.slice(0, hIdx);
    const hDigit = hPart === '' ? 1 : ZH_DIGITS[hPart];
    if (hDigit === undefined || hDigit === 0) return null;
    total += hDigit * 100;
    rest = rest.slice(hIdx + 1);
  }
  if (rest.startsWith('零') || rest.startsWith('〇')) {
    rest = rest.slice(1);
    if (!rest) return null;
  }
  const tIdx = rest.indexOf('十');
  if (tIdx !== -1) {
    const tPart = rest.slice(0, tIdx);
    const tDigit = tPart === '' ? 1 : ZH_DIGITS[tPart];
    if (tDigit === undefined || tDigit === 0) return null;
    total += tDigit * 10;
    rest = rest.slice(tIdx + 1);
  }
  if (rest.length > 0) {
    if (rest.length !== 1) return null;
    const ones = ZH_DIGITS[rest];
    if (ones === undefined) return null;
    total += ones;
  }
  return total > 0 ? total : null;
}

/**
 * 檢查書卷簡稱或全名與章數是否在聖經合法章數範圍內（攔截如 羅99:1、太35:1、羅馬書99:1）。
 */
export function isValidBibleChapter(book: string, chapter: number): boolean {
  const key = BIBLE_BOOK_MAX_CHAPTERS[book] !== undefined ? book : BIBLE_FULL_NAME_TO_ABBR[book];
  const max = key !== undefined ? BIBLE_BOOK_MAX_CHAPTERS[key] : undefined;
  if (max === undefined) return false;
  return Number.isInteger(chapter) && chapter >= 1 && chapter <= max;
}

/** 版權聲明行（© 2026 ... / Copyright ...） */
const COPYRIGHT_LINE_RE = /^(?:©\s*\d{4}|Copyright\b)/i;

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
  `^(?:(?:讀經|读经)\\s*[:：]|(?:${BIBLE_BOOK_ABBR_PATTERN})\\s*\\d+:\\d+(?:\\s*[上下中])?)`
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
/** /g regex 以 factory 回傳新實例（P33：避免 lastIndex 共享陷阱） */
export function inlineDashCitationRe(): RegExp {
  return /[—─━－]{1,2}\s*([^—─━－。：？！?!]+?)([。：？！?!])/g;
}
export function parenCitationRe(): RegExp {
  return /[（(]([^（）()]+?)[）)]([，,。；;：:？?！!]?)/g;
}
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
    parenCitationRe(),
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
    inlineDashCitationRe(),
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
