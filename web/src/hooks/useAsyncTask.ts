/**
 * 非同步任務抽象（S5，架構書 §8.3）：busy 狀態＋同步防重入＋取消一體，
 * 取代各組件 busy useState＋ref 雙軌。run 進行中再次呼叫直接回傳 false
 * （同步判定，不等 re-render）；cancel 中止 AbortSignal 並使結果失效
 * （序號守衛，舊任務完成不覆寫狀態）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export interface AsyncTask {
  busy: boolean;
  /** 執行任務；已在執行中回傳 false 不重入。fn 收到取消 signal。 */
  run: (fn: (signal: AbortSignal) => Promise<void>) => Promise<boolean>;
  cancel: () => void;
}

export function useAsyncTask(): AsyncTask {
  const [busy, setBusy] = useState(false);
  const runningRef = useRef(false);
  const controllerRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);

  const cancel = useCallback(() => {
    seqRef.current++;
    controllerRef.current?.abort();
    controllerRef.current = null;
    runningRef.current = false;
    setBusy(false);
  }, []);

  const run = useCallback(
    async (fn: (signal: AbortSignal) => Promise<void>): Promise<boolean> => {
      if (runningRef.current) return false;
      runningRef.current = true;
      const seq = ++seqRef.current;
      const controller = new AbortController();
      controllerRef.current = controller;
      setBusy(true);
      try {
        await fn(controller.signal);
      } finally {
        if (seq === seqRef.current) {
          runningRef.current = false;
          controllerRef.current = null;
          setBusy(false);
        }
      }
      return true;
    },
    [],
  );

  // 卸載時取消，避免完成後 setState 於已卸載組件
  useEffect(() => cancel, [cancel]);

  return { busy, run, cancel };
}
