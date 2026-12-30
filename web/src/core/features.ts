import type { DocCategory, FeatureId, TextBlock } from '@reader/shared';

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

const COLON_ONLY_ABBRS = new Set(['約一', '約二', '約三', '约一', '约二', '约三']);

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

const ALL_ABBR_PATTERN = Object.keys(BIBLE_BOOK_MAX_CHAPTERS)
  .sort((a, b) => b.length - a.length)
  .join('|');
const FULL_BOOK_NAME_PATTERN = Object.keys(BIBLE_FULL_NAME_TO_ABBR)
  .sort((a, b) => b.length - a.length)
  .join('|');
const ZH_CHAPTER_ABBR_PATTERN = Object.keys(BIBLE_BOOK_MAX_CHAPTERS)
  .filter((k) => !COLON_ONLY_ABBRS.has(k))
  .sort((a, b) => b.length - a.length)
  .join('|');

const REF_LEFT_BOUNDARY = '[\\s（(「『—─━－，,、；;：:參参見见]';
const DETECT_FULL_COLON_REF_RE = new RegExp(
  `(${FULL_BOOK_NAME_PATTERN})\\s*(\\d+)\\s*[:：]\\s*(\\d+)(?:\\s*[～~\\-－]\\s*(?:(\\d+)\\s*[:：]\\s*)?\\d+)?`,
  'g'
);
const DETECT_COLON_REF_RE = new RegExp(
  `(?:^|${REF_LEFT_BOUNDARY})(${ALL_ABBR_PATTERN})\\s*(\\d+)\\s*[:：]\\s*(\\d+)(?:\\s*[～~\\-－]\\s*(?:(\\d+)\\s*[:：]\\s*)?\\d+)?`,
  'g'
);
const DETECT_CH_REF_RE = new RegExp(
  `(?:^|${REF_LEFT_BOUNDARY})(${ZH_CHAPTER_ABBR_PATTERN})\\s*([一二三四五六七八九十百零〇]+)\\s*(\\d+)`,
  'g'
);
const FOOTNOTE_MARK_RE = /\[\s*(?:[註注]\s*)?\d+\s*\]/;
const DIALOGUE_QUOTE_RE = /[「『“][^」』”]{2,}[」』”]/g;
const LATEX_MATH_RE = /\$\$[\s\S]+?\$\$|\\(?:frac|sum|int|sqrt|alpha|beta|gamma|theta|lambda|sigma)\b|\\[()[\]]/;
const UNICODE_MATH_RE = /[∑∏∫√∞≈≠≤≥±×÷∂∇∀∃∈∉⊂⊃∪∩]/g;

function hasBibleRefsFeature(blocks: readonly TextBlock[], category?: DocCategory): boolean {
  if (category === 'bible_outline') return true;

  const singleCharRefs = new Set<string>();

  for (const block of blocks) {
    if (block.role === 'noise' || block.role === 'code') continue;
    const text = block.text;

    for (const m of text.matchAll(DETECT_FULL_COLON_REF_RE)) {
      const [, fullBook, ch1Str, , ch2Str] = m;
      const ch1 = Number.parseInt(ch1Str, 10);
      if (!isValidBibleChapter(fullBook, ch1)) continue;
      if (ch2Str !== undefined && !isValidBibleChapter(fullBook, Number.parseInt(ch2Str, 10))) {
        continue;
      }
      return true;
    }

    for (const m of text.matchAll(DETECT_COLON_REF_RE)) {
      const [, abbr, ch1Str, , ch2Str] = m;
      const ch1 = Number.parseInt(ch1Str, 10);
      if (!isValidBibleChapter(abbr, ch1)) continue;
      if (ch2Str !== undefined && !isValidBibleChapter(abbr, Number.parseInt(ch2Str, 10))) {
        continue;
      }
      return true;
    }

    for (const m of text.matchAll(DETECT_CH_REF_RE)) {
      const [, abbr, chStr, v1Str] = m;
      const chNum = parseChineseNumber(chStr);
      if (chNum === null || !isValidBibleChapter(abbr, chNum)) continue;
      // 多字簡稱＋合法中文章節屬於無歧義證據（如 彼前三18、林後一 9、帖前二 1）
      if (abbr.length >= 2) return true;
      singleCharRefs.add(`${abbr}|${chNum}|${v1Str}`);
      if (singleCharRefs.size >= 2) return true;
    }
  }

  return false;
}

/**
 * 確定性偵測文件內容特徵（可並存），供特徵規則、朗讀選項與標註器使用。
 */
export function detectDocumentFeatures(
  blocks: readonly TextBlock[],
  category?: DocCategory
): FeatureId[] {
  const features: FeatureId[] = [];
  const active = blocks.filter((b) => b.role !== 'noise');

  if (hasBibleRefsFeature(active, category)) {
    features.push('bible_refs');
  }

  const hasFootnotes = active.some(
    (b) => b.role === 'footnote' || (b.role !== 'code' && FOOTNOTE_MARK_RE.test(b.text))
  );
  if (hasFootnotes) features.push('footnotes');

  if (active.some((b) => b.role === 'code')) features.push('code');
  if (active.some((b) => b.role === 'table')) features.push('tables');

  let totalNonSpace = 0;
  let digitCount = 0;
  let latinCount = 0;
  let dialoguePairs = 0;
  let dialogueBlocks = 0;
  let shortUnpunctuatedBlocks = 0;
  let mathSymbolCount = 0;
  let hasLatexMath = false;

  for (const block of active) {
    const compact = block.text.replace(/\s+/g, '');
    totalNonSpace += compact.length;
    digitCount += compact.match(/\d/g)?.length ?? 0;
    latinCount += compact.match(/[A-Za-z]/g)?.length ?? 0;

    const pairs = block.text.match(DIALOGUE_QUOTE_RE)?.length ?? 0;
    if (pairs > 0) {
      dialoguePairs += pairs;
      dialogueBlocks++;
    }

    const trimmed = block.text.trim();
    if (trimmed.length > 0 && trimmed.length <= 28 && !/[。！？.!?]$/.test(trimmed)) {
      shortUnpunctuatedBlocks++;
    }

    if (!hasLatexMath && LATEX_MATH_RE.test(block.text)) {
      hasLatexMath = true;
    }
    mathSymbolCount += block.text.match(UNICODE_MATH_RE)?.length ?? 0;
  }

  if (digitCount >= 10 && totalNonSpace > 0 && digitCount / totalNonSpace >= 0.06) {
    features.push('numeric_dense');
  }
  if (latinCount >= 20 && totalNonSpace > 0 && latinCount / totalNonSpace >= 0.2) {
    features.push('latin_dense');
  }
  if (dialoguePairs >= 4 && active.length > 0 && dialogueBlocks / active.length >= 0.15) {
    features.push('dialogue');
  }
  if (
    category === 'sheet_music' ||
    (active.length >= 6 && shortUnpunctuatedBlocks / active.length >= 0.7)
  ) {
    features.push('lyrics_like');
  }
  if (hasLatexMath || mathSymbolCount >= 3) {
    features.push('math');
  }

  return features;
}
