import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  type BlockOverride,
  type DocCategory,
  type DocumentRecord,
  type ImportProgress,
  type TextBlock,
} from '@reader/shared';
import {
  type LibrarySettingsSlice,
  type ReaderSettingsSlice,
  type SettingsPatch,
  type UserSettings,
} from './types/settings';
import type { LexiconEntry } from './types/storage';
import { ApiClientError, getQuota } from './api/client';
import { Dialog } from './components/Dialog';
import { LibraryView } from './components/LibraryView';
import { ReaderView } from './components/ReaderView';
import { reconcileVoiceSettings, SettingsDrawer } from './components/SettingsDrawer';
import { UnlockView } from './components/UnlockView';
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
  getLibraryImportState,
  importLibraryData,
  isTombstoned,
  listLexicon,
  listSummaries,
  listTemplates,
  readLibraryForExport,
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
  applyBlockEdit,
  planReanalyze,
  planRestore,
  restoreWithChoice,
  type BlockEditOp,
  type RestoreChoice,
  type RestoreKind,
  type RestorePlan,
} from './app/edit-document';
import {
  buildLibraryExport,
  buildLibraryImportPreview,
  libraryExportFileName,
  parseLibraryExport,
  prepareLibraryImport,
  type LibraryImportSelection,
} from './app/library-transfer';
import { executeImport, type ImportIntent, type RawSourceInput } from './app/import-document';
import { useLibrary } from './hooks/useLibrary';
import { usePlayer } from './hooks/usePlayer';
import { useQuotaVoices } from './hooks/useQuotaVoices';
import { useSettings } from './hooks/useSettings';
import { useUnlock } from './hooks/useUnlock';
import { deriveProgressAnchor, resolveProgressAnchor } from './domain/progress-anchor';
import type { DocumentSummary } from './domain/types';

export function App() {
  const [initState, setInitState] = useState<'loading' | 'error' | 'ready'>('loading');
  const [initError, setInitError] = useState<string | null>(null);
  const [initRetryCount, setInitRetryCount] = useState(0);
  const [activeDoc, setActiveDoc] = useState<DocumentRecord | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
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
  // S8/Q-10 重新分析消失二次確認（full 重解析且有區塊編輯時才出現）
  const [pendingReanalyze, setPendingReanalyze] = useState<{
    title: string;
    userBlockEditCount: number;
    onConfirm: () => Promise<void>;
  } | null>(null);
  const [reanalyzeConfirmBusy, setReanalyzeConfirmBusy] = useState(false);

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
  const activeDocRef = useRef<DocumentRecord | null>(null);
  // ref 紀律（S5）：render 期不寫 ref；commit 入口同步寫入、effect 兜底同步
  useEffect(() => {
    activeDocRef.current = activeDoc;
  }, [activeDoc]);
  const playerIndexRef = useRef(0);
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

  /**
   * 單一 commit 入口（S5，架構書 §8.3）：文件異動一律經此——
   * 目前文件走 commitActiveDoc（進度同步＋摘要衍生），非目前文件只衍生摘要；
   * persist 時同批落盤（儲存原文 next，進度同步僅作用於狀態/摘要，與既有行為相同）。
   * 例外：播放進度只寫摘要層（C-165）、刪除/離開的生命週期清除。
   */
  const commitDocument = useCallback(
    async (
      next: DocumentRecord,
      options: { moveToTop?: boolean; persist?: boolean; forceActivate?: boolean } = {},
    ): Promise<boolean> => {
      if (options.forceActivate || activeDocRef.current?.id === next.id) {
        commitActiveDoc(next, options.moveToTop);
      } else {
        library.upsertSummary(next, options.moveToTop);
      }
      if (options.persist) return saveDocument(next);
      return true;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [commitActiveDoc, saveDocument],
  );

  // S4 背景任務組裝：enrichment／PUA／segment 續載／speech 預跑共用同一 runner
  // （防重入、真取消、tombstone 檢查集中）；App 只注入 ports，不持有編排。
  const [{ runner: backgroundRunner, enrichment, segmentLoader }] = useState(() => {
    const runner = new BackgroundTaskRunner({ isTombstoned });
    const enrichment = new EnrichmentOrchestrator(
      {
        getActiveDoc: () => activeDocRef.current,
        getSettings: () => settingsRef.current,
        getPlayerIndex: () => playerIndexRef.current,
        commitDoc: (doc) => commitDocument(doc, { persist: true }),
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
        commitDoc: (doc) => void commitDocument(doc),
        onBusyChange: setChunkBusy,
        onMissingSource: setMissingSourceDocId,
        onError: setChunkError,
        onSegmentLoaded: (fromBlockIndex) =>
          enrichment.triggerAi({ trigger: 'segment-loaded', fromBlockIndex }),
      },
      runner,
    );
    return { runner, enrichment, segmentLoader };
  });

  // S5 播放狀態下放 usePlayer；App 只注入 ports 並轉發意圖
  const player = usePlayer({
    onProgress: (docId, index) => {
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
    onCacheChange: () => {
      void refreshCacheStats();
      void refreshQuota();
    },
    backgroundTasks: backgroundRunner,
  });
  useEffect(() => {
    playerIndexRef.current = player.playerState.currentIndex;
  }, [player.playerState.currentIndex]);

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

  const handleSettingsChange = (next: UserSettings) => {
    const kind = changeSettings(next);
    if (kind.needsDocumentRebuild && activeDoc) {
      const updated = updateDocumentReadingOptions(
        activeDoc,
        next.readingOptions,
        next.mixedLangMode,
      );
      void commitDocument(updated, { persist: true });
    }
  };

  /** settings patch 入口（S5）：組件只傳變更欄位，App 以最新設定合併 */
  const handleSettingsPatch = (patch: SettingsPatch) => {
    handleSettingsChange({ ...settingsRef.current, ...patch });
  };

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
    await commitDocument(docToSave, { persist: true, moveToTop: true });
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

  const handleUpdateBlocks = async (
    docId: string,
    blocks: TextBlock[],
    overrides?: BlockOverride[],
  ) => {
    // docId 守衛（以 ref 為準）：編輯 debounce 的卸載 flush 可能在離開/切換
    // 文件後抵達，過期 commit 丟棄，避免已離開文件被 commit 復活
    const currentDoc = activeDocRef.current;
    if (!currentDoc || currentDoc.id !== docId) return;
    const updated = updateDocumentBlocks(
      currentDoc,
      blocks,
      settings.mixedLangMode,
      settings.readingOptions,
    );
    // 使用者手動改判角色時移除對應短區塊快取，避免後續同開頭區塊沿用舊 AI 決策
    let nextCache = updated.aiPreviewCache;
    if (nextCache) {
      const prevById = new Map(currentDoc.blocks.map((b) => [b.id, b]));
      let cacheChanged = false;
      const copy = { ...nextCache };
      for (const b of blocks) {
        const prev = prevById.get(b.id);
        if (prev && prev.role !== b.role) {
          const pageCat =
            (b.pageNumber !== undefined ? currentDoc.pageCategories?.[b.pageNumber] : undefined) ??
            currentDoc.category ??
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
    await commitDocument(nextDoc, { persist: true });
  };

  /** S8 區塊新增/刪除/拆分（C-160…C-162）：edit-document 用例＋commit 入口 */
  const handleBlockEdit = async (docId: string, op: BlockEditOp) => {
    const currentDoc = activeDocRef.current;
    if (!currentDoc || currentDoc.id !== docId) return;
    const next = applyBlockEdit(currentDoc, op, {
      mixedLangMode: settings.mixedLangMode,
      readingOptions: settings.readingOptions,
    });
    if (!next) {
      setAiNotice({
        type: 'error',
        message:
          op.kind === 'delete'
            ? '無法刪除：文件須保留至少一個區塊。'
            : op.kind === 'split'
              ? '無法拆分：請先在文字中點選拆分位置（不可在頭尾）。'
              : '無法新增：新區塊文字不可空白。',
      });
      return;
    }
    await commitDocument(next, { persist: true });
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
    await commitDocument(nextDoc, { persist: true });
  };

  const handleDismissPuaBanner = async (dismissedKey: string) => {
    if (!activeDoc) return;
    const nextDoc: DocumentRecord = {
      ...activeDoc,
      puaBannerDismissedKey: dismissedKey,
    };
    await commitDocument(nextDoc, { persist: true });
  };

  const handleReanalyzeDoc = async (
    targetDoc: DocumentSummary | DocumentRecord,
    categoryOverride?: DocCategory,
    options: { confirmedBlockEditLoss?: boolean; onConfirm?: () => Promise<void> } = {},
  ) => {
    const fullTarget =
      activeDocRef.current?.id === targetDoc.id
        ? activeDocRef.current
        : await getDocument(targetDoc.id);
    if (!fullTarget) return;
    // S8/Q-10：full 重解析（有原始檔）使區塊編輯消失，先二次確認；
    // rules_only 保留編輯不提示。確認前不做任何異動。
    const source = await getSourceByDocumentId(fullTarget.id);
    const plan = planReanalyze(fullTarget, Boolean(source));
    if (plan.requiresConfirmation && !options.confirmedBlockEditLoss) {
      setPendingReanalyze({
        title: fullTarget.title,
        userBlockEditCount: plan.userBlockEditCount,
        onConfirm:
          options.onConfirm ??
          (() =>
            handleReanalyzeDoc(targetDoc, categoryOverride, {
              confirmedBlockEditLoss: true,
            })),
      });
      return;
    }
    // S6：先完整計算、最後單一交易寫入（commitDocument→saveDocument 同交易）；
    // 計算失敗原文件不動，僅顯示錯誤提示。
    let updated: DocumentRecord;
    let mode: 'full' | 'rules_only';
    let assets: { aiCarriedCount: number; aiDroppedCount: number; unmatchedCount: number };
    try {
      ({ doc: updated, mode, assets } = await reanalyzeDocument(fullTarget, source, {
        category: categoryOverride,
        mixedLangMode: settings.mixedLangMode,
        readingOptions: settings.readingOptions,
        onNotice: setAppNotice,
      }));
    } catch (err) {
      setAiNotice({
        type: 'error',
        message: err instanceof Error ? `重新分析失敗，原文件未更動：${err.message}` : '重新分析失敗，原文件未更動。',
      });
      return;
    }
    if (await isTombstoned(fullTarget.id)) return;
    const wasActive = activeDocRef.current?.id === fullTarget.id;
    await commitDocument(updated, { persist: true });
    if (wasActive) {
      const assetNotes = [
        assets.aiCarriedCount > 0 ? `保留 ${assets.aiCarriedCount} 筆完全一致的 AI 整理結果` : '',
        assets.unmatchedCount > 0
          ? `${assets.unmatchedCount} 筆手動修正未能自動對應，已列入提示清單`
          : '',
      ].filter(Boolean);
      setAiNotice({
        type: 'info',
        message:
          (mode === 'rules_only'
            ? '此文件未保留原始檔，僅重套規則（無法重切版面）。'
            : '已以原始檔完成重新分析。') +
          (assetNotes.length > 0 ? `（${assetNotes.join('；')}）` : ''),
      });
      // C-169：不一致區段背景漸進補跑（完全一致者已攜帶不重打，省額度）；
      // aiAutoPaused／冷卻／無工作由 enrichment 內部守門。
      if (settings.aiAssistEnabled && !updated.aiAutoPaused) {
        enrichment.triggerAi({ trigger: 'near-playback' });
      }
    }
  };

  const handleChangeCategory = async (
    category: DocCategory,
    confirmedBlockEditLoss = false,
  ) => {
    if (!activeDoc) return;
    // S8/Q-10：改類別經重新分析，full 重解析前先二次確認（範本失效等異動之前）
    if (!confirmedBlockEditLoss) {
      const source = await getSourceByDocumentId(activeDoc.id);
      const plan = planReanalyze(activeDoc, Boolean(source));
      if (plan.requiresConfirmation) {
        setPendingReanalyze({
          title: activeDoc.title,
          userBlockEditCount: plan.userBlockEditCount,
          onConfirm: () => handleChangeCategory(category, true),
        });
        return;
      }
    }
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
      await handleReanalyzeDoc(activeDoc, category, { confirmedBlockEditLoss: true });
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
    await commitDocument(restored, { persist: true });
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
    await commitDocument(nextDoc, { persist: true });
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
      await commitDocument(nextActive);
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
    player.setPlaybackRate(rate);
    handleSettingsPatch({ playbackRate: rate });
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
    if (signal.aborted) throw new DOMException('匯入已取消', 'AbortError');
    return handleImportComplete(doc, rawSource);
  };

  /** S8 書架匯出（C-163）：快照讀取＋序列化，下載由 LibraryTransfer 組件執行 */
  const handleExportLibrary = async (): Promise<{ fileName: string; json: string }> => {
    const now = new Date();
    const snapshot = await readLibraryForExport();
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
    const state = await getLibraryImportState();
    return buildLibraryImportPreview(parsed, state);
  };

  const handleImportLibrary = async (
    file: File,
    selection: LibraryImportSelection,
  ) => {
    const parsed = parseLibraryExport(await file.text());
    const prepared = prepareLibraryImport(parsed, selection, settingsRef.current);
    const result = await importLibraryData(prepared);
    const [loadedDocs, loadedTemplates, loadedLexicon] = await Promise.all([
      listSummaries(),
      listTemplates(),
      listLexicon(),
    ]);
    setDocs(loadedDocs);
    setTemplates(loadedTemplates);
    setLexicon(loadedLexicon);
    if (selection.includeSettings) hydrateSettings(result.settings);
    await refreshCacheStats();
    return {
      documentCount: result.documents.length,
      overwrittenDocumentCount: result.overwrittenDocumentCount,
      revivedDocumentCount: result.revivedDocumentCount,
      lexiconCount: result.lexicon.length,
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
          doc={activeDoc}
          settings={readerSettings}
          userLexicon={lexicon}
          quota={quota}
          playback={{
            state: player.playerState,
            onPlaySentence: player.playFrom,
            onTogglePlay: player.togglePlay,
            onPrev: player.prev,
            onNext: player.next,
            onRateChange: handleRateChange,
            onSleepTimerChange: player.setSleepTimer,
            onDismissError: player.clearError,
          }}
          ai={{
            enabled: settings.aiAssistEnabled,
            busy: aiBusy,
            notice: aiNotice,
            onDismissNotice: () => setAiNotice(null),
            onClean: handleAiClean,
            onRestoreRules: () => requestRestore('rules'),
            onRestorePreviousSnapshot: () => requestRestore('snapshot'),
            onDismissUnmatchedOverrides: () => void handleDismissUnmatchedOverrides(),
            puaBusy: puaAiBusyDocId === activeDoc.id,
            puaError: puaAiError?.docId === activeDoc.id ? puaAiError.message : null,
          }}
          segments={{
            busy: chunkBusy,
            missingSource: missingSourceDocId === activeDoc.id,
            error: chunkError,
            saveSourceLocally: settings.saveSourceLocally,
            onLoadNext: handleLoadNextChunk,
            onReuploadSource: (file) => void handleReuploadSource(file),
            onDismissError: () => setChunkError(null),
          }}
          editing={{
            onUpdateBlocks: (docId, blocks, overrides) =>
              void handleUpdateBlocks(docId, blocks, overrides),
            onBlockEdit: (docId, op) => void handleBlockEdit(docId, op),
            onApplyGlyphMap: (glyphMap) => void handleApplyGlyphMap(glyphMap),
            onDismissPuaBanner: (key) => void handleDismissPuaBanner(key),
            onChangeCategory: (category) => void handleChangeCategory(category),
            onChangeReadingOption: (id, value) => {
              handleSettingsPatch({
                readingOptions: { ...settingsRef.current.readingOptions, [id]: value },
                ...(id === 'bible.skipCitations'
                  ? { skipBibleCitations: Boolean(value) }
                  : {}),
              });
            },
            onSaveLexiconEntry: (entry) => void handleSaveLexiconEntry(entry),
          }}
          onBack={() => {
            player.pause();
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
            onOpenSettings: () => {
              setSettingsOpen(true);
              void refreshQuota();
              void refreshCacheStats();
            },
            onOpenDoc: async (doc) => {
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
                  void commitDocument(targetDoc, { forceActivate: true });
                });
                if (targetDoc.lastSentenceIndex === 0) {
                  window.scrollTo({ top: 0, behavior: 'instant' });
                }
              });
            } else {
              void commitDocument(targetDoc, { forceActivate: true });
              if (targetDoc.lastSentenceIndex === 0) {
                requestAnimationFrame(() => window.scrollTo({ top: 0, behavior: 'instant' }));
              }
            }
            },
            onImport: handleImportIntent,
            onReanalyzeDoc: (doc) => handleReanalyzeDoc(doc),
            onDeleteDoc: handleDeleteDoc,
            transfer: {
              onExportLibrary: handleExportLibrary,
              onInspectLibraryImport: handleInspectLibraryImport,
              onImportLibrary: handleImportLibrary,
            },
          }}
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

      <Dialog
        open={pendingReanalyze !== null}
        onClose={() => {
          if (!reanalyzeConfirmBusy) setPendingReanalyze(null);
        }}
        title="重新分析前確認"
      >
        {pendingReanalyze && (
          <div>
            <p>
              「{pendingReanalyze.title}」有 {pendingReanalyze.userBlockEditCount}{' '}
              處手動區塊編輯（新增／刪除／拆分）。以原始檔重新分析後，這些區塊編輯將消失且無法復原
              （角色、文字等其他手動修正仍依原機制保留）。確定要重新分析嗎？
            </p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn"
                data-autofocus
                disabled={reanalyzeConfirmBusy}
                onClick={() => setPendingReanalyze(null)}
              >
                取消，保留區塊編輯
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={reanalyzeConfirmBusy}
                onClick={async () => {
                  const { onConfirm } = pendingReanalyze;
                  setReanalyzeConfirmBusy(true);
                  try {
                    await onConfirm();
                  } finally {
                    setReanalyzeConfirmBusy(false);
                    setPendingReanalyze(null);
                  }
                }}
              >
                {reanalyzeConfirmBusy ? '分析中…' : '確定重新分析'}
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
          onSave: (entry) => void handleSaveLexiconEntry(entry),
          onDelete: (id) => void handleDeleteLexiconEntry(id),
          onClear: () => void handleClearLexicon(),
        }}
        onLock={handleLock}
      />
    </>
  );
}
