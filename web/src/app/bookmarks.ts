/**
 * 文件內書籤（F2）純邏輯：建立（目前句語意錨點＋預覽節錄）、
 * 同位置去重判定、清單排序（依錨點還原後的文件位置）。
 * 持久化在 adapters/db bookmarks store，跳轉經 session locate
 * anchor 目標（只定位不播放）；本檔零 IO、零 React。
 *
 * 位置語意比照進度錨點（C-165）：anchor 為權威，sentenceIndex
 * 僅建立當下快取；重新分析／重建句子後 resolve 盡力還原
 * （同區塊句序→hash 命中→index 快取夾限），不假裝精確。
 */
import type { DocumentRecord, ProgressAnchor } from '@reader/shared';
import {
  deriveProgressAnchor,
  resolveProgressAnchor,
} from '../domain/progress-anchor';
import type { BookmarkRecord } from '../types/storage';

export type { BookmarkRecord };

/** 清單預覽節錄上限（字元）；原文節錄不改寫，僅截斷呈現 */
export const BOOKMARK_PREVIEW_MAX_CHARS = 80;

type BookmarkableDoc = Pick<DocumentRecord, 'id' | 'blocks' | 'sentences'>;

export function bookmarkPreviewText(sentenceText: string): string {
  const text = sentenceText.trim(); // 原文節錄不改寫，僅截斷呈現
  return text.length <= BOOKMARK_PREVIEW_MAX_CHARS
    ? text
    : `${text.slice(0, BOOKMARK_PREVIEW_MAX_CHARS)}…`;
}

/**
 * 於目前句建立書籤；文件無句子回 null（呼叫端不動作、不假裝成功）。
 * sentenceIndex 夾限至文件句數範圍（與 deriveProgressAnchor 一致）。
 */
export function createBookmark(
  doc: BookmarkableDoc,
  sentenceIndex: number,
  options: { id: string; createdAt: string },
): BookmarkRecord | null {
  const anchor = deriveProgressAnchor(doc, sentenceIndex);
  if (!anchor) return null;
  const clamped = Math.max(0, Math.min(sentenceIndex, doc.sentences.length - 1));
  return {
    id: options.id,
    documentId: doc.id,
    anchor,
    sentenceIndex: clamped,
    preview: bookmarkPreviewText(doc.sentences[clamped].text),
    createdAt: options.createdAt,
  };
}

export function isSameBookmarkAnchor(
  a: ProgressAnchor,
  b: ProgressAnchor,
): boolean {
  return (
    a.blockAnchor === b.blockAnchor &&
    a.sentenceOrdinal === b.sentenceOrdinal &&
    a.sentenceHash === b.sentenceHash
  );
}

/** 同一語意位置已有書籤（重複新增去重，避免清單堆疊同點） */
export function findBookmarkAtAnchor(
  bookmarks: readonly BookmarkRecord[],
  anchor: ProgressAnchor,
): BookmarkRecord | undefined {
  return bookmarks.find((b) => isSameBookmarkAnchor(b.anchor, anchor));
}

export interface BookmarkListEntry {
  bookmark: BookmarkRecord;
  /** 錨點還原後目前落在第幾句（0-based；文件無句子時為 -1） */
  sentenceIndex: number;
}

/**
 * 清單排序：依還原後文件位置由前到後（閱讀順序），同位置以
 * 建立時間先後；錨點還原用各書籤自己的 index 快取 fallback。
 */
export function sortBookmarksForDisplay(
  doc: Pick<DocumentRecord, 'blocks' | 'sentences'>,
  bookmarks: readonly BookmarkRecord[],
): BookmarkListEntry[] {
  return bookmarks
    .map((bookmark) => ({
      bookmark,
      sentenceIndex:
        doc.sentences.length === 0
          ? -1
          : resolveProgressAnchor(doc, bookmark.anchor, bookmark.sentenceIndex),
    }))
    .sort(
      (a, b) =>
        a.sentenceIndex - b.sentenceIndex ||
        a.bookmark.createdAt.localeCompare(b.bookmark.createdAt),
    );
}
