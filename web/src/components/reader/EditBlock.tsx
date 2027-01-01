/**
 * 編輯模式單一區塊（S5 自 ReaderView 拆出，memo 化＋本地草稿 debounce）：
 * 打字只更新本地草稿，400ms 無輸入／失焦／卸載（切換模式）才 commit，
 * 不再每鍵觸發全文 rebuild 與寫 DB（架構書 §8.3）。角色／層級／跳過即時 commit，
 * 且文字 commit 經最新回呼套用，不覆蓋期間的角色變更。
 */
import { memo } from 'react';
import { useDebouncedDraft } from '../../hooks/useDebouncedDraft';
import type { BlockRole, TextBlock } from '@reader/shared';
import { BLOCK_FLAG_LABELS, getFlagGroup } from '../../core/confidence';
import { isDefaultSkippedRole } from '../../domain/ai-decisions';
import { readerRenderStats } from './render-stats';

export const EDIT_DEBOUNCE_MS = 400;

const ROLE_OPTIONS: Array<{ value: BlockRole; label: string }> = [
  { value: 'heading', label: '標題' },
  { value: 'numbered', label: '編號' },
  { value: 'body', label: '正文' },
  { value: 'quote', label: '引言' },
  { value: 'verse', label: '附經文' },
  { value: 'caption', label: '圖表說明' },
  { value: 'sidenote', label: '旁註／短筆記' },
  { value: 'table', label: '表格' },
  { value: 'code', label: '程式碼／略過' },
  { value: 'footnote', label: '註腳／略過' },
  { value: 'meta', label: '中繼資訊／略過' },
  { value: 'toc', label: '目錄／略過' },
  { value: 'noise', label: '雜訊／略過' },
];

const LEVEL_OPTIONS = [1, 2, 3, 4, 5, 6] as const;

interface EditBlockProps {
  block: TextBlock;
  isCurrentBlock: boolean;
  needsReview: boolean;
  isFocusedReview: boolean;
  onUpdateBlock: (blockId: string, patch: Partial<TextBlock>) => void;
  onConfirmReview: (block: TextBlock) => void;
  registerBlockRef: (blockId: string, el: HTMLElement | null) => void;
}

export const EditBlock = memo(function EditBlock({
  block,
  isCurrentBlock,
  needsReview,
  isFocusedReview,
  onUpdateBlock,
  onConfirmReview,
  registerBlockRef,
}: EditBlockProps) {
  readerRenderStats.blockRenders++;
  const { draft, setDraft, flush } = useDebouncedDraft(block.text, EDIT_DEBOUNCE_MS, (text) =>
    onUpdateBlock(block.id, { text }),
  );

  const preview = block.text.slice(0, 20);
  return (
    <div
      ref={(el) => registerBlockRef(block.id, el)}
      className={`edit-block${isCurrentBlock ? ' edit-block--current' : ''}${needsReview ? ' edit-block--review' : ''}${isFocusedReview ? ' edit-block--review-active' : ''}`}
    >
      <div className="edit-block-controls">
        <select
          className="select"
          aria-label={`區塊角色（${preview}）`}
          value={block.role}
          onChange={(e) => {
            const role = e.target.value as BlockRole;
            onUpdateBlock(block.id, {
              role,
              roleSource: 'user',
              skipped: isDefaultSkippedRole(role),
            });
          }}
        >
          {ROLE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
        {(block.role === 'heading' || block.role === 'numbered') && (
          <select
            className="select"
            aria-label={`階層層級（${preview}）`}
            value={Math.min(Math.max(block.level ?? 1, 1), 6)}
            onChange={(e) => {
              const level = Number.parseInt(e.target.value, 10);
              onUpdateBlock(block.id, { level, levelSource: 'user', roleSource: 'user' });
            }}
          >
            {LEVEL_OPTIONS.map((lvl) => (
              <option key={lvl} value={lvl}>
                L{lvl}
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          className={`btn btn-sm${block.skipped ? ' btn-active' : ''}`}
          aria-pressed={block.skipped}
          aria-label={`${block.skipped ? '恢復朗讀' : '跳過此段'}（${preview}）`}
          onClick={() =>
            onUpdateBlock(block.id, { skipped: !block.skipped, roleSource: 'user' })
          }
        >
          {block.skipped ? '已跳過（點此恢復）' : '跳過此段'}
        </button>
        {needsReview &&
          (block.flags ?? []).map((flag) => {
            const group = getFlagGroup(flag);
            return (
              <span
                key={flag}
                className={`badge ${group === 'judgment' ? 'badge-judgment' : 'badge-structure'}`}
              >
                {BLOCK_FLAG_LABELS[flag] ?? flag}
              </span>
            );
          })}
        {needsReview && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => onConfirmReview(block)}
          >
            確認沒問題
          </button>
        )}
        {isCurrentBlock && <span className="badge badge-accent">目前朗讀處</span>}
        {block.pageNumber !== undefined && (
          <span className="badge">第 {block.pageNumber} 頁</span>
        )}
      </div>
      <textarea
        className="textarea"
        style={{ minHeight: 72, fontSize: '0.92rem' }}
        aria-label={`編輯區塊文字（${preview}）`}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={flush}
      />
    </div>
  );
});
