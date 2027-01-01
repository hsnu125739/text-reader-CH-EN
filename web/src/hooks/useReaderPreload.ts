/**
 * 離線預載呈現狀態（F3）：範圍選擇、預載前估算與額度警告確認、
 * 批次進度／取消／完成回報。估算與合成經 session intents 轉發
 * 播放器門面（PlayerPreloadPort）；範圍解析與額度評估在
 * app/offline-preload 純函數。ReaderView 只注入相依並渲染
 * PreloadPanel，預載邏輯不回流 ReaderView 本體（A3 行數守衛）。
 *
 * 流程：開啟面板／換範圍即估算（不耗額度）→ 額度評估需確認時
 * 先警告、使用者確認後才開始（確認的範圍即估算範圍，不漂移）
 * → 逐句進度（節流更新）→ 完成回報（快取／新合成／失敗區分）。
 * 關閉面板不取消進行中批次；切換文件自動取消並重置。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DocumentRecord, QuotaStatus } from '@reader/shared';
import {
  assessPreloadQuota,
  PRELOAD_SCOPE_OPTIONS,
  resolvePreloadRange,
  type PreloadQuotaAssessment,
} from '../app/offline-preload';
import type {
  PreloadEstimate,
  PreloadHandle,
  PreloadProgress,
} from '../core/player';
import type { ReaderSessionIntents } from '../app/session';

export type ReaderPreloadPhase =
  | 'estimating'
  | 'ready'
  | 'confirming'
  | 'running'
  | 'done';

export interface UseReaderPreloadDeps {
  doc: DocumentRecord;
  currentSentenceIndex: number;
  quota: QuotaStatus | null;
  estimatePreload: ReaderSessionIntents['estimatePreload'];
  preload: ReaderSessionIntents['preload'];
  refreshQuota: ReaderSessionIntents['refreshQuota'];
}

export interface ReaderPreload {
  open: boolean;
  phase: ReaderPreloadPhase;
  scopeId: string;
  estimate: PreloadEstimate | null;
  assessment: PreloadQuotaAssessment | null;
  progress: PreloadProgress | null;
  result: PreloadProgress | null;
  error: string | null;
  toggle: () => void;
  close: () => void;
  selectScope: (scopeId: string) => void;
  requestStart: () => void;
  confirmStart: () => void;
  cancelConfirm: () => void;
  cancelRun: () => void;
  /** 完成／失敗後重新估算（已快取部分自動扣除） */
  reestimate: () => void;
}

const PROGRESS_THROTTLE_MS = 150;

export function useReaderPreload(deps: UseReaderPreloadDeps): ReaderPreload {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<ReaderPreloadPhase>('ready');
  const [scopeId, setScopeId] = useState(PRELOAD_SCOPE_OPTIONS[2].id);
  const [estimate, setEstimate] = useState<PreloadEstimate | null>(null);
  const [progress, setProgress] = useState<PreloadProgress | null>(null);
  const [result, setResult] = useState<PreloadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const depsRef = useRef(deps);
  useEffect(() => {
    depsRef.current = deps;
  });
  const estimateSeqRef = useRef(0);
  const handleRef = useRef<PreloadHandle | null>(null);
  const lastProgressAtRef = useRef(0);

  const runEstimate = useCallback(async (targetScopeId: string) => {
    const d = depsRef.current;
    const option =
      PRELOAD_SCOPE_OPTIONS.find((o) => o.id === targetScopeId) ??
      PRELOAD_SCOPE_OPTIONS[0];
    const range = resolvePreloadRange(d.doc, d.currentSentenceIndex, option.scope);
    const seq = ++estimateSeqRef.current;
    setPhase('estimating');
    setError(null);
    try {
      const next = await d.estimatePreload(range);
      if (estimateSeqRef.current !== seq || depsRef.current.doc.id !== d.doc.id) {
        return;
      }
      setEstimate(next);
      setPhase('ready');
    } catch {
      if (estimateSeqRef.current !== seq) return;
      setEstimate(null);
      setError('預載估算失敗，請稍後再試。');
      setPhase('ready');
    }
  }, []);

  // 切換文件：取消進行中批次（播放器亦會取消，此處同步呈現狀態）並重置
  const docId = deps.doc.id;
  const prevDocIdRef = useRef(docId);
  useEffect(() => {
    if (prevDocIdRef.current === docId) return;
    prevDocIdRef.current = docId;
    handleRef.current?.cancel();
    handleRef.current = null;
    estimateSeqRef.current += 1;
    setOpen(false);
    setPhase('ready');
    setEstimate(null);
    setProgress(null);
    setResult(null);
    setError(null);
  }, [docId]);

  const toggle = useCallback(() => {
    if (!open && phase !== 'running') {
      depsRef.current.refreshQuota();
      setResult(null);
      setProgress(null);
      void runEstimate(scopeId);
    }
    setOpen((v) => !v);
  }, [open, phase, runEstimate, scopeId]);

  const selectScope = useCallback(
    (nextScopeId: string) => {
      if (phase === 'running') return;
      setScopeId(nextScopeId);
      setResult(null);
      setProgress(null);
      void runEstimate(nextScopeId);
    },
    [phase, runEstimate],
  );

  const assessment = useMemo(
    () => (estimate ? assessPreloadQuota(estimate, deps.quota) : null),
    [estimate, deps.quota],
  );

  const start = useCallback(() => {
    const d = depsRef.current;
    if (!estimate || phase === 'running') return;
    setPhase('running');
    setResult(null);
    setError(null);
    lastProgressAtRef.current = 0;
    const handle = d.preload(estimate.range, (next) => {
      const now = Date.now();
      if (
        next.completed < next.total &&
        now - lastProgressAtRef.current < PROGRESS_THROTTLE_MS
      ) {
        return;
      }
      lastProgressAtRef.current = now;
      setProgress(next);
    });
    handleRef.current = handle;
    void handle.done.then((final) => {
      if (handleRef.current !== handle) return;
      handleRef.current = null;
      setProgress(final);
      setResult(final);
      setPhase('done');
    });
  }, [estimate, phase]);

  const requestStart = useCallback(() => {
    if (!estimate || phase !== 'ready') return;
    if (assessment?.requiresConfirmation) {
      setPhase('confirming');
      return;
    }
    start();
  }, [assessment, estimate, phase, start]);

  const confirmStart = useCallback(() => {
    if (phase !== 'confirming') return;
    start();
  }, [phase, start]);

  return {
    open,
    phase,
    scopeId,
    estimate,
    assessment,
    progress,
    result,
    error,
    toggle,
    close: useCallback(() => setOpen(false), []),
    selectScope,
    requestStart,
    confirmStart,
    cancelConfirm: useCallback(() => setPhase('ready'), []),
    cancelRun: useCallback(() => handleRef.current?.cancel(), []),
    reestimate: useCallback(() => {
      depsRef.current.refreshQuota();
      setResult(null);
      setProgress(null);
      void runEstimate(scopeId);
    }, [runEstimate, scopeId]),
  };
}
