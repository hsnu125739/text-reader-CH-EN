/**
 * 配額/聲線 hook（S4 自 App 抽出，含序號防護補現況缺口）：
 * 連續 refresh 時舊回應不覆蓋新回應（序號較新者勝）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { QuotaStatus } from '@reader/shared';
import { getQuota, getVoices, type VoiceOption } from '../api/client';

export interface QuotaVoicesPorts {
  fetchQuota?: () => Promise<QuotaStatus>;
  fetchVoices?: () => Promise<VoiceOption[]>;
  /** 聲線清單更新後 reconcile 設定（App 注入，hook 不認識設定形狀） */
  onVoicesLoaded?: (voices: VoiceOption[]) => void;
}

export function useQuotaVoices(ports: QuotaVoicesPorts = {}) {
  const [voices, setVoices] = useState<VoiceOption[]>([]);
  const [quota, setQuota] = useState<QuotaStatus | null>(null);
  const [quotaError, setQuotaError] = useState<string | null>(null);
  const quotaSeqRef = useRef(0);
  const voicesSeqRef = useRef(0);
  const portsRef = useRef(ports);
  useEffect(() => {
    portsRef.current = ports;
  });

  const refreshQuota = useCallback(async () => {
    const seq = ++quotaSeqRef.current;
    try {
      setQuotaError(null);
      const q = await (portsRef.current.fetchQuota ?? getQuota)();
      if (seq !== quotaSeqRef.current) return; // 舊回應不覆蓋新回應
      setQuota(q);
    } catch (err) {
      if (seq !== quotaSeqRef.current) return;
      setQuotaError(err instanceof Error ? err.message : '無法取得額度資訊');
    }
  }, []);

  const refreshVoices = useCallback(async () => {
    const seq = ++voicesSeqRef.current;
    try {
      const list = await (portsRef.current.fetchVoices ?? getVoices)();
      if (seq !== voicesSeqRef.current) return;
      setVoices(list);
      portsRef.current.onVoicesLoaded?.(list);
    } catch {
      // Fallback lists in SettingsDrawer handle missing voice list
    }
  }, []);

  return {
    voices,
    quota,
    setQuota,
    quotaError,
    setQuotaError,
    refreshQuota,
    refreshVoices,
  };
}
