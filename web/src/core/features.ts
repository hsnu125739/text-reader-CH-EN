import type { DocCategory, FeatureId } from '@reader/shared';
import type { StructuredBlock } from '../domain/types';
import {
  BIBLE_BOOK_MAX_CHAPTERS,
  BIBLE_FULL_NAME_TO_ABBR,
  COLON_ONLY_ABBRS,
  isValidBibleChapter,
  parseChineseNumber,
} from '../domain/bible';

// 相容 re-export：聖經知識已抽至 domain/bible（S3），舊入口保留 superset
export {
  BIBLE_BOOK_MAX_CHAPTERS,
  BIBLE_FULL_NAME_TO_ABBR,
  SIMPLIFIED_BOOK_ABBR_TO_TRAD,
  isValidBibleChapter,
  parseChineseNumber,
} from '../domain/bible';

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

function hasBibleRefsFeature(blocks: readonly StructuredBlock[], category?: DocCategory): boolean {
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
  blocks: readonly StructuredBlock[],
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
