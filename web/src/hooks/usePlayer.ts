/**
 * 播放狀態 hook（S5，架構書 §7.5）：ReaderPlayer 實例與 PlayerState 住此，
 * App 只注入 ports（進度落盤、快取變化、背景任務 runner）並轉發意圖。
 * 回呼皆穩定 identity，換句更新只重渲染訂閱者中受影響部分（ReaderBlock memo）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DocumentRecord } from '@reader/shared';
import type { BackgroundTaskRunner } from '../app/background-tasks';
import {
  ReaderPlayer,
  type PlayerState,
  type SleepTimerMode,
} from '../core/player';
import { DEFAULT_SETTINGS, type UserSettings } from '../types/settings';
import type { LexiconEntry } from '../types/storage';

export const INITIAL_PLAYER_STATE: PlayerState = {
  documentId: null,
  currentIndex: 0,
  status: { kind: 'idle' },
  playbackRate: DEFAULT_SETTINGS.playbackRate,
  sleepTimer: 'off',
  sleepRemainingSec: null,
};

export interface UsePlayerPorts {
  onProgress: (documentId: string, index: number) => void;
  onCacheChange: (documentId: string) => void;
  backgroundTasks: BackgroundTaskRunner;
}

export function usePlayer(ports: UsePlayerPorts) {
  const [playerState, setPlayerState] = useState<PlayerState>(INITIAL_PLAYER_STATE);
  const playerRef = useRef<ReaderPlayer | null>(null);
  const portsRef = useRef(ports);
  useEffect(() => {
    portsRef.current = ports;
  });

  // Create player instance once（ports 經 ref 讀最新，不重建實例）
  useEffect(() => {
    const player = new ReaderPlayer(
      DEFAULT_SETTINGS,
      (nextState) => setPlayerState(nextState),
      (docId, index) => portsRef.current.onProgress(docId, index),
      (docId) => portsRef.current.onCacheChange(docId),
      { backgroundTasks: portsRef.current.backgroundTasks },
    );
    playerRef.current = player;
    return () => {
      player.destroy();
      playerRef.current = null;
    };
  }, []);

  const updateSettings = useCallback((settings: UserSettings) => {
    playerRef.current?.updateSettings(settings);
  }, []);
  const updateLexicon = useCallback((entries: readonly LexiconEntry[]) => {
    playerRef.current?.updateLexicon(entries);
  }, []);
  const setDocument = useCallback((doc: DocumentRecord | null) => {
    playerRef.current?.setDocument(doc);
  }, []);
  const playFrom = useCallback((index: number) => {
    void playerRef.current?.playFrom(index);
  }, []);
  const togglePlay = useCallback(() => playerRef.current?.togglePlay(), []);
  const pause = useCallback(() => playerRef.current?.pause(), []);
  const prev = useCallback(() => playerRef.current?.prev(), []);
  const next = useCallback(() => playerRef.current?.next(), []);
  const setPlaybackRate = useCallback((rate: number) => {
    playerRef.current?.setPlaybackRate(rate);
  }, []);
  const setSleepTimer = useCallback((mode: SleepTimerMode) => {
    playerRef.current?.setSleepTimer(mode);
  }, []);
  const clearError = useCallback(() => playerRef.current?.clearError(), []);

  return {
    playerState,
    updateSettings,
    updateLexicon,
    setDocument,
    playFrom,
    togglePlay,
    pause,
    prev,
    next,
    setPlaybackRate,
    setSleepTimer,
    clearError,
  };
}
