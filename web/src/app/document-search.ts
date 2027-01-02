/**
 * 文件內搜尋（F1）：以區塊原文為搜尋母體（原文不可改寫，高亮僅呈現），
 * 命中映射回句子層級供跳轉定位（session locate）與句內高亮。
 *
 * 為何搜區塊而非句子：句子是朗讀衍生（跳過區塊不入句、歌譜副歌重複入句、
 * 切句修剪空白），搜句子會漏掉已跳過區塊的文字且副歌命中重複；
 * 區塊是文件原文的完整且不重複呈現。命中再以「句子文字在區塊原文中的
 * 依序位置」映射回句子（切句為原文子字串修剪，映射失敗時退回該區塊
 * 第一句／最近的後續句，跳轉仍落在正確區塊）。
 *
 * 效能：單次掃描為逐區塊 regex 掃描，上限 50 萬字文件亦為毫秒級；
 * 命中數設上限（預設 500）避免常見字（如「的」）產生數萬筆結果拖垮
 * 清單渲染，達上限即停掃並回報 truncated，UI 提示縮小關鍵字。
 * 輸入端以 debounce 呼叫本模組，不需分批非同步掃描。
 */
import type { DocumentRecord } from '@reader/shared';

export const SEARCH_HIT_LIMIT = 500;
const PREVIEW_CONTEXT_CHARS = 28;

export interface SearchHitPreview {
  before: string;
  match: string;
  after: string;
  truncatedBefore: boolean;
  truncatedAfter: boolean;
}

export interface SearchHit {
  blockId: string;
  blockIndex: number;
  /** 實際命中的查詢形式（繁簡雙關鍵詞時標示繁／簡哪一形式命中） */
  matchedQuery: string;
  /** 命中在區塊原文中的字元偏移（start 含、end 不含） */
  start: number;
  end: number;
  /**
   * 跳轉定位的句子 index：命中所在句；區塊無句子（已跳過／無可朗讀內容）
   * 時為其後第一句（無則最後一句）；文件無任何句子時為 null，
   * 此時以 block 目標定位（僅捲動）。
   */
  sentenceIndex: number | null;
  preview: SearchHitPreview;
}

export interface DocumentSearchResult {
  /** 正規化後的查詢（trim）；空查詢 hits 為空 */
  query: string;
  hits: SearchHit[];
  /** 命中達上限而提前停掃（實際命中更多） */
  truncated: boolean;
  limit: number;
}

/** 高亮片段（相對所屬文字的偏移；active＝目前選取命中） */
export interface SearchHighlightSpan {
  start: number;
  end: number;
  active: boolean;
}

/**
 * 區塊 id → 高亮片段表：key 為句子 pos（句內偏移），
 * key -1 為區塊原文偏移（已跳過／無句子區塊的整段呈現用）。
 */
export type SearchHighlightsByBlock = ReadonlyMap<
  string,
  ReadonlyMap<number, readonly SearchHighlightSpan[]>
>;

type SearchableDoc = Pick<DocumentRecord, 'blocks' | 'sentences'>;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 查詢形式 → 掃描 regex：英文大小寫不敏感（regex i 旗標，偏移直接
 * 對應原文，無 lowercase 長度變化問題）；查詢內空白以 \s+ 匹配（原文
 * 換行／多空白亦命中，命中長度以實際匹配為準）；中文為子字串匹配。
 * 繁簡雙關鍵詞以 alternation 單次掃描：同位置只命中一形式（去重），
 * 長形式優先避免短形式先吃掉同起點的長命中。
 */
function buildSearchRegExp(queries: readonly string[]): RegExp {
  const alternatives = [...queries]
    .sort((a, b) => b.length - a.length)
    .map((query) => query.split(/\s+/).map(escapeRegExp).join('\\s+'));
  return new RegExp(alternatives.join('|'), 'gi');
}

/** 命中文字屬哪一查詢形式（空白正規化後比對；無對應退回原查詢） */
function matchQueryForm(
  matchedText: string,
  queries: readonly string[],
  fallback: string,
): string {
  const normalized = collapseWhitespace(matchedText).toLowerCase();
  return (
    queries.find((q) => collapseWhitespace(q).toLowerCase() === normalized) ?? fallback
  );
}

interface SentenceSpan {
  pos: number;
  start: number;
  end: number;
}

/** 區塊內句子文字在原文中的依序位置（映射失敗的句子略過，副歌重複句亦然） */
function mapSentenceSpans(
  blockId: string,
  blockText: string,
  sentencesByBlock: ReadonlyMap<string, Array<{ pos: number; text: string }>>,
): SentenceSpan[] {
  const spans: SentenceSpan[] = [];
  let cursor = 0;
  for (const { pos, text } of sentencesByBlock.get(blockId) ?? []) {
    if (!text) continue;
    const idx = blockText.indexOf(text, cursor);
    if (idx < 0) continue;
    spans.push({ pos, start: idx, end: idx + text.length });
    cursor = idx + text.length;
  }
  return spans;
}

function buildSentencesByBlock(
  doc: SearchableDoc,
): Map<string, Array<{ pos: number; text: string }>> {
  const map = new Map<string, Array<{ pos: number; text: string }>>();
  doc.sentences.forEach((item, pos) => {
    const list = map.get(item.blockId);
    if (list) list.push({ pos, text: item.text });
    else map.set(item.blockId, [{ pos, text: item.text }]);
  });
  return map;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ');
}

function buildPreview(blockText: string, start: number, end: number): SearchHitPreview {
  const beforeStart = Math.max(0, start - PREVIEW_CONTEXT_CHARS);
  const afterEnd = Math.min(blockText.length, end + PREVIEW_CONTEXT_CHARS);
  return {
    before: collapseWhitespace(blockText.slice(beforeStart, start)),
    match: collapseWhitespace(blockText.slice(start, end)),
    after: collapseWhitespace(blockText.slice(end, afterEnd)),
    truncatedBefore: beforeStart > 0,
    truncatedAfter: afterEnd < blockText.length,
  };
}

/**
 * 搜尋目前文件全部區塊原文。純函數、零 IO；不改動文件任何欄位。
 * 空查詢（trim 後）回空結果；limit 夾限至少 1。
 */
export function searchDocument(
  doc: SearchableDoc,
  rawQuery: string,
  options: { limit?: number; variants?: readonly string[] } = {},
): DocumentSearchResult {
  const query = rawQuery.trim();
  const limit = Math.max(1, options.limit ?? SEARCH_HIT_LIMIT);
  if (!query) return { query, hits: [], truncated: false, limit };
  // 繁簡雙關鍵詞：原查詢＋呼叫端產生的繁／簡形式一起搜（去重）
  const queries = [
    ...new Set([query, ...(options.variants ?? []).map((v) => v.trim()).filter(Boolean)]),
  ];

  const sentencesByBlock = buildSentencesByBlock(doc);
  // 每區塊「其後第一句」位置（無句子區塊的跳轉落點），由後往前預算
  const nextSentencePos: Array<number | null> = new Array(doc.blocks.length).fill(null);
  let upcoming: number | null =
    doc.sentences.length > 0 ? doc.sentences.length - 1 : null;
  for (let i = doc.blocks.length - 1; i >= 0; i--) {
    nextSentencePos[i] = upcoming;
    const first = sentencesByBlock.get(doc.blocks[i].id)?.[0];
    if (first) upcoming = first.pos;
  }

  const re = buildSearchRegExp(queries);
  const hits: SearchHit[] = [];
  const spanCache = new Map<string, SentenceSpan[]>();
  let truncated = false;

  outer: for (let blockIndex = 0; blockIndex < doc.blocks.length; blockIndex++) {
    const block = doc.blocks[blockIndex];
    const text = block.text;
    if (!text) continue;
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      if (end === start) {
        // 空匹配防呆（查詢非空時不應發生）：強制推進避免無窮迴圈
        re.lastIndex = start + 1;
        continue;
      }
      if (hits.length >= limit) {
        truncated = true;
        break outer;
      }
      let spans = spanCache.get(block.id);
      if (!spans) {
        spans = mapSentenceSpans(block.id, text, sentencesByBlock);
        spanCache.set(block.id, spans);
      }
      const containing =
        spans.find((s) => start >= s.start && start < s.end) ??
        spans.find((s) => end > s.start && start < s.end);
      const sentenceIndex =
        containing?.pos ??
        sentencesByBlock.get(block.id)?.[0]?.pos ??
        nextSentencePos[blockIndex];
      hits.push({
        blockId: block.id,
        blockIndex,
        matchedQuery: matchQueryForm(match[0], queries, query),
        start,
        end,
        sentenceIndex,
        preview: buildPreview(text, start, end),
      });
    }
  }

  return { query, hits, truncated, limit };
}

/**
 * 由命中清單衍生呈現層高亮片段（不改原文，僅供 <mark> 切分呈現）。
 * 跨句命中在每個重疊句子各產生夾限片段；同時保留區塊原文偏移片段
 * （key -1）供已跳過／無句子區塊使用。
 */
export function deriveSearchHighlights(
  doc: SearchableDoc,
  hits: readonly SearchHit[],
  activeHitIndex: number,
): SearchHighlightsByBlock {
  const byBlock = new Map<string, Map<number, SearchHighlightSpan[]>>();
  if (hits.length === 0) return byBlock;

  const sentencesByBlock = buildSentencesByBlock(doc);
  const spanCache = new Map<string, SentenceSpan[]>();

  const push = (blockId: string, key: number, span: SearchHighlightSpan) => {
    let perBlock = byBlock.get(blockId);
    if (!perBlock) {
      perBlock = new Map();
      byBlock.set(blockId, perBlock);
    }
    const list = perBlock.get(key);
    if (list) list.push(span);
    else perBlock.set(key, [span]);
  };

  hits.forEach((hit, hitIndex) => {
    const active = hitIndex === activeHitIndex;
    push(hit.blockId, -1, { start: hit.start, end: hit.end, active });
    const block = doc.blocks[hit.blockIndex];
    if (!block || block.id !== hit.blockId) return;
    let spans = spanCache.get(hit.blockId);
    if (!spans) {
      spans = mapSentenceSpans(hit.blockId, block.text, sentencesByBlock);
      spanCache.set(hit.blockId, spans);
    }
    for (const s of spans) {
      const start = Math.max(hit.start, s.start);
      const end = Math.min(hit.end, s.end);
      if (end > start) {
        push(hit.blockId, s.pos, {
          start: start - s.start,
          end: end - s.start,
          active,
        });
      }
    }
  });

  return byBlock;
}
