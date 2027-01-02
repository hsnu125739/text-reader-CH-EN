import { useLayoutEffect, useRef } from 'react';

/**
 * 模式切換捲動錨點（呈現層）：找出目前視窗內應對齊的區塊與其
 * 頂部偏移，供閱讀／編輯模式切換後於繪製前對齊同一位置。
 * 純 DOM 讀取、零狀態，ReaderView 只保存結果 ref。
 */
export function findVisibleAnchorBlock(options: {
  visibleBlocks: readonly { id: string }[];
  blockRefs: ReadonlyMap<string, HTMLElement>;
  currentBlockId: string | null;
  autoFollow: boolean;
  editMode: boolean;
}): { blockId: string; offsetTop: number } | null {
  const clampOffset = (top: number) =>
    Math.max(72, Math.min(Math.max(72, window.innerHeight - 180), top));

  if (!options.editMode && options.autoFollow && options.currentBlockId) {
    const currentEl = options.blockRefs.get(options.currentBlockId);
    if (currentEl) {
      const rect = currentEl.getBoundingClientRect();
      if (rect.bottom > 54 && rect.top < window.innerHeight) {
        return { blockId: options.currentBlockId, offsetTop: clampOffset(rect.top) };
      }
    }
  }

  const threshold = Math.max(72, window.innerHeight * 0.25);
  let lastValid: { blockId: string; offsetTop: number } | null = null;
  for (const block of options.visibleBlocks) {
    const el = options.blockRefs.get(block.id);
    if (!el) continue;
    const rect = el.getBoundingClientRect();
    lastValid = { blockId: block.id, offsetTop: clampOffset(rect.top) };
    if (rect.bottom >= threshold) {
      return lastValid;
    }
  }
  return lastValid;
}

/**
 * F2 首屏：第一個未跳過（非已跳過晶片呈現）區塊索引。文件開頭為
 * 目錄／meta 等已跳過區塊時，閱讀頁開啟應直接捲到此處，全類別適用；
 * 全部跳過或空文件回 -1。isSkippedDisplay 由呼叫端以角色政策判定。
 */
export function firstReadableBlockIndex<T>(
  blocks: readonly T[],
  isSkippedDisplay: (block: T) => boolean,
): number {
  for (let i = 0; i < blocks.length; i++) {
    if (!isSkippedDisplay(blocks[i])) return i;
  }
  return -1;
}


/**
 * F2 首屏捲動 hook：閱讀頁開啟（每文件一次）instant 捲到第一個未跳過
 * 區塊，避免首屏全是已跳過目錄晶片（全類別適用）；已有朗讀進度者捲到
 * 目前句區塊，不拉回開頭。目標在渲染視窗外時以 expandWindowToBlock
 * 展開並以 pendingScrollBlockRef 補捲；抑制 auto-follow 平滑重捲。
 */
export function useInitialReadableScroll(options: {
  docId: string;
  readMode: boolean;
  blocks: readonly { id: string }[];
  isSkippedDisplay: (block: { id: string }) => boolean;
  /** 播放器目前所屬文件 ID；未對齊 docId 時退回 docLastSentenceIndex 避免與 player.setDocument 時序打架 */
  playerDocId?: string | null;
  currentIndex: number;
  currentBlockId: string | null;
  fallbackLastIndex?: number;
  fallbackBlockId?: string | null;
  blockRefs: ReadonlyMap<string, HTMLElement>;
  reviewBarHeight: number;
  expandWindowToBlock: (blockIndex: number) => void;
  pendingScrollBlockRef: { current: string | null };
  skipAutoFollowOnceRef: { current: boolean };
  programmaticScrollUntil: { current: number };
}): void {
  const doneDocIdRef = useRef<string | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  useLayoutEffect(() => {
    const opts = optionsRef.current;
    if (!opts.readMode || doneDocIdRef.current === opts.docId) return;
    const playerSynced = opts.playerDocId === undefined || opts.playerDocId === opts.docId;
    const effectiveIndex = playerSynced
      ? opts.currentIndex
      : (opts.fallbackLastIndex ?? opts.currentIndex);
    const effectiveBlockId = playerSynced
      ? opts.currentBlockId
      : (opts.fallbackBlockId ?? opts.currentBlockId);
    const targetIdx =
      effectiveIndex > 0
        ? opts.blocks.findIndex((b) => b.id === effectiveBlockId)
        : firstReadableBlockIndex(opts.blocks, opts.isSkippedDisplay);
    doneDocIdRef.current = opts.docId;
    if (targetIdx <= 0) {
      if (effectiveIndex === 0 && window.scrollY > 0) {
        opts.programmaticScrollUntil.current = Date.now() + 900;
        window.scrollTo({ top: 0, behavior: 'instant' });
      }
      return;
    }
    const target = opts.blocks[targetIdx];
    const el = opts.blockRefs.get(target.id);
    if (!el) {
      opts.skipAutoFollowOnceRef.current = true;
      opts.pendingScrollBlockRef.current = target.id;
      opts.expandWindowToBlock(targetIdx);
      return;
    }
    opts.skipAutoFollowOnceRef.current = true;
    opts.programmaticScrollUntil.current = Date.now() + 900;
    const rect = el.getBoundingClientRect();
    const topOffset = Math.max(72 + opts.reviewBarHeight, window.innerHeight * 0.25);
    const targetTop = Math.max(0, window.scrollY + rect.top - topOffset);
    window.scrollTo({ top: targetTop, behavior: 'instant' });
  }, [options.docId, options.readMode]);
}
