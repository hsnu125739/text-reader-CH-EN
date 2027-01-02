/**
 * 文件內搜尋呈現狀態（F1）：查詢輸入 debounce、搜尋結果與高亮衍生、
 * 目前命中與上一個／下一個循環、跳轉編排（session locate 只定位
 * 不播放＋呈現層展開視窗／已跳過區塊／捲動對齊）。
 * ReaderView 只注入呈現相依（視窗展開、捲動、模式）並渲染 SearchPanel，
 * 搜尋邏輯不回流 ReaderView 本體（A3 行數守衛）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DocumentRecord } from '@reader/shared';
import {
  deriveSearchHighlights,
  searchDocument,
  type DocumentSearchResult,
  type SearchHighlightsByBlock,
} from '../app/document-search';
import type { ReaderSessionIntents } from '../app/session';
import {
  expandSearchQueryVariants,
  loadScriptConverters,
  loadedScriptConverters,
  type ScriptConverters,
} from '../core/script-convert';

export interface UseReaderSearchDeps {
  doc: DocumentRecord;
  isScriptMode: boolean;
  exitScriptMode: () => void;
  locate: ReaderSessionIntents['locate'];
  /** 命中區塊在渲染視窗外時展開視窗（視窗政策住 ReaderView） */
  expandWindowToBlock: (blockIndex: number) => void;
  isSkippedBlock: (block: DocumentRecord['blocks'][number]) => boolean;
  expandSkippedBlock: (blockId: string) => void;
  /** 跳轉時恢復自動跟隨（後續播放跟隨命中句） */
  onJump: () => void;
  /**
   * 捲動對齊命中句（無句元素退回區塊）；元素尚未掛載回 false，
   * 視窗展開後 effect 重試。
   */
  scrollToTarget: (sentenceIndex: number | null, blockId: string) => boolean;
  /** 渲染視窗範圍變化時重試待捲動目標 */
  visibleStart: number;
  visibleEnd: number;
}

export interface ReaderSearch {
  open: boolean;
  query: string;
  result: DocumentSearchResult;
  activeHitIndex: number;
  highlights: SearchHighlightsByBlock | null;
  toggle: () => void;
  close: () => void;
  setQuery: (query: string) => void;
  selectHit: (hitIndex: number) => void;
  prevHit: () => void;
  nextHit: () => void;
}

const EMPTY_RESULT: DocumentSearchResult = {
  query: '',
  hits: [],
  truncated: false,
  limit: 0,
};

export function useReaderSearch(deps: UseReaderSearchDeps): ReaderSearch {
  const { doc } = deps;
  const [open, setOpen] = useState(false);
  const [query, setQueryState] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [activeHitIndex, setActiveHitIndex] = useState(-1);
  const [jumpNonce, setJumpNonce] = useState(0);
  const pendingScrollRef = useRef<{ sentenceIndex: number | null; blockId: string } | null>(
    null,
  );
  const depsRef = useRef(deps);
  useEffect(() => {
    depsRef.current = deps;
  });

  // 切換文件關閉搜尋並清空（命中不跨文件）
  useEffect(() => {
    setOpen(false);
    setQueryState('');
    setDebouncedQuery('');
    setActiveHitIndex(-1);
    pendingScrollRef.current = null;
  }, [doc.id]);

  // 輸入 debounce：停止輸入 200ms 後才掃描，大文件不逐字卡 UI
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query), 200);
    return () => window.clearTimeout(timer);
  }, [query]);

  // 繁簡雙關鍵詞：開啟搜尋時懶載入逐字轉換器（字典 lazy chunk），
  // 載入前先以原查詢搜、載入後自動以繁／簡兩形式重搜；載入失敗
  // 降級只搜原查詢，不阻斷搜尋。
  const [converters, setConverters] = useState<ScriptConverters | null>(() =>
    loadedScriptConverters(),
  );
  useEffect(() => {
    if (!open || converters) return;
    let cancelled = false;
    loadScriptConverters()
      .then((loaded) => {
        if (!cancelled) setConverters(loaded);
      })
      .catch(() => {
        // 字典載入失敗：維持原查詢搜尋
      });
    return () => {
      cancelled = true;
    };
  }, [open, converters]);

  const result = useMemo(
    () =>
      open
        ? searchDocument(doc, debouncedQuery, {
            variants: expandSearchQueryVariants(debouncedQuery, converters),
          })
        : EMPTY_RESULT,
    [open, doc, debouncedQuery, converters],
  );
  // 文件重算（AI 整理 commit）可能使命中變少，active 夾限呈現
  const effectiveActiveHitIndex =
    activeHitIndex >= 0 && result.hits.length > 0
      ? Math.min(activeHitIndex, result.hits.length - 1)
      : -1;
  const highlights = useMemo(
    () => (open ? deriveSearchHighlights(doc, result.hits, effectiveActiveHitIndex) : null),
    [open, doc, result.hits, effectiveActiveHitIndex],
  );

  const selectHit = useCallback(
    (hitIndex: number) => {
      const hit = result.hits[hitIndex];
      if (!hit) return;
      const d = depsRef.current;
      if (d.isScriptMode) d.exitScriptMode();
      setActiveHitIndex(hitIndex);
      d.onJump();
      d.expandWindowToBlock(hit.blockIndex);
      const hitBlock = d.doc.blocks[hit.blockIndex];
      if (hitBlock && d.isSkippedBlock(hitBlock)) d.expandSkippedBlock(hit.blockId);
      pendingScrollRef.current = {
        sentenceIndex:
          hit.sentenceIndex !== null &&
          d.doc.sentences[hit.sentenceIndex]?.blockId === hit.blockId
            ? hit.sentenceIndex
            : null,
        blockId: hit.blockId,
      };
      setJumpNonce((n) => n + 1);
      void d.locate(
        hit.sentenceIndex !== null
          ? { kind: 'sentence', sentenceIndex: hit.sentenceIndex }
          : { kind: 'block', blockId: hit.blockId },
        { play: false },
      );
    },
    [result.hits],
  );

  const stepHit = useCallback(
    (direction: 1 | -1) => {
      const count = result.hits.length;
      if (count === 0) return;
      const next =
        effectiveActiveHitIndex < 0
          ? direction === 1
            ? 0
            : count - 1
          : (effectiveActiveHitIndex + direction + count) % count;
      selectHit(next);
    },
    [result.hits.length, effectiveActiveHitIndex, selectHit],
  );

  // 跳轉捲動：視窗展開掛載後對齊（nonce 供同位置重跳）
  useEffect(() => {
    const target = pendingScrollRef.current;
    if (!target || jumpNonce === 0) return;
    if (depsRef.current.scrollToTarget(target.sentenceIndex, target.blockId)) {
      pendingScrollRef.current = null;
    }
  }, [jumpNonce, deps.visibleStart, deps.visibleEnd, doc.blocks]);

  // Ctrl/Cmd+F 開啟文件內搜尋（排除開啟中的 modal dialog 與編輯中 textarea；重複按重新聚焦）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'f') {
        if (document.querySelector('[role="dialog"]')) return;
        const activeTag = (document.activeElement as HTMLElement | null)?.tagName;
        if (activeTag === 'TEXTAREA') return;
        e.preventDefault();
        const d = depsRef.current;
        if (d.isScriptMode) d.exitScriptMode();
        setOpen(true);
        const input = document.querySelector<HTMLInputElement>('.search-panel-input');
        if (input) {
          input.focus();
          input.select();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const toggle = useCallback(() => {
    if (!open && depsRef.current.isScriptMode) depsRef.current.exitScriptMode();
    setOpen((v) => !v);
  }, [open]);

  const setQuery = useCallback((next: string) => {
    setQueryState(next);
    setActiveHitIndex(-1);
  }, []);

  return {
    open,
    query,
    result,
    activeHitIndex: effectiveActiveHitIndex,
    highlights,
    toggle,
    close: useCallback(() => setOpen(false), []),
    setQuery,
    selectHit,
    prevHit: useCallback(() => stepHit(-1), [stepHit]),
    nextHit: useCallback(() => stepHit(1), [stepHit]),
  };
}
