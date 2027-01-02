import type { GlyphMapEntry, GlyphMapSource } from '../types/storage';

/**
 * F3 PUA 客戶端對映表（純邏輯）：PUA 碼點依字體而異，對映鍵＝字體名＋碼點，
 * 同字體同碼點才視為同字。字體名正規化與 PDF 抽取層
 * （parsers/pdf/font-style resolvePdfFontInfo）同規則：去 subset 前綴、
 * 去字重後綴、去分隔符、小寫——同字族不同字重共用對映（造字字形通常
 * 不隨字重改變），不同字族不互通。通用字族（serif/sans-serif 等，
 * pdf.js styles fallback）不是真實字體名，一律視為缺失降級、不誤還原。
 *
 * 信心門檻：Vision 辨識無信心欄位（best/alts），以來源定信心——
 * user=1、vision=0.8、來源不明之匯入=0.6（封頂）。自動還原門檻 0.7：
 * 低於門檻不自動套用、不阻擋 Vision（僅保留於表中供日後更高優先
 * 證據覆寫）。
 *
 * EUDC 家族合併（2027-01-02 量測）：Windows 造字字體同一骨架，
 * Distiller 6 命名 TTE<7位hex>t00CID、Distiller 9.5 命名 EUDC，
 * 同碼點同字跨書一致；兩者一律正規化為 'eudc'，鍵跨產製工具穩定、
 * 同系列書可複用。代價是跨出版方碼點分配不同時可能誤配——由衝突
 * 偵測兜底：同鍵不同還原值且挑戰證據信心達自動門檻時標記
 * contested、停止自動套用並提示使用者手動確認（取代 first-wins
 * 靜默保留）；使用者確認任一值即清除 contested。弱證據（信心
 * <0.7，如來源不明匯入）不挑戰、不停用既有對映。
 *
 * 降級清單：不穩定生成名（X<8位hex>、CIDFont+F<編號>）逐文件而定、
 * 不跨文件穩定，視同通用字族降級（不查表、不寫表），避免污染對映表。
 */

export const GLYPH_AUTO_APPLY_THRESHOLD = 0.7;
export const GLYPH_USER_CONFIDENCE = 1;
export const GLYPH_VISION_CONFIDENCE = 0.8;
/** 匯入備份缺來源欄位時之信心封頂（低於自動還原門檻，僅供參考） */
export const GLYPH_IMPORT_UNKNOWN_CONFIDENCE_CAP = 0.6;

const GENERIC_FONT_NAMES: ReadonlySet<string> = new Set([
  'serif',
  'sansserif',
  'monospace',
  'cursive',
  'fantasy',
  'systemui',
  'uiserif',
  'uisansserif',
  'uimonospace',
  'uirounded',
  'default',
  'unknown',
  'none',
  'inherit',
  'initial',
  'math',
  'emoji',
  'fangsong',
]);

// 與 parsers/pdf/font-style 同步之字重後綴規則（正規化一致性，改一處須改兩處）
const FONT_WEIGHT_SUFFIX_RE =
  /(?:[-_,](?:bolditalic|boldoblique|semibold|demibold|extrabold|ultrabold|extralight|ultralight|bold|regular|normal|medium|light|thin|black|heavy|italic|oblique|roman|mt|ps))+$/i;
const FONT_CAMEL_WEIGHT_SUFFIX_RE =
  /(?:BoldItalic|BoldOblique|SemiBold|DemiBold|ExtraBold|UltraBold|ExtraLight|UltraLight|Regular|Medium|Italic|Oblique|Light|Heavy|Black|Bold|Thin)$/;

/** EUDC 家族：TTE 生成名與 EUDC 通用名同屬 Windows 造字字體，合併為 'eudc' */
const EUDC_TTE_RE = /^tte[0-9a-f]{7}t00cid$/;
/** 降級清單：不穩定生成名（逐文件而定，不查表不寫表） */
const DEGRADED_FONT_RES: readonly RegExp[] = [
  /^x[0-9a-f]{8}$/,
  /^cidfont\+f\d+$/,
];

function glyphFontBase(raw: string): string {
  const stripped = raw.trim().replace(/^[A-Z]{6}\+/, '');
  return stripped
    .replace(FONT_WEIGHT_SUFFIX_RE, '')
    .replace(FONT_CAMEL_WEIGHT_SUFFIX_RE, '')
    .replace(/[\s_|-]+/g, '')
    .toLowerCase();
}

/** 是否為降級清單字體名（供匯入時靜默略過舊備份中之不穩定鍵條目） */
export function isDegradedGlyphFontName(
  raw: string | undefined | null,
): boolean {
  if (!raw) return false;
  const base = glyphFontBase(raw);
  return DEGRADED_FONT_RES.some((re) => re.test(base));
}

/**
 * 字體名正規化：可用真實字體名回傳正規化鍵，缺失／通用字族／降級清單
 * 回傳 undefined（降級訊號：不查表、不寫表、不誤還原）。
 * EUDC 家族（tte<7hex>t00cid／eudc）合併為 'eudc'。
 */
export function normalizeGlyphFontName(
  raw: string | undefined | null,
): string | undefined {
  if (!raw) return undefined;
  const base = glyphFontBase(raw);
  if (!base || GENERIC_FONT_NAMES.has(base)) return undefined;
  if (base === 'eudc' || EUDC_TTE_RE.test(base)) return 'eudc';
  if (DEGRADED_FONT_RES.some((re) => re.test(base))) return undefined;
  return base;
}

export function isPuaCodePoint(codePoint: number): boolean {
  return codePoint >= 0xe000 && codePoint <= 0xf8ff;
}

export function glyphMapKey(fontName: string, codePoint: number): string {
  return `${fontName}|U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`;
}

export interface MakeGlyphMapEntryInput {
  fontName: string | undefined | null;
  char: string;
  value: string;
  source: GlyphMapSource;
  /** 省略時依來源定信心（user=1／vision=0.8／import=0.6） */
  confidence?: number;
  nowIso?: string;
}

/** 建立對映紀錄；字體不可用／非 PUA 字元／還原字空白時回傳 undefined（降級不寫表） */
export function makeGlyphMapEntry(
  input: MakeGlyphMapEntryInput,
): GlyphMapEntry | undefined {
  const fontName = normalizeGlyphFontName(input.fontName);
  const chars = [...input.char];
  const codePoint = chars.length === 1 ? chars[0].codePointAt(0) : undefined;
  const value = input.value.trim();
  // 還原字長度有界（與匯入驗證一致，避免自家備份匯入時被拒）
  if (
    !fontName ||
    codePoint === undefined ||
    !isPuaCodePoint(codePoint) ||
    !value ||
    value.length > 16
  ) {
    return undefined;
  }
  const defaultConfidence =
    input.source === 'user'
      ? GLYPH_USER_CONFIDENCE
      : input.source === 'vision'
        ? GLYPH_VISION_CONFIDENCE
        : GLYPH_IMPORT_UNKNOWN_CONFIDENCE_CAP;
  const confidence = Math.min(
    1,
    Math.max(0, input.confidence ?? defaultConfidence),
  );
  return {
    key: glyphMapKey(fontName, codePoint),
    fontName,
    codePoint,
    value,
    confidence,
    source: input.source,
    updatedAt: input.nowIso ?? new Date().toISOString(),
  };
}

const SOURCE_PRIORITY: Record<GlyphMapSource, number> = {
  user: 3,
  vision: 2,
  import: 1,
};

export type GlyphMapUpsertOutcome =
  | 'inserted'
  | 'replaced'
  | 'kept'
  | 'conflict-kept'
  | 'contested';

export type GlyphMapUpsertMode = 'interactive' | 'merge';

/**
 * 同鍵 upsert 衝突裁決（純函數）：回傳應保留之紀錄與結果分類。
 * - interactive（使用者當場手動確認）：incoming user 永遠勝出並清除 contested。
 * - merge（備份匯入／舊鍵遷移）：異值 user vs user 不靜默覆蓋既有確認，
 *   保留既有為主值並標記 contested；同值合併保留任一方的 contested。
 * - 同值：較高優先序／信心者勝（證據升級）；既有或入站 contested 保留。
 * - 異值且挑戰信心達自動門檻：標記 contested 停止自動套用待使用者確認。
 * - 異值弱證據（信心 <0.7）：不挑戰，保留既有（conflict-kept）。
 */
export function resolveGlyphMapUpsert(
  existing: GlyphMapEntry | undefined,
  incoming: GlyphMapEntry,
  mode: GlyphMapUpsertMode = 'interactive',
): { entry: GlyphMapEntry; outcome: GlyphMapUpsertOutcome } {
  if (!existing) return { entry: incoming, outcome: 'inserted' };
  if (incoming.source === 'user' && mode === 'interactive') {
    const { contested: _cleared, ...rest } = incoming;
    return { entry: rest, outcome: 'replaced' };
  }
  const priorityDiff =
    SOURCE_PRIORITY[incoming.source] - SOURCE_PRIORITY[existing.source];
  const confidenceDiff = incoming.confidence - existing.confidence;
  const incomingWins =
    priorityDiff > 0 || (priorityDiff === 0 && confidenceDiff > 0);
  if (existing.value === incoming.value) {
    const mergedContested = existing.contested ?? incoming.contested;
    if (!incomingWins) {
      if (!existing.contested && mergedContested) {
        return {
          entry: { ...existing, contested: mergedContested },
          outcome: 'replaced',
        };
      }
      return { entry: existing, outcome: 'kept' };
    }
    return {
      entry: mergedContested
        ? { ...incoming, contested: mergedContested }
        : incoming,
      outcome: 'replaced',
    };
  }
  // merge 模式中 incoming 為 user 但 existing 非 user：直接勝出（保留既有無衝突語意）
  if (incoming.source === 'user' && existing.source !== 'user') {
    const { contested: _cleared, ...rest } = incoming;
    return { entry: rest, outcome: 'replaced' };
  }
  if (incoming.confidence < GLYPH_AUTO_APPLY_THRESHOLD) {
    return { entry: existing, outcome: 'conflict-kept' };
  }
  // 既有為弱證據（未達自動門檻、本就不自動套用）且挑戰者較強：
  // 直接升級取代，不標記衝突（避免弱匯入條目毒化後續 Vision 結果）
  if (existing.confidence < GLYPH_AUTO_APPLY_THRESHOLD && incomingWins) {
    return { entry: incoming, outcome: 'replaced' };
  }
  const challenger = {
    value: incoming.value,
    confidence: incoming.confidence,
    source: incoming.source,
    updatedAt: incoming.updatedAt,
  };
  const prev = existing.contested;
  if (prev && prev.value !== incoming.value) {
    // 已有不同挑戰者：保留較強證據者（優先序→信心，同強保留既有）
    const prevStronger =
      SOURCE_PRIORITY[prev.source] > SOURCE_PRIORITY[incoming.source] ||
      (SOURCE_PRIORITY[prev.source] === SOURCE_PRIORITY[incoming.source] &&
        prev.confidence >= incoming.confidence);
    if (prevStronger) return { entry: existing, outcome: 'contested' };
  }
  return {
    entry: { ...existing, contested: challenger },
    outcome: 'contested',
  };
}

/**
 * 條目 canonical 化（舊鍵遷移）：字體名重正規化（tte→eudc）、key 重算；
 * 降級清單／通用字族回傳 undefined（丟棄，不入表）。
 * contested 與主值同值時清除（無衝突）。
 */
export function canonicalizeGlyphMapEntry(
  entry: GlyphMapEntry,
): GlyphMapEntry | undefined {
  const fontName = normalizeGlyphFontName(entry.fontName);
  if (!fontName || !isPuaCodePoint(entry.codePoint)) return undefined;
  const { contested, ...rest } = entry;
  return {
    ...rest,
    key: glyphMapKey(fontName, entry.codePoint),
    fontName,
    ...(contested && contested.value !== entry.value ? { contested } : {}),
  };
}

/**
 * 條目清單 canonical 化＋同鍵合併（舊 tte 鍵與 eudc 鍵同碼點時經
 * 衝突裁決合一；異值達門檻成 contested）。順序不影響主值選擇以外
 * 之結果：先到者為主值，後到異值為挑戰者。
 */
export function mergeGlyphMapEntries(
  entries: readonly GlyphMapEntry[],
): GlyphMapEntry[] {
  const byKey = new Map<string, GlyphMapEntry>();
  for (const raw of entries) {
    const entry = canonicalizeGlyphMapEntry(raw);
    if (!entry) continue;
    const { entry: merged } = resolveGlyphMapUpsert(
      byKey.get(entry.key),
      entry,
      'merge',
    );
    byKey.set(entry.key, merged);
  }
  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * 文件層 PUA 字體紀錄（DocumentRecord.puaFonts）：字元→出現過的字體清單。
 * '' 為「曾以不可用字體（缺失／通用字族）出現」哨兵；清單長度恰 1 且
 * 非哨兵時字體唯一可用，否則歧義降級（同碼點多字體不猜）。
 */
export type PuaFontRecord = Record<string, string[]>;

export function recordPuaFont(
  acc: PuaFontRecord,
  char: string,
  rawFontName: string | undefined | null,
): void {
  const font = normalizeGlyphFontName(rawFontName) ?? '';
  const list = acc[char];
  if (!list) {
    acc[char] = [font];
  } else if (!list.includes(font)) {
    list.push(font);
    list.sort();
  }
}

export function mergePuaFonts(
  a: PuaFontRecord | undefined,
  b: PuaFontRecord | undefined,
): PuaFontRecord | undefined {
  if (!a && !b) return undefined;
  const merged: PuaFontRecord = {};
  for (const src of [a, b]) {
    if (!src) continue;
    for (const [char, fonts] of Object.entries(src)) {
      for (const font of fonts) {
        // 已正規化之值經 recordPuaFont 重入冪等；'' 哨兵保留
        if (font === '') {
          const list = merged[char];
          if (!list) merged[char] = [''];
          else if (!list.includes('')) {
            list.push('');
            list.sort();
          }
        } else {
          recordPuaFont(merged, char, font);
        }
      }
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * 字元在本文件之唯一可用字體（歧義／缺失／舊文件無紀錄回傳 undefined）。
 * 清單先 canonical 化去重：舊紀錄多個 tte 生成名同屬 eudc 家族，
 * 合併後唯一可用（「著」不再歧義降級）；含 '' 哨兵或降級字體
 * （正規化為 undefined）視為曾以不可用字體出現，整體降級。
 */
export function usablePuaFont(
  puaFonts: PuaFontRecord | undefined,
  char: string,
): string | undefined {
  const fonts = puaFonts?.[char];
  if (!fonts || fonts.length === 0) return undefined;
  const canonical = new Set<string>();
  for (const font of fonts) {
    const normalized = font === '' ? undefined : normalizeGlyphFontName(font);
    if (!normalized) return undefined;
    canonical.add(normalized);
  }
  return canonical.size === 1 ? [...canonical][0] : undefined;
}

export interface GlyphTableRestorePlan {
  /** 命中且信心達門檻：字元→還原字（直接套用，零 Vision） */
  hits: Record<string, string>;
  /** 命中但信心低於門檻：不自動套用、不阻擋 Vision */
  lowConfidence: string[];
  /** 命中但對映衝突中：停止自動套用、提示使用者手動確認（不送 Vision 重打） */
  contested: Array<{ char: string; value: string; challengerValue: string }>;
  /** 字體可用但表未命中：送 Vision 候選 */
  misses: string[];
  /** 字體缺失／歧義：降級，不查表（Vision 仍可辨識，但結果不寫表） */
  degraded: string[];
}

/**
 * 查表規劃（純函數）：依字元可用字體分流命中／低信心／衝突／未命中／降級。
 * entries 先 canonical 合併（舊 tte 鍵與 eudc 鍵同碼點合一，異值成衝突）。
 */
export function planGlyphTableRestore(
  chars: readonly string[],
  puaFonts: PuaFontRecord | undefined,
  entries: readonly GlyphMapEntry[],
): GlyphTableRestorePlan {
  const byKey = new Map(
    mergeGlyphMapEntries(entries).map((entry) => [entry.key, entry]),
  );
  const plan: GlyphTableRestorePlan = {
    hits: {},
    lowConfidence: [],
    contested: [],
    misses: [],
    degraded: [],
  };
  for (const char of chars) {
    const font = usablePuaFont(puaFonts, char);
    const codePoint = char.codePointAt(0);
    if (!font || codePoint === undefined) {
      plan.degraded.push(char);
      continue;
    }
    const entry = byKey.get(glyphMapKey(font, codePoint));
    if (!entry) {
      plan.misses.push(char);
    } else if (entry.contested) {
      plan.contested.push({
        char,
        value: entry.value,
        challengerValue: entry.contested.value,
      });
    } else if (entry.confidence >= GLYPH_AUTO_APPLY_THRESHOLD) {
      plan.hits[char] = entry.value;
    } else {
      plan.lowConfidence.push(char);
    }
  }
  return plan;
}
