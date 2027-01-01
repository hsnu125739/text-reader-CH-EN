import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  type BlockOverride,
  type DocCategory,
  type DocumentRecord,
  type TextBlock,
} from '@reader/shared';
import { DEFAULT_SETTINGS, type UserSettings } from './types/settings';
import type { LexiconEntry } from './types/storage';
import { ApiClientError, getQuota } from './api/client';
import { Dialog } from './components/Dialog';
import { LibraryView, type RawSourceInput } from './components/LibraryView';
import { ReaderView } from './components/ReaderView';
import { reconcileVoiceSettings, SettingsDrawer } from './components/SettingsDrawer';
import { UnlockView } from './components/UnlockView';
import { ReaderPlayer, type PlayerState, type SleepTimerMode } from './core/player';
import {
  applyGlyphMapToDocument,
  updateDocumentBlocks,
  updateDocumentReadingOptions,
} from './core/pipeline';
import { buildAiPreviewKey } from './domain/ai-decisions';
import { collectPuaGlyphs } from './core/pua';
import { clearRawBufferCache, evictRawBuffer } from './core/staged-loader';
import { buildSourceBlobRecord, reanalyzeDocument } from './core/reanalyze';
import {
  invalidateTemplateOnUserOverride,
  matchTemplate,
  recordTemplateObservation,
} from './core/templates';
import {
  clearAllSources,
  clearAudioCache,
  clearLexicon,
  clearTemplates,
  deleteDocument,
  deleteLexiconEntry,
  deleteTemplate,
  getDocument,
  getSettings,
  getSourceByDocumentId,
  isTombstoned,
  listLexicon,
  listSummaries,
  listTemplates,
  requestPersistentStorage,
  saveDocument as saveDocumentRaw,
  saveLexiconEntry,
  saveSource,
  saveTemplate,
  updateDocumentProgress,
} from './adapters/db';
import { withStorageNotice, type PipelineNotice } from './app/notices';
import { assertStorageQuotaForBytes } from './app/input-boundary';
import { BackgroundTaskRunner } from './app/background-tasks';
import { EnrichmentOrchestrator, type EnrichmentTrigger } from './app/enrichment';
import { SegmentLoader } from './app/segment-loading';
import {
  planRestore,
  restoreWithChoice,
  type RestoreChoice,
  type RestoreKind,
  type RestorePlan,
} from './app/edit-document';
import { useLibrary } from './hooks/useLibrary';
import { useQuotaVoices } from './hooks/useQuotaVoices';
import { useSettings } from './hooks/useSettings';
import { useUnlock } from './hooks/useUnlock';
import { deriveProgressAnchor, resolveProgressAnchor } from './domain/progress-anchor';
import type { DocumentSummary } from './domain/types';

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
  const [initState, setInitState] = useState<'loading' | 'error' | 'ready'>('loading');
  const [initError, setInitError] = useState<string | null>(null);
  const [initRetryCount, setInitRetryCount] = useState(0);
  const [activeDoc, setActiveDoc] = useState<DocumentRecord | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [playerState, setPlayerState] = useState<PlayerState>(INITIAL_PLAYER_STATE);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiNotice, setAiNotice] = useState<{ type: 'info' | 'error'; message: string } | null>(null);
  // C-167 非阻斷提示（分類降級／儲存失敗／規則跳過／軟警告）
  const [appNotice, setAppNotice] = useState<PipelineNotice | null>(null);
  const [chunkBusy, setChunkBusy] = useState(false);
  const [missingSourceDocId, setMissingSourceDocId] = useState<string | null>(null);
  const [chunkError, setChunkError] = useState<string | null>(null);
  const [puaAiBusyDocId, setPuaAiBusyDocId] = useState<string | null>(null);
  const [puaAiError, setPuaAiError] = useState<{ docId: string; message: string } | null>(null);
  // C-168 還原二選一待確認（有 user 修正時才出現）
  const [pendingRestore, setPendingRestore] = useState<RestorePlan | null>(null);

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
  const playerRef = useRef<ReaderPlayer | null>(null);
  const {
    unlocked, setUnlocked, unlockError, handleUnlock: unlockWithPasscode,
    handleLock: lockApp, getStoredPasscode, clearStoredPasscode,
  } = useUnlock({ onLockSideEffects: () => playerRef.current?.pause() });

  const activeDocRef = useRef<DocumentRecord | null>(null);
  activeDocRef.current = activeDoc;
  const playerIndexRef = useRef(playerState.currentIndex);
  playerIndexRef.current = playerState.currentIndex;
  const openReqIdRef = useRef(0);

  const commitActiveDoc = useCallback((next: DocumentRecord, moveToTop = false) => {
    const syncedIndex =
      activeDocRef.current?.id === next.id
        ? Math.max(next.lastSentenceIndex, activeDocRef.current.lastSentenceIndex)
        : next.lastSentenceIndex;
    // 既有錨點 resolve 後與 index 不一致＝sentences 已位移（rebuild），錨點為權威；
    // 一致但進度已前進（背景 commit 落後）才依新 index 衍生錨點。
    const anchorIndex = next.progressAnchor
      ? resolveProgressAnchor(next, next.progressAnchor, next.lastSentenceIndex)
      : next.lastSentenceIndex;
    const syncedAnchor =
      anchorIndex !== next.lastSentenceIndex
        ? next.progressAnchor
        : deriveProgressAnchor(next, syncedIndex);
    const synced: DocumentRecord = {
      ...next,
      lastSentenceIndex: anchorIndex !== next.lastSentenceIndex ? anchorIndex : syncedIndex,
      ...(syncedAnchor ? { progressAnchor: syncedAnchor } : {}),
    };
    activeDocRef.current = synced;
    setActiveDoc(synced);
    library.upsertSummary(synced, moveToTop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 儲存失敗可見化（C-167）：所有文件儲存經此包裝，失敗顯示非阻斷提示而非靜默
  const saveDocument = useCallback(async (doc: DocumentRecord): Promise<boolean> => {
    const result = await withStorageNotice(() => saveDocumentRaw(doc), setAppNotice);
    return result.ok ? result.value : false;
  }, []);

  // S4 背景任務組裝：enrichment／PUA／segment 續載／speech 預跑共用同一 runner
  // （防重入、真取消、tombstone 檢查集中）；App 只注入 ports，不持有編排。
  const backgroundRef = useRef<{
    runner: BackgroundTaskRunner;
    enrichment: EnrichmentOrchestrator;
    segmentLoader: SegmentLoader;
  } | null>(null);
  if (!backgroundRef.current) {
    const runner = new BackgroundTaskRunner({ isTombstoned });
    const enrichment = new EnrichmentOrchestrator(
      {
        getActiveDoc: () => activeDocRef.current,
        getSettings: () => settingsRef.current,
        getPlayerIndex: () => playerIndexRef.current,
        commitDoc: async (doc) => {
          commitActiveDoc(doc);
          return saveDocument(doc);
        },
        onAiBusyChange: setAiBusy,
        onAiNotice: setAiNotice,
        onPuaBusyChange: setPuaAiBusyDocId,
        onPuaError: (error, docId) =>
          setPuaAiError((prev) => error ?? (prev?.docId === docId ? null : prev)),
        refreshQuota: () => void refreshQuota(),
      },
      runner,
    );
    const segmentLoader = new SegmentLoader(
      {
        getActiveDoc: () => activeDocRef.current,
        getSettings: () => settingsRef.current,
        saveDoc: saveDocument,
        commitDoc: (doc) => commitActiveDoc(doc),
        onBusyChange: setChunkBusy,
        onMissingSource: setMissingSourceDocId,
        onError: setChunkError,
        onSegmentLoaded: (fromBlockIndex) =>
          enrichment.triggerAi({ trigger: 'segment-loaded', fromBlockIndex }),
      },
      runner,
    );
    backgroundRef.current = { runner, enrichment, segmentLoader };
  }
  const { runner: backgroundRunner, enrichment, segmentLoader } = backgroundRef.current;

  // PUA 背景辨識觸發（時機與移出前 effect 相同：開啟/文件變化/開關變化）
  useEffect(() => {
    enrichment.triggerPua(activeDoc, unlocked);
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
          getSettings(),
          listSummaries(),
          listTemplates(),
          listLexicon(),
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

  // Create player instance once
  useEffect(() => {
    const player = new ReaderPlayer(
      settings,
      (nextState) => setPlayerState(nextState),
      (docId, index) => {
        const nowIso = new Date().toISOString();
        const active = activeDocRef.current?.id === docId ? activeDocRef.current : null;
        const anchor = active ? deriveProgressAnchor(active, index) : undefined;
        if (active) {
          activeDocRef.current = {
            ...active,
            lastSentenceIndex: index,
            ...(anchor ? { progressAnchor: anchor } : {}),
            updatedAt: nowIso,
          };
        }
        setDocs((prev) =>
          prev.map((d) =>
            d.id === docId
              ? {
                  ...d,
                  lastSentenceIndex: index,
                  ...(anchor ? { progressAnchor: anchor } : {}),
                  updatedAt: nowIso,
                }
              : d,
          ),
        );
        // 進度只寫摘要層（語意錨點 C-165），不觸碰完整文件
        void updateDocumentProgress(docId, anchor, index);
      },
      () => {
        void refreshCacheStats();
        void refreshQuota();
      },
      { backgroundTasks: backgroundRunner },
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
    playerRef.current?.updateLexicon(lexicon);
  }, [lexicon]);

  useEffect(() => {
    playerRef.current?.setDocument(activeDoc);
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

  const handleSettingsChange = (next: UserSettings) => {
    const kind = changeSettings(next);
    if (kind.needsDocumentRebuild && activeDoc) {
      const updated = updateDocumentReadingOptions(
        activeDoc,
        next.readingOptions,
        next.mixedLangMode,
      );
      commitActiveDoc(updated);
      void saveDocument(updated);
    }
  };


  const handleImportComplete = async (
    doc: DocumentRecord,
    rawSource?: RawSourceInput,
  ): Promise<DocumentRecord> => {
    let docToSave = doc;
    if (settings.saveSourceLocally && rawSource) {
      void requestPersistentStorage();
      const source = await buildSourceBlobRecord(doc.id, rawSource.format, rawSource.data, {
        fileName: rawSource.fileName,
        sourceRef: rawSource.sourceRef,
        mimeType: rawSource.mimeType,
      });
      // C-171：存原始檔前查 IDB 配額（PDF/EPUB 軟警告的配額面）
      await assertStorageQuotaForBytes(source.byteLength);
      const savedSource = await withStorageNotice(() => saveSource(source), setAppNotice);
      if (savedSource.ok && savedSource.value) {
        docToSave = { ...doc, sourceId: source.id };
      }
    }
    await saveDocument(docToSave);
    library.upsertSummary(docToSave, true);
    if (
      settings.templateFingerprintEnabled &&
      docToSave.fingerprintSignature &&
      (docToSave.categorySource === 'ai' || docToSave.categorySource === 'fingerprint')
    ) {
      const updatedTpl = recordTemplateObservation(templates, {
        ...docToSave.fingerprintSignature,
        category: docToSave.category ?? 'prose',
      });
      await saveTemplate(updatedTpl);
      library.upsertTemplate(updatedTpl);
    }
    await refreshCacheStats();
    return docToSave;
  };

  const handleDeleteDoc = async (id: string) => {
    // 背景任務真取消＋tombstone（deleteDocument 寫入）雙重防復活（C-166）
    backgroundRunner.cancel({ documentId: id });
    evictRawBuffer(id);
    if (activeDocRef.current?.id === id) {
      activeDocRef.current = null;
      setActiveDoc(null);
      setMissingSourceDocId(null);
      setChunkError(null);
    }
    await deleteDocument(id);
    library.removeDoc(id);
    await refreshCacheStats();
  };

  const handleUpdateBlocks = async (blocks: TextBlock[], overrides?: BlockOverride[]) => {
    if (!activeDoc) return;
    const updated = updateDocumentBlocks(
      activeDoc,
      blocks,
      settings.mixedLangMode,
      settings.readingOptions,
    );
    // 使用者手動改判角色時移除對應短區塊快取，避免後續同開頭區塊沿用舊 AI 決策
    let nextCache = updated.aiPreviewCache;
    if (nextCache) {
      const prevById = new Map(activeDoc.blocks.map((b) => [b.id, b]));
      let cacheChanged = false;
      const copy = { ...nextCache };
      for (const b of blocks) {
        const prev = prevById.get(b.id);
        if (prev && prev.role !== b.role) {
          const pageCat =
            (b.pageNumber !== undefined ? activeDoc.pageCategories?.[b.pageNumber] : undefined) ??
            activeDoc.category ??
            'prose';
          const oldKey = buildAiPreviewKey(prev, pageCat);
          const newKey = buildAiPreviewKey(b, pageCat);
          if (oldKey && oldKey in copy) {
            delete copy[oldKey];
            cacheChanged = true;
          }
          if (newKey && newKey in copy) {
            delete copy[newKey];
            cacheChanged = true;
          }
        }
      }
      if (cacheChanged) {
        nextCache = Object.keys(copy).length > 0 ? copy : undefined;
      }
    }
    const nextDoc: DocumentRecord = {
      ...updated,
      ...(overrides ? { overrides } : {}),
    };
    if (nextCache) nextDoc.aiPreviewCache = nextCache;
    else delete nextDoc.aiPreviewCache;
    commitActiveDoc(nextDoc);
    await saveDocument(nextDoc);
  };

  const handleApplyGlyphMap = async (glyphMap: Record<string, string>) => {
    if (!activeDoc) return;
    const isRevert = Object.values(glyphMap).every((v) => !v.trim());
    const rawNext = applyGlyphMapToDocument(
      activeDoc,
      glyphMap,
      settings.mixedLangMode,
      settings.readingOptions,
    );
    const nextDoc: DocumentRecord = { ...rawNext };
    if (isRevert) {
      nextDoc.puaAutoPaused = true;
      delete nextDoc.puaBannerDismissedKey;
    } else {
      delete nextDoc.puaAutoPaused;
      const allGlyphs = collectPuaGlyphs(nextDoc.blocks);
      const hasUnmapped = allGlyphs.some((g) => !nextDoc.glyphMap?.[g.char]?.trim());
      if (!hasUnmapped) delete nextDoc.puaBannerDismissedKey;
    }
    commitActiveDoc(nextDoc);
    await saveDocument(nextDoc);
  };

  const handleDismissPuaBanner = async (dismissedKey: string) => {
    if (!activeDoc) return;
    const nextDoc: DocumentRecord = {
      ...activeDoc,
      puaBannerDismissedKey: dismissedKey,
    };
    commitActiveDoc(nextDoc);
    await saveDocument(nextDoc);
  };

  const handleReanalyzeDoc = async (
    targetDoc: DocumentSummary | DocumentRecord,
    categoryOverride?: DocCategory,
  ) => {
    const fullTarget =
      activeDocRef.current?.id === targetDoc.id
        ? activeDocRef.current
        : await getDocument(targetDoc.id);
    if (!fullTarget) return;
    const source = await getSourceByDocumentId(fullTarget.id);
    const { doc: updated, mode } = await reanalyzeDocument(fullTarget, source, {
      category: categoryOverride,
      mixedLangMode: settings.mixedLangMode,
      readingOptions: settings.readingOptions,
      onNotice: setAppNotice,
    });
    if (await isTombstoned(fullTarget.id)) return;
    await saveDocument(updated);
    library.upsertSummary(updated);
    if (activeDocRef.current?.id === fullTarget.id) {
      activeDocRef.current = updated;
      setActiveDoc(updated);
      setAiNotice({
        type: 'info',
        message:
          mode === 'rules_only'
            ? '此文件未保留原始檔，僅重套規則（無法重切版面）。'
            : '已以原始檔完成重新分析。',
      });
    }
  };

  const handleChangeCategory = async (category: DocCategory) => {
    if (!activeDoc) return;
    try {
      const targetTemplateId =
        activeDoc.analysis?.templateId ??
        (activeDoc.fingerprintSignature
          ? matchTemplate(activeDoc.fingerprintSignature, templates, { onlyConfirmed: false })?.id
          : undefined);
      const invalidated = invalidateTemplateOnUserOverride(templates, targetTemplateId, category);
      if (invalidated) {
        await saveTemplate(invalidated);
        library.upsertTemplate(invalidated);
      }
      await handleReanalyzeDoc(activeDoc, category);
    } catch (err) {
      setAiNotice({
        type: 'error',
        message: err instanceof Error ? err.message : '重新分析失敗，請稍後再試。',
      });
    }
  };

  // C-168 還原二選一：有 user 修正先提示（預設保留），無修正直接還原（行為不變）
  const doRestore = async (kind: RestoreKind, choice: RestoreChoice) => {
    if (!activeDoc) return;
    if (kind === 'snapshot' && !activeDoc.previousSnapshot) return;
    const restored = restoreWithChoice(activeDoc, kind, choice, {
      mixedLangMode: settings.mixedLangMode,
      readingOptions: settings.readingOptions,
    });
    commitActiveDoc(restored);
    await saveDocument(restored);
    const unmatchedCount = restored.unmatchedOverrides?.length ?? 0;
    setAiNotice({
      type: 'info',
      message:
        (kind === 'snapshot' ? '已還原至上一版分析結果。' : '已還原規則引擎原始判斷。') +
        (choice === 'keep-user' && unmatchedCount > 0
          ? `有 ${unmatchedCount} 筆手動修正未能自動套回，已列入提示清單。`
          : ''),
    });
  };

  const requestRestore = (kind: RestoreKind) => {
    if (!activeDoc) return;
    if (kind === 'snapshot' && !activeDoc.previousSnapshot) return;
    const plan = planRestore(activeDoc, kind);
    if (plan.requiresChoice) setPendingRestore(plan);
    else void doRestore(kind, 'overwrite');
  };

  const handleDismissUnmatchedOverrides = async () => {
    if (!activeDoc) return;
    const nextDoc = { ...activeDoc };
    delete nextDoc.unmatchedOverrides;
    await saveDocument(nextDoc);
    commitActiveDoc(nextDoc);
  };

  // AI/續載編排在 app/enrichment 與 app/segment-loading，App 只轉發意圖
  const handleAiClean = useCallback(
    (options: { trigger: EnrichmentTrigger; fromBlockIndex?: number }): boolean =>
      enrichment.triggerAi(options),
    [enrichment],
  );

  const handleLoadNextChunk = useCallback(
    (targetChunkIndex?: number): boolean => segmentLoader.loadNext(targetChunkIndex),
    [segmentLoader],
  );

  const handleReuploadSource = useCallback(
    async (file: File) => {
      await segmentLoader.reuploadSource(file);
    },
    [segmentLoader],
  );

  const handleClearCache = async () => {
    await clearAudioCache();
    await refreshCacheStats();
  };

  const handleClearSources = async () => {
    clearRawBufferCache();
    await clearAllSources();
    // clearAllSources 已於單一 IndexedDB 交易內移除兩層 sourceId
    setDocs((prev) =>
      prev.map((d) => {
        if (!d.sourceId) return d;
        const copy = { ...d };
        delete copy.sourceId;
        return copy;
      }),
    );
    if (activeDocRef.current?.sourceId) {
      const nextActive = { ...activeDocRef.current };
      delete nextActive.sourceId;
      activeDocRef.current = nextActive;
      setActiveDoc(nextActive);
    }
    await refreshCacheStats();
  };

  const handleDeleteTemplate = async (id: string) => {
    await deleteTemplate(id);
    setTemplates((prev) => prev.filter((t) => t.id !== id));
  };

  const handleClearTemplates = async () => {
    await clearTemplates();
    setTemplates([]);
  };

  const handleSaveLexiconEntry = async (entry: LexiconEntry) => {
    const existing = lexicon.find((item) => item.match === entry.match);
    const saved: LexiconEntry = existing ? { ...entry, id: existing.id } : entry;
    await saveLexiconEntry(saved);
    library.upsertLexiconEntry(saved);
  };

  const handleDeleteLexiconEntry = async (id: string) => {
    await deleteLexiconEntry(id);
    setLexicon((prev) => prev.filter((item) => item.id !== id));
  };

  const handleClearLexicon = async () => {
    await clearLexicon();
    setLexicon([]);
  };

  const handleRateChange = (rate: number) => {
    playerRef.current?.setPlaybackRate(rate);
    changeSettings({ ...settings, playbackRate: rate });
  };

  const handleSleepTimerChange = (mode: SleepTimerMode) => {
    playerRef.current?.setSleepTimer(mode);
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
          doc={activeDoc}
          playerState={playerState}
          settings={settings}
          userLexicon={lexicon}
          onSaveLexiconEntry={(entry) => void handleSaveLexiconEntry(entry)}
          quota={quota}
          aiAssistEnabled={settings.aiAssistEnabled}
          saveSourceLocally={settings.saveSourceLocally}
          chunkBusy={chunkBusy}
          missingSource={missingSourceDocId === activeDoc.id}
          chunkError={chunkError}
          onLoadNextChunk={handleLoadNextChunk}
          onReuploadSource={(file) => void handleReuploadSource(file)}
          onDismissChunkError={() => setChunkError(null)}
          onChangeReadingOption={(id, value) => {
            const nextReadingOptions = {
              ...settings.readingOptions,
              [id]: value,
            };
            handleSettingsChange({
              ...settings,
              readingOptions: nextReadingOptions,
              ...(id === 'bible.skipCitations' ? { skipBibleCitations: Boolean(value) } : {}),
            });
          }}
          aiBusy={aiBusy}
          aiNotice={aiNotice}
          onDismissAiNotice={() => setAiNotice(null)}
          onBack={() => {
            playerRef.current?.pause();
            // 離開文件：enrichment/PUA/續載排隊批次真取消（已 commit 保留，省額度）
            backgroundRunner.cancelExceptDocument(null);
            setAiNotice(null);
            setMissingSourceDocId(null);
            setChunkError(null);
            activeDocRef.current = null;
            setActiveDoc(null);
          }}
          onOpenSettings={() => {
            setSettingsOpen(true);
            void refreshQuota();
            void refreshCacheStats();
          }}
          onAiClean={handleAiClean}
          onRestoreRules={() => requestRestore('rules')}
          onRestorePreviousSnapshot={() => requestRestore('snapshot')}
          onDismissUnmatchedOverrides={() => void handleDismissUnmatchedOverrides()}
          onUpdateBlocks={(blocks, overrides) => void handleUpdateBlocks(blocks, overrides)}
          onApplyGlyphMap={(glyphMap) => void handleApplyGlyphMap(glyphMap)}
          onDismissPuaBanner={(key) => void handleDismissPuaBanner(key)}
          puaAiBusy={puaAiBusyDocId === activeDoc.id}
          puaAiError={puaAiError?.docId === activeDoc.id ? puaAiError.message : null}
          onChangeCategory={(category) => void handleChangeCategory(category)}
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
          templates={templates}
          cachedDocIds={cachedDocIds}
          theme={settings.theme}
          aiAssistEnabled={settings.aiAssistEnabled}
          perPageClassify={settings.perPageClassify}
          saveSourceLocally={settings.saveSourceLocally}
          templateFingerprintEnabled={settings.templateFingerprintEnabled}
          mixedLangMode={settings.mixedLangMode}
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
          onOpenDoc={async (doc) => {
            const reqId = ++openReqIdRef.current;
            setAiNotice(null);
            // 書架只讀摘要層，開書才載完整文件（兩層模型 Q-07）
            const hydrated = await getDocument(doc.id);
            if (reqId !== openReqIdRef.current || !hydrated) return;
            const updated = updateDocumentReadingOptions(
              hydrated,
              settings.readingOptions,
              settings.mixedLangMode,
            );
            const changed =
              updated.sentences.length !== hydrated.sentences.length ||
              updated.sentences.some((s, i) => s.id !== hydrated.sentences[i]?.id);
            const targetDoc = changed ? updated : hydrated;
            // 文件切換中止：取消其他文件的背景批次（真取消，不耗額度）
            backgroundRunner.cancelExceptDocument(targetDoc.id);
            if (changed) {
              void saveDocument(targetDoc);
            }

            const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            if (!reduceMotion && typeof document.startViewTransition === 'function') {
              document.startViewTransition(() => {
                flushSync(() => {
                  commitActiveDoc(targetDoc);
                });
                if (targetDoc.lastSentenceIndex === 0) {
                  window.scrollTo({ top: 0, behavior: 'instant' });
                }
              });
            } else {
              commitActiveDoc(targetDoc);
              if (targetDoc.lastSentenceIndex === 0) {
                requestAnimationFrame(() => window.scrollTo({ top: 0, behavior: 'instant' }));
              }
            }
          }}
          onImportComplete={handleImportComplete}
          onReanalyzeDoc={(doc) => handleReanalyzeDoc(doc)}
          onDeleteDoc={handleDeleteDoc}
          onNotice={setAppNotice}
        />
      )}

      <Dialog
        open={pendingRestore !== null}
        onClose={() => setPendingRestore(null)}
        title="還原前確認"
      >
        {pendingRestore && (
          <div>
            <p>
              目前有 {pendingRestore.userCorrectionCount} 處手動修正。
              {pendingRestore.kind === 'snapshot'
                ? '還原上一版分析時，要保留這些手動修正，還是完全覆蓋？'
                : '還原規則判斷時，要保留這些手動修正，還是完全覆蓋？'}
              保留時若有修正無法套回，將列入提示清單，不會靜默丟失。
            </p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-primary"
                data-autofocus
                onClick={() => {
                  const kind = pendingRestore.kind;
                  setPendingRestore(null);
                  void doRestore(kind, 'keep-user');
                }}
              >
                保留手動修正（預設）
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  const kind = pendingRestore.kind;
                  setPendingRestore(null);
                  void doRestore(kind, 'overwrite');
                }}
              >
                完全覆蓋
              </button>
              <button type="button" className="btn btn-ghost" onClick={() => setPendingRestore(null)}>
                取消
              </button>
            </div>
          </div>
        )}
      </Dialog>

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
        sourcesUsage={sourcesUsage}
        onClearSources={() => void handleClearSources()}
        templates={templates}
        onDeleteTemplate={(id) => void handleDeleteTemplate(id)}
        onClearTemplates={() => void handleClearTemplates()}
        lexicon={lexicon}
        onSaveLexiconEntry={(entry) => void handleSaveLexiconEntry(entry)}
        onDeleteLexiconEntry={(id) => void handleDeleteLexiconEntry(id)}
        onClearLexicon={() => void handleClearLexicon()}
        onLock={handleLock}
      />
    </>
  );
}
