import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  DEFAULT_SETTINGS,
  type BlockOverride,
  type DocCategory,
  type DocumentRecord,
  type LexiconEntry,
  type QuotaStatus,
  type TemplateFingerprintRecord,
  type TextBlock,
  type UserSettings,
} from '@reader/shared';
import {
  aiClean,
  aiHierarchy,
  ApiClientError,
  clearStoredPasscode,
  getQuota,
  getStoredPasscode,
  getVoices,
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
  expandAiDecisions,
  restoreRuleRoles,
  selectBlocksForAiClean,
  selectBlocksForAiHierarchy,
  updateDocumentBlocks,
  updateDocumentReadingOptions,
} from './core/pipeline';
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
  getSettings,
  getSourceByDocumentId,
  getSourcesUsage,
  listDocuments,
  listLexicon,
  listTemplates,
  requestPersistentStorage,
  saveDocument,
  saveLexiconEntry,
  saveSettings,
  saveSource,
  saveTemplate,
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
  const [templates, setTemplates] = useState<TemplateFingerprintRecord[]>([]);
  const [lexicon, setLexicon] = useState<LexiconEntry[]>([]);
  const [activeDocId, setActiveDocId] = useState<string | null>(null);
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
    (async () => {
      const [loadedSettings, loadedDocs, loadedTemplates, loadedLexicon] = await Promise.all([
        getSettings(),
        listDocuments(),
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
      setDocs((prev) => prev.map((d) => (d.id === updated.id ? updated : d)));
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
      await saveSource(source);
      docToSave = { ...doc, sourceId: source.id };
    }
    await saveDocument(docToSave);
    setDocs((prev) => [docToSave, ...prev.filter((d) => d.id !== docToSave.id)]);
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
    if (activeDocId === id) setActiveDocId(null);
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
    const nextDoc = overrides ? { ...updated, overrides } : updated;
    setDocs((prev) => prev.map((d) => (d.id === nextDoc.id ? nextDoc : d)));
    await saveDocument(nextDoc);
  };

  const handleReanalyzeDoc = async (targetDoc: DocumentRecord, categoryOverride?: DocCategory) => {
    const source = await getSourceByDocumentId(targetDoc.id);
    const { doc: rawUpdated, mode } = await reanalyzeDocument(targetDoc, source, {
      category: categoryOverride,
      mixedLangMode: settings.mixedLangMode,
    });
    const updated = updateDocumentReadingOptions(
      rawUpdated,
      settings.readingOptions,
      settings.mixedLangMode,
    );
    await saveDocument(updated);
    setDocs((prev) => prev.map((d) => (d.id === updated.id ? updated : d)));
    if (activeDocId === targetDoc.id) {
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
    const restored = updateDocumentReadingOptions(
      restorePreviousSnapshot(activeDoc, settings.mixedLangMode),
      settings.readingOptions,
      settings.mixedLangMode,
    );
    await saveDocument(restored);
    setDocs((prev) => prev.map((d) => (d.id === restored.id ? restored : d)));
    setAiNotice({ type: 'info', message: '已還原至上一版分析結果。' });
  };

  const handleDismissUnmatchedOverrides = async () => {
    if (!activeDoc) return;
    const nextDoc = { ...activeDoc };
    delete nextDoc.unmatchedOverrides;
    await saveDocument(nextDoc);
    setDocs((prev) => prev.map((d) => (d.id === nextDoc.id ? nextDoc : d)));
  };

  const handleAiClean = async (options?: { auto?: boolean }) => {
    const targetDoc = activeDoc;
    if (!targetDoc || aiBusy) return;
    const { candidates, duplicateGroups } = selectBlocksForAiClean(targetDoc.blocks);
    const initialPlan = selectBlocksForAiHierarchy(targetDoc.blocks, targetDoc.category);
    const hasHierarchyWork =
      initialPlan.headingItems.length > 0 || initialPlan.numberedItems.length > 0;
    if (candidates.length === 0 && !hasHierarchyWork) {
      if (!targetDoc.aiAutoRan) {
        const marked: DocumentRecord = { ...targetDoc, aiAutoRan: true };
        await saveDocument(marked);
        setDocs((prev) => prev.map((d) => (d.id === marked.id ? marked : d)));
      }
      if (!options?.auto) {
        setAiNotice({ type: 'info', message: '所有區塊皆已明確分類，無需呼叫 AI 整理。' });
      }
      return;
    }
    setAiBusy(true);
    setAiNotice(null);
    let workingDoc = targetDoc;
    let roleStepDone = false;
    try {
      const statusCb = (msg: string) => {
        if (!options?.auto) setAiNotice({ type: 'info', message: msg });
      };
      if (candidates.length > 0) {
        const repDecisions = await aiClean(candidates, statusCb);
        const allDecisions = expandAiDecisions(repDecisions, duplicateGroups);
        workingDoc = applyAiDecisions(workingDoc, allDecisions, settings.mixedLangMode);
        roleStepDone = true;
      }

      const plan =
        candidates.length > 0
          ? selectBlocksForAiHierarchy(workingDoc.blocks, workingDoc.category)
          : initialPlan;
      let hierarchyError: string | null = null;
      if (plan.headingItems.length > 0 || plan.numberedItems.length > 0) {
        try {
          if (plan.headingItems.length > 0) {
            const hDecisions = await aiHierarchy('heading', plan.headingItems, statusCb);
            workingDoc = applyAiHierarchyDecisions(workingDoc, hDecisions, settings.mixedLangMode);
          }
          if (plan.numberedItems.length > 0) {
            const nDecisions = await aiHierarchy('numbered', plan.numberedItems, statusCb);
            workingDoc = applyAiHierarchyDecisions(
              workingDoc,
              nDecisions,
              settings.mixedLangMode,
              plan.numberedGroupMembers,
            );
          }
        } catch (err) {
          hierarchyError =
            err instanceof Error ? err.message : 'AI 層次確認失敗，已保留規則層級。';
        }
      }

      const updated = updateDocumentReadingOptions(
        { ...workingDoc, aiAutoRan: true },
        settings.readingOptions,
        settings.mixedLangMode,
      );
      await saveDocument(updated);
      setDocs((prev) => prev.map((d) => (d.id === updated.id ? updated : d)));
      if (hierarchyError) {
        setAiNotice({
          type: 'error',
          message: roleStepDone
            ? `角色整理已完成，但層次確認失敗（已保留規則層級）：${hierarchyError}`
            : `AI 層次確認失敗（已保留規則層級）：${hierarchyError}`,
        });
      } else if (!options?.auto) {
        const summary = [
          candidates.length > 0
            ? `角色判斷 ${candidates.length} / ${targetDoc.blocks.length} 個區塊`
            : '',
          plan.headingItems.length > 0 ? `標題層次 ${plan.headingItems.length} 筆` : '',
          plan.numberedItems.length > 0 ? `編號層次 ${plan.numberedItems.length} 筆` : '',
        ]
          .filter(Boolean)
          .join('、');
        setAiNotice({
          type: 'info',
          message: `AI 智慧整理完成（${summary}，原文內容未變動，可隨時還原規則判斷）。`,
        });
      }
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
    const restored = updateDocumentReadingOptions(
      restoreRuleRoles(activeDoc, settings.mixedLangMode),
      settings.readingOptions,
      settings.mixedLangMode,
    );
    await saveDocument(restored);
    setDocs((prev) => prev.map((d) => (d.id === restored.id ? restored : d)));
    setAiNotice({ type: 'info', message: '已還原規則引擎原始判斷。' });
  };

  const handleClearCache = async () => {
    await clearAudioCache();
    await refreshCacheStats();
  };

  const handleClearSources = async () => {
    await clearAllSources();
    const cleaned = docs.map((d) => {
      if (!d.sourceId) return d;
      const copy = { ...d };
      delete copy.sourceId;
      return copy;
    });
    await Promise.all(
      cleaned.filter((d, i) => d !== docs[i]).map((d) => saveDocument(d)),
    );
    setDocs(cleaned);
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
          settings={settings}
          userLexicon={lexicon}
          onSaveLexiconEntry={(entry) => void handleSaveLexiconEntry(entry)}
          quota={quota}
          aiAssistEnabled={settings.aiAssistEnabled}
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
            setActiveDocId(null);
          }}
          onOpenSettings={() => {
            setSettingsOpen(true);
            void refreshQuota();
            void refreshCacheStats();
          }}
          onAiClean={(options) => void handleAiClean(options)}
          onRestoreRules={() => void handleRestoreRules()}
          onRestorePreviousSnapshot={() => void handleRestorePreviousSnapshot()}
          onDismissUnmatchedOverrides={() => void handleDismissUnmatchedOverrides()}
          onUpdateBlocks={(blocks, overrides) => void handleUpdateBlocks(blocks, overrides)}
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
          onOpenDoc={(doc) => {
            setAiNotice(null);
            const updated = updateDocumentReadingOptions(
              doc,
              settings.readingOptions,
              settings.mixedLangMode,
            );
            const changed =
              updated.sentences.length !== doc.sentences.length ||
              updated.sentences.some((s, i) => s.id !== doc.sentences[i]?.id);
            const targetDoc = changed ? updated : doc;
            if (changed) {
              setDocs((prev) => prev.map((d) => (d.id === targetDoc.id ? targetDoc : d)));
              void saveDocument(targetDoc);
            }

            const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            if (!reduceMotion && typeof document.startViewTransition === 'function') {
              document.startViewTransition(() => {
                flushSync(() => {
                  setActiveDocId(targetDoc.id);
                });
                if (targetDoc.lastSentenceIndex === 0) {
                  window.scrollTo({ top: 0, behavior: 'instant' });
                }
              });
            } else {
              setActiveDocId(targetDoc.id);
              if (targetDoc.lastSentenceIndex === 0) {
                requestAnimationFrame(() => window.scrollTo({ top: 0, behavior: 'instant' }));
              }
            }
          }}
          onImportComplete={handleImportComplete}
          onReanalyzeDoc={(doc) => handleReanalyzeDoc(doc)}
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
        sourcesUsage={sourcesUsage}
        onClearSources={() => void handleClearSources()}
        templates={templates}
        onDeleteTemplate={(id) => void handleDeleteTemplate(id)}
        onClearTemplates={() => void handleClearTemplates()}
        lexicon={lexicon}
        onSaveLexiconEntry={(entry) => void handleSaveLexiconEntry(entry)}
        onDeleteLexiconEntry={(id) => void handleDeleteLexiconEntry(id)}
        onClearLexicon={() => void handleClearLexicon()}
      />
    </>
  );
}
