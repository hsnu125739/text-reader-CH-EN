import type {
  DocCategory,
  FeatureId,
  VoiceTier,
} from '@reader/shared';
import type {
  LexiconEntry,
} from '../../types/storage';
import {
  BUILTIN_POLYPHONE_RULES,
  BUILTIN_TW_LOCALIZATION_RULES,
  CONTEXT_LEXICON_RULES,
  PROTECT_WORDS,
  type BuiltinLexiconRule,
  type VoiceLexiconScope,
} from './lexicon-data';

export interface LexiconMatch {
  start: number;
  end: number;
  entry: LexiconEntry;
  reason: string;
}

export interface VoiceLexiconContext {
  voiceName?: string;
  tier?: VoiceTier;
  /** 是否啟用台灣慣用讀音修正（預設 true） */
  twLocalization?: boolean;
}

/** 經實證聽測校準之內建多音字發音詞典（供設定頁詞典檢視與舊呼叫端相容） */
export const BUILTIN_LEXICON: readonly LexiconEntry[] = BUILTIN_POLYPHONE_RULES.map((r) => ({
  id: r.id,
  match: r.match,
  action: r.action,
  value: r.value,
  note: r.note,
  source: 'builtin',
}));

// ── Trie 全重疊掃描引擎（模組級 Singleton 快取，零外部依賴） ──────────────

const LAYER_PRIORITY = {
  user: 4,
  protect: 3,
  polyphone: 2,
  tw_localization: 1,
} as const;

interface TriePayload {
  word: string;
  priority: number;
  isProtect: boolean;
  entry?: LexiconEntry;
  phonemeSlice?: readonly [number, number];
}

interface TrieNode {
  children: Map<string, TrieNode>;
  payload?: TriePayload;
}

interface CandidateMatch {
  start: number;
  end: number;
  priority: number;
  isProtect: boolean;
  entry?: LexiconEntry;
  phonemeSlice?: readonly [number, number];
}

class LexiconTrie {
  private readonly root: TrieNode = { children: new Map() };

  insert(word: string, payload: TriePayload): void {
    if (!word) return;
    let node = this.root;
    for (let i = 0; i < word.length; i++) {
      const ch = word[i];
      let next = node.children.get(ch);
      if (!next) {
        next = { children: new Map() };
        node.children.set(ch, next);
      }
      node = next;
    }
    if (!node.payload || payload.priority >= node.payload.priority) {
      node.payload = payload;
    }
  }

  collectMatches(text: string, out: CandidateMatch[]): void {
    const n = text.length;
    const rootChildren = this.root.children;
    for (let i = 0; i < n; i++) {
      let node = rootChildren.get(text[i]);
      if (!node) continue;
      let j = i;
      while (node) {
        if (node.payload) {
          out.push({
            start: i,
            end: j + 1,
            priority: node.payload.priority,
            isProtect: node.payload.isProtect,
            entry: node.payload.entry,
            phonemeSlice: node.payload.phonemeSlice,
          });
        }
        j++;
        if (j >= n) break;
        node = node.children.get(text[j]);
      }
    }
  }
}

function matchesVoiceScope(scope: VoiceLexiconScope, ctx?: VoiceLexiconContext): boolean {
  if (ctx?.voiceName?.startsWith('en-')) return false;
  if (scope === 'all') return true;
  if (scope === 'cmn_cn') return Boolean(ctx?.voiceName?.startsWith('cmn-CN'));
  const tier = ctx?.tier ?? 'wavenet';
  return scope === tier;
}

function toLexiconEntry(rule: BuiltinLexiconRule): LexiconEntry {
  return {
    id: rule.id,
    match: rule.match,
    action: rule.action,
    value: rule.value,
    note: rule.note,
    source: 'builtin',
  };
}

const baseTrieCache = new Map<string, LexiconTrie>();
const userTrieCache = new WeakMap<readonly LexiconEntry[], LexiconTrie>();
const compiledContextRules = CONTEXT_LEXICON_RULES.map((rule) => ({
  rule,
  regex: new RegExp(rule.pattern, 'g'),
}));

function getBaseTrie(ctx: VoiceLexiconContext): LexiconTrie {
  const tier = ctx.tier ?? 'wavenet';
  const langKey = ctx.voiceName?.startsWith('en-')
    ? 'en'
    : ctx.voiceName?.startsWith('cmn-CN')
      ? 'cn'
      : 'tw';
  const twKey = ctx.twLocalization === false ? '0' : '1';
  const cacheKey = `${tier}|${langKey}|${twKey}`;
  const cached = baseTrieCache.get(cacheKey);
  if (cached) return cached;

  const trie = new LexiconTrie();
  if (langKey !== 'en') {
    if (ctx.twLocalization !== false) {
      for (const rule of BUILTIN_TW_LOCALIZATION_RULES) {
        if (!matchesVoiceScope(rule.voiceScope, ctx)) continue;
        trie.insert(rule.match, {
          word: rule.match,
          priority: LAYER_PRIORITY.tw_localization,
          isProtect: false,
          entry: toLexiconEntry(rule),
          phonemeSlice: rule.phonemeSlice,
        });
      }
    }
    for (const rule of BUILTIN_POLYPHONE_RULES) {
      if (!matchesVoiceScope(rule.voiceScope, ctx)) continue;
      trie.insert(rule.match, {
        word: rule.match,
        priority: LAYER_PRIORITY.polyphone,
        isProtect: false,
        entry: toLexiconEntry(rule),
        phonemeSlice: rule.phonemeSlice,
      });
    }
    for (const word of PROTECT_WORDS) {
      trie.insert(word, {
        word,
        priority: LAYER_PRIORITY.protect,
        isProtect: true,
      });
    }
  }
  baseTrieCache.set(cacheKey, trie);
  return trie;
}

function getEntriesTrie(
  entries: readonly LexiconEntry[],
  mode: 'user-only' | 'all-with-protect'
): LexiconTrie {
  if (mode === 'user-only') {
    const cached = userTrieCache.get(entries);
    if (cached) return cached;
  }
  const trie = new LexiconTrie();
  if (mode === 'all-with-protect') {
    for (const word of PROTECT_WORDS) {
      trie.insert(word, {
        word,
        priority: LAYER_PRIORITY.protect,
        isProtect: true,
      });
    }
  }
  for (const entry of entries) {
    if (mode === 'user-only' && entry.source !== 'user') continue;
    const key = entry.match.trim();
    if (!key) continue;
    trie.insert(key, {
      word: key,
      priority: entry.source === 'user' ? LAYER_PRIORITY.user : LAYER_PRIORITY.polyphone,
      isProtect: false,
      entry: { ...entry, match: key },
    });
  }
  if (mode === 'user-only') userTrieCache.set(entries, trie);
  return trie;
}

function entryMatchesScope(
  entry: LexiconEntry,
  category: DocCategory,
  features: readonly FeatureId[]
): boolean {
  if (!entry.scope || entry.scope === 'all') return true;
  if (entry.scope === category) return true;
  return features.includes(entry.scope as FeatureId);
}

const EMPTY_LEXICON: readonly LexiconEntry[] = [];
const scopedUserLexiconCache = new WeakMap<
  readonly LexiconEntry[],
  Map<string, readonly LexiconEntry[]>
>();

/**
 * 解析目前類別／特徵生效的使用者詞條並以 WeakMap 維持穩定陣列參考：
 * 內建三層詞庫由 `getBaseTrie(voiceCtx)` 單例快取，不混入此陣列，
 * 讓下游 `userTrieCache` 在同文件逐句渲染時達 100% 命中。
 */
export function resolveUserLexicon(
  userLexicon: readonly LexiconEntry[] | undefined,
  category: DocCategory,
  features: readonly FeatureId[] = []
): readonly LexiconEntry[] {
  if (!userLexicon || userLexicon.length === 0) return EMPTY_LEXICON;
  const scopeKey = `${category}|${features.join(',')}`;
  let byScope = scopedUserLexiconCache.get(userLexicon);
  if (byScope) {
    const cached = byScope.get(scopeKey);
    if (cached) return cached;
  } else {
    byScope = new Map();
    scopedUserLexiconCache.set(userLexicon, byScope);
  }
  const byMatch = new Map<string, LexiconEntry>();
  for (const entry of userLexicon) {
    const key = entry.match.trim();
    if (!key) continue;
    if (!entryMatchesScope(entry, category, features)) continue;
    byMatch.set(key, { ...entry, match: key });
  }
  const resolved: readonly LexiconEntry[] =
    byMatch.size === 0
      ? EMPTY_LEXICON
      : Array.from(byMatch.values()).sort((a, b) => b.match.length - a.match.length);
  byScope.set(scopeKey, resolved);
  return resolved;
}

/**
 * 合併內建與使用者詞典並依優先序去重：使用者 > 類別／特徵內建 > 通用內建，同優先序以長詞優先。
 */
export function resolveEffectiveLexicon(
  userLexicon: readonly LexiconEntry[] | undefined,
  category: DocCategory,
  features: readonly FeatureId[] = []
): LexiconEntry[] {
  const byMatch = new Map<string, { entry: LexiconEntry; rank: number }>();

  const consider = (entry: LexiconEntry, rank: number) => {
    const key = entry.match.trim();
    if (!key) return;
    if (!entryMatchesScope(entry, category, features)) return;
    const prev = byMatch.get(key);
    if (!prev || rank >= prev.rank) {
      byMatch.set(key, { entry: { ...entry, match: key }, rank });
    }
  };

  for (const entry of BUILTIN_LEXICON) {
    consider(entry, entry.scope && entry.scope !== 'all' ? 2 : 1);
  }
  for (const entry of userLexicon ?? []) {
    consider(entry, 3);
  }

  return Array.from(byMatch.values())
    .map((x) => x.entry)
    .sort((a, b) => b.match.length - a.match.length);
}

export function formatLexiconReason(entry: LexiconEntry): string {
  const base =
    entry.action === 'phoneme'
      ? `發音詞典（拼音：${entry.value}）`
      : entry.action === 'sub'
        ? `發音詞典（別名：${entry.value}）`
        : '發音詞典';
  return entry.note ? `${base}：${entry.note}` : base;
}

/**
 * 以 Trie 全重疊掃描＋貪婪區間排程掃描發音詞典命中區間：
 * - 傳入 `voiceCtx` 時啟用三層實證內建詞庫（分聲線多音／台灣異讀／保護詞／語境 Regex）＋使用者覆寫；
 * - 未傳 `voiceCtx`（直接單元測試或顯式傳入自訂清單）時僅掃描傳入之 `entries` 與保護詞。
 */
export function scanLexiconSpans(
  text: string,
  entries: readonly LexiconEntry[],
  voiceCtx?: VoiceLexiconContext
): LexiconMatch[] {
  if (!text) return [];
  const candidates: CandidateMatch[] = [];

  if (voiceCtx) {
    getBaseTrie(voiceCtx).collectMatches(text, candidates);
    if (entries.length > 0) {
      getEntriesTrie(entries, 'user-only').collectMatches(text, candidates);
    }
  } else {
    if (entries.length === 0) return [];
    getEntriesTrie(entries, 'all-with-protect').collectMatches(text, candidates);
  }

  // 貪婪區間排程：字數由長到短 > 層級優先權（user > protect > polyphone > tw_localization）> 位置由左到右
  candidates.sort((a, b) => {
    const lenDiff = b.end - b.start - (a.end - a.start);
    if (lenDiff !== 0) return lenDiff;
    if (b.priority !== a.priority) return b.priority - a.priority;
    return a.start - b.start;
  });

  const occupied = new Uint8Array(text.length);
  const matches: LexiconMatch[] = [];

  for (const cand of candidates) {
    let overlaps = false;
    for (let i = cand.start; i < cand.end; i++) {
      if (occupied[i]) {
        overlaps = true;
        break;
      }
    }
    if (overlaps) continue;
    for (let i = cand.start; i < cand.end; i++) occupied[i] = 1;
    if (cand.isProtect || !cand.entry) continue;

    if (cand.phonemeSlice) {
      const [relStart, relEnd] = cand.phonemeSlice;
      matches.push({
        start: cand.start + relStart,
        end: cand.start + relEnd,
        entry: cand.entry,
        reason: formatLexiconReason(cand.entry),
      });
    } else {
      matches.push({
        start: cand.start,
        end: cand.end,
        entry: cand.entry,
        reason: formatLexiconReason(cand.entry),
      });
    }
  }

  // Layer 3：單字語境 Regex（僅對未鎖定字元生效，保留完整原文供 lookaround 判斷）
  if (voiceCtx && !voiceCtx.voiceName?.startsWith('en-')) {
    for (const { rule, regex } of compiledContextRules) {
      if (!matchesVoiceScope(rule.voiceScope, voiceCtx)) continue;
      regex.lastIndex = 0;
      for (const m of text.matchAll(regex)) {
        if (m.index === undefined) continue;
        const start = m.index;
        const end = start + m[0].length;
        let overlaps = false;
        for (let i = start; i < end; i++) {
          if (occupied[i]) {
            overlaps = true;
            break;
          }
        }
        if (overlaps) continue;
        for (let i = start; i < end; i++) occupied[i] = 1;
        const entry: LexiconEntry = {
          id: rule.id,
          match: m[0],
          action: 'replace',
          value: rule.replacement,
          note: rule.note,
          source: 'builtin',
        };
        matches.push({
          start,
          end,
          entry,
          reason: formatLexiconReason(entry),
        });
      }
    }
  }

  return matches.sort((a, b) => a.start - b.start);
}

/**
 * 對衍生文字（如聖經書卷展開後的全名）補套純文字 replace 型詞典（如「帖前 2:1」→「鐵撒羅尼迦前書2章1節」）。
 */
export function applyReplaceLexiconToText(
  text: string,
  entries: readonly LexiconEntry[],
  voiceCtx?: VoiceLexiconContext
): string {
  if (entries.length === 0 && !voiceCtx) return text;
  // 直接傳原 entries 參考以命中 userTrieCache，再過濾 replace 命中
  const hits = scanLexiconSpans(text, entries, voiceCtx).filter(
    (h) => h.entry.action === 'replace'
  );
  if (hits.length === 0) return text;
  let cursor = 0;
  let out = '';
  for (const hit of hits) {
    out += text.slice(cursor, hit.start) + hit.entry.value;
    cursor = hit.end;
  }
  return out + text.slice(cursor);
}
