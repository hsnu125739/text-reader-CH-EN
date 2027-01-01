import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  type BlockOverride,
  type DocCategory,
  type DocumentRecord,
  type PuaGlyphSuggestion,
  type QuotaStatus,
  type TemplateFingerprintRecord,
  type TextBlock,
} from '@reader/shared';
import {
  DEFAULT_SETTINGS,
  type UserSettings,
} from './types/settings';
import {
  type LexiconEntry,
} from './types/storage';
import {
  aiClean,
  aiHierarchy,
  aiMergePairs,
  ApiClientError,
  clearStoredPasscode,
  getQuota,
  getStoredPasscode,
  getVoices,
  recognizePuaGlyphs,
  setUnauthorizedHandler,
  verifyPasscode,
  type VoiceOption,
} from './api/client';
import { LibraryView, type RawSourceInput } from './components/LibraryView';
import { ReaderView } from './components/ReaderView';
import { reconcileVoiceSettings, SettingsDrawer } from './components/SettingsDrawer';
import { UnlockView } from './components/UnlockView';
import { ReaderPlayer, type PlayerState, type SleepTimerMode } from './core/player';
import {
  applyAiDecisions,
  applyAiHierarchyDecisions,
  applyAiMergeDecisions,
  applyGlyphMapToDocument,
  buildAiPreviewKey,
  expandAiDecisions,
  loadPendingSegment,
  mergeSegmentIntoDocument,
  restoreRuleRoles,
  selectAiWindow,
  selectBlocksForAiHierarchy,
  selectCrossPageMergePairs,
  updateDocumentBlocks,
  updateDocumentReadingOptions,
} from './core/pipeline';
import {
  buildNumberedPuaContexts,
  collectPuaGlyphs,
  renderPuaContactSheet,
} from './core/pua';
import {
  clearRawBufferCache,
  evictRawBuffer,
  resolveSourceBuffer,
  verifyAndCacheReupload,
} from './core/staged-loader';
import { resolveRolePolicy } from './core/speech';
import {
  buildSourceBlobRecord,
  reanalyzeDocument,
  restorePreviousSnapshot,
} from './core/reanalyze';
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
  getCachedDocumentIds,
  getCacheUsage,
  getDocument,
  getSettings,
  getSourceByDocumentId,
  getSourcesUsage,
  deriveSummary,
  listSummaries,
  listLexicon,
  listTemplates,
  requestPersistentStorage,
  saveDocument as saveDocumentRaw,
  saveLexiconEntry,
  saveSettings,
  saveSource,
  saveTemplate,
  updateDocumentProgress,
} from './adapters/db';
import type { DocumentSummary } from './domain/types';
import { withStorageNotice, type PipelineNotice } from './app/notices';
import { assertStorageQuotaForBytes } from './app/input-boundary';
import { deriveProgressAnchor, resolveProgressAnchor } from './domain/progress-anchor';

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
  const [initState, setInitState] = useState<'loading' | 'error' | 'ready'>('loading');
  const [initError, setInitError] = useState<string | null>(null);
  const [initRetryCount, setInitRetryCount] = useState(0);

  const [settings, setSettings] = useState<UserSettings>(DEFAULT_SETTINGS);
  const [docs, setDocs] = useState<DocumentSummary[]>([]);
  const [templates, setTemplates] = useState<TemplateFingerprintRecord[]>([]);
  const [lexicon, setLexicon] = useState<LexiconEntry[]>([]);
  const [activeDoc, setActiveDoc] = useState<DocumentRecord | null>(null);
  const [cachedDocIds, setCachedDocIds] = useState<Set<string>>(() => new Set());
  const [cacheUsage, setCacheUsage] = useState({ bytes: 0, count: 0 });
  const [sourcesUsage, setSourcesUsage] = useState({ bytes: 0, count: 0 });

  const [voices, setVoices] = useState<VoiceOption[]>([]);
  const [quota, setQuota] = useState<QuotaStatus | null>(null);
  const [quotaError, setQuotaError] = useState<string | null>(null);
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

  const playerRef = useRef<ReaderPlayer | null>(null);
  const aiCooldownUntilRef = useRef(0);
  const aiBusyRef = useRef(false);
  const puaAiBusyRef = useRef(false);
  const puaAttemptedRef = useRef(new Map<string, Set<string>>());
  const activeDocRef = useRef<DocumentRecord | null>(null);
  activeDocRef.current = activeDoc;
  const activeDocIdRef = useRef<string | null>(null);
  activeDocIdRef.current = activeDoc?.id ?? null;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const playerIndexRef = useRef(playerState.currentIndex);
  playerIndexRef.current = playerState.currentIndex;
  const chunkBusyRef = useRef(false);
  const openReqIdRef = useRef(0);
  const deletedDocIdsRef = useRef(new Set<string>());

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
    const summary = deriveSummary(synced);
    setDocs((prev) => {
      if (moveToTop || !prev.some((d) => d.id === summary.id)) {
        return [summary, ...prev.filter((d) => d.id !== summary.id)];
      }
      return prev.map((d) => (d.id === summary.id ? summary : d));
    });
  }, []);

  // Apply theme & reader typography variables to document root
  useEffect(() => {
    const root = document.documentElement;
    if (settings.theme === 'dark') root.dataset.theme = 'dark';
    else delete root.dataset.theme;
    root.style.setProperty('--reader-font-size', `${settings.fontSizePx}px`);
    root.style.setProperty('--reader-line-height', String(settings.lineHeight));
  }, [settings.theme, settings.fontSizePx, settings.lineHeight]);

  const refreshCacheStats = useCallback(async () => {
    const [usage, ids, srcUsage] = await Promise.all([
      getCacheUsage(),
      getCachedDocumentIds(),
      getSourcesUsage(),
    ]);
    setCacheUsage(usage);
    setCachedDocIds(ids);
    setSourcesUsage(srcUsage);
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
      setSettings((prev) => {
        const next = reconcileVoiceSettings(prev, list);
        if (next !== prev) void saveSettings(next);
        return next;
      });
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
        setSettings(loadedSettings);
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
  }, [refreshCacheStats, refreshVoices, initRetryCount]);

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
    await verifyPasscode(passcode);
    setUnlockError(null);
    setUnlocked(true);
    await Promise.all([refreshQuota(), refreshVoices()]);
  };

  const handleLock = () => {
    playerRef.current?.pause();
    clearStoredPasscode();
    setSettingsOpen(false);
    setUnlockError(null);
    setUnlocked(false);
  };

  const handleSettingsChange = (next: UserSettings) => {
    const mixedChanged = next.mixedLangMode !== settings.mixedLangMode;
    const rolePolicyChanged =
      next.readingOptions !== settings.readingOptions &&
      JSON.stringify(resolveRolePolicy(settings)) !==
        JSON.stringify(resolveRolePolicy(next));
    const repeatChorusChanged =
      Boolean(settings.readingOptions['sheet.repeatChorus']) !==
      Boolean(next.readingOptions['sheet.repeatChorus']);
    setSettings(next);
    void saveSettings(next);

    if ((mixedChanged || rolePolicyChanged || repeatChorusChanged) && activeDoc) {
      const updated = updateDocumentReadingOptions(
        activeDoc,
        next.readingOptions,
        next.mixedLangMode,
      );
      commitActiveDoc(updated);
      void saveDocument(updated);
    }
  };

  // 儲存失敗可見化（C-167）：所有文件儲存經此包裝，失敗顯示非阻斷提示而非靜默
  const saveDocument = async (doc: DocumentRecord): Promise<boolean> => {
    const result = await withStorageNotice(() => saveDocumentRaw(doc), setAppNotice);
    return result.ok ? result.value : false;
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
    const summary = deriveSummary(docToSave);
    setDocs((prev) => [summary, ...prev.filter((d) => d.id !== summary.id)]);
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
      setTemplates((prev) => [updatedTpl, ...prev.filter((t) => t.id !== updatedTpl.id)]);
    }
    await refreshCacheStats();
    return docToSave;
  };

  const handleDeleteDoc = async (id: string) => {
    deletedDocIdsRef.current.add(id);
    evictRawBuffer(id);
    if (activeDocIdRef.current === id) {
      activeDocIdRef.current = null;
      activeDocRef.current = null;
      setActiveDoc(null);
      setMissingSourceDocId(null);
      setChunkError(null);
    }
    await deleteDocument(id);
    setDocs((prev) => prev.filter((d) => d.id !== id));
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

  // 開啟 AI 選項時，在背景辨識 PUA 造字並自動套用（不覆蓋使用者已確認的對映；有誤可隨時修改或還原）
  useEffect(() => {
    if (
      !unlocked ||
      !settings.aiAssistEnabled ||
      !activeDoc ||
      activeDoc.sourceFormat !== 'pdf' ||
      activeDoc.puaAutoPaused ||
      puaAiBusyRef.current
    ) {
      return;
    }

    const docId = activeDoc.id;
    const allGlyphs = collectPuaGlyphs(activeDoc.blocks);
    if (allGlyphs.length === 0) return;

    // 若本機已有先前快取的 AI 建議但尚未套用，直接套用（零 API 消耗）
    const unappliedSuggestions = allGlyphs.filter(
      (g) =>
        !activeDoc.glyphMap?.[g.char]?.trim() &&
        Boolean(activeDoc.glyphSuggestions?.[g.char]?.best),
    );
    if (unappliedSuggestions.length > 0) {
      const mergedMap: Record<string, string> = { ...(activeDoc.glyphMap ?? {}) };
      for (const g of unappliedSuggestions) {
        const best = activeDoc.glyphSuggestions?.[g.char]?.best;
        if (best) mergedMap[g.char] = best;
      }
      const applied = applyGlyphMapToDocument(
        activeDoc,
        mergedMap,
        settingsRef.current.mixedLangMode,
        settingsRef.current.readingOptions,
      );
      commitActiveDoc(applied);
      void saveDocument(applied);
      return;
    }

    let attempted = puaAttemptedRef.current.get(docId);
    if (!attempted) {
      attempted = new Set<string>();
      puaAttemptedRef.current.set(docId, attempted);
    }

    const todo = allGlyphs.filter(
      (g) =>
        !activeDoc.glyphMap?.[g.char]?.trim() &&
        !activeDoc.glyphSuggestions?.[g.char] &&
        !attempted!.has(g.char),
    );
    if (todo.length === 0) return;

    for (const g of todo) attempted.add(g.char);
    puaAiBusyRef.current = true;
    setPuaAiBusyDocId(docId);
    setPuaAiError((prev) => (prev?.docId === docId ? null : prev));

    void (async () => {
      try {
        const buffer = await resolveSourceBuffer(activeDoc);
        if (!buffer) return;
        const batches: typeof todo[] = [];
        for (let i = 0; i < todo.length; i += 20) {
          batches.push(todo.slice(i, i + 20));
        }

        const collected: Record<string, PuaGlyphSuggestion> = {};
        for (const batch of batches) {
          if (activeDocIdRef.current !== docId) return;
          const sheet = await renderPuaContactSheet(buffer, batch);
          if (!sheet) continue;
          const items = buildNumberedPuaContexts(
            activeDoc.blocks,
            batch,
            activeDoc.glyphMap,
          );
          const { results } = await recognizePuaGlyphs({
            imageBase64: sheet.base64,
            imageMimeType: sheet.mimeType,
            items,
          });
          batch.forEach((g, idx) => {
            const sug = results[String(idx + 1)];
            if (sug && sug.best) collected[g.char] = sug;
          });
        }

        if (activeDocIdRef.current !== docId || Object.keys(collected).length === 0) return;
        const fresh = activeDocRef.current;
        if (!fresh || fresh.id !== docId) return;
        const mergedSuggestions: Record<string, PuaGlyphSuggestion> = {
          ...(fresh.glyphSuggestions ?? {}),
          ...collected,
        };
        const mergedMap: Record<string, string> = { ...(fresh.glyphMap ?? {}) };
        for (const [ch, sug] of Object.entries(collected)) {
          if (!mergedMap[ch]?.trim()) mergedMap[ch] = sug.best;
        }
        const withSuggestions: DocumentRecord = {
          ...fresh,
          glyphSuggestions: mergedSuggestions,
        };
        const nextDoc = fresh.puaAutoPaused
          ? withSuggestions
          : applyGlyphMapToDocument(
              withSuggestions,
              mergedMap,
              settingsRef.current.mixedLangMode,
              settingsRef.current.readingOptions,
            );
        commitActiveDoc(nextDoc);
        await saveDocument(nextDoc);
        void refreshQuota();
      } catch (err) {
        if (activeDocIdRef.current === docId) {
          setPuaAiError({
            docId,
            message: err instanceof Error ? err.message : 'AI 造字辨識失敗',
          });
        }
      } finally {
        puaAiBusyRef.current = false;
        setPuaAiBusyDocId((prev) => (prev === docId ? null : prev));
      }
    })();
  }, [unlocked, settings.aiAssistEnabled, activeDoc, commitActiveDoc, refreshQuota]);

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
    if (deletedDocIdsRef.current.has(fullTarget.id)) return;
    await saveDocument(updated);
    const summary = deriveSummary(updated);
    setDocs((prev) => prev.map((d) => (d.id === summary.id ? summary : d)));
    if (activeDocIdRef.current === fullTarget.id) {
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
        setTemplates((prev) => [invalidated, ...prev.filter((t) => t.id !== invalidated.id)]);
      }
      await handleReanalyzeDoc(activeDoc, category);
    } catch (err) {
      setAiNotice({
        type: 'error',
        message: err instanceof Error ? err.message : '重新分析失敗，請稍後再試。',
      });
    }
  };

  const handleRestorePreviousSnapshot = async () => {
    if (!activeDoc?.previousSnapshot) return;
    const restored = restorePreviousSnapshot(
      activeDoc,
      settings.mixedLangMode,
      settings.readingOptions,
    );
    await saveDocument(restored);
    commitActiveDoc(restored);
    setAiNotice({ type: 'info', message: '已還原至上一版分析結果。' });
  };

  const handleDismissUnmatchedOverrides = async () => {
    if (!activeDoc) return;
    const nextDoc = { ...activeDoc };
    delete nextDoc.unmatchedOverrides;
    await saveDocument(nextDoc);
    commitActiveDoc(nextDoc);
  };

  const handleAiClean = useCallback(
    (options?: { auto?: boolean; fromBlockIndex?: number }): boolean => {
      const targetDoc = activeDocRef.current;
      if (!targetDoc || aiBusyRef.current) return false;
      if (options?.auto && (targetDoc.aiAutoPaused || Date.now() < aiCooldownUntilRef.current)) {
        return false;
      }

      const targetDocId = targetDoc.id;
      const startCategory = targetDoc.category ?? 'prose';
      const currentBlockId = targetDoc.sentences[playerIndexRef.current]?.blockId;
      const defaultStart = currentBlockId
        ? Math.max(0, targetDoc.blocks.findIndex((b) => b.id === currentBlockId))
        : 0;
      const startIdx = options?.fromBlockIndex ?? defaultStart;
      const windowPlan = selectAiWindow(targetDoc, startIdx);
      const initialHierarchy = selectBlocksForAiHierarchy(targetDoc.blocks, targetDoc.category, {
        onlyUnconfirmed: true,
      });
      const hasHierarchyWork =
        initialHierarchy.headingItems.length > 0 || initialHierarchy.numberedItems.length > 0;
      const hasMergeWork = selectCrossPageMergePairs(targetDoc.blocks).length > 0;
      const hasRoleWork =
        windowPlan.candidates.length > 0 ||
        windowPlan.cachedDecisions.length > 0 ||
        windowPlan.autoCheckedIds.length > 0;

      const setNoticeIfActive = (notice: { type: 'info' | 'error'; message: string } | null) => {
        if (activeDocIdRef.current === targetDocId) setAiNotice(notice);
      };

      if (!hasRoleWork && !hasMergeWork && !hasHierarchyWork) {
        if (!targetDoc.aiAutoRan) {
          const marked: DocumentRecord = { ...targetDoc, aiAutoRan: true };
          commitActiveDoc(marked);
          void saveDocument(marked);
        }
        if (!options?.auto) {
          setNoticeIfActive({ type: 'info', message: '所有區塊皆已整理完畢，無需再呼叫 AI。' });
        }
        return false;
      }

      aiBusyRef.current = true;
      setAiBusy(true);
      setNoticeIfActive(null);

      void (async () => {
        let sentCount = 0;
        const cachedCount = windowPlan.cachedDecisions.length;
        let autoCheckedApplied = false;
        const clearAutoPaused = !options?.auto;

        const getFreshDoc = (): DocumentRecord | null => {
          const fresh = activeDocRef.current;
          if (!fresh || fresh.id !== targetDocId) return null;
          if ((fresh.category ?? 'prose') !== startCategory) return null;
          if (options?.auto && fresh.aiAutoPaused) return null;
          return fresh;
        };

        const commitDoc = async (next: DocumentRecord) => {
          commitActiveDoc(next);
          await saveDocument(next);
        };

        try {
          const statusCb = (msg: string) => {
            if (!options?.auto) setNoticeIfActive({ type: 'info', message: msg });
          };

          // 先落盤快取命中與明確免檢區塊（零 token 消耗）
          if (windowPlan.cachedDecisions.length > 0 || windowPlan.autoCheckedIds.length > 0) {
            const fresh = getFreshDoc();
            if (!fresh) return;
            const curSettings = settingsRef.current;
            const next = applyAiDecisions(fresh, windowPlan.cachedDecisions, curSettings.mixedLangMode, {
              autoCheckedIds: windowPlan.autoCheckedIds,
              readingOptions: curSettings.readingOptions,
              clearAutoPaused,
            });
            autoCheckedApplied = true;
            await commitDoc(next);
          }

          // 分批呼叫 API，每批完成立即合併至最新 doc 並寫入 IndexedDB
          let abortedByChange = false;
          if (windowPlan.candidates.length > 0) {
            await aiClean(windowPlan.candidates, statusCb, async (batchDecisions) => {
              if (abortedByChange) return;
              const fresh = getFreshDoc();
              if (!fresh) {
                abortedByChange = true;
                return;
              }
              const cacheUpdates: Record<string, { role: TextBlock['role'] | 'none'; confidence?: number }> = {};
              for (const d of batchDecisions) {
                const key = windowPlan.candidateKeys.get(d.id);
                if (key) {
                  cacheUpdates[key] = {
                    role: d.role,
                    ...(d.confidence !== undefined ? { confidence: d.confidence } : {}),
                  };
                }
              }
              const curSettings = settingsRef.current;
              const expanded = expandAiDecisions(batchDecisions, windowPlan.duplicateGroups);
              const next = applyAiDecisions(fresh, expanded, curSettings.mixedLangMode, {
                ...(autoCheckedApplied ? {} : { autoCheckedIds: windowPlan.autoCheckedIds }),
                cacheUpdates,
                readingOptions: curSettings.readingOptions,
                clearAutoPaused,
              });
              autoCheckedApplied = true;
              sentCount += batchDecisions.length;
              await commitDoc(next);
            });
            if (abortedByChange) return;
          }

          const beforeMerge = getFreshDoc();
          if (!beforeMerge) return;
          const mergePairs = selectCrossPageMergePairs(beforeMerge.blocks);
          let mergedCount = 0;
          let mergeError: string | null = null;
          if (mergePairs.length > 0) {
            try {
              const mDecisions = await aiMergePairs(mergePairs, statusCb);
              const fresh = getFreshDoc();
              if (!fresh) return;
              const curSettings = settingsRef.current;
              const merged = applyAiMergeDecisions(
                fresh,
                mDecisions,
                curSettings.mixedLangMode,
                curSettings.readingOptions,
              );
              mergedCount = merged.mergedCount;
              if (merged.doc !== fresh) await commitDoc(merged.doc);
            } catch (err) {
              if (err instanceof ApiClientError && err.code === 'RATE_LIMITED') {
                aiCooldownUntilRef.current =
                  Date.now() + (err.retryAfterSec ? err.retryAfterSec * 1000 : 60_000);
              }
              mergeError =
                err instanceof Error ? err.message : '跨頁合併判斷失敗，已保留原分段。';
            }
          }

          const beforeHierarchy = getFreshDoc();
          if (!beforeHierarchy) return;
          const plan = selectBlocksForAiHierarchy(beforeHierarchy.blocks, beforeHierarchy.category, {
            onlyUnconfirmed: true,
          });
          let hierarchyError: string | null = null;
          if (plan.headingItems.length > 0 || plan.numberedItems.length > 0) {
            try {
              if (plan.headingItems.length > 0) {
                const hDecisions = await aiHierarchy('heading', plan.headingItems, statusCb);
                const fresh = getFreshDoc();
                if (!fresh) return;
                const curSettings = settingsRef.current;
                const next = applyAiHierarchyDecisions(
                  fresh,
                  hDecisions,
                  curSettings.mixedLangMode,
                  plan.headingGroupMembers,
                  curSettings.readingOptions,
                );
                await commitDoc(next);
              }
              if (plan.numberedItems.length > 0) {
                const nDecisions = await aiHierarchy('numbered', plan.numberedItems, statusCb);
                const fresh = getFreshDoc();
                if (!fresh) return;
                const curSettings = settingsRef.current;
                const next = applyAiHierarchyDecisions(
                  fresh,
                  nDecisions,
                  curSettings.mixedLangMode,
                  plan.numberedGroupMembers,
                  curSettings.readingOptions,
                );
                await commitDoc(next);
              }
            } catch (err) {
              if (err instanceof ApiClientError && err.code === 'RATE_LIMITED') {
                aiCooldownUntilRef.current =
                  Date.now() + (err.retryAfterSec ? err.retryAfterSec * 1000 : 60_000);
              }
              hierarchyError =
                err instanceof Error ? err.message : 'AI 層次確認失敗，已保留規則層級。';
            }
          }

          const finalFresh = getFreshDoc();
          if (!finalFresh) return;
          if (!finalFresh.aiAutoRan || (clearAutoPaused && finalFresh.aiAutoPaused)) {
            const finalized: DocumentRecord = { ...finalFresh, aiAutoRan: true };
            if (clearAutoPaused) delete finalized.aiAutoPaused;
            await commitDoc(finalized);
          }

          const subErrors = [
            mergeError ? `跨頁合併失敗（已保留原分段）：${mergeError}` : '',
            hierarchyError ? `層次確認失敗（已保留規則層級）：${hierarchyError}` : '',
          ].filter(Boolean);
          if (subErrors.length > 0) {
            const savedCount = sentCount + cachedCount;
            setNoticeIfActive({
              type: 'error',
              message:
                savedCount > 0
                  ? `角色整理已保存 ${savedCount} 筆，但${subErrors.join('；')}`
                  : `AI ${subErrors.join('；')}`,
            });
          } else if (!options?.auto) {
            const remainingAfter = Math.max(0, windowPlan.remainingCount - windowPlan.windowCandidateCount);
            const summary = [
              sentCount > 0 ? `送出判斷 ${sentCount} 筆` : '',
              cachedCount > 0 ? `快取沿用 ${cachedCount} 筆` : '',
              mergedCount > 0 ? `跨頁合併 ${mergedCount} 筆` : '',
              plan.headingItems.length > 0 ? `標題層次 ${plan.headingItems.length} 筆` : '',
              plan.numberedItems.length > 0 ? `編號層次 ${plan.numberedItems.length} 筆` : '',
            ]
              .filter(Boolean)
              .join('、');
            setNoticeIfActive({
              type: 'info',
              message: `本區間整理完成（${summary || '已確認無需調整'}；${remainingAfter > 0 ? `尚餘 ${remainingAfter} 個待整理區塊` : '全文已整理完畢'}）。`,
            });
          }
          void refreshQuota();
        } catch (err) {
          if (err instanceof ApiClientError && err.code === 'RATE_LIMITED') {
            aiCooldownUntilRef.current =
              Date.now() + (err.retryAfterSec ? err.retryAfterSec * 1000 : 60_000);
          }
          const savedParts = [
            sentCount > 0 ? `API ${sentCount} 筆` : '',
            cachedCount > 0 ? `快取 ${cachedCount} 筆` : '',
          ]
            .filter(Boolean)
            .join('、');
          const savedHint = savedParts ? `已保存前段（${savedParts}），其餘` : '';
          const message =
            err instanceof ApiClientError && err.code === 'RATE_LIMITED'
              ? `${savedHint}因免費 AI 額度達速率限制已暫停，請稍後再點繼續。`
              : err instanceof Error
                ? `${savedHint ? `${savedHint}處理失敗：` : ''}${err.message}`
                : 'AI 智慧整理失敗，請稍後再試。';
          setNoticeIfActive({ type: 'error', message });
        } finally {
          aiBusyRef.current = false;
          setAiBusy(false);
        }
      })();

      return true;
    },
    [commitActiveDoc, refreshQuota],
  );

  const handleLoadNextChunk = useCallback(
    (targetChunkIndex?: number, bufferOverride?: ArrayBuffer, skipBusyCheck = false): boolean => {
      const curDoc = activeDocRef.current;
      if (!curDoc || !curDoc.segments) return false;
      if (!skipBusyCheck && chunkBusyRef.current) return false;
      const target =
        targetChunkIndex !== undefined
          ? curDoc.segments.find((c) => c.index === targetChunkIndex && c.parseStatus === 'pending')
          : curDoc.segments.find((c) => c.parseStatus === 'pending');
      if (!target) return false;

      const targetDocId = curDoc.id;
      chunkBusyRef.current = true;
      setChunkBusy(true);
      setChunkError(null);

      void (async () => {
        try {
          const buffer = bufferOverride ?? (await resolveSourceBuffer(curDoc));
          if (!buffer) {
            if (activeDocIdRef.current === targetDocId) {
              setMissingSourceDocId(targetDocId);
            }
            return;
          }
          const latest = activeDocRef.current;
          if (!latest || latest.id !== targetDocId) return;
          const curSettings = settingsRef.current;
          const { doc: parsedChunkDoc, segmentPayload, meta: updatedMeta } = await loadPendingSegment(
            latest,
            buffer,
            target.index,
            curSettings.mixedLangMode,
            curSettings.readingOptions,
          );
          if (deletedDocIdsRef.current.has(targetDocId)) return;

          // 共用 mergeSegmentIntoDocument 合併進最新 activeDoc 快照，避免遺失 styleState／skippedImagePages／totalEstimatedSeconds
          const fresh = activeDocRef.current;
          if (!fresh || fresh.id !== targetDocId) return;
          const { doc: mergedDoc, mergedSegment } = mergeSegmentIntoDocument(
            fresh,
            segmentPayload,
            updatedMeta,
            parsedChunkDoc.skippedImagePages,
            parsedChunkDoc.largeImagePages,
          );
          const fromBlockIndex = fresh.blocks.length;
          const saved = await saveDocument(mergedDoc);
          if (!saved) return; // 已刪除（tombstone）：背景寫入不復活
          if (activeDocIdRef.current === targetDocId) {
            commitActiveDoc(mergedDoc);
            setMissingSourceDocId(null);
            // 每載入完新 segment，若開啟 AI 且未暫停，自動對新段落續跑一輪 AI 整理
            if (
              settingsRef.current.aiAssistEnabled &&
              !mergedDoc.aiAutoPaused &&
              mergedSegment.blocks.length > 0
            ) {
              handleAiClean({ auto: true, fromBlockIndex });
            }
          }
        } catch (err) {
          if (activeDocIdRef.current === targetDocId) {
            setChunkError(err instanceof Error ? err.message : '載入後續分段失敗，請稍後再試。');
          }
        } finally {
          chunkBusyRef.current = false;
          setChunkBusy(false);
        }
      })();

      return true;
    },
    [commitActiveDoc, handleAiClean],
  );

  const handleReuploadSource = useCallback(
    async (file: File) => {
      const curDoc = activeDocRef.current;
      if (!curDoc || chunkBusyRef.current) return;
      const targetDocId = curDoc.id;
      chunkBusyRef.current = true;
      setChunkBusy(true);
      setChunkError(null);
      try {
        const { buffer, sourceId } = await verifyAndCacheReupload(
          curDoc,
          file,
          settingsRef.current.saveSourceLocally,
        );
        if (deletedDocIdsRef.current.has(targetDocId) || activeDocIdRef.current !== targetDocId) {
          chunkBusyRef.current = false;
          setChunkBusy(false);
          return;
        }
        if (sourceId && activeDocRef.current && activeDocRef.current.id === targetDocId) {
          const withSource = { ...activeDocRef.current, sourceId };
          commitActiveDoc(withSource);
          await saveDocument(withSource);
        }
        setMissingSourceDocId(null);
        // 交由 handleLoadNextChunk 接管並於結束時釋放 chunkBusyRef
        const started = handleLoadNextChunk(undefined, buffer, true);
        if (!started) {
          chunkBusyRef.current = false;
          setChunkBusy(false);
        }
      } catch (err) {
        chunkBusyRef.current = false;
        setChunkBusy(false);
        if (activeDocIdRef.current === targetDocId) {
          setChunkError(err instanceof Error ? err.message : '檔案核對失敗，請重新選擇相同檔案。');
        }
      }
    },
    [commitActiveDoc, handleLoadNextChunk],
  );

  const handleRestoreRules = async () => {
    if (!activeDoc) return;
    const restored = updateDocumentReadingOptions(
      restoreRuleRoles(activeDoc, settings.mixedLangMode),
      settings.readingOptions,
      settings.mixedLangMode,
    );
    commitActiveDoc(restored);
    await saveDocument(restored);
    setAiNotice({ type: 'info', message: '已還原規則引擎原始判斷。' });
  };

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
    setLexicon((prev) => [saved, ...prev.filter((item) => item.id !== saved.id)]);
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
    const next = { ...settings, playbackRate: rate };
    setSettings(next);
    void saveSettings(next);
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
            setAiNotice(null);
            setMissingSourceDocId(null);
            setChunkError(null);
            activeDocIdRef.current = null;
            activeDocRef.current = null;
            setActiveDoc(null);
          }}
          onOpenSettings={() => {
            setSettingsOpen(true);
            void refreshQuota();
            void refreshCacheStats();
          }}
          onAiClean={handleAiClean}
          onRestoreRules={() => void handleRestoreRules()}
          onRestorePreviousSnapshot={() => void handleRestorePreviousSnapshot()}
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
