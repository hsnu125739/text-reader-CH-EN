/**
 * 編輯模式單一區塊（S5 自 ReaderView 拆出，memo 化＋本地草稿 debounce）：
 * 打字只更新本地草稿，400ms 無輸入／失焦／卸載（切換模式）才 commit，
 * 不再每鍵觸發全文 rebuild 與寫 DB（架構書 §8.3）。角色／層級／跳過即時 commit，
 * 且文字 commit 經最新回呼套用，不覆蓋期間的角色變更。
 *
 * S8 區塊編輯（C-160…C-162）：在此後新增（內嵌表單）、在游標處拆分
 * （拆分點由使用者指定——AI 合併未保留接縫資訊）、刪除（兩段確認，
 * 與「跳過」並存）。意圖轉發 edit-document 用例（ReaderView→App），
 * 本組件不直接改文件；拆分/刪除前重置草稿，舊草稿不 flush 覆寫。
 */
import { memo, useState } from 'react';
import type { PersistedBlock } from '../../domain/types';
import { useDebouncedDraft } from '../../hooks/useDebouncedDraft';
import type { BlockRole } from '@reader/shared';
import type { BlockEditOp } from '../../app/edit-document';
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

/**
 * 新增區塊表單（C-160）：角色＋文字自訂。EditBlock「在此後新增」與
 * ReaderView 編輯模式「在開頭新增」共用；提交轉發意圖後由父層收合。
 */
export function AddBlockForm({
  label,
  onSubmit,
  onCancel,
}: {
  label: string;
  onSubmit: (input: { text: string; role: BlockRole }) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState('');
  const [role, setRole] = useState<BlockRole>('body');
  return (
    <div className="edit-block" style={{ marginBottom: 12 }}>
      <div className="edit-block-controls">
        <span className="badge badge-accent">{label}</span>
        <select
          className="select"
          aria-label="新區塊角色"
          value={role}
          onChange={(e) => setRole(e.target.value as BlockRole)}
        >
          {ROLE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>
      <textarea
        className="textarea"
        style={{ minHeight: 72, fontSize: '0.92rem' }}
        aria-label="新區塊文字"
        placeholder="輸入新區塊的文字…"
        value={text}
        autoFocus
        onChange={(e) => setText(e.target.value)}
      />
      <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={!text.trim()}
          onClick={() => onSubmit({ text, role })}
        >
          確認新增
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>
          取消
        </button>
      </div>
    </div>
  );
}

interface EditBlockProps {
  block: PersistedBlock;
  isCurrentBlock: boolean;
  needsReview: boolean;
  isFocusedReview: boolean;
  /** 文件僅剩一區塊時不可刪除（用例同樣守衛） */
  canDelete: boolean;
  onUpdateBlock: (blockId: string, patch: Partial<PersistedBlock>) => void;
  onConfirmReview: (block: PersistedBlock) => void;
  onBlockEdit: (op: BlockEditOp) => void;
  registerBlockRef: (blockId: string, el: HTMLElement | null) => void;
}

export const EditBlock = memo(function EditBlock({
  block,
  isCurrentBlock,
  needsReview,
  isFocusedReview,
  canDelete,
  onUpdateBlock,
  onConfirmReview,
  onBlockEdit,
  registerBlockRef,
}: EditBlockProps) {
  readerRenderStats.blockRenders++;
  const { draft, setDraft, flush, reset } = useDebouncedDraft(
    block.text,
    EDIT_DEBOUNCE_MS,
    (text) => onUpdateBlock(block.id, { text }),
  );
  const [cursor, setCursor] = useState<number | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [deleteConfirming, setDeleteConfirming] = useState(false);

  const preview = block.text.slice(0, 20);
  const canSplit =
    cursor !== null &&
    cursor > 0 &&
    cursor < draft.length &&
    draft.slice(0, cursor).trim().length > 0 &&
    draft.slice(cursor).trim().length > 0;

  return (
    <>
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
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label={`在此區塊後新增區塊（${preview}）`}
            aria-expanded={addOpen}
            onClick={() => setAddOpen((open) => !open)}
          >
            在此後新增
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={!canSplit}
            aria-label={`在游標處拆分區塊（${preview}）`}
            title="先在下方文字中點選要拆分的位置，再按此拆成兩個區塊"
            onClick={() => {
              if (cursor === null) return;
              const leftText = draft.slice(0, cursor).trimEnd();
              // 草稿先重置為拆分後前半，舊全文草稿不得 debounce flush 覆寫
              reset(leftText);
              setCursor(null);
              onBlockEdit({
                kind: 'split',
                blockId: block.id,
                offset: cursor,
                currentText: draft,
              });
            }}
          >
            在游標處拆分
          </button>
          {deleteConfirming ? (
            <>
              <button
                type="button"
                className="btn btn-danger btn-sm"
                aria-label={`確認刪除區塊（${preview}）`}
                onClick={() => {
                  // 取消待 commit 草稿，避免卸載 flush 對已刪區塊寫入
                  reset(draft);
                  onBlockEdit({ kind: 'delete', blockId: block.id });
                }}
              >
                確認刪除
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setDeleteConfirming(false)}
              >
                取消
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={!canDelete}
              aria-label={`刪除區塊（${preview}）`}
              title={canDelete ? '刪除此區塊（與跳過不同，刪除即移除）' : '文件僅剩一個區塊，不可刪除'}
              onClick={() => setDeleteConfirming(true)}
            >
              刪除區塊
            </button>
          )}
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
          {block.origin === 'user-edit' && <span className="badge">手動編輯區塊</span>}
          {block.pageNumber !== undefined && (
            <span className="badge">第 {block.pageNumber} 頁</span>
          )}
        </div>
        <textarea
          className="textarea"
          style={{ minHeight: 72, fontSize: '0.92rem' }}
          aria-label={`編輯區塊文字（${preview}）`}
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            setCursor(e.target.selectionStart);
          }}
          onSelect={(e) => setCursor(e.currentTarget.selectionStart)}
          onClick={(e) => setCursor(e.currentTarget.selectionStart)}
          onKeyUp={(e) => setCursor(e.currentTarget.selectionStart)}
          onBlur={flush}
        />
      </div>
      {addOpen && (
        <AddBlockForm
          label="在此區塊後新增"
          onCancel={() => setAddOpen(false)}
          onSubmit={(input) => {
            setAddOpen(false);
            onBlockEdit({ kind: 'add', afterBlockId: block.id, ...input });
          }}
        />
      )}
    </>
  );
});
