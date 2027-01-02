import type {
  DocumentRecord,
  ProgressAnchor,
} from '@reader/shared';

/**
 * 進度語意錨點（C-165/Q-15）：{blockAnchor, sentenceOrdinal, sentenceHash}。
 * lastSentenceIndex 僅為快取、不雙寫權威值；恢復時先以錨點定位，
 * 找不到退最接近位置（同區塊第一句→hash 命中句→index 快取夾限）。
 * 純函數、零 IO，供 repository 與 App 共用。
 */

/** 正規化後句子文字的 FNV-1a hash（穩定、無相依，僅供錨點比對非安全用途） */
export function sentenceHash(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function clampIndex(value: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(Math.floor(value), max));
}

/** 由完整文件與句子 index 衍生語意錨點；無句子時回傳 undefined */
export function deriveProgressAnchor(
  doc: Pick<DocumentRecord, 'blocks' | 'sentences'>,
  sentenceIndex: number,
): ProgressAnchor | undefined {
  if (doc.sentences.length === 0) return undefined;
  const clamped = clampIndex(sentenceIndex, doc.sentences.length - 1);
  const sentence = doc.sentences[clamped];
  const block = doc.blocks.find((b) => b.id === sentence.blockId);
  const blockAnchor = block?.anchor ?? sentence.blockId;
  let sentenceOrdinal = 0;
  for (let i = 0; i < clamped; i++) {
    if (doc.sentences[i].blockId === sentence.blockId) sentenceOrdinal += 1;
  }
  return { blockAnchor, sentenceOrdinal, sentenceHash: sentenceHash(sentence.text) };
}

/**
 * 以錨點在（可能已重建句子的）完整文件中恢復 index：
 * 1. blockAnchor 命中區塊 → 該區塊第 sentenceOrdinal 句（hash 相符優先，序號夾限）；
 * 2. 區塊不存在 → 全文找 sentenceHash 命中句；
 * 3. 皆無 → index 快取夾限（fallbackIndex）。
 */
export function resolveProgressAnchor(
  doc: Pick<DocumentRecord, 'blocks' | 'sentences'>,
  anchor: ProgressAnchor | undefined,
  fallbackIndex: number,
): number {
  const total = doc.sentences.length;
  if (total === 0) return 0;
  const fallback = clampIndex(fallbackIndex, total - 1);
  if (!anchor) return fallback;

  const block = doc.blocks.find((b) => (b.anchor ?? b.id) === anchor.blockAnchor);
  if (block) {
    const inBlock: number[] = [];
    doc.sentences.forEach((s, i) => {
      if (s.blockId === block.id) inBlock.push(i);
    });
    if (inBlock.length > 0) {
      const ordinal = clampIndex(anchor.sentenceOrdinal, inBlock.length - 1);
      // 序號句 hash 相符優先（同區塊重複句不跳回第一句）；不符才以 hash 在區塊內找
      if (sentenceHash(doc.sentences[inBlock[ordinal]].text) === anchor.sentenceHash) {
        return inBlock[ordinal];
      }
      const hashHit = inBlock.find(
        (i) => sentenceHash(doc.sentences[i].text) === anchor.sentenceHash,
      );
      return hashHit ?? inBlock[ordinal];
    }
  }

  const globalHit = doc.sentences.findIndex(
    (s) => sentenceHash(s.text) === anchor.sentenceHash,
  );
  return globalHit >= 0 ? globalHit : fallback;
}
