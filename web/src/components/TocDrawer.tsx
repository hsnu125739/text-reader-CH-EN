import type { DocumentRecord } from '@reader/shared';
import { Dialog } from './Dialog';

interface TocDrawerProps {
  open: boolean;
  onClose: () => void;
  doc: DocumentRecord;
  currentBlockId: string | null;
  onJumpToBlock: (blockId: string) => void;
}

export function TocDrawer({
  open,
  onClose,
  doc,
  currentBlockId,
  onJumpToBlock,
}: TocDrawerProps) {
  const headings = doc.blocks.filter(
    (b) => !b.skipped && (b.role === 'h1' || b.role === 'h2' || b.role === 'h3'),
  );

  // Determine active heading: the last heading whose order <= current block's order
  const currentOrder = currentBlockId
    ? (doc.blocks.find((b) => b.id === currentBlockId)?.order ?? -1)
    : -1;
  let activeHeadingId: string | null = null;
  for (const h of headings) {
    if (h.order <= currentOrder) activeHeadingId = h.id;
  }

  return (
    <Dialog open={open} onClose={onClose} title="章節目錄" variant="drawer-left">
      {headings.length === 0 ? (
        <p className="field-hint">
          目前文章沒有偵測到標題。可在「編輯／跳過」模式中手動將段落設為標題。
        </p>
      ) : (
        <nav aria-label="章節目錄">
          <ul className="toc-list">
            {headings.map((h) => {
              const isActive = h.id === activeHeadingId;
              return (
                <li key={h.id}>
                  <button
                    type="button"
                    className={`toc-item toc-item--${h.role}${isActive ? ' toc-item--active' : ''}`}
                    aria-current={isActive ? 'location' : undefined}
                    onClick={() => {
                      onJumpToBlock(h.id);
                      onClose();
                    }}
                  >
                    {h.text}
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>
      )}
    </Dialog>
  );
}
