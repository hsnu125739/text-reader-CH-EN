/**
 * 閱讀 session 衍生資料（A3 自 ReaderView 抽出）：純函數、零 IO，
 * ReaderView 以 useMemo 呼叫、只負責呈現；衍生規則（待確認佇列分組、
 * PUA 彙總簽章、目前區塊、待載分段）集中於此，F1 搜尋／F2 書籤的
 * 定位解析亦將複用本檔的句↔區塊對照。
 */
import type { DocumentRecord, SegmentMeta, SentenceItem } from '@reader/shared';
import { getBlockFlagGroup, getReviewQueueBlocks } from '../../core/confidence';
import { collectPuaGlyphs, type PuaGlyphInfo } from '../../core/pua';

export type { PuaGlyphInfo };

/** PUA 字元清單（造字對話框用） */
export function derivePuaGlyphs(doc: DocumentRecord): PuaGlyphInfo[] {
  return collectPuaGlyphs(doc.blocks);
}
import type { PersistedBlock } from '../../domain/types';

/** 區塊 → 其句子（含全域句序 pos）對照 */
export type SentencesByBlock = Map<string, Array<{ item: SentenceItem; pos: number }>>;

export function deriveSentencesByBlock(
  sentences: readonly SentenceItem[],
): SentencesByBlock {
  const map: SentencesByBlock = new Map();
  sentences.forEach((item, pos) => {
    const list = map.get(item.blockId);
    if (list) list.push({ item, pos });
    else map.set(item.blockId, [{ item, pos }]);
  });
  return map;
}

/** PUA banner 彙總（PuaBanner 純呈現，簽章供忽略狀態比對） */
export interface PuaSummary {
  total: number;
  unmappedTotal: number;
  mapped: number;
  autoApplied: number;
  unmapped: number;
  suggested: number;
  unmappedKey: string;
  appliedKey: string;
}

export function derivePuaSummary(doc: DocumentRecord): PuaSummary {
  const puaGlyphs = collectPuaGlyphs(doc.blocks);
  let total = 0;
  let unmappedTotal = 0;
  let mapped = 0;
  let autoApplied = 0;
  let suggested = 0;
  const allCodes: string[] = [];
  const unmappedCodes: string[] = [];
  for (const g of puaGlyphs) {
    total += g.count;
    allCodes.push(g.codePoint);
    const mappedVal = doc.glyphMap?.[g.char]?.trim();
    const sugBest = doc.glyphSuggestions?.[g.char]?.best;
    if (mappedVal) {
      mapped++;
      if (sugBest) autoApplied++;
    } else {
      unmappedTotal += g.count;
      unmappedCodes.push(g.codePoint);
      if (sugBest) suggested++;
    }
  }
  allCodes.sort();
  unmappedCodes.sort();
  return {
    total,
    unmappedTotal,
    mapped,
    autoApplied,
    unmapped: puaGlyphs.length - mapped,
    suggested,
    unmappedKey: unmappedCodes.join(','),
    appliedKey: `applied:${allCodes.join(',')}`,
  };
}

/** 待確認佇列三視圖（全部／判斷／結構），分組規則在 core/confidence */
export interface ReviewQueues {
  all: PersistedBlock[];
  judgment: PersistedBlock[];
  structure: PersistedBlock[];
  idSet: Set<string>;
}

export function deriveReviewQueues(blocks: readonly PersistedBlock[]): ReviewQueues {
  const all = getReviewQueueBlocks(blocks);
  return {
    all,
    judgment: all.filter((b) => getBlockFlagGroup(b) === 'judgment'),
    structure: all.filter((b) => getBlockFlagGroup(b) === 'structure'),
    idSet: new Set(all.map((b) => b.id)),
  };
}

/** 目前播放句所在區塊 index（無目前句回 0，與抽出前相同） */
export function deriveCurrentBlockIndex(
  doc: Pick<DocumentRecord, 'blocks' | 'sentences'>,
  currentSentenceIndex: number,
): number {
  const currentSentence = doc.sentences[currentSentenceIndex];
  if (!currentSentence) return 0;
  const idx = doc.blocks.findIndex((b) => b.id === currentSentence.blockId);
  return idx >= 0 ? idx : 0;
}

/** 分段續載進度（pending 清單／下一段／已解析段數） */
export interface SegmentProgress {
  pending: SegmentMeta[];
  nextPending: SegmentMeta | null;
  parsedCount: number;
  totalCount: number;
}

export function deriveSegmentProgress(doc: DocumentRecord): SegmentProgress {
  const pending = (doc.segments ?? []).filter((c) => c.parseStatus === 'pending');
  return {
    pending,
    nextPending: pending[0] ?? null,
    parsedCount: (doc.segments?.length ?? 0) - pending.length,
    totalCount: doc.segments?.length ?? 0,
  };
}
