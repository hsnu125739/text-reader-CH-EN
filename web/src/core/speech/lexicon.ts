import type {
  DocCategory,
  FeatureId,
} from '@reader/shared';
import type {
  LexiconEntry,
} from '../../types/storage';

export interface LexiconMatch {
  start: number;
  end: number;
  entry: LexiconEntry;
  reason: string;
}

/** 經 P0b 聽測實證之內建發音詞典（純文字同音字替換，0 額外 SSML 字元） */
export const BUILTIN_LEXICON: readonly LexiconEntry[] = [
  {
    id: 'builtin:shitu-xingzhuan',
    match: '使徒行傳',
    action: 'replace',
    value: '使徒行撰',
    note: '「傳」讀 zhuàn',
    source: 'builtin',
  },
  {
    id: 'builtin:tiesaluonijia',
    match: '帖撒羅尼迦',
    action: 'replace',
    value: '鐵撒羅尼迦',
    note: '「帖」讀 tiě',
    source: 'builtin',
  },
  {
    id: 'builtin:weiren',
    match: '為人',
    action: 'replace',
    value: '維人',
    note: '「為」讀 wéi',
    source: 'builtin',
  },
  {
    id: 'builtin:zhongda',
    match: '重達',
    action: 'replace',
    value: '眾達',
    note: '「重」讀 zhòng',
    source: 'builtin',
  },
  {
    id: 'builtin:xiangtiao',
    match: '相調',
    action: 'replace',
    value: '相條',
    note: '「調」讀 tiáo',
    source: 'builtin',
  },
];

function entryMatchesScope(
  entry: LexiconEntry,
  category: DocCategory,
  features: readonly FeatureId[]
): boolean {
  if (!entry.scope || entry.scope === 'all') return true;
  if (entry.scope === category) return true;
  return features.includes(entry.scope as FeatureId);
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
 * 掃描文字中命中的發音詞典區間（長詞優先、不重疊）。
 */
export function scanLexiconSpans(
  text: string,
  entries: readonly LexiconEntry[]
): LexiconMatch[] {
  if (!text || entries.length === 0) return [];
  const matches: LexiconMatch[] = [];
  const occupied = new Uint8Array(text.length);

  for (const entry of entries) {
    const needle = entry.match;
    if (!needle) continue;
    let from = 0;
    while (from <= text.length - needle.length) {
      const idx = text.indexOf(needle, from);
      if (idx === -1) break;
      let overlaps = false;
      for (let i = idx; i < idx + needle.length; i++) {
        if (occupied[i]) {
          overlaps = true;
          break;
        }
      }
      if (!overlaps) {
        // ponytail: 只擋已知高頻跨詞誤匹配「因為人」，若未來需要泛化 regex 規則再擴充 LexiconEntry。
        if (entry.id === 'builtin:weiren' && idx > 0 && text[idx - 1] === '因') {
          from = idx + 1;
          continue;
        }
        for (let i = idx; i < idx + needle.length; i++) occupied[i] = 1;
        matches.push({
          start: idx,
          end: idx + needle.length,
          entry,
          reason: formatLexiconReason(entry),
        });
        from = idx + needle.length;
      } else {
        from = idx + 1;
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
  entries: readonly LexiconEntry[]
): string {
  const replaceOnly = entries.filter((e) => e.action === 'replace');
  if (replaceOnly.length === 0) return text;
  const hits = scanLexiconSpans(text, replaceOnly);
  if (hits.length === 0) return text;
  let cursor = 0;
  let out = '';
  for (const hit of hits) {
    out += text.slice(cursor, hit.start) + hit.entry.value;
    cursor = hit.end;
  }
  return out + text.slice(cursor);
}
