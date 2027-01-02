import { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { DocumentRecord, ImportProgress } from '@reader/shared';
import {
  type LibrarySettingsSlice,
  type ReaderSettingsSlice,
  type SettingsPatch,
} from './types/settings';
import { ApiClientError, getQuota } from './api/client';
import { Dialog } from './components/Dialog';
import { LibraryView } from './components/LibraryView';
import { ReaderView } from './components/ReaderView';
import { SettingsDrawer } from './components/SettingsDrawer';
import { reconcileVoiceSettings } from './components/settings/voice-groups';
import { UnlockView } from './components/UnlockView';
import { clearRawBufferCache, evictRawBuffer } from './core/staged-loader';
import {
  audioCacheStore,
  documentStore,
  glyphMapStore,
  lexiconStore,
  libraryStore,
  settingsStore,
  sourceStore,
  subscribeDocChanges,
  templateStore,
} from './adapters/db';
import type { PipelineNotice } from './app/notices';
import { BackgroundTaskRunner } from './app/background-tasks';
import { EnrichmentOrchestrator } from './app/enrichment';
import { SegmentLoader } from './app/segment-loading';
import {
  buildLibraryExport,
  buildLibraryImportPreview,
  libraryExportFileName,
  parseLibraryExport,
  prepareLibraryImport,
  type LibraryImportSelection,
} from './app/library-transfer';
import { executeImport, type ImportIntent, type RawSourceInput } from './app/import-document';
import { runPersistStage } from './app/persist';
import { useLibrary } from './hooks/useLibrary';
import { usePlayer } from './hooks/usePlayer';
import { useQuotaVoices } from './hooks/useQuotaVoices';
import { useReaderSession } from './hooks/useReaderSession';
import { useSettings } from './hooks/useSettings';
import { useUnlock } from './hooks/useUnlock';

export function App() {
  const [initState, setInitState] = useState<'loading' | 'error' | 'ready'>('loading');
  const [initError, setInitError] = useState<string | null>(null);
  const [initRetryCount, setInitRetryCount] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // C-167 非阻斷提示（分類降級／儲存失敗／規則跳過／軟警告）
  const [appNotice, setAppNotice] = useState<PipelineNotice | null>(null);

  // S4 領域 hooks：設定／書架／配額聲線／解鎖（App 只做組裝）
  const { settings, settingsRef, hydrateSettings, changeSettings, updateSettings } = useSettings();
  const library = useLibrary();
  const {
    docs, setDocs, templates, setTemplates, lexicon, setLexicon,
    cachedDocIds, cacheUsage, sourcesUsage, refreshCacheStats,
  } = library;
  const { voices, quota, setQuota, quotaError, setQuotaError, refreshQuota, refreshVoices } =
    useQuotaVoices({
      onVoicesLoaded: (list) =>
        updateSettings((prev) => reconcileVoiceSettings(prev, list)),
    });
  // 最新集合 ref（session ports 經 ref 讀最新，controller 只建一次）
  const templatesRef = useRef(templates);
  const lexiconRef = useRef(lexicon);
  useEffect(() => {
    templatesRef.current = templates;
    lexiconRef.current = lexicon;
  }, [templates, lexicon]);
  const orchestratorsRef = useRef<{
    runner: BackgroundTaskRunner;
    enrichment: EnrichmentOrchestrator;
    segmentLoader: SegmentLoader;
  } | null>(null);
  const playerRef = useRef<ReturnType<typeof usePlayer> | null>(null);
  const sessionRef = useRef<ReturnType<typeof useReaderSession>['session'] | null>(null);

  /** settings patch 入口（S5）：組件/session 只傳變更欄位，以最新設定合併＋必要時重建 */
  const applySettingsPatch = (patch: SettingsPatch) => {
    const next = { ...settingsRef.current, ...patch };
    const kind = changeSettings(next);
    if (kind.needsDocumentRebuild) sessionRef.current?.applySettingsRebuild(next);
  };

  const openSettings = () => {
    setSettingsOpen(true);
    void refreshQuota();
    void refreshCacheStats();
  };

  // A3 閱讀 session controller：App 只組裝 ports（書架摘要／設定／
  // 背景編排／播放器轉發／開書呈現），session 狀態與意圖在 app/session。
  const { session, state: sessionState } = useReaderSession({
    getSettings: () => settingsRef.current,
    getTemplates: () => templatesRef.current,
    getLexicon: () => lexiconRef.current,
    upsertSummary: library.upsertSummary,
    removeSummary: library.removeDoc,
    applyProgressToSummary: (docId, anchor, index, updatedAt) =>
      setDocs((prev) =>
        prev.map((d) =>
          d.id === docId
            ? {
                ...d,
                lastSentenceIndex: index,
                ...(anchor ? { progressAnchor: anchor } : {}),
                updatedAt,
              }
            : d,
        ),
      ),
    upsertTemplate: library.upsertTemplate,
    upsertLexiconEntry: library.upsertLexiconEntry,
    onAppNotice: setAppNotice,
    patchSettings: applySettingsPatch,
    openSettings,
    refreshCacheStats,
    cancelBackgroundExcept: (documentId) =>
      orchestratorsRef.current?.runner.cancelExceptDocument(documentId),
    cancelBackgroundDocument: (documentId) =>
      orchestratorsRef.current?.runner.cancel({ documentId }),
    triggerAi: (options) =>
      orchestratorsRef.current?.enrichment.triggerAi(options) ?? false,
    triggerPua: (doc, unlocked) =>
      orchestratorsRef.current?.enrichment.triggerPua(doc, unlocked),
    loadNextSegment: (targetChunkIndex) =>
      orchestratorsRef.current?.segmentLoader.loadNext(targetChunkIndex) ?? false,
    reuploadSource: async (file) => {
      await orchestratorsRef.current?.segmentLoader.reuploadSource(file);
    },
    pausePlayback: () => playerRef.current?.pause(),
    playSentence: (index) => playerRef.current?.playFrom(index),
    positionSentence: (index) => playerRef.current?.positionAt(index),
    togglePlay: () => playerRef.current?.togglePlay(),
    prevSentence: () => playerRef.current?.prev(),
    nextSentence: () => playerRef.current?.next(),
    setPlaybackRate: (rate) => playerRef.current?.setPlaybackRate(rate),
    setSleepTimer: (mode) => playerRef.current?.setSleepTimer(mode),
    clearPlaybackError: () => playerRef.current?.clearError(),
    refreshQuota: () => void refreshQuota(),
    estimatePreload: (range) =>
      playerRef.current?.estimatePreload(range) ??
      Promise.resolve({
        range: { fromIndex: 0, toIndex: -1 },
        total: 0, skipped: 0, cached: 0, inFlight: 0,
        pending: 0, pendingChars: 0, pendingCharsByTier: {},
      }),
    preload: (range, onProgress) =>
      playerRef.current?.preload(range, onProgress) ?? {
        done: Promise.resolve({
          total: 0, completed: 0, cached: 0, synthesized: 0,
          synthesizedChars: 0, failed: 0, cancelled: false, fatalError: null,
        }),
        cancel: () => {},
      },
    presentDocumentOpen: (activate) => {
      // 開書捲動定位統一由 ReaderView 的 useInitialReadableScroll 負責（不在此覆寫回 top: 0）
      const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (!reduceMotion && typeof document.startViewTransition === 'function') {
        document.startViewTransition(() => {
          flushSync(activate);
        });
      } else {
        activate();
      }
    },
  });
  const activeDoc = sessionState.doc;
  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  // O3 / 已裁決 #6 跨分頁同步：文件、設定、詞典、範本變更即時同步，
  // listSummaries 以單調序號防亂序覆寫。
  const summariesSeqRef = useRef(0);
  useEffect(
    () =>
      subscribeDocChanges((message) => {
        if (message.type === 'doc-updated' || message.type === 'doc-deleted') {
          const seq = ++summariesSeqRef.current;
          void documentStore
            .listSummaries()
            .then((list) => {
              if (summariesSeqRef.current === seq) setDocs(list);
            })
            .catch(() => undefined);
          void sessionRef.current?.handleExternalDocChange(message);
          if (message.type === 'doc-deleted') void refreshCacheStats();
        } else if (message.type === 'settings-updated') {
          void settingsStore.get().then(hydrateSettings).catch(() => undefined);
        } else if (message.type === 'lexicon-updated') {
          void lexiconStore.list().then(setLexicon).catch(() => undefined);
        } else if (message.type === 'templates-updated') {
          void templateStore.list().then(setTemplates).catch(() => undefined);
        }
      }),
    [setDocs, hydrateSettings, setLexicon, setTemplates, refreshCacheStats],
  );

  // S4 背景任務組裝：enrichment／PUA／segment 續載共用同一 runner
  // （防重入、真取消、tombstone 檢查集中）；狀態回報轉入 session。
  const [{ runner: backgroundRunner, enrichment, segmentLoader }] = useState(() => {
    const runner = new BackgroundTaskRunner({ isTombstoned: documentStore.isTombstoned });
    const enrichment = new EnrichmentOrchestrator(
      {
        getActiveDoc: () => session.getActiveDoc(),
        getSettings: () => settingsRef.current,
        getPlayerIndex: () => session.getPlayerIndex(),
        commitDoc: (doc, meta) =>
          session.commitDocument(doc, {
            persist: true,
            origin: 'ai',
            updateOptions: meta,
          }),
        onAiBusyChange: session.setAiBusy,
        onAiNotice: session.setAiNotice,
        onPuaBusyChange: session.setPuaBusyDocId,
        onPuaError: session.setPuaError,
        onPuaContested: session.setPuaContested,
        // F3 PUA 對映表：查表命中零 API 還原、Vision 結果寫回
        glyphMapTable: glyphMapStore,
        refreshQuota: () => void refreshQuota(),
      },
      runner,
    );
    const segmentLoader = new SegmentLoader(
      {
        getActiveDoc: () => session.getActiveDoc(),
        getSettings: () => settingsRef.current,
        saveDoc: (doc, opts) =>
          session.saveDocument(doc, { origin: 'system', ...opts }),
        commitDoc: (doc) => void session.commitDocument(doc),
        onBusyChange: session.setChunkBusy,
        onMissingSource: session.setMissingSourceDocId,
        onError: session.setChunkError,
        onNotice: setAppNotice,
        onSegmentLoaded: (fromBlockIndex) =>
          enrichment.triggerAi({ trigger: 'segment-loaded', fromBlockIndex }),
      },
      runner,
    );
    return { runner, enrichment, segmentLoader };
  });
  useEffect(() => {
    orchestratorsRef.current = { runner: backgroundRunner, enrichment, segmentLoader };
  }, [backgroundRunner, enrichment, segmentLoader]);
  useEffect(() => () => { backgroundRunner.cancelAll(); }, [backgroundRunner]);

  // S5 播放狀態下放 usePlayer；進度落盤意圖轉入 session
  const player = usePlayer({
    onProgress: session.handlePlaybackProgress,
    onCacheChange: () => {
      void refreshCacheStats();
      void refreshQuota();
    },
    backgroundTasks: backgroundRunner,
  });
  useEffect(() => {
    playerRef.current = player;
  });
  useEffect(() => {
    session.observePlayerIndex(player.playerState.currentIndex);
  }, [player.playerState.currentIndex, session]);

  const {
    unlocked, setUnlocked, unlockError, handleUnlock: unlockWithPasscode,
    handleLock: lockApp, getStoredPasscode, clearStoredPasscode,
  } = useUnlock({
    onLockSideEffects: () => player.pause(),
    onContractMismatch: () =>
      setAppNotice({
        kind: 'contract',
        code: 'CONTRACT_VERSION_MISMATCH',
        message: '前後端版本不一致，部分功能可能異常，請重新整理或稍後再試。',
      }),
  });

  // PUA 背景辨識觸發（時機與移出前 effect 相同：開啟/文件變化/開關變化）
  useEffect(() => {
    session.triggerPua(unlocked);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unlocked, settings.aiAssistEnabled, activeDoc]);


  // Apply theme & reader typography variables to document root
  useEffect(() => {
    const root = document.documentElement;
    if (settings.theme === 'dark') root.dataset.theme = 'dark';
    else delete root.dataset.theme;
    root.style.setProperty('--reader-font-size', `${settings.fontSizePx}px`);
    root.style.setProperty('--reader-line-height', String(settings.lineHeight));
  }, [settings.theme, settings.fontSizePx, settings.lineHeight]);

  // Initialize IndexedDB & check existing passcode
  useEffect(() => {
    let alive = true;
    setInitState('loading');
    setInitError(null);
    (async () => {
      try {
        const [loadedSettings, loadedDocs, loadedTemplates, loadedLexicon] = await Promise.all([
          settingsStore.get(),
          documentStore.listSummaries(),
          templateStore.list(),
          lexiconStore.list(),
        ]);
        if (!alive) return;
        hydrateSettings(loadedSettings);
        setDocs(loadedDocs);
        setTemplates(loadedTemplates);
        setLexicon(loadedLexicon);
        await refreshCacheStats();

        const stored = getStoredPasscode();
        if (stored) {
          try {
            const [q] = await Promise.all([getQuota(), refreshVoices()]);
            if (!alive) return;
            setQuota(q);
            setUnlocked(true);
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
        if (alive) setInitState('ready');
      } catch (err) {
        if (!alive) return;
        setInitError(err instanceof Error ? err.message : '初始化失敗，請重試。');
        setInitState('error');
      }
    })();
    return () => {
      alive = false;
    };
  }, [refreshCacheStats, refreshVoices, initRetryCount, hydrateSettings, getStoredPasscode, clearStoredPasscode, setQuota, setQuotaError, setUnlocked, setDocs, setTemplates, setLexicon]);

  useEffect(() => {
    player.updateSettings(settings);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings]);

  useEffect(() => {
    player.updateLexicon(lexicon);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lexicon]);

  useEffect(() => {
    player.setDocument(activeDoc);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeDoc]);

  const handleUnlock = async (passcode: string) => {
    await unlockWithPasscode(passcode, async () => {
      await Promise.all([refreshQuota(), refreshVoices()]);
    });
  };

  const handleLock = () => {
    setSettingsOpen(false);
    lockApp();
  };

  const handleSettingsPatch = applySettingsPatch;

  // settings 切片（S5）：identity 僅隨切片欄位變化，無關設定變更不觸發朗讀稿重算
  const readerSettings = useMemo<ReaderSettingsSlice>(
    () => ({
      readingOptions: settings.readingOptions,
      skipBibleCitations: settings.skipBibleCitations,
      ssmlEnabled: settings.ssmlEnabled,
      zhVoiceName: settings.zhVoiceName,
      enVoiceName: settings.enVoiceName,
      zhDialogueVoiceName: settings.zhDialogueVoiceName,
      enDialogueVoiceName: settings.enDialogueVoiceName,
      defaultTier: settings.defaultTier,
      aiAssistEnabled: settings.aiAssistEnabled,
      saveSourceLocally: settings.saveSourceLocally,
    }),
    [
      settings.readingOptions,
      settings.skipBibleCitations,
      settings.ssmlEnabled,
      settings.zhVoiceName,
      settings.enVoiceName,
      settings.zhDialogueVoiceName,
      settings.enDialogueVoiceName,
      settings.defaultTier,
      settings.aiAssistEnabled,
      settings.saveSourceLocally,
    ],
  );
  const librarySettings = useMemo<LibrarySettingsSlice>(
    () => ({
      theme: settings.theme,
      aiAssistEnabled: settings.aiAssistEnabled,
      perPageClassify: settings.perPageClassify,
      saveSourceLocally: settings.saveSourceLocally,
      templateFingerprintEnabled: settings.templateFingerprintEnabled,
      mixedLangMode: settings.mixedLangMode,
    }),
    [
      settings.theme,
      settings.aiAssistEnabled,
      settings.perPageClassify,
      settings.saveSourceLocally,
      settings.templateFingerprintEnabled,
      settings.mixedLangMode,
    ],
  );


  // Persist 階段（M4，設計 §4.7）：儲存編排（原始檔／配額／兩層寫入／
  // 範本學習）下沉 app/persist，App 只轉發意圖並同步 UI 狀態。
  const handleImportComplete = async (
    doc: DocumentRecord,
    rawSource?: RawSourceInput,
  ): Promise<DocumentRecord> => {
    const { record, learnedTemplate } = await runPersistStage(
      {
        record: doc,
        rawSource,
        saveSourceLocally: settings.saveSourceLocally,
        templateFingerprintEnabled: settings.templateFingerprintEnabled,
        templates,
      },
      { onNotice: setAppNotice },
    );
    await session.commitDocument(record, { moveToTop: true });
    if (learnedTemplate) library.upsertTemplate(learnedTemplate);
    await refreshCacheStats();
    return record;
  };

  const handleClearCache = async () => {
    await audioCacheStore.clear();
    await refreshCacheStats();
  };

  const handleClearSources = async () => {
    clearRawBufferCache();
    await sourceStore.clearAll();
    // sourceStore.clearAll 已於單一 IndexedDB 交易內移除兩層 sourceId
    setDocs((prev) =>
      prev.map((d) => {
        if (!d.sourceId) return d;
        const copy = { ...d };
        delete copy.sourceId;
        return copy;
      }),
    );
    session.clearActiveSourceId();
    await refreshCacheStats();
  };

  const handleDeleteTemplate = async (id: string) => {
    await templateStore.delete(id);
    setTemplates((prev) => prev.filter((t) => t.id !== id));
  };

  const handleClearTemplates = async () => {
    await templateStore.clear();
    setTemplates([]);
  };

  const handleDeleteLexiconEntry = async (id: string) => {
    await lexiconStore.delete(id);
    setLexicon((prev) => prev.filter((item) => item.id !== id));
  };

  const handleClearLexicon = async () => {
    await lexiconStore.clear();
    setLexicon([]);
  };

  /** 匯入意圖組裝（S5）：LibraryView 轉發意圖，use case 執行＋存檔在此 */
  const handleImportIntent = async (
    intent: ImportIntent,
    onProgress: (progress: ImportProgress) => void,
    signal: AbortSignal,
  ): Promise<DocumentRecord> => {
    const { doc, rawSource } = await executeImport(intent, {
      aiAssistEnabled: settings.aiAssistEnabled,
      perPageClassify: settings.perPageClassify,
      templateFingerprintEnabled: settings.templateFingerprintEnabled,
      templates,
      mixedLangMode: settings.mixedLangMode,
      onNotice: setAppNotice,
      onProgress,
      signal,
    });
    if (signal.aborted) {
      evictRawBuffer(doc.id);
      throw new DOMException('匯入已取消', 'AbortError');
    }
    try {
      return await handleImportComplete(doc, rawSource);
    } catch (err) {
      evictRawBuffer(doc.id);
      throw err;
    }
  };

  /** S8 書架匯出（C-163）：快照讀取＋序列化，下載由 LibraryTransfer 組件執行 */
  const handleExportLibrary = async (): Promise<{ fileName: string; json: string }> => {
    const now = new Date();
    const snapshot = await libraryStore.readForExport();
    return {
      fileName: libraryExportFileName(now),
      json: JSON.stringify(buildLibraryExport(snapshot, now), null, 2),
    };
  };

  /**
   * S8 書架匯入兩段式（使用者 2027-01-01 新指示）：
   * inspect 全檔驗證＋書目預覽（零寫入）；confirm 只匯入勾選的書，
   * 同 id 按書覆蓋、tombstone 勾選復活，設定/詞典/範本獨立勾選。
   */
  const handleInspectLibraryImport = async (file: File) => {
    const parsed = parseLibraryExport(await file.text());
    const state = await libraryStore.importState();
    return buildLibraryImportPreview(parsed, state);
  };

  const handleImportLibrary = async (
    file: File,
    selection: LibraryImportSelection,
  ) => {
    const parsed = parseLibraryExport(await file.text());
    const prepared = prepareLibraryImport(parsed, selection, settingsRef.current);
    const result = await libraryStore.importData(prepared);
    const [loadedDocs, loadedTemplates, loadedLexicon] = await Promise.all([
      documentStore.listSummaries(),
      templateStore.list(),
      lexiconStore.list(),
    ]);
    setDocs(loadedDocs);
    setTemplates(loadedTemplates);
    setLexicon(loadedLexicon);
    // O3：匯入覆蓋目前開啟的文件時同步 session（編輯中延後套用）
    for (const doc of result.documents) {
      void session.handleExternalDocChange({
        type: 'doc-updated',
        docId: doc.id,
        rev: doc.rev ?? 0,
        originTabId: 'self-import',
      });
    }
    if (selection.includeSettings) hydrateSettings(result.settings);
    await refreshCacheStats();
    return {
      documentCount: result.documents.length,
      overwrittenDocumentCount: result.overwrittenDocumentCount,
      revivedDocumentCount: result.revivedDocumentCount,
      lexiconCount: result.lexicon.length,
      bookmarkCount: result.bookmarkCount,
      glyphMapCount: result.glyphMapWrittenCount,
      glyphMapContestedCount: result.glyphMapContestedCount,
      templateCount: result.templates.length,
      settingsApplied: selection.includeSettings,
    };
  };


  if (initState === 'loading') {
    return (
      <main className="app-status-page">
        <section className="app-status-card" role="status" aria-live="polite">
          <h1 className="app-status-title">文字朗讀器</h1>
          <p className="field-hint">正在載入本機書架…</p>
        </section>
      </main>
    );
  }

  if (initState === 'error') {
    return (
      <main className="app-status-page">
        <section className="app-status-card" role="alert" aria-labelledby="init-error-title">
          <h1 id="init-error-title" className="app-status-title">初始化失敗</h1>
          <p className="field-hint">
            無法讀取本機資料（IndexedDB），書架內容未被刪除。請重試；若持續發生，請確認瀏覽器未封鎖本機儲存後重新載入。
          </p>
          {initError && <p className="app-status-detail">{initError}</p>}
          <div className="app-status-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setInitRetryCount((n) => n + 1)}
            >
              重試
            </button>
            <button type="button" className="btn" onClick={() => window.location.reload()}>
              重新載入
            </button>
          </div>
        </section>
      </main>
    );
  }

  if (!unlocked) {
    return <UnlockView initialError={unlockError} onUnlock={handleUnlock} />;
  }

  return (
    <>
      {appNotice && (
        <div className="alert alert-warn" role="status" style={{ margin: 12 }}>
          {appNotice.message}
          <button
            type="button"
            className="btn btn-ghost"
            style={{ marginLeft: 8 }}
            onClick={() => setAppNotice(null)}
          >
            知道了
          </button>
        </div>
      )}
      {activeDoc ? (
        <ReaderView
          session={{ ...sessionState, doc: activeDoc }}
          playerState={player.playerState}
          settings={readerSettings}
          userLexicon={lexicon}
          quota={quota}
          intents={session.intents}
        />
      ) : (
        <LibraryView
          docs={docs}
          cachedDocIds={cachedDocIds}
          settings={librarySettings}
          actions={{
            onToggleTheme: () =>
              handleSettingsPatch({
                theme: settingsRef.current.theme === 'dark' ? 'paper' : 'dark',
              }),
            onOpenSettings: openSettings,
            onOpenDoc: session.openDocument,
            onImport: handleImportIntent,
            onReanalyzeDoc: (doc) => session.reanalyzeDocument(doc),
            onDeleteDoc: session.deleteDocument,
            transfer: {
              onExportLibrary: handleExportLibrary,
              onInspectLibraryImport: handleInspectLibraryImport,
              onImportLibrary: handleImportLibrary,
            },
          }}
        />
      )}

      <Dialog
        open={sessionState.pendingRestore !== null}
        onClose={() => session.cancelRestore()}
        title="還原前確認"
      >
        {sessionState.pendingRestore && (
          <div>
            <p>
              目前有 {sessionState.pendingRestore.userCorrectionCount} 處手動修正。
              {sessionState.pendingRestore.kind === 'snapshot'
                ? '還原上一版分析時，要保留這些手動修正，還是完全覆蓋？'
                : '還原規則判斷時，要保留這些手動修正，還是完全覆蓋？'}
              保留時若有修正無法套回，將列入提示清單，不會靜默丟失。
            </p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-primary"
                data-autofocus
                onClick={() => session.confirmRestore('keep-user')}
              >
                保留手動修正（預設）
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => session.confirmRestore('overwrite')}
              >
                完全覆蓋
              </button>
              <button type="button" className="btn btn-ghost" onClick={() => session.cancelRestore()}>
                取消
              </button>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog
        open={sessionState.pendingReanalyze !== null}
        onClose={() => session.cancelReanalyze()}
        title="重新分析前確認"
      >
        {sessionState.pendingReanalyze && (
          <div>
            <p>
              「{sessionState.pendingReanalyze.title}」有 {sessionState.pendingReanalyze.userBlockEditCount}{' '}
              處手動區塊編輯（新增／刪除／拆分）。以原始檔重新分析後，這些區塊編輯將消失且無法復原
              （角色、文字等其他手動修正仍依原機制保留）。確定要重新分析嗎？
            </p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn"
                data-autofocus
                disabled={sessionState.reanalyzeConfirmBusy}
                onClick={() => session.cancelReanalyze()}
              >
                取消，保留區塊編輯
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={sessionState.reanalyzeConfirmBusy}
                onClick={() => void session.confirmReanalyze()}
              >
                {sessionState.reanalyzeConfirmBusy ? '分析中…' : '確定重新分析'}
              </button>
            </div>
          </div>
        )}
      </Dialog>

      <SettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        settings={settings}
        onPatch={handleSettingsPatch}
        voices={voices}
        quota={{
          status: quota,
          error: quotaError,
          onRefresh: () => void refreshQuota(),
        }}
        storage={{
          cacheUsage,
          onClearCache: () => void handleClearCache(),
          sourcesUsage,
          onClearSources: () => void handleClearSources(),
        }}
        templates={{
          items: templates,
          onDelete: (id) => void handleDeleteTemplate(id),
          onClear: () => void handleClearTemplates(),
        }}
        lexicon={{
          items: lexicon,
          onSave: session.intents.saveLexiconEntry,
          onDelete: (id) => void handleDeleteLexiconEntry(id),
          onClear: () => void handleClearLexicon(),
        }}
        onLock={handleLock}
      />
    </>
  );
}
