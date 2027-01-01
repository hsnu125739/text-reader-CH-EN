/**
 * 閱讀面板列（F1 搜尋／F2 書籤／F3 離線預載）：三面板互斥開啟，
 * 狀態編排在各自 hook，本組件只依 open 狀態呈現對應面板。
 * 自 ReaderView 抽出以守 A3「ReaderView 只呈現」行數守衛。
 */
import type { ReaderBookmarks } from '../../hooks/useReaderBookmarks';
import type { ReaderPreload } from '../../hooks/useReaderPreload';
import type { ReaderSearch } from '../../hooks/useReaderSearch';
import { BookmarkPanel } from './BookmarkPanel';
import { PreloadPanel } from './PreloadPanel';
import { SearchPanel } from './SearchPanel';

export interface ReaderPanelsProps {
  search: ReaderSearch;
  bookmarks: ReaderBookmarks;
  preload: ReaderPreload;
  hasPendingSegments: boolean;
}

export function ReaderPanels({
  search,
  bookmarks,
  preload,
  hasPendingSegments,
}: ReaderPanelsProps) {
  return (
    <>
      {preload.open && (
        <PreloadPanel preload={preload} hasPendingSegments={hasPendingSegments} />
      )}
      {bookmarks.open && (
        <BookmarkPanel
          entries={bookmarks.entries}
          loading={bookmarks.loading}
          canAdd={bookmarks.canAdd}
          notice={bookmarks.notice}
          error={bookmarks.error}
          onAdd={bookmarks.addAtCurrent}
          onJump={bookmarks.jumpTo}
          onRemove={bookmarks.remove}
          onClose={bookmarks.close}
        />
      )}
      {search.open && (
        <SearchPanel
          query={search.query}
          result={search.result}
          activeHitIndex={search.activeHitIndex}
          hasPendingSegments={hasPendingSegments}
          onQueryChange={search.setQuery}
          onSelectHit={search.selectHit}
          onPrevHit={search.prevHit}
          onNextHit={search.nextHit}
          onClose={search.close}
        />
      )}
    </>
  );
}
