/**
 * 文件內搜尋面板（F1）：關鍵字輸入、命中計數、上一個／下一個與
 * 結果清單（上下文預覽、命中以 <mark> 呈現）。純呈現＋意圖回呼：
 * 搜尋引擎在 app/document-search，跳轉定位經 session locate 意圖，
 * 狀態（查詢／目前命中）住 ReaderView 呈現層。
 *
 * 鍵盤：輸入框 Enter 下一個、Shift+Enter 上一個、Esc 關閉；
 * 結果為 button 清單可 Tab 操作，aria-current 標示目前命中，
 * 計數以 aria-live 播報。
 */
import { useEffect, useRef } from 'react';
import type { DocumentSearchResult } from '../../app/document-search';
import { IconChevronDown, IconChevronUp, IconClose } from '../icons';

export interface SearchPanelProps {
  query: string;
  /** debounce 後的搜尋結果；查詢為空時 hits 為空 */
  result: DocumentSearchResult;
  /** 目前選取命中 index；-1＝尚未跳轉 */
  activeHitIndex: number;
  /** 文件尚有未載入分段：搜尋範圍僅含已載入內容，須明示 */
  hasPendingSegments?: boolean;
  onQueryChange: (query: string) => void;
  onSelectHit: (hitIndex: number) => void;
  onPrevHit: () => void;
  onNextHit: () => void;
  onClose: () => void;
}

export function SearchPanel({
  query,
  result,
  activeHitIndex,
  hasPendingSegments,
  onQueryChange,
  onSelectHit,
  onPrevHit,
  onNextHit,
  onClose,
}: SearchPanelProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  // 開啟時聚焦輸入框（面板掛載即開啟）
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  // 目前命中在結果清單中保持可見
  useEffect(() => {
    if (activeHitIndex < 0) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-hit-index="${activeHitIndex}"]`)
      ?.scrollIntoView?.({ block: 'nearest' });
  }, [activeHitIndex]);

  const hitCount = result.hits.length;
  const hasQuery = result.query.length > 0;
  const countLabel = !hasQuery
    ? ''
    : hitCount === 0
      ? '無符合結果'
      : activeHitIndex >= 0
        ? `第 ${activeHitIndex + 1} / ${hitCount} 處${result.truncated ? '（已達上限）' : ''}`
        : `共 ${hitCount} 處${result.truncated ? '（已達上限）' : ''}`;

  return (
    <section
      className="search-panel"
      aria-label="文件內搜尋"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div className="search-panel-bar">
        <input
          ref={inputRef}
          type="search"
          className="input search-panel-input"
          value={query}
          placeholder="搜尋目前文件…"
          aria-label="搜尋關鍵字"
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              if (e.shiftKey) onPrevHit();
              else onNextHit();
            }
          }}
        />
        <span className="search-panel-count" role="status" aria-live="polite">
          {countLabel}
        </span>
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          onClick={onPrevHit}
          disabled={hitCount === 0}
          aria-label="上一個符合處"
          title="上一個（Shift+Enter）"
        >
          <IconChevronUp width={18} height={18} />
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          onClick={onNextHit}
          disabled={hitCount === 0}
          aria-label="下一個符合處"
          title="下一個（Enter）"
        >
          <IconChevronDown width={18} height={18} />
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          onClick={onClose}
          aria-label="關閉搜尋"
          title="關閉搜尋（Esc）"
        >
          <IconClose width={18} height={18} />
        </button>
      </div>
      {hasPendingSegments && (
        <p className="search-panel-note" role="status">
          此文件尚有未載入分段，搜尋範圍僅含已載入內容。
        </p>
      )}
      {result.truncated && (
        <p className="search-panel-note" role="status">
          符合處過多，僅列出前 {result.limit} 處；請輸入更完整的關鍵字縮小範圍。
        </p>
      )}
      {hasQuery && hitCount > 0 && (
        <ul ref={listRef} className="search-panel-results" aria-label="搜尋結果">
          {result.hits.map((hit, i) => (
            <li key={`${hit.blockId}:${hit.start}`}>
              <button
                type="button"
                data-hit-index={i}
                className={`search-panel-hit${i === activeHitIndex ? ' search-panel-hit--active' : ''}`}
                aria-current={i === activeHitIndex ? 'true' : undefined}
                onClick={() => onSelectHit(i)}
              >
                <span className="search-panel-hit-ordinal">{i + 1}</span>
                <span className="search-panel-hit-preview">
                  {hit.preview.truncatedBefore ? '…' : ''}
                  {hit.preview.before}
                  <mark className="search-mark">{hit.preview.match}</mark>
                  {hit.preview.after}
                  {hit.preview.truncatedAfter ? '…' : ''}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
