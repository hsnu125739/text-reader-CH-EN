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
