/**
 * 本地草稿＋debounce commit（S5，架構書 §8.3）：打字／拖曳 slider 只更新
 * 本地草稿，靜止 delayMs／flush（失焦、放開）／卸載時才 commit 一次，
 * 不觸發全文重算與高頻寫 DB。外部值變更時草稿乾淨才同步，編輯中不覆蓋。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export interface DebouncedDraft<T> {
  draft: T;
  setDraft: (value: T) => void;
  flush: () => void;
  /** 取消待 commit 並以新值重置草稿（S8 拆分/刪除：舊草稿不得再 flush 覆寫） */
  reset: (value: T) => void;
}

export function useDebouncedDraft<T>(
  value: T,
  delayMs: number,
  onCommit: (value: T) => void,
): DebouncedDraft<T> {
  const [draft, setDraftState] = useState(value);
  const draftRef = useRef(draft);
  const committedRef = useRef(value);
  const timerRef = useRef<number | null>(null);
  const commitRef = useRef(onCommit);

  useEffect(() => {
    commitRef.current = onCommit;
  }, [onCommit]);

  // 外部值變更（還原／其他入口）：草稿乾淨時同步，編輯中不覆蓋使用者輸入
  useEffect(() => {
    if (value !== committedRef.current) {
      if (draftRef.current === committedRef.current) {
        draftRef.current = value;
        setDraftState(value);
      }
      committedRef.current = value;
    }
  }, [value]);

  const flush = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (draftRef.current !== committedRef.current) {
      committedRef.current = draftRef.current;
      commitRef.current(draftRef.current);
    }
  }, []);

  const setDraft = useCallback(
    (next: T) => {
      draftRef.current = next;
      setDraftState(next);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(flush, delayMs);
    },
    [delayMs, flush],
  );

  const reset = useCallback((value: T) => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    draftRef.current = value;
    committedRef.current = value;
    setDraftState(value);
  }, []);

  // 卸載時 flush 未 commit 草稿，不遺失輸入
  useEffect(() => flush, [flush]);

  return { draft, setDraft, flush, reset };
}
