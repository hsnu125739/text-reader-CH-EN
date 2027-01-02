import type {
  BlockAlignment,
  DocCategory,
  DocStyleState,
  ParseResult,
  StyleFingerprint,
} from '@reader/shared';
import {
  detectNumberings,
  toBlockNumberingMeta,
  type BlockLayoutHint,
  type NumberingInputItem,
  type ParsedNumbering,
} from './numbering';
import { runCleanSteps } from '../clean';
import { ensureBibleHeadingSpaces } from '../rule-registry';
import type { Degradation, StructuredBlock } from '../../domain/types';
import {
  alignmentRank,
  computeStyleKey,
  effectiveIndent,
  isStyleCompatible,
  quantizeFontSize,
} from './style';

export type WebParseResult = ParseResult & {
  layoutHints?: (BlockLayoutHint | undefined)[];
  /** 解析期降級事實（D-P4：範本比對／分類失敗），編排層轉非阻斷 notice（Q-04） */
  degradations?: Degradation[];
};

export interface HeadingInputItem {
  index: number;
  text: string;
  hint?: BlockLayoutHint;
}

export interface NumberedEvent {
  index: number;
  numbering: ParsedNumbering;
  hint?: BlockLayoutHint;
}

export interface NumberingGroup {
  id: string;
  sig: string;
  isBullet: boolean;
  firstParaIndex: number;
  memberIndices: number[];
  /** 群組內各成員對應之 ParsedNumbering（與 memberIndices 等長） */
  memberNumberings: ParsedNumbering[];
  /** 拓樸深度（0-based，若屬 isolated 則為 0） */
  topoDepth: number;
  /** 最終全域 1-based 層級 */
  level: number;
  /** 是否為無任何邊的獨立群組 */
  isolated: boolean;
  /** 代表性視覺樣式 */
  leftIndent: number;
  fontSize: number;
  bodyFontSize: number;
  alignment: BlockAlignment | undefined;
  isBold: boolean;
  keepNext: boolean;
}

export interface HierarchyChain {
  groupIds: string[];
  layers: string[][];
  /** 相鄰層間的原生跳層步長（step[0]=1） */
  steps: number[];
}

export interface NumberingHierarchyResult {
  /** 區塊 index -> 1-based level */
  levels: Map<number, number>;
  groups: NumberingGroup[];
  chains: HierarchyChain[];
  isolatedGroupIds: string[];
}

export interface NumberingAnalysis {
  numberings: (ParsedNumbering | null)[];
  hierarchy: NumberingHierarchyResult;
}

export interface GroupSampleSelection {
  groupId: string;
  sig: string;
  totalCount: number;
  memberIndices: number[];
  sampleIndices: number[];
}

const STRONG_EDGE_WEIGHT = 1_000_000;
const MAX_HEADING_LEVEL = 6;
const HEADING_REAL_LETTER_RE = /\p{L}/u;
const HEADING_CJK_OR_ASCII_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFFA-Za-z]/;

/**
 * 過濾明顯非標題雜訊：
 * - 無任何語言字母（如純數字對照表 "9 10"、"14 65"、純符號）
 * - 單一非漢字／非英文字母的裝飾大字（如亂碼單字 "ۋ"、"჊"）
 * - 字級明顯小於正文（如 7pt 簡譜和弦／小節標記 "3 D"、"3 G"）
 */
export function isFakeHeading(
  text: string,
  fontSize?: number,
  bodyFontSize?: number
): boolean {
  const trimmed = text.trim();
  if (!trimmed || !HEADING_REAL_LETTER_RE.test(trimmed)) return true;
  const compact = trimmed.replace(/\s+/g, '');
  if (compact.length === 1 && !HEADING_CJK_OR_ASCII_RE.test(compact)) return true;
  if (
    fontSize !== undefined &&
    fontSize > 0 &&
    bodyFontSize !== undefined &&
    bodyFontSize > 0 &&
    fontSize < bodyFontSize * 0.95
  ) {
    return true;
  }
  return false;
}

function toNumberingStyle(item: NumberedEvent): StyleFingerprint {
  const h = item.hint;
  const fallbackFont = h?.fontFamily || undefined;
  return {
    ...(h ?? {}),
    fontEastAsia: h?.fontEastAsia ?? fallbackFont,
    fontAscii: h?.fontAscii ?? fallbackFont,
    numberingSig: item.numbering.sig,
  };
}

function mergeWildcardFonts(target: StyleFingerprint, incoming: StyleFingerprint): void {
  target.fontEastAsia ??= incoming.fontEastAsia;
  target.fontAscii ??= incoming.fontAscii;
}

/** 將一組可排序數值元組壓縮為連續 1-based 整數層級（同鍵共用層級） */
function compressTupleRanks(keys: readonly (readonly [number, number])[]): Map<string, number> {
  const unique = new Map<string, readonly [number, number]>();
  for (const k of keys) unique.set(`${k[0]}|${k[1]}`, k);
  const sorted = Array.from(unique.entries()).sort((a, b) => a[1][0] - b[1][0] || a[1][1] - b[1][1]);
  return new Map(sorted.map(([str], idx) => [str, idx + 1]));
}

/** 計算標題視覺排序鍵（置中忽略縮排，含字級、對齊、粗細、字體、顏色） */
function headingVisualKey(h: BlockLayoutHint | undefined): string {
  return computeStyleKey(h, 'heading');
}

function compareHeadingVisual(a: BlockLayoutHint | undefined, b: BlockLayoutHint | undefined): number {
  const fsDiff = quantizeFontSize(b?.fontSize) - quantizeFontSize(a?.fontSize);
  if (fsDiff !== 0) return fsDiff;
  const alignDiff = alignmentRank(a?.alignment) - alignmentRank(b?.alignment);
  if (alignDiff !== 0) return alignDiff;
  const boldDiff = (a?.isBold ? 0 : 1) - (b?.isBold ? 0 : 1);
  if (boldDiff !== 0) return boldDiff;
  if (a?.alignment === 'center' && b?.alignment === 'center') return 0;
  return (effectiveIndent(a) ?? 0) - (effectiveIndent(b) ?? 0);
}

/**
 * 階段三 A：無 AI 標題層次確認。
 * - 原生明確層級優先（壓縮為連續 1..6 整數）
 * - 無原生層級者：依核心視覺鍵（字級、對齊、粗細）去重 → 連續字級相似度分群（相鄰差距 < 10%）
 *   → 建立大小關係單向無環圖（DAG）→ 拓樸分層分配 1..6，超過 h6 一律壓為 6
 * - 混合來源：鎖定明確層級，未標記標題依視覺大小插入對應區間並限制於 1..6
 */
export function assignHeadingLevels(items: readonly HeadingInputItem[]): Map<number, number> {
  const result = new Map<number, number>();
  if (items.length === 0) return result;

  const clampLevel = (lvl: number): number => Math.min(MAX_HEADING_LEVEL, Math.max(1, lvl));
  const explicitItems = items.filter((it) => (it.hint?.explicitHeadingLevel ?? 0) >= 1);
  const visualItems = items.filter((it) => (it.hint?.explicitHeadingLevel ?? 0) < 1);

  if (explicitItems.length === 0) {
    // 1. 依核心視覺鍵去重（字級、對齊、粗細；不含字型名、顏色與 2pt 微差縮排）
    const styleNodes = new Map<string, { fs: number; align: number; bold: number; indices: number[] }>();
    for (const it of visualItems) {
      const k = headingVisualKey(it.hint);
      let node = styleNodes.get(k);
      if (!node) {
        node = {
          fs: quantizeFontSize(it.hint?.fontSize),
          align: alignmentRank(it.hint?.alignment),
          bold: it.hint?.isBold ? 0 : 1,
          indices: [],
        };
        styleNodes.set(k, node);
      }
      node.indices.push(it.index);
    }

    // 2. 字級相似度連續分群（相鄰差距 < 10% 歸同群，如雜誌依字數微調之篇名 57..39.5pt）
    const distinctFs = Array.from(new Set(Array.from(styleNodes.values()).map((n) => n.fs))).sort(
      (a, b) => b - a
    );
    const fsToGroup = new Map<number, number>();
    const fsGroups: number[][] = [];
    for (const fs of distinctFs) {
      const curGroup = fsGroups[fsGroups.length - 1];
      const prevFs = curGroup?.[curGroup.length - 1];
      if (
        curGroup &&
        fs > 0 &&
        prevFs !== undefined &&
        prevFs > 0 &&
        prevFs - fs < prevFs * 0.1
      ) {
        curGroup.push(fs);
      } else {
        fsGroups.push([fs]);
      }
      fsToGroup.set(fs, fsGroups.length - 1);
    }

    // 3. 組建 DAG 節點：多字級大型篇名群（maxFs >= 36pt）忽略美術對齊／粗細差異併為單一節點
    interface HeadingCluster {
      groupId: number;
      maxFs: number;
      align: number;
      bold: number;
      indices: number[];
    }
    const clusterMap = new Map<string, HeadingCluster>();
    for (const node of styleNodes.values()) {
      const gId = fsToGroup.get(node.fs)!;
      const gSizes = fsGroups[gId];
      const isDisplayTitleCluster = gSizes.length >= 2 && gSizes[0] >= 36;
      const cKey = isDisplayTitleCluster ? `${gId}|*` : `${gId}|${node.align}|${node.bold}`;
      let cluster = clusterMap.get(cKey);
      if (!cluster) {
        cluster = {
          groupId: gId,
          maxFs: gSizes[0],
          align: isDisplayTitleCluster ? 0 : node.align,
          bold: isDisplayTitleCluster ? 0 : node.bold,
          indices: [],
        };
        clusterMap.set(cKey, cluster);
      }
      cluster.indices.push(...node.indices);
    }

    const clusters = Array.from(clusterMap.values());
    const n = clusters.length;
    const edges = new Map<string, { u: number; v: number; weight: number }>();
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        if (i === j) continue;
        const a = clusters[i];
        const b = clusters[j];
        if (a.groupId < b.groupId) {
          // 嚴格較大字級群優先於較小字級群
          edges.set(edgeKey(i, j), { u: i, v: j, weight: 2 });
        } else if (a.groupId === b.groupId) {
          // 同字級群內：置中 > 靠左 > 靠右；同對齊則粗體 > 非粗體
          if (a.align < b.align || (a.align === b.align && a.bold < b.bold)) {
            edges.set(edgeKey(i, j), { u: i, v: j, weight: 1 });
          }
        }
      }
    }

    // 4. 去環成 DAG 並以最長路徑拓樸深度指派 h1..h6（> 6 壓成 6）
    breakCyclesToDag(
      n,
      edges,
      clusters.map((_, idx) => idx)
    );
    const adj = buildAdjacency(n, edges);
    const inDeg = Array<number>(n).fill(0);
    for (const e of edges.values()) inDeg[e.v]++;
    const queue: number[] = [];
    for (let i = 0; i < n; i++) {
      if (inDeg[i] === 0) queue.push(i);
    }
    const depth = Array<number>(n).fill(0);
    while (queue.length > 0) {
      const u = queue.shift()!;
      for (const v of adj.get(u)!) {
        depth[v] = Math.max(depth[v], depth[u] + 1);
        inDeg[v]--;
        if (inDeg[v] === 0) queue.push(v);
      }
    }

    for (let i = 0; i < n; i++) {
      const lvl = clampLevel(depth[i] + 1);
      for (const idx of clusters[i].indices) result.set(idx, lvl);
    }
    return result;
  }

  // 先將明確層級壓縮為 1..K 並建立視覺代表值
  const distinctExplicit = Array.from(
    new Set(explicitItems.map((it) => it.hint!.explicitHeadingLevel!))
  ).sort((a, b) => a - b);
  const explicitRankMap = new Map(distinctExplicit.map((lvl, idx) => [lvl, idx + 1]));

  if (visualItems.length === 0) {
    for (const it of explicitItems) {
      result.set(it.index, clampLevel(explicitRankMap.get(it.hint!.explicitHeadingLevel!)!));
    }
    return result;
  }

  const keyToExplicitLevel = new Map<string, number>();
  const levelToRepHint = new Map<number, BlockLayoutHint | undefined>();
  for (const it of explicitItems) {
    const lvl = explicitRankMap.get(it.hint!.explicitHeadingLevel!)!;
    const k = headingVisualKey(it.hint);
    if (!keyToExplicitLevel.has(k)) keyToExplicitLevel.set(k, lvl);
    if (!levelToRepHint.has(lvl) || ((it.hint?.fontSize ?? 0) > 0 && !(levelToRepHint.get(lvl)?.fontSize ?? 0))) {
      levelToRepHint.set(lvl, it.hint);
    }
  }

  const unmatchedKeys = new Map<string, BlockLayoutHint | undefined>();
  for (const it of visualItems) {
    const k = headingVisualKey(it.hint);
    if (!keyToExplicitLevel.has(k) && !unmatchedKeys.has(k)) unmatchedKeys.set(k, it.hint);
  }
  const sortedUnmatched = Array.from(unmatchedKeys.entries()).sort((a, b) => compareHeadingVisual(a[1], b[1]));
  const unmatchedSubRank = new Map(sortedUnmatched.map(([k], idx) => [k, idx]));

  const maxExplicit = distinctExplicit.length;
  const itemTuples = new Map<number, readonly [number, number]>();

  for (const it of explicitItems) {
    itemTuples.set(it.index, [explicitRankMap.get(it.hint!.explicitHeadingLevel!)!, -1]);
  }
  for (const it of visualItems) {
    const k = headingVisualKey(it.hint);
    const matched = keyToExplicitLevel.get(k);
    if (matched !== undefined) {
      itemTuples.set(it.index, [matched, -1]);
      continue;
    }
    let slot = maxExplicit + 0.5;
    if ((it.hint?.fontSize ?? 0) > 0) {
      for (let lvl = 1; lvl <= maxExplicit; lvl++) {
        const rep = levelToRepHint.get(lvl);
        if ((rep?.fontSize ?? 0) > 0 && compareHeadingVisual(it.hint, rep) < 0) {
          slot = lvl - 0.5;
          break;
        }
      }
    }
    itemTuples.set(it.index, [slot, unmatchedSubRank.get(k)!]);
  }

  const rankMap = compressTupleRanks(Array.from(itemTuples.values()));
  for (const [idx, tuple] of itemTuples) {
    result.set(idx, clampLevel(rankMap.get(`${tuple[0]}|${tuple[1]}`)!));
  }
  return result;
}

/** 先驗編號權重表（數值愈小層級愈高） */
function getPriorRank(num: ParsedNumbering): number {
  if (num.tokenType === 'CHAPTER') return 0;
  if (num.tokenType === 'CHORUS') return 10.5;
  if (num.tokenType === 'MULTI_DECIMAL') {
    return 5 + Math.min(0.99, (num.depth - 1) * 0.1);
  }
  if (!num.hasParen) {
    switch (num.tokenType) {
      case 'CJK_UPPER': return 1;
      case 'STEM': return 2;
      case 'CJK_LOWER': return 3;
      case 'ROMAN_UPPER': return 4;
      case 'DECIMAL': return 5;
      case 'ALPHA_UPPER': return 7;
      case 'ALPHA_LOWER': return 8;
      case 'ROMAN_LOWER': return 9;
      case 'CIRCLED': return 15;
      case 'BULLET_SOLID': return 16;
      case 'BULLET_OPEN': return 17;
    }
  }
  switch (num.tokenType) {
    case 'CJK_LOWER': return 10;
    case 'CJK_UPPER':
    case 'STEM': return 11;
    case 'DECIMAL': return 12;
    case 'ALPHA_LOWER':
    case 'ALPHA_UPPER': return 13;
    case 'ROMAN_LOWER':
    case 'ROMAN_UPPER': return 14;
    default: return 15;
  }
}

function groupEmphasisRank(g: NumberingGroup): number {
  return (g.alignment !== 'center' ? 4 : 0) + (!g.isBold ? 2 : 0) + (!g.keepNext ? 1 : 0);
}

function groupRelativeFontSize(g: NumberingGroup): number {
  const base = g.bodyFontSize > 0 ? g.bodyFontSize : g.fontSize;
  return base <= 0 || g.fontSize <= 0 ? 0 : (g.fontSize - base) / base;
}

function compareGroupStyle(a: NumberingGroup, b: NumberingGroup): number {
  const indentDiff = a.leftIndent - b.leftIndent;
  if (Math.abs(indentDiff) > 0.5) return indentDiff;
  const fsDiff = groupRelativeFontSize(b) - groupRelativeFontSize(a);
  if (Math.abs(fsDiff) > 0.02) return fsDiff;
  return groupEmphasisRank(a) - groupEmphasisRank(b);
}

function compareGroupPriority(a: NumberingGroup, b: NumberingGroup): number {
  const priorDiff = getPriorRank(a.memberNumberings[0]) - getPriorRank(b.memberNumberings[0]);
  return priorDiff !== 0 ? priorDiff : compareGroupStyle(a, b);
}

interface InternalGroup {
  fp: StyleFingerprint;
  events: NumberedEvent[];
  firstParaIndex: number;
  isBullet: boolean;
}

function buildStyleGroups(events: readonly NumberedEvent[]): InternalGroup[] {
  const runs: InternalGroup[] = [];
  for (const ev of events) {
    const fp = toNumberingStyle(ev);
    const prev = runs[runs.length - 1];
    if (
      prev &&
      prev.events[prev.events.length - 1].index + 1 === ev.index &&
      isStyleCompatible(prev.fp, fp, { strictGrouping: true })
    ) {
      prev.events.push(ev);
      mergeWildcardFonts(prev.fp, fp);
    } else {
      runs.push({ fp, events: [ev], firstParaIndex: ev.index, isBullet: ev.numbering.isBullet });
    }
  }

  const groups: InternalGroup[] = [];
  for (const run of runs) {
    const target = groups.find((g) => isStyleCompatible(g.fp, run.fp, { strictGrouping: true }));
    if (target) {
      target.events.push(...run.events);
      mergeWildcardFonts(target.fp, run.fp);
    } else {
      groups.push(run);
    }
  }

  return groups.sort((a, b) => a.firstParaIndex - b.firstParaIndex);
}

function edgeKey(u: number, v: number): string {
  return `${u}->${v}`;
}

function canReach(start: number, target: number, adj: ReadonlyMap<number, Set<number>>): boolean {
  const visited = new Set<number>([start]);
  const stack = [start];
  while (stack.length > 0) {
    const curr = stack.pop()!;
    for (const next of adj.get(curr) ?? []) {
      if (next === target) return true;
      if (!visited.has(next)) {
        visited.add(next);
        stack.push(next);
      }
    }
  }
  return false;
}

function buildAdjacency(
  nodeCount: number,
  edges: ReadonlyMap<string, { u: number; v: number; weight: number }>
): Map<number, Set<number>> {
  const adj = new Map<number, Set<number>>();
  for (let i = 0; i < nodeCount; i++) adj.set(i, new Set());
  for (const e of edges.values()) adj.get(e.u)!.add(e.v);
  return adj;
}

/** 找出環上邊並反覆移除最小 (weight, firstPara(u), firstPara(v)) 至無環 */
function breakCyclesToDag(
  nodeCount: number,
  edges: Map<string, { u: number; v: number; weight: number }>,
  firstPara: readonly number[]
): void {
  // ponytail: O(|V|*|E|^2) 斷環，群組數通常 < 30；若出現數百樣式群組再換 Tarjan SCC
  while (true) {
    const adj = buildAdjacency(nodeCount, edges);
    let weakestKey: string | null = null;
    let weakestWeight = Infinity;
    let weakestU = Infinity;
    let weakestV = Infinity;

    for (const [k, e] of edges) {
      if (!canReach(e.v, e.u, adj)) continue;
      const isWeaker =
        e.weight < weakestWeight ||
        (e.weight === weakestWeight && firstPara[e.u] < weakestU) ||
        (e.weight === weakestWeight && firstPara[e.u] === weakestU && firstPara[e.v] < weakestV);
      if (isWeaker) {
        weakestKey = k;
        weakestWeight = e.weight;
        weakestU = firstPara[e.u];
        weakestV = firstPara[e.v];
      }
    }

    if (weakestKey === null) break;
    edges.delete(weakestKey);
  }
}

/**
 * 深模組入口：一次執行「編號辨認（M1 階段一）＋層次確認（M1 階段二＋三）」，
 * 確保 `items` 索引與 `NumberedEvent.index` 一致，供 pipeline 與測試共用同一個 seam。
 */
export function analyzeNumberingHierarchy(
  items: readonly NumberingInputItem[],
  category: DocCategory = 'prose'
): NumberingAnalysis {
  const numberings = detectNumberings(items, category);
  const events: NumberedEvent[] = [];
  for (let index = 0; index < items.length; index++) {
    const numbering = numberings[index];
    if (numbering) events.push({ index, numbering, hint: items[index].hint });
  }
  return { numberings, hierarchy: inferNumberingHierarchy(events) };
}

/**
 * 階段二＋三 B：無 AI 編號層次確認。
 * 實作樣式結構分群 → 多證據建圖（遞增夾帶重置／原生多層次／多層數字深度）→ 去環 DAG → 連通分量拓樸分層 → 先驗權重／樣式回退。
 */
export function inferNumberingHierarchy(
  events: readonly NumberedEvent[]
): NumberingHierarchyResult {
  if (events.length === 0) {
    return { levels: new Map(), groups: [], chains: [], isolatedGroupIds: [] };
  }

  const internalGroups = buildStyleGroups(events);
  const n = internalGroups.length;
  const firstPara = internalGroups.map((g) => g.firstParaIndex);

  const indexToGroup = new Map<number, number>();
  internalGroups.forEach((g, gIdx) => {
    for (const ev of g.events) indexToGroup.set(ev.index, gIdx);
  });

  const edges = new Map<string, { u: number; v: number; weight: number }>();
  const setEdge = (u: number, v: number, weight: number, upgrade = false) => {
    if (u === v) return;
    const k = edgeKey(u, v);
    const existing = edges.get(k);
    if (!existing || (upgrade && weight > existing.weight)) {
      edges.set(k, { u, v, weight });
    }
  };

  // --- 證據 1：遞增夾帶重置（含中層阻斷清除） ---
  const lastPos = new Map<number, number>();
  const lastNum = new Map<number, ParsedNumbering>();
  const pairCont = new Map<string, boolean>();
  const prevB = new Map<string, ParsedNumbering>();
  const resets = new Map<string, number>();
  const conts = new Map<string, number>();

  const orderedEvents = [...events].sort((a, b) => a.index - b.index);
  for (let pos = 0; pos < orderedEvents.length; pos++) {
    const ev = orderedEvents[pos];
    const gk = indexToGroup.get(ev.index)!;
    const num = ev.numbering;
    const prev = lastNum.get(gk);
    const isCont = Boolean(prev && num.interval === prev.interval && num.value > prev.value);

    // 中層阻斷清除：避免祖父層誤歸因
    if (isCont) {
      const gkLastPos = lastPos.get(gk)!;
      for (const [other, otherPos] of lastPos) {
        if (other !== gk && otherPos > gkLastPos) {
          for (const key of Array.from(pairCont.keys())) {
            if (key.startsWith(`${other}->`)) pairCont.set(key, false);
          }
        }
      }
    }

    for (const b of lastPos.keys()) {
      if (b !== gk) pairCont.set(edgeKey(gk, b), isCont);
    }

    for (const a of lastPos.keys()) {
      if (a === gk) continue;
      const pk = edgeKey(a, gk);
      if (pairCont.get(pk) !== true) continue;
      const prevForPair = prevB.get(pk);
      if (num.isBullet || num.value === 1 || (prevForPair && num.value <= prevForPair.value)) {
        resets.set(pk, (resets.get(pk) ?? 0) + 1);
      } else {
        conts.set(pk, (conts.get(pk) ?? 0) + 1);
      }
      pairCont.set(pk, false);
      prevB.set(pk, num);
    }

    lastPos.set(gk, pos);
    lastNum.set(gk, num);
  }

  for (const [pk, resetCount] of resets) {
    if (resetCount <= 0 || resetCount <= (conts.get(pk) ?? 0)) continue;
    const [u, v] = pk.split('->').map(Number);
    // 禁止項目符號成為有序編號的父層
    if (internalGroups[u].isBullet && !internalGroups[v].isBullet) continue;
    setEdge(u, v, resetCount);
  }

  // --- 證據 2：原生多層次清單結構（權重 10^6） ---
  const ilvlsByNumId = new Map<string, Set<number>>();
  const multiLevelNumIds = new Set<string>();
  for (const ev of events) {
    const { nativeNumId, nativeIlvl, nativeIsMultiLevel } = ev.numbering;
    if (nativeNumId === undefined || nativeIlvl === undefined) continue;
    let set = ilvlsByNumId.get(nativeNumId);
    if (!set) {
      set = new Set();
      ilvlsByNumId.set(nativeNumId, set);
    }
    set.add(nativeIlvl);
    if (nativeIsMultiLevel || nativeIlvl > 0 || set.size >= 2) multiLevelNumIds.add(nativeNumId);
  }

  const groupMl = new Map<number, { numId: string; ilvl: number }>();
  internalGroups.forEach((g, gIdx) => {
    const first = g.events[0].numbering;
    if (
      first.nativeNumId !== undefined &&
      first.nativeIlvl !== undefined &&
      multiLevelNumIds.has(first.nativeNumId) &&
      g.events.every((ev) => ev.numbering.nativeNumId === first.nativeNumId && ev.numbering.nativeIlvl === first.nativeIlvl)
    ) {
      groupMl.set(gIdx, { numId: first.nativeNumId, ilvl: first.nativeIlvl });
    }
  });
  for (const [u, mu] of groupMl) {
    for (const [v, mv] of groupMl) {
      if (u !== v && mu.numId === mv.numId && mu.ilvl < mv.ilvl) {
        setEdge(u, v, STRONG_EDGE_WEIGHT, true);
      }
    }
  }

  // --- 證據 3：多層數字語法深度（權重 10^6） ---
  if (internalGroups.some((g) => g.events[0].numbering.tokenType === 'MULTI_DECIMAL')) {
    const depths = new Map<number, number>();
    internalGroups.forEach((g, gIdx) => {
      const first = g.events[0].numbering;
      if (first.tokenType === 'DECIMAL' && !first.hasParen) depths.set(gIdx, 1);
      else if (first.tokenType === 'MULTI_DECIMAL') depths.set(gIdx, first.depth);
    });
    for (const [u, du] of depths) {
      for (const [v, dv] of depths) {
        if (du < dv) setEdge(u, v, STRONG_EDGE_WEIGHT, true);
      }
    }
  }

  // --- 去環成 DAG 與連通分量拓樸分層 ---
  breakCyclesToDag(n, edges, firstPara);

  const adj = buildAdjacency(n, edges);
  const undirected = new Map<number, Set<number>>();
  for (let i = 0; i < n; i++) undirected.set(i, new Set());
  for (const e of edges.values()) {
    undirected.get(e.u)!.add(e.v);
    undirected.get(e.v)!.add(e.u);
  }

  const visited = new Set<number>();
  const rawComponents: number[][] = [];
  for (let i = 0; i < n; i++) {
    if (visited.has(i)) continue;
    const comp: number[] = [];
    const stack = [i];
    visited.add(i);
    while (stack.length > 0) {
      const curr = stack.pop()!;
      comp.push(curr);
      for (const nb of undirected.get(curr)!) {
        if (!visited.has(nb)) {
          visited.add(nb);
          stack.push(nb);
        }
      }
    }
    comp.sort((a, b) => firstPara[a] - firstPara[b]);
    rawComponents.push(comp);
  }

  const groups: NumberingGroup[] = internalGroups.map((g, gIdx) => {
    const firstEv = g.events[0];
    const fontSize = g.events.find((e) => e.hint?.fontSize !== undefined)?.hint?.fontSize ?? 0;
    const bodyFontSize =
      g.events.find((e) => e.hint?.bodyFontSize !== undefined)?.hint?.bodyFontSize ?? fontSize;
    const leftIndent =
      g.events.find((e) => e.hint?.leftIndent !== undefined)?.hint?.leftIndent ??
      firstEv.numbering.indentSlot * 12;
    return {
      id: `g-${String(gIdx + 1).padStart(3, '0')}`,
      sig: firstEv.numbering.sig,
      isBullet: g.isBullet,
      firstParaIndex: g.firstParaIndex,
      memberIndices: g.events.map((ev) => ev.index),
      memberNumberings: g.events.map((ev) => ev.numbering),
      topoDepth: 0,
      level: 1,
      isolated: undirected.get(gIdx)!.size === 0,
      leftIndent,
      fontSize,
      bodyFontSize,
      alignment: firstEv.hint?.alignment,
      isBold: Boolean(firstEv.hint?.isBold),
      keepNext: Boolean(firstEv.hint?.keepNext),
    };
  });

  const chains: HierarchyChain[] = [];
  const isolatedGroupIds: string[] = [];

  for (const comp of rawComponents) {
    if (comp.length === 1 && undirected.get(comp[0])!.size === 0) {
      isolatedGroupIds.push(groups[comp[0]].id);
      continue;
    }

    const compSet = new Set(comp);
    const inDeg = new Map<number, number>(comp.map((v) => [v, 0]));
    for (const e of edges.values()) {
      if (compSet.has(e.u) && compSet.has(e.v)) inDeg.set(e.v, inDeg.get(e.v)! + 1);
    }

    const ready = comp.filter((v) => inDeg.get(v) === 0).sort((a, b) => firstPara[a] - firstPara[b]);
    const depth = new Map<number, number>(ready.map((v) => [v, 0]));
    while (ready.length > 0) {
      const u = ready.shift()!;
      const du = depth.get(u)!;
      for (const v of adj.get(u)!) {
        if (!compSet.has(v)) continue;
        depth.set(v, Math.max(depth.get(v) ?? 0, du + 1));
        const nextDeg = inDeg.get(v)! - 1;
        inDeg.set(v, nextDeg);
        if (nextDeg === 0) {
          ready.push(v);
          ready.sort((a, b) => firstPara[a] - firstPara[b]);
        }
      }
    }

    let maxDepth = 0;
    for (const v of comp) {
      const d = depth.get(v) ?? 0;
      groups[v].topoDepth = d;
      if (d > maxDepth) maxDepth = d;
    }

    const layers: string[][] = [];
    const steps: number[] = [];
    const layerNodes: number[][] = [];
    for (let d = 0; d <= maxDepth; d++) {
      const nodes = comp.filter((v) => (depth.get(v) ?? 0) === d).sort((a, b) => firstPara[a] - firstPara[b]);
      layerNodes.push(nodes);
      layers.push(nodes.map((v) => groups[v].id));
      if (d === 0) {
        steps.push(1);
        continue;
      }
      let minStep = Infinity;
      for (const u of layerNodes[d - 1]) {
        const mu = groupMl.get(u);
        if (!mu) continue;
        for (const v of nodes) {
          const mv = groupMl.get(v);
          if (mv && mv.numId === mu.numId && edges.has(edgeKey(u, v))) {
            minStep = Math.min(minStep, mv.ilvl - mu.ilvl);
          }
        }
      }
      steps.push(minStep === Infinity ? 1 : Math.max(1, minStep));
    }

    chains.push({ groupIds: comp.map((v) => groups[v].id), layers, steps });
  }

  // --- 全域相對層級分配（嚴格遵守 DAG 邊 u < v，平行與獨立群組以先驗權重與樣式回退） ---
  if (chains.length === 1 && isolatedGroupIds.length === 0) {
    for (const g of groups) g.level = g.topoDepth + 1;
  } else {
    const orderByPrior = [...Array(n).keys()].sort((a, b) => compareGroupPriority(groups[a], groups[b]));
    const assigned = new Map<number, number>();

    if (chains.length === 0) {
      let currentLevel = 0;
      let prevIdx = -1;
      for (const idx of orderByPrior) {
        const currPrior = getPriorRank(groups[idx].memberNumberings[0]);
        if (
          prevIdx === -1 ||
          currPrior !== getPriorRank(groups[prevIdx].memberNumberings[0]) ||
          compareGroupStyle(groups[prevIdx], groups[idx]) !== 0
        ) {
          currentLevel++;
        }
        assigned.set(idx, currentLevel);
        prevIdx = idx;
      }
    } else {
      const primaryChainIdx = chains.reduce(
        (best, c, idx) => (c.layers.length > chains[best].layers.length ? idx : best),
        0
      );
      const idToGroupIdx = new Map(groups.map((g, i) => [g.id, i]));
      const primaryPriorToLevel = new Map<number, number>();
      const tuples = new Map<number, readonly [number, number]>();

      for (const gId of chains[primaryChainIdx].groupIds) {
        const idx = idToGroupIdx.get(gId)!;
        const lvl = groups[idx].topoDepth + 1;
        tuples.set(idx, [lvl, -1]);
        const prior = getPriorRank(groups[idx].memberNumberings[0]);
        if (!primaryPriorToLevel.has(prior)) primaryPriorToLevel.set(prior, lvl);
      }

      // 非錨點群組依 priorRank 對齊錨點或落入對應間隙，保留同間隙內不同先驗的順序
      for (const idx of orderByPrior) {
        if (tuples.has(idx)) continue;
        const prior = getPriorRank(groups[idx].memberNumberings[0]);
        const matched = primaryPriorToLevel.get(prior);
        if (matched !== undefined) {
          tuples.set(idx, [matched, -1]);
          continue;
        }
        let below = 0;
        let above = Infinity;
        for (const [p, l] of primaryPriorToLevel) {
          if (p < prior && l > below) below = l;
          if (p > prior && l < above) above = l;
        }
        const gap = above === Infinity ? below + 0.5 : below === 0 ? 0.5 : (below + above) / 2;
        tuples.set(idx, [gap, prior]);
      }

      const rankMap = compressTupleRanks(Array.from(tuples.values()));
      for (const [idx, tuple] of tuples) {
        assigned.set(idx, rankMap.get(`${tuple[0]}|${tuple[1]}`)!);
      }

      // 強制保證每條 DAG 邊 level[u] < level[v]
      let changed = true;
      let guard = 0;
      while (changed && guard++ < n * 2) {
        changed = false;
        for (const e of edges.values()) {
          const lu = assigned.get(e.u)!;
          const lv = assigned.get(e.v)!;
          if (lv <= lu) {
            assigned.set(e.v, lu + 1);
            changed = true;
          }
        }
      }

      const finalDistinct = Array.from(new Set(assigned.values())).sort((a, b) => a - b);
      const finalMap = new Map(finalDistinct.map((v, i) => [v, i + 1]));
      for (const [idx, val] of assigned) assigned.set(idx, finalMap.get(val)!);
    }

    for (let i = 0; i < n; i++) groups[i].level = assigned.get(i) ?? 1;
  }

  const levels = new Map<number, number>();
  for (const g of groups) {
    for (const memberIdx of g.memberIndices) levels.set(memberIdx, g.level);
  }
  return { levels, groups, chains, isolatedGroupIds };
}

function distributeRoundRobin(
  quotas: number[],
  remaining: number,
  order: readonly number[],
  limitAt: (i: number) => number
): void {
  let left = remaining;
  while (left > 0) {
    let progressed = false;
    for (const i of order) {
      if (left <= 0) break;
      if (quotas[i] < limitAt(i)) {
        quotas[i]++;
        left--;
        progressed = true;
      }
    }
    if (!progressed) break;
  }
}

/**
 * 供 M3 長文件 AI 編號層次確認使用（方案一：依樣式群組抽樣代表，避免抽樣過少）。
 * 優先挑選首筆、各區間（interval）重新起算的第一筆，以及均勻分散的成員。
 */
export function selectNumberingGroupSamples(
  groups: readonly NumberingGroup[],
  maxTotal = 80
): GroupSampleSelection[] {
  if (groups.length === 0 || maxTotal <= 0) return [];

  const baseTargets = groups.map((g) => Math.min(g.memberIndices.length, 5));
  const sumBase = baseTargets.reduce((a, b) => a + b, 0);

  let quotas: number[];
  if (groups.length >= maxTotal) {
    quotas = groups.map((_, i) => (i < maxTotal ? 1 : 0));
  } else if (sumBase <= maxTotal) {
    quotas = [...baseTargets];
    const docOrder = groups.map((_, i) => i);
    distributeRoundRobin(quotas, maxTotal - sumBase, docOrder, (i) =>
      Math.min(groups[i].memberIndices.length, 8)
    );
  } else {
    quotas = groups.map((g) => (g.memberIndices.length > 0 ? 1 : 0));
    const sizeOrder = groups
      .map((g, i) => ({ i, size: g.memberIndices.length }))
      .sort((a, b) => b.size - a.size)
      .map((x) => x.i);
    distributeRoundRobin(quotas, maxTotal - groups.length, sizeOrder, (i) => groups[i].memberIndices.length);
  }

  return groups.map((g, gi) => {
    const quota = Math.min(quotas[gi], g.memberIndices.length);
    const picked = new Set<number>();
    const total = g.memberIndices.length;

    if (quota > 0 && total > 0) {
      picked.add(0);
      let prevInterval = g.memberNumberings[0].interval;
      for (let k = 1; k < total && picked.size < quota; k++) {
        const currInterval = g.memberNumberings[k].interval;
        if (currInterval !== prevInterval) {
          picked.add(k);
          prevInterval = currInterval;
        }
      }
      if (picked.size < quota) {
        const step = total / quota;
        for (let s = 0; s < quota && picked.size < quota; s++) {
          picked.add(Math.min(total - 1, Math.floor(s * step)));
        }
      }
      for (let k = 0; k < total && picked.size < quota; k++) picked.add(k);
    }

    const sampleIndices = Array.from(picked)
      .sort((a, b) => a - b)
      .map((pos) => g.memberIndices[pos]);

    return {
      groupId: g.id,
      sig: g.sig,
      totalCount: total,
      memberIndices: [...g.memberIndices],
      sampleIndices,
    };
  });
}

export const SKIP_NUMBERING_ROLES = new Set([
  'noise',
  'toc',
  'code',
  'table',
  'footnote',
  'verse',
  'caption',
  'meta',
  'sidenote',
  'quote',
]);

/** 自已分析區塊建立／更新文件級樣式接續狀態（供分段續載與重開延續判斷） */
export function buildDocStyleState(
  blocks: readonly StructuredBlock[],
  prior?: DocStyleState,
  overwriteLevels = false
): DocStyleState {
  const headingStyleLevels: Record<string, number> = { ...(prior?.headingStyleLevels ?? {}) };
  const numberedStyleLevels: Record<string, { level: number; sig: string }> = {
    ...(prior?.numberedStyleLevels ?? {}),
  };
  let bodyFontSize = prior?.bodyFontSize;
  const gapRatios: number[] = [];

  for (const b of blocks) {
    if (!b.style) continue;
    if (bodyFontSize === undefined && b.style.bodyFontSize !== undefined) {
      bodyFontSize = b.style.bodyFontSize;
    }
    if (b.role === 'body' && !b.skipped && b.style.gapBeforeRatio !== undefined) {
      gapRatios.push(b.style.gapBeforeRatio);
    }
    if (b.skipped || b.level === undefined) continue;
    if (b.role === 'heading') {
      const k = computeStyleKey(b.style, 'heading');
      if (overwriteLevels || headingStyleLevels[k] === undefined) headingStyleLevels[k] = b.level;
    } else if (b.role === 'numbered' && b.numbering) {
      const k = computeStyleKey({ ...b.style, numberingSig: b.numbering.sig }, 'numbered');
      if (overwriteLevels || numberedStyleLevels[k] === undefined) {
        numberedStyleLevels[k] = { level: b.level, sig: b.numbering.sig };
      }
    }
  }

  let medianGapRatio = prior?.medianGapRatio;
  if (medianGapRatio === undefined && gapRatios.length > 0) {
    const sorted = [...gapRatios].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    medianGapRatio = Math.round(sorted[mid] * 100) / 100;
  }

  return {
    ...(bodyFontSize !== undefined ? { bodyFontSize } : {}),
    ...(medianGapRatio !== undefined ? { medianGapRatio } : {}),
    headingStyleLevels,
    numberedStyleLevels,
  };
}

/**
 * 統一跨格式結構分析入口：
 * 1. 依文件（或逐頁）類別執行編號辨認與 DAG 層次確認，命中者轉為 `numbered`（含 `numbering` 中繼與 `level`）。
 * 2. 剩餘 `heading` 區塊依原生層級或視覺字級／對齊／粗細／字體／顏色確認 `level`。
 * 3. 若傳入 `priorStyleState`（分段續載），優先沿用既有樣式鍵對應之層級，避免跨 chunk 漂移。
 * 4. 非結構角色清除 `level`、`ruleLevel`、`numbering`。
 */
export function analyzeDocumentStructure(
  blocks: readonly StructuredBlock[],
  hints: readonly (BlockLayoutHint | undefined)[] | undefined,
  fallbackCategory: DocCategory = 'prose',
  pageCategories?: Record<number, DocCategory>,
  priorStyleState?: DocStyleState
): StructuredBlock[] {
  if (blocks.length === 0) return [];

  const indicesByCat = new Map<DocCategory, number[]>();
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const cat =
      (pageCategories && b.pageNumber !== undefined ? pageCategories[b.pageNumber] : undefined) ??
      fallbackCategory;
    const list = indicesByCat.get(cat);
    if (list) list.push(i);
    else indicesByCat.set(cat, [i]);
  }

  const numberedByIdx = new Map<number, { meta: ParsedNumbering; level: number }>();
  const headingLevelByIdx = new Map<number, number>();
  const demotedHeadingIdxs = new Set<number>();

  for (const [cat, idxs] of indicesByCat) {
    const subItems = idxs.map((idx) => ({
      text: blocks[idx].text,
      skip: SKIP_NUMBERING_ROLES.has(blocks[idx].role),
      hint: hints?.[idx] ?? blocks[idx].style,
    }));
    const { numberings, hierarchy } = analyzeNumberingHierarchy(subItems, cat);

    const headingItems: HeadingInputItem[] = [];
    for (let pos = 0; pos < idxs.length; pos++) {
      const origIdx = idxs[pos];
      const num = numberings[pos];
      const hint = hints?.[origIdx] ?? blocks[origIdx].style;
      if (num) {
        const priorNum = priorStyleState?.numberedStyleLevels[
          computeStyleKey({ ...(hint ?? {}), numberingSig: num.sig }, 'numbered')
        ];
        numberedByIdx.set(origIdx, {
          meta: num,
          level: priorNum?.level ?? hierarchy.levels.get(pos) ?? 1,
        });
      } else if (blocks[origIdx].role === 'heading') {
        if (
          (hint?.explicitHeadingLevel ?? 0) < 1 &&
          isFakeHeading(blocks[origIdx].text, hint?.fontSize, hint?.bodyFontSize)
        ) {
          demotedHeadingIdxs.add(origIdx);
          continue;
        }
        const hKey = computeStyleKey(hint, 'heading');
        const priorHeadingLvl = priorStyleState?.headingStyleLevels[hKey];
        if (priorHeadingLvl !== undefined) {
          headingLevelByIdx.set(origIdx, priorHeadingLvl);
        } else {
          headingItems.push({ index: origIdx, text: blocks[origIdx].text, hint });
        }
      }
    }

    const hLevels = assignHeadingLevels(headingItems);
    for (const [origIdx, lvl] of hLevels) headingLevelByIdx.set(origIdx, lvl);
  }

  // F2 標題修法（2027-01-02 量測 155 頁簡體書：全書單一字級 14pt、
  // 全行粗體，字級／粗體標題訊號不存在，章名僅判 numbered、節小標
  // 全落 body，heading 為 0）：
  // 1. 章節編號（第X章／節／Chapter…）在 prose／academic／slides
  //    升 heading（保留 numbering 中繼供層級接續）；bible_outline／
  //    sheet_music 的編號階層是其本體，不升。
  // 2. 文件完全無 heading 種子（字級訊號缺席）時，prose 短行小標
  //    以「大前距＋短行＋無句末標點＋後接長正文」升 heading L2
  //    （量測該書 102 候選樣本皆為真小標）；已有 heading 的文件
  //    不啟用，避免干擾既有字級判定。
  const categoryByIdx = new Map<number, DocCategory>();
  for (const [cat, idxs] of indicesByCat) {
    for (const idx of idxs) categoryByIdx.set(idx, cat);
  }
  const CHAPTER_HEADING_CATEGORIES = new Set<DocCategory>([
    'prose',
    'academic',
    'slides',
  ]);
  const isChapterHeading = (idx: number): boolean => {
    const hit = numberedByIdx.get(idx);
    return Boolean(
      hit &&
        hit.meta.tokenType === 'CHAPTER' &&
        !blocks[idx].skipped &&
        CHAPTER_HEADING_CATEGORIES.has(categoryByIdx.get(idx) ?? fallbackCategory),
    );
  };
  const hasChapterHeading = blocks.some((_, idx) => isChapterHeading(idx));
  const gapSubheadIdxs = new Set<number>();
  // 閘門：無「視覺標題種子」才啟用。章節編號標題（量測書 27 章名
  // 在 Clean 已判 heading）不算種子——它們存在不代表節小標已被
  // 字級訊號抓到；任一非章編號 heading 種子存在即代表字級訊號
  // 正常工作，不干擾既有判定。
  const hasVisualHeadingSeed = blocks.some(
    (b, idx) =>
      b.role === 'heading' &&
      !b.skipped &&
      numberedByIdx.get(idx)?.meta.tokenType !== 'CHAPTER',
  );
  if (!hasVisualHeadingSeed) {
    const bodyGaps = blocks
      .filter(
        (b, idx) =>
          b.role === 'body' &&
          !b.skipped &&
          (categoryByIdx.get(idx) ?? fallbackCategory) === 'prose' &&
          b.style?.gapBeforeRatio !== undefined,
      )
      .map((b) => b.style!.gapBeforeRatio!)
      .sort((a, b) => a - b);
    if (bodyGaps.length >= 10) {
      const medianGap = bodyGaps[Math.floor(bodyGaps.length / 2)];
      // 門檻：至少典型段距（中位數，量測書段距 4.41／中位數 4.36，
      // 小標前距同為段距而非倍數）且至少 3.2 倍字級；中位數貢獻
      // 上限 4.4，避免大行距文件把小標全擋下
      const gapThreshold = Math.max(3.2, Math.min(medianGap, 4.4));
      for (let idx = 0; idx < blocks.length; idx++) {
        const block = blocks[idx];
        if (
          block.role !== 'body' ||
          block.skipped ||
          numberedByIdx.has(idx) ||
          (categoryByIdx.get(idx) ?? fallbackCategory) !== 'prose'
        ) {
          continue;
        }
        const text = block.text.trim();
        if (text.length < 2 || text.length > 30) continue;
        if (/[。！？；，、：:,.!?;]$/.test(text)) continue;
        if (!/[\u3400-\u9FFF]{2,}|[A-Za-z]{3,}/.test(text)) continue;
        if (/^(?:目\s*[錄录]|讀經\s*[:：]|读经\s*[:：])/.test(text)) continue;
        if (/^\S{1,4}\s*\d+:\d+/.test(text)) continue;
        if ((block.style?.gapBeforeRatio ?? 0) < gapThreshold) continue;
        const next = blocks.slice(idx + 1).find((b) => !b.skipped);
        if (!next || next.text.trim().length <= 30) continue;
        gapSubheadIdxs.add(idx);
      }
    }
  }

  return blocks.map((block, idx) => {
    const numHit = numberedByIdx.get(idx);
    if (numHit) {
      const { meta, level } = numHit;
      const nextStyle = block.style ? { ...block.style, numberingSig: meta.sig } : undefined;
      const chapterHeading = isChapterHeading(idx);
      return {
        ...block,
        role: chapterHeading ? ('heading' as const) : ('numbered' as const),
        ruleRole: chapterHeading ? ('heading' as const) : ('numbered' as const),
        level,
        ruleLevel: level,
        levelSource: 'rule' as const,
        numbering: toBlockNumberingMeta(meta),
        ...(nextStyle ? { style: nextStyle } : {}),
      };
    }

    if (gapSubheadIdxs.has(idx)) {
      const level = hasChapterHeading ? 2 : 1;
      const next: StructuredBlock = {
        ...block,
        role: 'heading',
        ruleRole: 'heading',
        level,
        ruleLevel: level,
        levelSource: 'rule',
      };
      delete next.numbering;
      delete next.levelConfidence;
      return next;
    }

    if (demotedHeadingIdxs.has(idx)) {
      const next: StructuredBlock = { ...block, role: 'body', ruleRole: 'body' };
      delete next.level;
      delete next.ruleLevel;
      delete next.levelSource;
      delete next.levelConfidence;
      delete next.numbering;
      return next;
    }

    const hLevel = headingLevelByIdx.get(idx);
    if (hLevel !== undefined) {
      const next: StructuredBlock = {
        ...block,
        role: 'heading',
        ruleRole: 'heading',
        level: hLevel,
        ruleLevel: hLevel,
        levelSource: 'rule',
      };
      delete next.numbering;
      delete next.levelConfidence;
      return next;
    }

    if (block.role === 'numbered' || block.level !== undefined || block.numbering !== undefined) {
      const nextRole = block.role === 'numbered' ? 'body' : block.role;
      const nextRuleRole = block.ruleRole === 'numbered' ? 'body' : block.ruleRole;
      const next: StructuredBlock = { ...block, role: nextRole, ruleRole: nextRuleRole };
      delete next.level;
      delete next.ruleLevel;
      delete next.levelSource;
      delete next.levelConfidence;
      delete next.numbering;
      return next;
    }

    return block;
  });
}

/**
 * Structure 半段（M1 階段拆分，D-S1）：跨格式結構分析
 * （編號 DAG／標題分層／沿用 priorStyleState）＋結構化後處理
 * （經文綱目序號補空白）。輸入為 Clean 半段產出與其對齊提示。
 */
export function structureCleanedBlocks(
  cleanedBlocks: readonly StructuredBlock[],
  alignedHints: readonly (BlockLayoutHint | undefined)[] | undefined,
  fallbackCategory: DocCategory = 'prose',
  pageCategories?: Record<number, DocCategory>,
  priorStyleState?: DocStyleState
): StructuredBlock[] {
  return ensureBibleHeadingSpaces(
    analyzeDocumentStructure(
      cleanedBlocks,
      alignedHints,
      fallbackCategory,
      pageCategories,
      priorStyleState
    ),
    fallbackCategory,
    pageCategories
  );
}

/**
 * 單一跨格式區塊結構化入口（消除四處重複呼叫與順序漂移）：
 * Clean 階段（core/clean 宣告式步驟清單，M3 收攏）串接 Structure 半段
 * （structureCleanedBlocks）。舊路徑呼叫端維持此入口；階段鏈分別呼叫兩半段。
 */
export function structureBlocks(
  rawBlocks: readonly StructuredBlock[],
  rawHints: readonly (BlockLayoutHint | undefined)[] | undefined,
  fallbackCategory: DocCategory = 'prose',
  pageCategories?: Record<number, DocCategory>,
  priorStyleState?: DocStyleState,
  options?: { onDegradation?: (d: Degradation) => void }
): { blocks: StructuredBlock[]; alignedHints: (BlockLayoutHint | undefined)[] } {
  const cleaned = runCleanSteps(rawBlocks, rawHints, fallbackCategory, pageCategories, options);
  const blocks = structureCleanedBlocks(
    cleaned.blocks,
    cleaned.alignedHints,
    fallbackCategory,
    pageCategories,
    priorStyleState
  );
  return { blocks, alignedHints: cleaned.alignedHints };
}
