/**
 * 文件內書籤呈現狀態（F2）：開啟面板時載入本文件書籤、於目前句
 * 新增（語意錨點＋同位置去重）、刪除、跳轉編排（session locate
 * anchor 只定位不播放＋呈現層展開視窗／捲動對齊，比照 F1 搜尋）。
 * ReaderView 只注入呈現相依並渲染 BookmarkPanel，書籤邏輯不回流
 * ReaderView 本體（A3 行數守衛）。儲存經 bookmarkStore 門面，
 * 測試可注入 fake store（零 IDB）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DocumentRecord } from '@reader/shared';
import {
  createBookmark,
  findBookmarkAtAnchor,
  sortBookmarksForDisplay,
  type BookmarkListEntry,
  type BookmarkRecord,
} from '../app/bookmarks';
import { deriveProgressAnchor } from '../domain/progress-anchor';
import { bookmarkStore, subscribeDocChanges } from '../adapters/db';
import type { ReaderSessionIntents } from '../app/session';

export interface BookmarkStorePort {
  list: (documentId: string) => Promise<BookmarkRecord[]>;
  save: (record: BookmarkRecord) => Promise<boolean>;
  delete: (id: string) => Promise<void>;
}

export interface UseReaderBookmarksDeps {
  doc: DocumentRecord;
  /** 目前朗讀句 index（新增書籤位置） */
  currentSentenceIndex: number;
  isScriptMode: boolean;
  exitScriptMode: () => void;
  locate: ReaderSessionIntents['locate'];
  /** 書籤區塊在渲染視窗外時展開視窗（視窗政策住 ReaderView） */
  expandWindowToBlock: (blockIndex: number) => void;
  /** 跳轉時恢復自動跟隨（後續播放跟隨書籤句） */
  onJump: () => void;
  /** 捲動對齊書籤句（無句元素退回區塊）；尚未掛載回 false，展開後重試 */
  scrollToTarget: (sentenceIndex: number | null, blockId: string) => boolean;
  visibleStart: number;
  visibleEnd: number;
  /** 測試接縫（預設真實 bookmarkStore） */
  store?: BookmarkStorePort;
}

export interface ReaderBookmarks {
  open: boolean;
  entries: BookmarkListEntry[];
  loading: boolean;
  canAdd: boolean;
  notice: string | null;
  error: string | null;
  toggle: () => void;
  close: () => void;
  addAtCurrent: () => void;
  jumpTo: (entry: BookmarkListEntry) => void;
  remove: (entry: BookmarkListEntry) => void;
}

function newBookmarkId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `bm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function useReaderBookmarks(deps: UseReaderBookmarksDeps): ReaderBookmarks {
  const { doc } = deps;
  const [open, setOpen] = useState(false);
  const [bookmarks, setBookmarks] = useState<BookmarkRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [jumpNonce, setJumpNonce] = useState(0);
  const pendingScrollRef = useRef<{ sentenceIndex: number | null; blockId: string } | null>(
    null,
  );
  const depsRef = useRef(deps);
  useEffect(() => {
    depsRef.current = deps;
  });
  // 載入世代：切換文件／重開面板時舊請求回來不覆寫新狀態
  const loadSeqRef = useRef(0);

  const load = useCallback(async (documentId: string) => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const store = depsRef.current.store ?? bookmarkStore;
      const list = await store.list(documentId);
      if (loadSeqRef.current !== seq) return;
      setBookmarks(list);
      setError(null);
    } catch {
      if (loadSeqRef.current !== seq) return;
      setError('書籤載入失敗，請稍後再試。');
    } finally {
      if (loadSeqRef.current === seq) setLoading(false);
    }
  }, []);

  // 跨分頁同步：他分頁變更目前文件書籤時重載（面板開啟中）
  useEffect(
    () =>
      subscribeDocChanges((msg) => {
        if (msg.type !== 'bookmarks-updated') return;
        const activeId = depsRef.current.doc.id;
        if (msg.docId && msg.docId !== activeId) return;
        if (open) void load(activeId);
      }),
    [open, load],
  );

  // 切換文件關閉面板並清空（書籤不跨文件呈現）
  useEffect(() => {
    setOpen(false);
    setBookmarks([]);
    setNotice(null);
    setError(null);
    pendingScrollRef.current = null;
    loadSeqRef.current += 1;
  }, [doc.id]);

  const toggle = useCallback(() => {
    if (!open) {
      if (depsRef.current.isScriptMode) depsRef.current.exitScriptMode();
      setNotice(null);
      void load(depsRef.current.doc.id);
    }
    setOpen((v) => !v);
  }, [open, load]);

  const entries = useMemo(
    () => sortBookmarksForDisplay(doc, bookmarks),
    [doc, bookmarks],
  );

  const savingAnchorRef = useRef<Set<string>>(new Set());

  const addAtCurrent = useCallback(() => {
    const d = depsRef.current;
    const anchor = deriveProgressAnchor(d.doc, d.currentSentenceIndex);
    if (!anchor) return;
    const anchorKey = `${d.doc.id}:${anchor.blockAnchor}:${anchor.sentenceOrdinal}:${anchor.sentenceHash}`;
    if (savingAnchorRef.current.has(anchorKey)) return;
    if (findBookmarkAtAnchor(bookmarks, anchor)) {
      setNotice('目前句已有書籤。');
      setError(null);
      return;
    }
    const record = createBookmark(d.doc, d.currentSentenceIndex, {
      id: newBookmarkId(),
      createdAt: new Date().toISOString(),
    });
    if (!record) return;
    savingAnchorRef.current.add(anchorKey);
    const store = d.store ?? bookmarkStore;
    void (async () => {
      try {
        const saved = await store.save(record);
        if (depsRef.current.doc.id !== record.documentId) return;
        if (!saved) {
          setError('此文件已刪除，書籤未儲存。');
          return;
        }
        setBookmarks((prev) =>
          prev.some((b) => b.id === record.id) || findBookmarkAtAnchor(prev, anchor)
            ? prev
            : [...prev, record],
        );
        setNotice('已加書籤於目前句。');
        setError(null);
      } catch {
        if (depsRef.current.doc.id === record.documentId) {
          setError('書籤儲存失敗，請稍後再試。');
        }
      } finally {
        savingAnchorRef.current.delete(anchorKey);
      }
    })();
  }, [bookmarks]);

  const remove = useCallback((entry: BookmarkListEntry) => {
    const d = depsRef.current;
    const store = d.store ?? bookmarkStore;
    void (async () => {
      try {
        await store.delete(entry.bookmark.id);
        if (depsRef.current.doc.id !== entry.bookmark.documentId) return;
        setBookmarks((prev) => prev.filter((b) => b.id !== entry.bookmark.id));
        setNotice('已刪除書籤。');
        setError(null);
      } catch {
        if (depsRef.current.doc.id === entry.bookmark.documentId) {
          setError('書籤刪除失敗，請稍後再試。');
        }
      }
    })();
  }, []);

  const jumpTo = useCallback((entry: BookmarkListEntry) => {
    const d = depsRef.current;
    if (d.isScriptMode) d.exitScriptMode();
    d.onJump();
    void (async () => {
      const result = await d.locate(
        {
          kind: 'anchor',
          anchor: entry.bookmark.anchor,
          fallbackIndex: entry.bookmark.sentenceIndex,
        },
        { play: false },
      );
      if (!result || depsRef.current.doc.id !== entry.bookmark.documentId) return;
      const blockIndex = depsRef.current.doc.blocks.findIndex(
        (b) => b.id === result.blockId,
      );
      if (blockIndex >= 0) depsRef.current.expandWindowToBlock(blockIndex);
      pendingScrollRef.current = {
        sentenceIndex: result.sentenceIndex,
        blockId: result.blockId,
      };
      setJumpNonce((n) => n + 1);
    })();
  }, []);

  // 跳轉捲動：視窗展開掛載後對齊（nonce 供同位置重跳，比照 F1）
  useEffect(() => {
    const target = pendingScrollRef.current;
    if (!target || jumpNonce === 0) return;
    if (depsRef.current.scrollToTarget(target.sentenceIndex, target.blockId)) {
      pendingScrollRef.current = null;
    }
  }, [jumpNonce, deps.visibleStart, deps.visibleEnd, doc.blocks]);

  return {
    open,
    entries,
    loading,
    canAdd: doc.sentences.length > 0,
    notice,
    error,
    toggle,
    close: useCallback(() => setOpen(false), []),
    addAtCurrent,
    jumpTo,
    remove,
  };
}
