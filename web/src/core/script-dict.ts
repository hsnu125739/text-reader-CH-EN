/**
 * 瘦身版繁簡轉換器（2027-01-02 使用者定案「要瘦身」）：取代 runtime
 * 依賴 opencc-js 全字典（vendor-opencc gzip 約 465kB），改用產生器
 * 抽出的最小字典（script-dict-data.ts，gzip 約 86kB）＋自建 trie
 * 最長前綴匹配。轉換語意與原 opencc-js ConverterFactory 完全一致：
 * 字典群組依序逐組轉換、組內最長匹配優先、同鍵後載入者覆寫
 * （消歧詞表覆寫字元表、TWVariantsPhrases 覆寫 TWVariants）。
 *
 * 本模組由 script-convert 動態載入（lazy chunk vendor-script-dict，
 * workbox 排除 precache），僅簡體文件／搜尋路徑觸發下載。
 */
import {
  ST_CHAR_DST,
  ST_CHAR_SRC,
  ST_PHRASES,
  TS_CHAR_DST,
  TS_CHAR_SRC,
  TS_PHRASES,
  TW_VARIANTS,
  TW_VARIANTS_PHRASES,
} from './script-dict-data';

export type S2tConvertFn = (text: string) => string;

/** 繁簡雙向逐字轉換器（搜尋雙關鍵詞用；定義置於葉模組避免與 script-convert 型別循環） */
export interface ScriptConverters {
  s2t: S2tConvertFn;
  t2s: S2tConvertFn;
}

type DictEntry = readonly [string, string];

/**
 * 逐字原則的詞表過濾：只保留「逐字轉換結果異於詞條結果」的消歧
 * 條目（一對多字靠詞彙上下文選字，如 头发→頭髮、干杯→乾杯）；
 * 其餘詞條逐字轉換已等價，丟棄以免逐詞改用詞。2027-01-02 量測：
 * STPhrases 49238 條中保留 9788 條、TSPhrases 477 條中保留 410 條。
 * runtime 字典已由產生器過濾，本函數保留供測試與產生器語意對照。
 */
export function filterDisambiguationPhrases(
  phrases: readonly DictEntry[],
  charMap: ReadonlyMap<string, string>,
): DictEntry[] {
  const charConvert = (text: string): string =>
    [...text].map((ch) => charMap.get(ch) ?? ch).join('');
  return phrases.filter(([src, dst]) => charConvert(src) !== dst);
}

/** 字元表平行字串 → 條目與查表 Map */
function decodeCharacters(
  src: string,
  dst: string,
): { entries: DictEntry[]; charMap: Map<string, string> } {
  const srcChars = [...src];
  const dstChars = [...dst];
  const entries = srcChars.map((ch, i) => [ch, dstChars[i]] as const);
  return { entries, charMap: new Map(entries) };
}

/**
 * 消歧詞表解碼：front-coded 條目（首字元為與前條共同前綴長度
 * base36）還原為 `src>偏差`，偏差為（位置 hex digit＋正確字）
 * 序列，相對逐字轉換結果標記；dst = 逐字轉換後套用偏差。
 */
function decodePhrases(
  data: string,
  charMap: ReadonlyMap<string, string>,
): DictEntry[] {
  const entries: DictEntry[] = [];
  let prev = '';
  for (const coded of data.split('|')) {
    const prefix = parseInt(coded[0], 36);
    const line = prev.slice(0, prefix) + coded.slice(1);
    prev = line;
    const sep = line.indexOf('>');
    const src = line.slice(0, sep);
    const dstChars = [...src].map((ch) => charMap.get(ch) ?? ch);
    const deviations = line.slice(sep + 1);
    for (let i = 0; i < deviations.length; ) {
      const pos = parseInt(deviations[i], 16);
      const ch = String.fromCodePoint(deviations.codePointAt(i + 1) ?? 0);
      dstChars[pos] = ch;
      i += 1 + ch.length;
    }
    entries.push([src, dstChars.join('')]);
  }
  return entries;
}

/** `src dst|src dst|…` 原樣字典（TWVariants 類小表）→ 條目 */
function parseDict(dict: string): DictEntry[] {
  return dict.split('|').map((entry) => {
    const [src, dst] = entry.split(' ');
    return [src, dst] as const;
  });
}

interface TrieNode {
  children: Map<number, TrieNode>;
  value?: string;
}

/**
 * 最長前綴匹配 trie（語意同 opencc-js Trie）：同鍵後加入者覆寫。
 * 未匹配字元原樣輸出；表意文字描述序列（IDS，U+2FF0–U+2FFF）
 * 未匹配時整段跳過不拆，避免序列內字元被誤轉（同 opencc-js）。
 */
class DictTrie {
  private root: TrieNode = { children: new Map() };

  addWord(src: string, dst: string): void {
    let node = this.root;
    for (const ch of src) {
      const cp = ch.codePointAt(0) ?? 0;
      let next = node.children.get(cp);
      if (!next) {
        next = { children: new Map() };
        node.children.set(cp, next);
      }
      node = next;
    }
    node.value = dst;
  }

  convert(text: string): string {
    const out: string[] = [];
    let unmatchedStart: number | null = null;
    let i = 0;
    while (i < text.length) {
      const matched = this.matchPrefix(text, i);
      if (matched) {
        if (unmatchedStart !== null) {
          out.push(text.slice(unmatchedStart, i));
          unmatchedStart = null;
        }
        out.push(matched.value);
        i = matched.end;
      } else {
        if (unmatchedStart === null) unmatchedStart = i;
        i += unmatchedLength(text, i);
      }
    }
    if (unmatchedStart !== null) out.push(text.slice(unmatchedStart));
    return out.join('');
  }

  private matchPrefix(
    text: string,
    start: number,
  ): { end: number; value: string } | null {
    let node = this.root;
    let end = 0;
    let value: string | undefined;
    for (let j = start; j < text.length; ) {
      const cp = text.codePointAt(j) ?? 0;
      j += cp > 0xffff ? 2 : 1;
      const next = node.children.get(cp);
      if (!next) break;
      node = next;
      if (node.value !== undefined) {
        end = j;
        value = node.value;
      }
    }
    return value !== undefined ? { end, value } : null;
  }
}

function codePointLength(text: string, i: number): number {
  return (text.codePointAt(i) ?? 0) > 0xffff ? 2 : 1;
}

function idsArity(cp: number): number {
  if (cp >= 0x2ff0 && cp <= 0x2ff1) return 2;
  if (cp >= 0x2ff2 && cp <= 0x2ff3) return 3;
  if (cp >= 0x2ff4 && cp <= 0x2fff) return 2;
  return 0;
}

function idsSequenceEnd(text: string, i: number): number {
  const arity = idsArity(text.codePointAt(i) ?? 0);
  if (arity === 0) return 0;
  let end = i + codePointLength(text, i);
  for (let n = 0; n < arity; n++) {
    if (end >= text.length) return 0;
    end = idsSequenceEnd(text, end) || end + codePointLength(text, end);
  }
  return end;
}

function unmatchedLength(text: string, i: number): number {
  const idsEnd = idsSequenceEnd(text, i);
  return idsEnd > i ? idsEnd - i : codePointLength(text, i);
}

/**
 * 依字典群組建轉換器：群組依序逐組轉換；組內條目清單依序加入
 * trie（後者覆寫同鍵），呼叫端以「低優先先、消歧後」排列。
 */
function buildConverter(groups: readonly (readonly DictEntry[])[]): S2tConvertFn {
  const tries = groups.map((entries) => {
    const trie = new DictTrie();
    for (const [src, dst] of entries) trie.addWord(src, dst);
    return trie;
  });
  return (text: string) => tries.reduce((res, trie) => trie.convert(res), text);
}

/**
 * 建立繁簡雙向逐字轉換器。簡→繁鏈：[字元表＋消歧詞表] →
 * [TWVariants＋TWVariantsPhrases（專名異體字保護 identity 覆寫）]；
 * 繁→簡鏈：[字元表＋消歧詞表]。與原 opencc-js 鏈條目完全相同。
 */
export function buildScriptConverters(): ScriptConverters {
  const st = decodeCharacters(ST_CHAR_SRC, ST_CHAR_DST);
  const ts = decodeCharacters(TS_CHAR_SRC, TS_CHAR_DST);
  const s2t = buildConverter([
    [...st.entries, ...decodePhrases(ST_PHRASES, st.charMap)],
    [...parseDict(TW_VARIANTS), ...parseDict(TW_VARIANTS_PHRASES)],
  ]);
  const t2s = buildConverter([
    [...ts.entries, ...decodePhrases(TS_PHRASES, ts.charMap)],
  ]);
  return { s2t, t2s };
}
