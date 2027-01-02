import type {
  BlockRole,
  DocCategory,
  SentenceItem,
  SentenceLang,
} from '@reader/shared';
import type { StructuredBlock } from '../domain/types';
import type {
  MixedLangMode,
} from '../types/settings';
import { isDecorativeSeparator } from './clean/predicates';
import { cleanTextForSpeech } from './speech/speech-text';
import { isBlockIncludedByPolicy, type RolePolicyAction } from './speech';
// Finalize 句切需標註跨度避開切點：speech 內部直引的合法消費者（A2）
import { annotateText, type Span } from './speech/script';

function cutsInsideSpan(pos: number, spans: readonly Span[]): boolean {
  return spans.some((span) => span.start < pos && pos < span.end);
}

const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/g;
const LATIN_RE = /[A-Za-z]/g;

const MAX_ZH_CHARS = 220;
const MAX_EN_CHARS = 450;
const MAX_UTF8_BYTES = 4500;

/** 常見英文縮寫（句點不應觸發斷句） */
const EN_ABBREVIATIONS = new Set([
  'mr',
  'mrs',
  'ms',
  'dr',
  'prof',
  'sr',
  'jr',
  'st',
  'vs',
  'etc',
  'fig',
  'no',
  'vol',
  'inc',
  'ltd',
  'co',
  'e.g',
  'i.e',
  'u.s',
  'u.k',
  'u.n',
  'ph.d',
  'a.m',
  'p.m',
]);

const CLOSING_QUOTES = new Set(['」', '』', '”', '’', '"', "'", '）', ')', '】', '》', '〉', ']']);
const ZH_TERMINATORS = new Set(['。', '！', '？', '；', '…']);
const EN_TERMINATORS = new Set(['.', '!', '?', ';']);

const utf8Encoder = new TextEncoder();

function countMatches(text: string, re: RegExp): number {
  const matches = text.match(re);
  return matches ? matches.length : 0;
}

/**
 * 判斷全文主語言：去除標點與數字後，CJK 佔比 >= 20% 判為 'zh'，否則 'en'。
 */
export function detectPrimaryLang(blocks: StructuredBlock[]): SentenceLang {
  const activeBlocks = blocks.filter((b) => !b.skipped && b.role !== 'noise');
  const source = activeBlocks.length > 0 ? activeBlocks : blocks;

  let cjkCount = 0;
  let latinCount = 0;
  for (const block of source) {
    cjkCount += countMatches(block.text, CJK_RE);
    latinCount += countMatches(block.text, LATIN_RE);
  }

  const total = cjkCount + latinCount;
  if (total === 0) return 'zh';
  return cjkCount / total >= 0.2 ? 'zh' : 'en';
}

/**
 * 依混讀模式判斷單句語系。
 */
export function detectSentenceLang(
  text: string,
  primaryLang: SentenceLang,
  mixedLangMode: MixedLangMode
): SentenceLang {
  if (mixedLangMode === 'document_primary') {
    return primaryLang;
  }

  const cjkCount = countMatches(text, CJK_RE);
  const latinCount = countMatches(text, LATIN_RE);

  if (cjkCount === 0 && latinCount >= 3) {
    return 'en';
  }
  if (cjkCount > 0) {
    return 'zh';
  }
  return primaryLang;
}

/**
 * 預估單句朗讀秒數：中文 4.2 字/秒、英文 2.6 詞/秒。
 */
export function estimateSentenceSeconds(text: string, lang: SentenceLang): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;

  if (lang === 'zh') {
    const chars = trimmed.replace(/\s+/g, '').length;
    return Math.max(0.5, Number((chars / 4.2).toFixed(2)));
  }

  const words = trimmed.split(/\s+/).filter(Boolean).length;
  return Math.max(0.5, Number((words / 2.6).toFixed(2)));
}

function isProtectedPeriod(text: string, dotIndex: number): boolean {
  const prev = dotIndex > 0 ? text[dotIndex - 1] : '';
  const next = dotIndex + 1 < text.length ? text[dotIndex + 1] : '';

  // 小數點或版本號（如 3.14、v1.2）
  if (/\d/.test(prev) && /\d/.test(next)) {
    return true;
  }

  // 段首清單／綱目編號前綴（如 1.、10.、1.1.）不斷句（單字母如 a. 已由下方縮寫規則保護）
  if (/^\s*\d{1,2}(?:\.\d{1,2})*\.$/.test(text.slice(0, dotIndex + 1))) {
    return true;
  }

  // 英文省略號（...）交由迴圈往後吃掉
  if (next === '.') {
    return true;
  }

  // 句點後直接接字母或數字（如 e.g.、U.S.、domain.com）不斷句
  if (/[A-Za-z0-9]/.test(next)) {
    return true;
  }

  // 提取句點前的詞（可包含內部句點，如 e.g、U.S、Ph.D）
  let start = dotIndex - 1;
  while (start >= 0 && /[A-Za-z.]/.test(text[start])) {
    start--;
  }
  const token = text.slice(start + 1, dotIndex).toLowerCase();
  if (!token) return false;

  if (EN_ABBREVIATIONS.has(token)) {
    return true;
  }

  // 單一英文縮寫字母（如 J. K. Rowling）
  if (/^[a-z]$/.test(token)) {
    return true;
  }

  // 多段單字母縮寫（如 u.s.a）
  if (/^(?:[a-z]\.)+[a-z]$/.test(token)) {
    return true;
  }

  return false;
}

function splitLongSegment(segment: string): string[] {
  const hasCjk = countMatches(segment, CJK_RE) > 0;
  const maxChars = hasCjk ? MAX_ZH_CHARS : MAX_EN_CHARS;

  const result: string[] = [];
  let remaining = segment.trim();

  while (
    remaining.length > maxChars ||
    utf8Encoder.encode(remaining).length > MAX_UTF8_BYTES
  ) {
    let limit = Math.min(remaining.length, maxChars);
    while (limit > 1 && utf8Encoder.encode(remaining.slice(0, limit)).length > MAX_UTF8_BYTES) {
      limit = Math.floor(limit * 0.85);
    }

    const spans = annotateText(remaining);
    const minCut = Math.floor(limit * 0.4);
    let cutAt = -1;

    // 優先於逗號、頓號、分號、冒號切分（且不切入標註區間內）
    for (let i = limit; i >= minCut; i--) {
      const ch = remaining[i - 1];
      if (
        (ch === '，' || ch === '、' || ch === '；' || ch === '：' || ch === ',' || ch === ';' || ch === ':') &&
        !cutsInsideSpan(i, spans)
      ) {
        cutAt = i;
        break;
      }
    }

    // 其次於空白切分（且不切入標註區間內）
    if (cutAt === -1) {
      for (let i = limit; i >= minCut; i--) {
        if (/\s/.test(remaining[i - 1]) && !cutsInsideSpan(i, spans)) {
          cutAt = i;
          break;
        }
      }
    }

    if (cutAt === -1) {
      const enclosing = spans.find((s) => s.start < limit && limit < s.end);
      cutAt = enclosing && enclosing.start >= minCut ? enclosing.start : limit;
    }

    // 避免切斷代理對（surrogate pair）
    if (cutAt < remaining.length) {
      const code = remaining.charCodeAt(cutAt - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        cutAt--;
      }
    }

    const head = remaining.slice(0, cutAt).trim();
    if (head) result.push(head);
    remaining = remaining.slice(cutAt).trim();
  }

  if (remaining) result.push(remaining);
  return result;
}

/**
 * 將一段文字切分為符合長度上限的句子清單。
 * - 中文於 。！？；… 斷句，閉合引號黏著句末
 * - 英文於 . ! ? ; 斷句，保護縮寫與小數點
 * - 超過上限（中 220 字 / 英 450 字 / 4500 UTF-8 bytes）自動再切分
 */
export function splitTextIntoSentences(text: string): string[] {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];

  const spans = annotateText(normalized);
  const rawSentences: string[] = [];
  let start = 0;
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i];
    let isEnd = false;

    if (ZH_TERMINATORS.has(ch)) {
      isEnd = true;
    } else if (EN_TERMINATORS.has(ch)) {
      if (ch === '.') {
        isEnd = !isProtectedPeriod(normalized, i);
      } else {
        isEnd = true;
      }
    } else if (ch === '\n') {
      isEnd = true;
    }

    if (!isEnd) {
      i++;
      continue;
    }

    // 合併連續結尾標點（如 ！？、……、...）
    let end = i + 1;
    if (ch !== '\n') {
      while (
        end < normalized.length &&
        (ZH_TERMINATORS.has(normalized[end]) || EN_TERMINATORS.has(normalized[end]))
      ) {
        end++;
      }
      // 保留緊隨句末標點的閉合引號與右括號
      while (end < normalized.length && CLOSING_QUOTES.has(normalized[end])) {
        end++;
      }
    }

    // 不得於標註區間（如長網址、括號／破折號出處、聖經章節）內部斷句
    if (ch !== '\n' && cutsInsideSpan(end, spans)) {
      i = end;
      continue;
    }

    const chunk = normalized.slice(start, end).trim();
    if (chunk) {
      rawSentences.push(chunk);
    }

    while (end < normalized.length && /\s/.test(normalized[end])) {
      end++;
    }
    start = end;
    i = end;
  }

  if (start < normalized.length) {
    const tail = normalized.slice(start).trim();
    if (tail) rawSentences.push(tail);
  }

  const finalSentences: string[] = [];
  for (const s of rawSentences) {
    finalSentences.push(...splitLongSegment(s));
  }
  return finalSentences;
}

const SHEET_CHORUS_START_RE = /^(?:[（(]副[）)]|副歌\s*[:：]?)/;
const SHEET_FIRST_VERSE_RE = /^[（(](?:一|1)[）)]/;
const SHEET_LATER_VERSE_RE = /^[（(](?:[二三四五六七八九十]|[2-9]|\d{2,})[）)]/;

export interface BuildSentencesOptions {
  category?: DocCategory;
  repeatChorus?: boolean;
}

/**
 * 從 StructuredBlock[]（Finalize／Rebuild 輸入）重建完整朗讀句子列表與預估總秒數。
 */
export function buildSentencesFromBlocks(
  blocks: StructuredBlock[],
  primaryLang: SentenceLang,
  mixedLangMode: MixedLangMode,
  rolePolicy?: Readonly<Record<BlockRole, RolePolicyAction>>,
  options?: BuildSentencesOptions
): { sentences: SentenceItem[]; totalEstimatedSeconds: number } {
  const sentences: SentenceItem[] = [];
  let totalSeconds = 0;

  const isIncluded = (block: StructuredBlock): boolean =>
    rolePolicy ? isBlockIncludedByPolicy(block, rolePolicy) : !block.skipped;

  const emitBlockSentences = (
    block: StructuredBlock,
    idPrefix: string,
    sceneBreakAfter: boolean
  ): SentenceItem[] => {
    // SentenceItem.text 保留原文（如 12#1），供顯示／搜尋／書籤使用；
    // 朗讀展開只在 speech/normalizer 階段處理，不在此改寫。
    const parts = splitTextIntoSentences(block.text).filter(
      (part) => cleanTextForSpeech(part).length > 0
    );
    const created: SentenceItem[] = [];
    parts.forEach((part, partIndex) => {
      const speakable = cleanTextForSpeech(part);
      const lang = detectSentenceLang(speakable, primaryLang, mixedLangMode);
      const estimatedSeconds = estimateSentenceSeconds(speakable, lang);
      const isLast = partIndex === parts.length - 1;
      totalSeconds += estimatedSeconds;

      const item: SentenceItem = {
        id: `${idPrefix}-s${partIndex}`,
        blockId: block.id,
        index: sentences.length,
        text: part,
        lang,
        role: block.role,
        ...(block.level !== undefined ? { level: block.level } : {}),
        ...(partIndex === 0 && block.numbering ? { numbering: block.numbering } : {}),
        isBlockEnd: isLast,
        ...(isLast && sceneBreakAfter ? { sceneBreakAfter: true } : {}),
        estimatedSeconds,
      };
      sentences.push(item);
      created.push(item);
    });
    return created;
  };

  const repeatChorus =
    options?.category === 'sheet_music' && Boolean(options?.repeatChorus);
  let chorusTemplate: Array<{ block: StructuredBlock; items: SentenceItem[] }> = [];
  let collectingChorus = false;
  let inLaterVerse = false;
  let repeatCount = 0;

  const appendChorusRepeat = () => {
    if (chorusTemplate.length === 0) return;
    repeatCount++;
    for (const entry of chorusTemplate) {
      for (let k = 0; k < entry.items.length; k++) {
        const src = entry.items[k];
        totalSeconds += src.estimatedSeconds;
        sentences.push({
          ...src,
          id: `${entry.block.id}-rep${repeatCount}-s${k}`,
          index: sentences.length,
        });
      }
    }
  };

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (!isIncluded(block)) continue;

    // 偵測此區塊後是否緊鄰裝飾分隔線（場景分隔），且後方仍有可朗讀區塊
    let hasSceneSep = false;
    let sawSeparator = false;
    for (let j = i + 1; j < blocks.length; j++) {
      const next = blocks[j];
      if (!isIncluded(next)) {
        if (isDecorativeSeparator(next.text)) sawSeparator = true;
        continue;
      }
      if (sawSeparator) hasSceneSep = true;
      break;
    }

    const trimmed = block.text.trim();
    if (repeatChorus) {
      if (block.role === 'heading' && block.level === 1) {
        if (inLaterVerse) appendChorusRepeat();
        inLaterVerse = false;
        collectingChorus = false;
        chorusTemplate = [];
      } else if (SHEET_FIRST_VERSE_RE.test(trimmed)) {
        if (inLaterVerse) appendChorusRepeat();
        inLaterVerse = false;
        collectingChorus = false;
      } else if (SHEET_LATER_VERSE_RE.test(trimmed)) {
        if (collectingChorus) collectingChorus = false;
        if (inLaterVerse) appendChorusRepeat();
        inLaterVerse = true;
      } else if (SHEET_CHORUS_START_RE.test(trimmed)) {
        if (inLaterVerse) {
          // 原文已出現下一段副歌，避免重複附加
          inLaterVerse = false;
        }
        if (chorusTemplate.length === 0) {
          collectingChorus = true;
        }
      }
    }

    const emitted = emitBlockSentences(block, block.id, hasSceneSep);
    if (repeatChorus && collectingChorus && emitted.length > 0) {
      chorusTemplate.push({ block, items: emitted });
    }
  }

  if (repeatChorus && inLaterVerse) {
    appendChorusRepeat();
  }

  return {
    sentences,
    totalEstimatedSeconds: Number(totalSeconds.toFixed(2)),
  };
}
