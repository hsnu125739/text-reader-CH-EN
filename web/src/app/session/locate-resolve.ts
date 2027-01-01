/**
 * 定位目標解析（F1 搜尋跳轉／F2 書籤共用，A3 locate 型別的實作端）：
 * 純函數、零 IO，把 sentence／block／anchor 三種目標解析為實際
 * 句子 index＋捲動對齊區塊 id；播放／定位與捲動呈現由 controller
 * 與 ReaderView 分別執行，本檔只負責「落在哪一句」。
 */
import type { DocumentRecord } from '@reader/shared';
import { resolveProgressAnchor } from '../../domain/progress-anchor';
import type { SessionLocateResult, SessionLocateTarget } from './locate';

type LocatableDoc = Pick<DocumentRecord, 'blocks' | 'sentences' | 'lastSentenceIndex'>;

/**
 * 解析定位目標；文件無任何句子（無可定位落點）或 block 目標不存在時
 * 回 null（呼叫端不動作、不假裝成功）。
 * - sentence：index 夾限至文件句數範圍，區塊為該句所屬區塊。
 * - block：該區塊第一句；區塊無句子（已跳過／無可朗讀內容）時落其後
 *   第一句（無則最後一句），捲動區塊仍為目標區塊本身。
 * - anchor：以進度語意錨點 resolve（重建句子後仍可定位，C-165），
 *   fallback 為目標自帶 index 快取（F2 書籤），未給退文件進度快取。
 */
export function resolveLocateTarget(
  doc: LocatableDoc,
  target: SessionLocateTarget,
): SessionLocateResult | null {
  const total = doc.sentences.length;
  if (total === 0) return null;
  const clamp = (index: number) => Math.max(0, Math.min(index, total - 1));

  switch (target.kind) {
    case 'sentence': {
      const sentenceIndex = clamp(target.sentenceIndex);
      return { sentenceIndex, blockId: doc.sentences[sentenceIndex].blockId };
    }
    case 'block': {
      const blockIndex = doc.blocks.findIndex((b) => b.id === target.blockId);
      if (blockIndex < 0) return null;
      const firstPosByBlock = new Map<string, number>();
      doc.sentences.forEach((s, pos) => {
        if (!firstPosByBlock.has(s.blockId)) firstPosByBlock.set(s.blockId, pos);
      });
      const firstInBlock = firstPosByBlock.get(target.blockId);
      if (firstInBlock !== undefined) {
        return { sentenceIndex: firstInBlock, blockId: target.blockId };
      }
      // 無句子區塊：落其後第一個有句子區塊的第一句，否則最後一句
      for (let i = blockIndex + 1; i < doc.blocks.length; i++) {
        const pos = firstPosByBlock.get(doc.blocks[i].id);
        if (pos !== undefined) return { sentenceIndex: pos, blockId: target.blockId };
      }
      return { sentenceIndex: total - 1, blockId: target.blockId };
    }
    case 'anchor': {
      const sentenceIndex = clamp(
        resolveProgressAnchor(doc, target.anchor, target.fallbackIndex ?? doc.lastSentenceIndex),
      );
      return { sentenceIndex, blockId: doc.sentences[sentenceIndex].blockId };
    }
  }
}
