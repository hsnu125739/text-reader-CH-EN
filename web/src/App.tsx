import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_SETTINGS,
  type DocumentRecord,
  type QuotaStatus,
  type TextBlock,
  type UserSettings,
} from '@reader/shared';
import {
  aiClean,
  ApiClientError,
  clearStoredPasscode,
  getQuota,
  getStoredPasscode,
  getVoices,
  setUnauthorizedHandler,
  verifyPasscode,
  type VoiceOption,
} from './api/client';
import { LibraryView } from './components/LibraryView';
import { ReaderView } from './components/ReaderView';
import { SettingsDrawer } from './components/SettingsDrawer';
import { UnlockView } from './components/UnlockView';
import { ReaderPlayer, type PlayerState, type SleepTimerMode } from './core/player';
import { applyAiDecisions, rebuildSentences, restoreRuleRoles } from './core/pipeline';
import {
  clearAudioCache,
  deleteDocument,
  getCachedDocumentIds,
  getCacheUsage,
  getSettings,
  listDocuments,
  saveDocument,
  saveSettings,
  updateDocumentProgress,
} from './db/storage';

const INITIAL_PLAYER_STATE: PlayerState = {
  documentId: null,
  currentIndex: 0,
  isPlaying: false,
  isLoading: false,
  errorMessage: null,
  playbackRate: DEFAULT_SETTINGS.playbackRate,
  sleepTimer: 'off',
  sleepRemainingSec: null,
};

export function App() {
  const [unlocked, setUnlocked] = useState(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  const [settings, setSettings] = useState<UserSettings>(DEFAULT_SETTINGS);
  const [docs, setDocs] = useState<DocumentRecord[]>([]);
  const [activeDocId, setActiveDocId] = useState<string | null>(null);
  const [cachedDocIds, setCachedDocIds] = useState<Set<string>>(() => new Set());
  const [cacheUsage, setCacheUsage] = useState({ bytes: 0, count: 0 });

  const [voices, setVoices] = useState<VoiceOption[]>([]);
  const [quota, setQuota] = useState<QuotaStatus | null>(null);
  const [quotaError, setQuotaError] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const [playerState, setPlayerState] = useState<PlayerState>(INITIAL_PLAYER_STATE);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiNotice, setAiNotice] = useState<{ type: 'info' | 'error'; message: string } | null>(null);

  const playerRef = useRef<ReaderPlayer | null>(null);
  const activeDoc = docs.find((d) => d.id === activeDocId) ?? null;

  // Apply theme & reader typography variables to document root
  useEffect(() => {
    const root = document.documentElement;
    if (settings.theme === 'dark') root.dataset.theme = 'dark';
    else delete root.dataset.theme;
    root.style.setProperty('--reader-font-size', `${settings.fontSizePx}px`);
    root.style.setProperty('--reader-line-height', String(settings.lineHeight));
  }, [settings.theme, settings.fontSizePx, settings.lineHeight]);

  const refreshCacheStats = useCallback(async () => {
    const [usage, ids] = await Promise.all([getCacheUsage(), getCachedDocumentIds()]);
    setCacheUsage(usage);
    setCachedDocIds(ids);
  }, []);

  const refreshQuota = useCallback(async () => {
    try {
      setQuotaError(null);
      const q = await getQuota();
      setQuota(q);
    } catch (err) {
      setQuotaError(err instanceof Error ? err.message : '無法取得額度資訊');
    }
  }, []);

  const refreshVoices = useCallback(async () => {
    try {
      const list = await getVoices();
      setVoices(list);
    } catch {
      // Fallback lists in SettingsDrawer handle missing voice list
    }
  }, []);

  // Unauthorized handler redirects back to unlock gate
  useEffect(() => {
    setUnauthorizedHandler(() => {
      playerRef.current?.pause();
      clearStoredPasscode();
      setUnlocked(false);
      setUnlockError('通行碼已失效，請重新輸入。');
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  // Initialize IndexedDB & check existing passcode
  useEffect(() => {
    let alive = true;
    (async () => {
      const [loadedSettings, loadedDocs] = await Promise.all([
        getSettings(),
        listDocuments(),
      ]);
      if (!alive) return;
      setSettings(loadedSettings);
      setDocs(loadedDocs);
      await refreshCacheStats();

      const stored = getStoredPasscode();
      if (stored) {
        try {
          const q = await getQuota();
          if (!alive) return;
          setQuota(q);
          setUnlocked(true);
          void refreshVoices();
        } catch (err) {
          if (!alive) return;
          if (err instanceof ApiClientError && err.code === 'UNAUTHORIZED') {
            clearStoredPasscode();
            setUnlocked(false);
          } else {
            // Allow offline access to locally cached documents if backend is unreachable
            setUnlocked(true);
            setQuotaError('目前無法連線至後端服務，仍可離線瀏覽已快取內容。');
          }
        }
      }
      setReady(true);
    })();
    return () => {
      alive = false;
    };
  }, [refreshCacheStats, refreshVoices]);

  // Create player instance once
  useEffect(() => {
    const player = new ReaderPlayer(
      settings,
      (nextState) => setPlayerState(nextState),
      (docId, index) => {
        setDocs((prev) =>
          prev.map((d) =>
            d.id === docId
              ? { ...d, lastSentenceIndex: index, updatedAt: new Date().toISOString() }
              : d,
          ),
        );
        void updateDocumentProgress(docId, index);
      },
      () => {
        void refreshCacheStats();
        void refreshQuota();
      },
    );
    playerRef.current = player;
    return () => {
      player.destroy();
      playerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    playerRef.current?.updateSettings(settings);
  }, [settings]);

  useEffect(() => {
    playerRef.current?.setDocument(activeDoc);
  }, [activeDoc]);

  const handleUnlock = async (passcode: string) => {
    await verifyPasscode(passcode);
    setUnlockError(null);
    setUnlocked(true);
    await Promise.all([refreshQuota(), refreshVoices()]);
  };

  const handleSettingsChange = (next: UserSettings) => {
    const mixedChanged = next.mixedLangMode !== settings.mixedLangMode;
    setSettings(next);
    void saveSettings(next);

    if (mixedChanged && activeDoc) {
      const rebuilt = rebuildSentences(activeDoc.blocks, activeDoc.primaryLang, next.mixedLangMode);
      const updated: DocumentRecord = {
        ...activeDoc,
        sentences: rebuilt.sentences,
        totalEstimatedSeconds: rebuilt.totalEstimatedSeconds,
        updatedAt: new Date().toISOString(),
      };
      setDocs((prev) => prev.map((d) => (d.id === updated.id ? updated : d)));
      void saveDocument(updated);
    }
  };

  const handleImportComplete = async (doc: DocumentRecord) => {
    const rebuilt = rebuildSentences(doc.blocks, doc.primaryLang, settings.mixedLangMode);
    const normalized: DocumentRecord = {
      ...doc,
      sentences: rebuilt.sentences,
      totalEstimatedSeconds: rebuilt.totalEstimatedSeconds,
    };
    await saveDocument(normalized);
    setDocs((prev) => [normalized, ...prev.filter((d) => d.id !== normalized.id)]);
  };

  const handleDeleteDoc = async (id: string) => {
    if (activeDocId === id) setActiveDocId(null);
    await deleteDocument(id);
    setDocs((prev) => prev.filter((d) => d.id !== id));
    await refreshCacheStats();
  };

  const handleUpdateBlocks = async (blocks: TextBlock[]) => {
    if (!activeDoc) return;
    const rebuilt = rebuildSentences(blocks, activeDoc.primaryLang, settings.mixedLangMode);
    const clampedIndex = Math.min(
      activeDoc.lastSentenceIndex,
      Math.max(0, rebuilt.sentences.length - 1),
    );
    const updated: DocumentRecord = {
      ...activeDoc,
      blocks,
      sentences: rebuilt.sentences,
      totalEstimatedSeconds: rebuilt.totalEstimatedSeconds,
      lastSentenceIndex: clampedIndex,
      updatedAt: new Date().toISOString(),
    };
    setDocs((prev) => prev.map((d) => (d.id === updated.id ? updated : d)));
    await saveDocument(updated);
  };

  const handleAiClean = async () => {
    if (!activeDoc || aiBusy) return;
    setAiBusy(true);
    setAiNotice(null);
    try {
      const BATCH_SIZE = 80;
      const allDecisions: Array<{ id: string; role: TextBlock['role'] }> = [];
      for (let i = 0; i < activeDoc.blocks.length; i += BATCH_SIZE) {
        const slice = activeDoc.blocks.slice(i, i + BATCH_SIZE).map((b) => ({
          id: b.id,
          currentRole: b.role,
          preview: b.text.slice(0, 160),
          charCount: b.text.length,
        }));
        const decisions = await aiClean(slice);
        allDecisions.push(...decisions);
      }
      const updated = applyAiDecisions(activeDoc, allDecisions, settings.mixedLangMode);
      await saveDocument(updated);
      setDocs((prev) => prev.map((d) => (d.id === updated.id ? updated : d)));
      setAiNotice({ type: 'info', message: 'AI 智慧整理完成（原文內容未變動，可隨時還原規則判斷）。' });
      void refreshQuota();
    } catch (err) {
      const message =
        err instanceof ApiClientError && err.code === 'RATE_LIMITED'
          ? '免費 AI 額度已達目前速率限制，請稍後再試或改用手動跳過區塊。'
          : err instanceof Error
            ? err.message
            : 'AI 智慧整理失敗，請稍後再試。';
      setAiNotice({ type: 'error', message });
    } finally {
      setAiBusy(false);
    }
  };

  const handleRestoreRules = async () => {
    if (!activeDoc) return;
    const restored = restoreRuleRoles(activeDoc, settings.mixedLangMode);
    await saveDocument(restored);
    setDocs((prev) => prev.map((d) => (d.id === restored.id ? restored : d)));
    setAiNotice({ type: 'info', message: '已還原規則引擎原始判斷。' });
  };

  const handleClearCache = async () => {
    await clearAudioCache();
    await refreshCacheStats();
  };

  const handleRateChange = (rate: number) => {
    playerRef.current?.setPlaybackRate(rate);
    const next = { ...settings, playbackRate: rate };
    setSettings(next);
    void saveSettings(next);
  };

  const handleSleepTimerChange = (mode: SleepTimerMode) => {
    playerRef.current?.setSleepTimer(mode);
  };

  if (!ready) {
    return null;
  }

  if (!unlocked) {
    return <UnlockView initialError={unlockError} onUnlock={handleUnlock} />;
  }

  return (
    <>
      {activeDoc ? (
        <ReaderView
          doc={activeDoc}
          playerState={playerState}
          aiAssistEnabled={settings.aiAssistEnabled}
          skipBibleCitations={settings.skipBibleCitations}
          onToggleSkipBibleCitations={(next) =>
            handleSettingsChange({ ...settings, skipBibleCitations: next })
          }
          aiBusy={aiBusy}
          aiNotice={aiNotice}
          onDismissAiNotice={() => setAiNotice(null)}
          onBack={() => {
            playerRef.current?.pause();
            setAiNotice(null);
            setActiveDocId(null);
          }}
          onOpenSettings={() => {
            setSettingsOpen(true);
            void refreshQuota();
            void refreshCacheStats();
          }}
          onAiClean={() => void handleAiClean()}
          onRestoreRules={() => void handleRestoreRules()}
          onUpdateBlocks={(blocks) => void handleUpdateBlocks(blocks)}
          onPlaySentence={(idx) => void playerRef.current?.playFrom(idx)}
          onTogglePlay={() => playerRef.current?.togglePlay()}
          onPrev={() => playerRef.current?.prev()}
          onNext={() => playerRef.current?.next()}
          onRateChange={handleRateChange}
          onSleepTimerChange={handleSleepTimerChange}
          onDismissPlayerError={() => playerRef.current?.clearError()}
        />
      ) : (
        <LibraryView
          docs={docs}
          cachedDocIds={cachedDocIds}
          theme={settings.theme}
          aiAssistEnabled={settings.aiAssistEnabled}
          perPageClassify={settings.perPageClassify}
          onToggleTheme={() =>
            handleSettingsChange({
              ...settings,
              theme: settings.theme === 'dark' ? 'paper' : 'dark',
            })
          }
          onOpenSettings={() => {
            setSettingsOpen(true);
            void refreshQuota();
            void refreshCacheStats();
          }}
          onOpenDoc={(doc) => {
            setAiNotice(null);
            setActiveDocId(doc.id);
          }}
          onImportComplete={handleImportComplete}
          onDeleteDoc={handleDeleteDoc}
        />
      )}

      <SettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        settings={settings}
        onChange={handleSettingsChange}
        voices={voices}
        quota={quota}
        quotaError={quotaError}
        onRefreshQuota={() => void refreshQuota()}
        cacheUsage={cacheUsage}
        onClearCache={() => void handleClearCache()}
      />
    </>
  );
}
