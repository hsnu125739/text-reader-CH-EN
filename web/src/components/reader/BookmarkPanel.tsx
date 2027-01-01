/**
 * 文件內書籤面板（F2）：於目前句新增、清單（預覽／位置／時間）、
 * 點選跳轉（session locate anchor，只定位不播放）、刪除。
 * 純呈現＋意圖回呼：錨點邏輯在 app/bookmarks、持久化在
 * adapters/db bookmarks store、狀態編排在 hooks/useReaderBookmarks。
 *
 * 無障礙：清單為 button 可 Tab 操作、刪除鈕具 aria-label、
 * 新增／刪除／錯誤以 aria-live 播報、Esc 關閉面板。
 */
import type { BookmarkListEntry } from '../../app/bookmarks';
import { IconBookmark, IconClose, IconTrash } from '../icons';

export interface BookmarkPanelProps {
  entries: BookmarkListEntry[];
  loading: boolean;
  /** 目前句可否新增（文件有句子）；同位置已有書籤時由 notice 提示 */
  canAdd: boolean;
  /** 操作回饋（已新增／已刪除／同位置已有） */
  notice: string | null;
  error: string | null;
  onAdd: () => void;
  onJump: (entry: BookmarkListEntry) => void;
  onRemove: (entry: BookmarkListEntry) => void;
  onClose: () => void;
}

function formatCreatedAt(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

export function BookmarkPanel({
  entries,
  loading,
  canAdd,
  notice,
  error,
  onAdd,
  onJump,
  onRemove,
  onClose,
}: BookmarkPanelProps) {
  return (
    <section
      className="bookmark-panel"
      aria-label="文件內書籤"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div className="bookmark-panel-bar">
        <span className="bookmark-panel-title">
          <IconBookmark width={16} height={16} />
          書籤{entries.length > 0 ? `（${entries.length}）` : ''}
        </span>
        <button
          type="button"
          className="btn btn-sm"
          onClick={onAdd}
          disabled={!canAdd || loading}
          title="在目前朗讀句加上書籤"
        >
          ＋ 加書籤於目前句
        </button>
        <span className="bookmark-panel-spacer" />
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          onClick={onClose}
          aria-label="關閉書籤"
          title="關閉書籤（Esc）"
        >
          <IconClose width={18} height={18} />
        </button>
      </div>
      {error && (
        <p className="bookmark-panel-error" role="alert">
          {error}
        </p>
      )}
      {notice && !error && (
        <p className="bookmark-panel-notice" role="status" aria-live="polite">
          {notice}
        </p>
      )}
      {loading ? (
        <p className="bookmark-panel-empty" role="status">
          載入書籤中…
        </p>
      ) : entries.length === 0 ? (
        <p className="bookmark-panel-empty">
          尚無書籤。在想回來的位置按「加書籤於目前句」，之後點清單即可跳回。
        </p>
      ) : (
        <ul className="bookmark-panel-list" aria-label="書籤清單">
          {entries.map((entry) => (
            <li key={entry.bookmark.id} className="bookmark-panel-item">
              <button
                type="button"
                className="bookmark-panel-jump"
                onClick={() => onJump(entry)}
                aria-label={`跳至書籤：${entry.bookmark.preview}`}
              >
                <span className="bookmark-panel-preview">
                  {entry.bookmark.preview}
                </span>
                <span className="bookmark-panel-meta">
                  {entry.sentenceIndex >= 0
                    ? `第 ${entry.sentenceIndex + 1} 句 · `
                    : ''}
                  {formatCreatedAt(entry.bookmark.createdAt)}
                </span>
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-icon"
                onClick={() => onRemove(entry)}
                aria-label={`刪除書籤：${entry.bookmark.preview}`}
                title="刪除此書籤"
              >
                <IconTrash width={16} height={16} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
