/**
 * 閱讀 session controller（A3，架構盤點建議序 5）。
 *
 * 文件 session 狀態機的唯一住所（比照 app/enrichment 的深模組形狀）：
 * 目前文件（渲染快照＋latest ref 語意）、閱讀模式、AI 整理進度
 * （busy／notice／PUA）、分段續載狀態、還原／重新分析待確認、
 * 自動觸發政策（on-open／near-playback AI、自動續載的去重與門檻）
 * 與全部閱讀意圖（播放轉發、編輯、還原、改類別…）集中於此。
 * App 只組裝 ports 並渲染殼層（書架／設定／對話框），ReaderView
 * 只呈現 snapshot＋轉發 intents（單一介面，取代 25 個 callback）。
 *
 * 行為逐字複刻抽出前 App／ReaderView：commit 進度同步與錨點權威、
 * docId 守衛、還原二選一、重新分析二次確認、自動觸發時機與去重、
 * 離開／刪除的背景取消與狀態清除皆不漂移。原文不可改寫紀律不變
 * （編輯意圖經 edit-document／rebuild，AI 只回決策）。
 *
 * F1 搜尋跳轉／F2 書籤錨點定位（./locate 型別、./locate-resolve 解析）：
 * 本 controller implements SessionLocatePort，intents.locate 供呈現層呼叫。
 */
import type {
  BlockOverride,
  DocCategory,
  DocumentRecord,
} from '@reader/shared';
import {
  documentStore,
  glyphMapStore,
  lexiconStore,
  revOf,
  sourceStore,
  templateStore,
  type DocChangeMessage,
  type DocWriteOrigin,
  type UpdateDocumentOptions,
} from '../../adapters/db';
import { buildAiPreviewKey } from '../../core/ai-decisions';
import { deriveProgressAnchor, resolveProgressAnchor } from '../../domain/progress-anchor';
import type { DocumentSummary, PersistedBlock } from '../../domain/types';
import { makeGlyphMapEntry, usablePuaFont } from '../../core/glyph-map';
import { collectPuaGlyphs } from '../../core/pua';
import type { GlyphMapEntry } from '../../types/storage';
import { assignBlockAnchors, reanalyzeDocument, recordUserOverride } from '../../core/reanalyze';
import {
  applyGlyphMapToDocument,
  updateDocumentBlocks,
  updateDocumentReadingOptions,
} from '../../core/rebuild';
import {
  cacheRawBuffer,
  evictRawBuffer,
  getCachedRawBuffer,
} from '../../core/staged-loader';
import { invalidateTemplateOnUserOverride, matchTemplate } from '../../core/templates';
import type { UserSettings } from '../../types/settings';
import type { LexiconEntry } from '../../types/storage';
import {
  applyBlockEdit,
  planReanalyze,
  planRestore,
  restoreWithChoice,
  type BlockEditOp,
  type RestoreChoice,
  type RestoreKind,
} from '../edit-document';
import { withStorageNotice } from '../notices';
import type {
  SessionLocateOptions,
  SessionLocatePort,
  SessionLocateResult,
  SessionLocateTarget,
} from './locate';
import { resolveLocateTarget } from './locate-resolve';

import type {
  AutoAiNearObservation,
  AutoAiObservation,
  AutoSegmentObservation,
  ReaderSessionIntents,
  ReaderSessionPorts,
  ReaderSessionState,
  SessionAiState,
} from './types';

const INITIAL_STATE: ReaderSessionState = {
  doc: null,
  mode: { kind: 'read' },
  ai: { busy: false, notice: null, puaBusyDocId: null, puaError: null },
  segments: { busy: false, missingSourceDocId: null, error: null },
  pendingRestore: null,
  pendingReanalyze: null,
  reanalyzeConfirmBusy: false,
};

export class ReaderSessionController implements SessionLocatePort {
  readonly intents: ReaderSessionIntents;
  private readonly ports: ReaderSessionPorts;
  private state: ReaderSessionState = INITIAL_STATE;
  private readonly listeners = new Set<() => void>();
  /**
   * latest 文件 ref 語意（抽出前 activeDocRef）：commit 入口同步寫入；
   * 播放進度只更新此處不觸發渲染（doc identity 穩定、memo 不失效）。
   * state.doc 為渲染快照，兩者僅進度欄位可能落差（與抽出前相同）。
   */
  private latestDoc: DocumentRecord | null = null;
  /** 目前播放句序（enrichment 起始區塊判定用；不入快照避免換句重渲染殼層） */
  private playerIndex = 0;
  private openReqId = 0;
  // 自動觸發去重（抽出前 ReaderView refs；離開／開啟文件時清除，
  // 與 ReaderView 卸載重掛的重置語意相同）
  /** O3：編輯模式期間收到的跨分頁更新 rev，離開編輯後重載套用 */
  private pendingExternalRev: number | null = null;
  /** 同 docId 寫入串行佇列＋序號，防止連續快速編輯自撞假性 CAS merge */
  private writeChains = new Map<string, Promise<void>>();
  private writeSeq = new Map<string, number>();
  private lastSavedRev = new Map<string, number>();
  private autoAttemptedDocs = new Set<string>();
  private lastAutoBlock = new Map<string, number>();
  private lastAutoAiStart = new Map<string, number>();
  private autoChunkRequested = new Set<string>();

  constructor(ports: ReaderSessionPorts) {
    this.ports = ports;
    this.intents = {
      playSentence: (index) => this.ports.playSentence(index),
      togglePlay: () => this.ports.togglePlay(),
      prevSentence: () => this.ports.prevSentence(),
      nextSentence: () => this.ports.nextSentence(),
      changeRate: (rate) => {
        this.ports.setPlaybackRate(rate);
        this.ports.patchSettings({ playbackRate: rate });
      },
      changeSleepTimer: (mode) => this.ports.setSleepTimer(mode),
      dismissPlaybackError: () => this.ports.clearPlaybackError(),
      toggleEditMode: () => {
        const leavingEdit = this.state.mode.kind === 'edit';
        this.setState({
          mode: leavingEdit ? { kind: 'read' } : { kind: 'edit' },
        });
        if (leavingEdit) this.scheduleExternalReloadAfterEdit();
      },
      toggleScriptMode: () => {
        const leavingEdit = this.state.mode.kind === 'edit';
        this.setState({
          mode: this.state.mode.kind === 'script' ? { kind: 'read' } : { kind: 'script' },
        });
        if (leavingEdit) this.scheduleExternalReloadAfterEdit();
      },
      cleanAi: (options) => this.ports.triggerAi(options),
      dismissAiNotice: () => this.setAiNotice(null),
      requestRestore: (kind) => this.requestRestore(kind),
      dismissUnmatchedOverrides: () => void this.dismissUnmatchedOverrides(),
      loadNextSegment: () => this.ports.loadNextSegment(),
      reuploadSource: (file) => void this.ports.reuploadSource(file),
      dismissSegmentError: () => this.setChunkError(null),
      updateBlock: (docId, blockId, patch) => this.updateBlock(docId, blockId, patch),
      confirmReviewBlock: (docId, block) => this.confirmReviewBlock(docId, block),
      blockEdit: (docId, op) => void this.handleBlockEdit(docId, op),
      applyGlyphMap: (glyphMap) => void this.handleApplyGlyphMap(glyphMap),
      loadSourceBuffer: (doc) => this.loadSourceBuffer(doc),
      dismissPuaBanner: (key) => void this.handleDismissPuaBanner(key),
      changeCategory: (category) => void this.handleChangeCategory(category),
      changeReadingOption: (id, value) => {
        this.ports.patchSettings({
          readingOptions: { ...this.ports.getSettings().readingOptions, [id]: value },
          ...(id === 'bible.skipCitations'
            ? { skipBibleCitations: Boolean(value) }
            : {}),
        });
      },
      saveLexiconEntry: (entry) => void this.handleSaveLexiconEntry(entry),
      observeAutoAiOnOpen: (obs) => this.observeAutoAiOnOpen(obs),
      observeAutoAiNear: (obs) => this.observeAutoAiNear(obs),
      observeAutoSegmentNearBottom: (obs) => this.observeAutoSegment(obs),
      observeAutoSegmentNearPlayback: (obs) => {
        if (obs.currentIndex === 0 && !obs.isPlaying) return;
        if (obs.sentenceCount - obs.currentIndex > 15) return;
        this.observeAutoSegment(obs);
      },
      locate: (target, options) => this.locate(target, options),
      estimatePreload: (range) => this.ports.estimatePreload(range),
      preload: (range, onProgress) => this.ports.preload(range, onProgress),
      refreshQuota: () => this.ports.refreshQuota(),
      back: () => this.closeDocument(),
      openSettings: () => this.ports.openSettings(),
    };
  }

  // ── 快照訂閱（useSyncExternalStore） ──────────────────────────────
  getState = (): ReaderSessionState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private setState(patch: Partial<ReaderSessionState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  /** 目前文件最新快照（背景編排 ports 用；含未渲染的進度更新） */
  getActiveDoc(): DocumentRecord | null {
    return this.latestDoc;
  }

  getPlayerIndex(): number {
    return this.playerIndex;
  }

  observePlayerIndex(index: number): void {
    this.playerIndex = index;
  }

  /**
   * 定位（F1 搜尋跳轉／F2 書籤）：以 latest 文件解析目標，
   * play=true 定位播放（不可朗讀句由播放器自動跳下一句，實際落點
   * 可能後移），play=false／未給只定位不播放（不觸發 TTS 合成、
   * 不耗額度）。無目前文件或目標不可解析回 null、不動作。
   * 捲動對齊與渲染視窗展開由 ReaderView 依回傳結果執行。
   */
  async locate(
    target: SessionLocateTarget,
    options?: SessionLocateOptions,
  ): Promise<SessionLocateResult | null> {
    const doc = this.latestDoc ?? this.state.doc;
    if (!doc) return null;
    const resolved = resolveLocateTarget(doc, target);
    if (!resolved) return null;
    if (options?.play) this.ports.playSentence(resolved.sentenceIndex);
    else this.ports.positionSentence(resolved.sentenceIndex);
    return resolved;
  }

  // ── 背景編排狀態回報（enrichment／segment ports 轉入） ───────────
  setAiBusy = (busy: boolean): void => {
    this.setState({ ai: { ...this.state.ai, busy } });
  };

  setAiNotice = (notice: SessionAiState['notice']): void => {
    this.setState({ ai: { ...this.state.ai, notice } });
  };

  setPuaBusyDocId = (docId: string | null): void => {
    this.setState({ ai: { ...this.state.ai, puaBusyDocId: docId } });
  };

  setPuaError = (
    error: { docId: string; message: string } | null,
    docId: string,
  ): void => {
    const prev = this.state.ai.puaError;
    this.setState({
      ai: {
        ...this.state.ai,
        puaError: error ?? (prev?.docId === docId ? null : prev),
      },
    });
  };

  setPuaContested = (
    contested: { docId: string; candidates: Record<string, string[]> } | null,
    docId: string,
  ): void => {
    const prev = this.state.ai.puaContested ?? null;
    this.setState({
      ai: {
        ...this.state.ai,
        puaContested: contested ?? (prev?.docId === docId ? null : prev),
      },
    });
  };

  setChunkBusy = (busy: boolean): void => {
    this.setState({ segments: { ...this.state.segments, busy } });
  };

  setMissingSourceDocId = (docId: string | null): void => {
    this.setState({ segments: { ...this.state.segments, missingSourceDocId: docId } });
  };

  setChunkError = (error: string | null): void => {
    this.setState({ segments: { ...this.state.segments, error } });
  };

  /** PUA 背景辨識觸發（時機由 App effect 依解鎖／開關／文件變化驅動） */
  triggerPua(unlocked: boolean): void {
    this.ports.triggerPua(this.state.doc, unlocked);
  }

  private get documents() {
    return this.ports.stores?.document ?? documentStore;
  }
  private get sources() {
    return this.ports.stores?.source ?? sourceStore;
  }
  private get templates() {
    return this.ports.stores?.template ?? templateStore;
  }
  private get lexicon() {
    return this.ports.stores?.lexicon ?? lexiconStore;
  }

  private async loadSourceBuffer(doc: DocumentRecord): Promise<ArrayBuffer | null> {
    const cached = getCachedRawBuffer(doc.id);
    if (cached) return cached;
    const source = await this.sources.getByDocumentId(doc.id);
    if (!source) return null;
    const buf =
      typeof source.data === 'string'
        ? new TextEncoder().encode(source.data).buffer
        : await source.data.arrayBuffer();
    cacheRawBuffer(doc.id, buf);
    return buf;
  }

  // ── commit 入口（S5 單一入口） ─────────────────────────────────
  private commitActiveDoc(
    next: DocumentRecord,
    moveToTop = false,
    extraPatch: Partial<ReaderSessionState> = {},
    trustIncomingProgress = false,
  ): void {
    const sameActive = this.latestDoc?.id === next.id;
    const baseIndex =
      !trustIncomingProgress && sameActive
        ? this.latestDoc!.lastSentenceIndex
        : next.lastSentenceIndex;
    const baseAnchor =
      !trustIncomingProgress && sameActive
        ? (this.latestDoc!.progressAnchor ?? next.progressAnchor)
        : next.progressAnchor;
    // 既有錨點 resolve 後定位至新句子中的實際位置（rebuild／跨頁合併後不漂移）
    const maxIdx = Math.max(0, next.sentences.length - 1);
    const clampedBase = Math.max(0, Math.min(baseIndex, maxIdx));
    const resolvedIndex = baseAnchor
      ? resolveProgressAnchor(next, baseAnchor, clampedBase)
      : clampedBase;
    const syncedAnchor =
      baseAnchor && resolvedIndex !== clampedBase
        ? baseAnchor
        : deriveProgressAnchor(next, resolvedIndex);
    const synced: DocumentRecord = {
      ...next,
      lastSentenceIndex: resolvedIndex,
      ...(syncedAnchor ? { progressAnchor: syncedAnchor } : {}),
    };
    this.latestDoc = synced;
    this.setState({ doc: synced, ...extraPatch });
    this.ports.upsertSummary(synced, moveToTop);
  }

  /**
   * 儲存失敗可見化（C-167）＋同 docId 寫入串行化（C4）：
   * 同一文件的連續落盤依序執行，避免快速連續編輯自撞假性 CAS merge；
   * 每筆分配遞增 writeSeq，落盤後僅於該筆仍為最新序號時更新記憶體 rev（不原地 mutate 快照）。
   */
  saveDocument = async (
    doc: DocumentRecord,
    originOrOptions: DocWriteOrigin | UpdateDocumentOptions = 'user',
  ): Promise<DocumentRecord | null> => {
    const extraOpts: UpdateDocumentOptions =
      typeof originOrOptions === 'string'
        ? { origin: originOrOptions }
        : originOrOptions;
    const origin = extraOpts.origin ?? 'user';
    const docId = doc.id;
    const seq = (this.writeSeq.get(docId) ?? 0) + 1;
    this.writeSeq.set(docId, seq);

    const prevChain = this.writeChains.get(docId);
    let release!: () => void;
    const currentTail = new Promise<void>((r) => {
      release = r;
    });
    const nextChain = prevChain ? prevChain.then(() => currentTail) : currentTail;
    this.writeChains.set(docId, nextChain);

    if (prevChain) await prevChain;
    try {
      const settings = this.ports.getSettings();
      // 若本分頁前一筆同 docId 寫入剛成功推進 rev，且本次 incoming 原本是基於前一筆之前的舊 rev，
      // 銜接 expectedRev 為最新已落盤 rev，避免同分頁連續編輯自撞假性 merge。
      const knownRev = this.lastSavedRev.get(docId);
      const effectiveDoc =
        knownRev !== undefined &&
        revOf(doc) < knownRev &&
        origin === 'user' &&
        !extraOpts.force &&
        !extraOpts.replaceDocument
          ? { ...doc, rev: knownRev }
          : doc;
      const result = await withStorageNotice(
        () =>
          this.documents.update(effectiveDoc, {
            ...extraOpts,
            origin,
            readingOptions: settings.readingOptions,
            mixedLangMode: settings.mixedLangMode,
          }),
        this.ports.onAppNotice,
      );
      if (!result.ok) return null;
      if (result.value.status === 'deleted') {
        this.ports.removeSummary(docId);
        return null;
      }
      const saved = result.value;
      this.lastSavedRev.set(docId, saved.rev);
      this.adoptSavedDoc(saved.doc, saved.merged, seq);
      return saved.doc;
    } finally {
      release();
      if (this.writeChains.get(docId) === nextChain) {
        this.writeChains.delete(docId);
      }
    }
  };

  /**
   * 落盤結果同步回 session（O3/C4）：僅於此寫入仍為該 docId 最新序號時
   * 套用 rev／merge 結果，不原地 mutate React 快照物件。
   */
  private adoptSavedDoc(
    saved: DocumentRecord,
    merged: boolean,
    seq: number,
  ): void {
    if (this.latestDoc?.id !== saved.id) {
      this.ports.upsertSummary(saved);
      return;
    }
    if (this.writeSeq.get(saved.id) !== seq) return;
    if (merged) {
      this.commitActiveDoc(saved);
      return;
    }
    const updatedLatest: DocumentRecord = { ...this.latestDoc, rev: saved.rev };
    this.latestDoc = updatedLatest;
    if (this.state.doc?.id === saved.id) {
      this.setState({ doc: { ...this.state.doc, rev: saved.rev } });
    }
  }

  /** 離開編輯模式後等 EditBlock unmount flush 與本機寫入佇列完成，再同步他分頁更新 */
  private scheduleExternalReloadAfterEdit(): void {
    if (this.pendingExternalRev === null) return;
    const docId = this.latestDoc?.id;
    this.pendingExternalRev = null;
    if (!docId) return;
    void (async () => {
      // 讓出一個 macrotask／microtask 讓 React 卸載 EditBlock cleanup 先呼叫 updateBlock
      await Promise.resolve();
      const pendingWrite = this.writeChains.get(docId);
      if (pendingWrite) await pendingWrite;
      if (this.latestDoc?.id !== docId || this.state.mode.kind === 'edit') return;
      await this.reloadExternalDoc();
    })();
  }

  /**
   * O3 跨分頁同步（BroadcastChannel doc-updated/deleted，他分頁
   * 廣播經 App 轉入）：目前文件被他分頁更新→重載最新內容並提示；
   * 編輯模式中先提示、延後至離開編輯套用（不丟草稿）；被刪除→
   * 關閉文件回書架並提示。書架摘要重載由 App 處理。
   */
  handleExternalDocChange = async (message: DocChangeMessage): Promise<void> => {
    if (message.type !== 'doc-updated' && message.type !== 'doc-deleted') return;
    if (this.latestDoc?.id !== message.docId) return;
    if (message.type === 'doc-deleted') {
      this.openReqId++;
      this.ports.pausePlayback();
      this.ports.cancelBackgroundDocument(message.docId);
      evictRawBuffer(message.docId);
      this.pendingExternalRev = null;
      this.latestDoc = null;
      this.resetPresentation();
      this.setState({
        doc: null,
        mode: { kind: 'read' },
        pendingRestore: null,
        pendingReanalyze: null,
        ai: { ...this.state.ai, notice: null, puaError: null, puaContested: null },
        segments: { ...this.state.segments, missingSourceDocId: null, error: null },
      });
      this.ports.onAppNotice({
        kind: 'storage',
        code: 'EXTERNAL_DOC_DELETED',
        message: '此文件已在其他分頁刪除，已回到書架。',
      });
      return;
    }
    if (message.rev <= revOf(this.latestDoc)) return;
    if (this.state.mode.kind === 'edit') {
      this.pendingExternalRev = message.rev;
      this.ports.onAppNotice({
        kind: 'storage',
        code: 'EXTERNAL_DOC_UPDATED',
        message: '其他分頁已更新此文件，離開編輯模式後將同步最新內容（你的編輯會保留合併）。',
      });
      return;
    }
    await this.reloadExternalDoc();
  };

  private async reloadExternalDoc(): Promise<void> {
    const current = this.latestDoc;
    if (!current) return;
    const loaded = await withStorageNotice(
      () => this.documents.get(current.id),
      this.ports.onAppNotice,
    );
    if (!loaded.ok || !loaded.value) return;
    const fresh = loaded.value;
    if (this.latestDoc?.id !== current.id) return;
    if (revOf(fresh) <= revOf(this.latestDoc)) return;
    const settings = this.ports.getSettings();
    const calibrated = updateDocumentReadingOptions(
      fresh,
      settings.readingOptions,
      settings.mixedLangMode,
    );
    const nextDoc: DocumentRecord = {
      ...calibrated,
      rev: fresh.rev,
      lastSentenceIndex: fresh.lastSentenceIndex,
      ...(fresh.progressAnchor ? { progressAnchor: fresh.progressAnchor } : {}),
    };
    this.lastSavedRev.set(nextDoc.id, revOf(nextDoc));
    // 外部重載／匯入覆蓋以 IDB 最新進度為權威（trustIncomingProgress=true）
    this.commitActiveDoc(nextDoc, false, { mode: this.state.mode }, true);
    this.ports.onAppNotice({
      kind: 'storage',
      code: 'EXTERNAL_DOC_UPDATED',
      message: '已同步其他分頁對此文件的變更。',
    });
  }

  /**
   * 單一 commit 入口：文件異動一律經此——目前文件走 commitActiveDoc
   * （進度同步＋摘要衍生），非目前文件只衍生摘要；persist 時同批落盤。
   */
  commitDocument = async (
    next: DocumentRecord,
    options: {
      moveToTop?: boolean;
      persist?: boolean;
      forceActivate?: boolean;
      /** O3 merge 所有權與額外選項 */
      origin?: DocWriteOrigin;
      updateOptions?: UpdateDocumentOptions;
      trustIncomingProgress?: boolean;
    } = {},
  ): Promise<boolean> => {
    if (options.forceActivate || this.latestDoc?.id === next.id) {
      this.commitActiveDoc(
        next,
        options.moveToTop,
        {},
        options.trustIncomingProgress ?? false,
      );
    } else {
      this.ports.upsertSummary(next, options.moveToTop);
    }
    if (options.persist) {
      const mergedOpts: UpdateDocumentOptions = {
        ...options.updateOptions,
        origin: options.origin ?? options.updateOptions?.origin ?? 'user',
      };
      return (await this.saveDocument(next, mergedOpts)) !== null;
    }
    return true;
  };

  /** 播放進度（usePlayer port）：latest 同步＋摘要層落盤，不觸發渲染 */
  handlePlaybackProgress = (docId: string, index: number): void => {
    const nowIso = new Date().toISOString();
    const active = this.latestDoc?.id === docId ? this.latestDoc : null;
    const anchor = active ? deriveProgressAnchor(active, index) : undefined;
    if (active) {
      this.latestDoc = {
        ...active,
        lastSentenceIndex: index,
        ...(anchor ? { progressAnchor: anchor } : {}),
        updatedAt: nowIso,
      };
    }
    this.ports.applyProgressToSummary(docId, anchor, index, nowIso);
    // 進度只寫摘要層（語意錨點 C-165），不觸碰完整文件
    void Promise.resolve(this.documents.updateProgress(docId, anchor, index)).catch(() => undefined);
  };

  /** 設定變更需重建句子時，以新設定重建目前文件（App 判定 needsRebuild 後呼叫） */
  applySettingsRebuild(next: UserSettings): void {
    const activeDoc = this.latestDoc;
    if (!activeDoc) return;
    const updated = updateDocumentReadingOptions(
      activeDoc,
      next.readingOptions,
      next.mixedLangMode,
    );
    void this.commitDocument(updated, { persist: true, origin: 'system' });
  }

  /** 清除原始檔後目前文件 sourceId 同步（儲存層已於單一交易移除兩層） */
  clearActiveSourceId(): void {
    if (!this.latestDoc?.sourceId) return;
    const nextActive = { ...this.latestDoc };
    delete nextActive.sourceId;
    // clearAllSources 已於 IDB 將 rev+1，本機同步避免下次寫入 spurious merge
    nextActive.rev = revOf(this.latestDoc) + 1;
    void this.commitDocument(nextActive);
  }

  // ── 文件生命週期 ─────────────────────────────────────────────────
  private resetPresentation(): void {
    this.autoAttemptedDocs = new Set();
    this.lastAutoBlock = new Map();
    this.lastAutoAiStart = new Map();
    this.autoChunkRequested = new Set();
  }

  /** 開書：摘要層 hydrate 完整文件（兩層模型 Q-07）、取消他書背景批次、呈現轉場 */
  openDocument = async (summary: { id: string }): Promise<void> => {
    const reqId = ++this.openReqId;
    this.setAiNotice(null);
    const hydrated = await this.documents.get(summary.id);
    if (reqId !== this.openReqId || !hydrated) return;
    const settings = this.ports.getSettings();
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
    this.ports.cancelBackgroundExcept(targetDoc.id);
    const activate = () => {
      if (reqId !== this.openReqId) return;
      this.pendingExternalRev = null;
      this.lastSavedRev.set(targetDoc.id, revOf(targetDoc));
      this.resetPresentation();
      this.commitActiveDoc(
        targetDoc,
        false,
        {
          mode: { kind: 'read' },
          pendingRestore: null,
          ...(this.state.reanalyzeConfirmBusy ? {} : { pendingReanalyze: null }),
          segments: { ...this.state.segments, missingSourceDocId: null, error: null },
        },
        true,
      );
      if (changed) {
        void this.saveDocument(targetDoc, 'system');
      }
    };
    if (this.ports.presentDocumentOpen) {
      this.ports.presentDocumentOpen(activate, targetDoc);
    } else {
      activate();
    }
  };

  /** 離開文件回書架：暫停、背景批次真取消、session 狀態清除 */
  closeDocument(): void {
    this.openReqId++;
    this.pendingExternalRev = null;
    this.ports.pausePlayback();
    // 離開文件：enrichment/PUA/續載排隊批次真取消（已 commit 保留，省額度）
    this.ports.cancelBackgroundExcept(null);
    this.resetPresentation();
    this.latestDoc = null;
    this.setState({
      doc: null,
      mode: { kind: 'read' },
      pendingRestore: null,
      ...(this.state.reanalyzeConfirmBusy ? {} : { pendingReanalyze: null }),
      ai: { ...this.state.ai, notice: null, puaError: null, puaContested: null },
      segments: { ...this.state.segments, missingSourceDocId: null, error: null },
    });
  }

  deleteDocument = async (id: string): Promise<void> => {
    this.openReqId++;
    // 背景任務真取消＋tombstone（documentStore.delete 寫入）雙重防復活（C-166）
    this.ports.cancelBackgroundDocument(id);
    evictRawBuffer(id);
    if (this.latestDoc?.id === id) {
      this.ports.pausePlayback();
      this.pendingExternalRev = null;
      this.latestDoc = null;
      this.resetPresentation();
      this.setState({
        doc: null,
        mode: { kind: 'read' },
        pendingRestore: null,
        ...(this.state.reanalyzeConfirmBusy ? {} : { pendingReanalyze: null }),
        ai: { ...this.state.ai, notice: null, puaError: null, puaContested: null },
        segments: { ...this.state.segments, missingSourceDocId: null, error: null },
      });
    }
    await this.documents.delete(id);
    this.ports.removeSummary(id);
    await this.ports.refreshCacheStats();
  };

  // ── 編輯意圖 ─────────────────────────────────────────────────────
  /**
   * 單區塊編輯（抽出前 ReaderView.updateBlock）：角色變更的 level/
   * numbering 連動與 user override 記錄集中於此，commit 經 docId 守衛。
   */
  private updateBlock(
    docId: string,
    blockId: string,
    patch: Partial<PersistedBlock>,
  ): void {
    const currentDoc = this.latestDoc;
    if (!currentDoc || currentDoc.id !== docId) return;
    // 舊版文件若尚無 anchor，先於首次編輯時固定基準錨點，避免每次輸入產生不同覆寫
    const baseBlocks = currentDoc.blocks.every((b) => b.anchor)
      ? currentDoc.blocks
      : assignBlockAnchors(currentDoc.blocks);
    const nextBlocks = baseBlocks.map((b) => {
      if (b.id !== blockId) return b;
      const next: PersistedBlock = { ...b, ...patch };
      // 使用者改文字後，PUA 替換前原文與簡體原文皆不再對應，一併清除避免後續套用蓋回舊字
      if (patch.text !== undefined && patch.text !== b.text) {
        delete next.rawText;
        delete next.sourceText;
      }
      if (patch.role !== undefined && patch.role !== 'heading' && patch.role !== 'numbered') {
        delete next.level;
        delete next.levelSource;
        delete next.levelConfidence;
        delete next.numbering;
      } else if (patch.role === 'heading') {
        delete next.numbering;
        if (next.level === undefined) next.level = 1;
      } else if (patch.role === 'numbered' && next.level === undefined) {
        next.level = 1;
      }
      return next;
    });
    const overridePatch: Partial<Pick<PersistedBlock, 'role' | 'level' | 'skipped' | 'text'>> = {};
    if (patch.role !== undefined) overridePatch.role = patch.role;
    if (patch.level !== undefined) overridePatch.level = patch.level;
    if (patch.skipped !== undefined) overridePatch.skipped = patch.skipped;
    if (patch.text !== undefined) overridePatch.text = patch.text;
    const nextOverrides =
      Object.keys(overridePatch).length > 0
        ? recordUserOverride({ ...currentDoc, blocks: baseBlocks }, blockId, overridePatch)
        : currentDoc.overrides;
    void this.handleUpdateBlocks(currentDoc.id, nextBlocks, nextOverrides, [blockId]);
  }

  /** 待確認區塊確認（抽出前 ReaderView.confirmReviewBlock） */
  private confirmReviewBlock(docId: string, block: PersistedBlock): void {
    const currentDoc = this.latestDoc;
    if (!currentDoc || currentDoc.id !== docId) return;
    const baseBlocks = currentDoc.blocks.every((b) => b.anchor)
      ? currentDoc.blocks
      : assignBlockAnchors(currentDoc.blocks);
    const isStructural = block.role === 'heading' || block.role === 'numbered';
    const nextBlocks = baseBlocks.map((b) => {
      if (b.id !== block.id) return b;
      const next: PersistedBlock = { ...b, roleSource: 'user' as const };
      if (isStructural && next.level !== undefined) next.levelSource = 'user';
      delete next.flags;
      return next;
    });
    const nextOverrides = recordUserOverride(
      { ...currentDoc, blocks: baseBlocks },
      block.id,
      {
        role: block.role,
        skipped: block.skipped,
        ...(isStructural && block.level !== undefined ? { level: block.level } : {}),
      },
    );
    void this.handleUpdateBlocks(currentDoc.id, nextBlocks, nextOverrides, [block.id]);
  }

  private async handleUpdateBlocks(
    docId: string,
    blocks: PersistedBlock[],
    overrides?: BlockOverride[],
    dirtyBlockIds?: readonly string[],
  ): Promise<void> {
    // docId 守衛（以 latest 為準）：編輯 debounce 的卸載 flush 可能在離開/切換
    // 文件後抵達，過期 commit 丟棄，避免已離開文件被 commit 復活
    const currentDoc = this.latestDoc;
    if (!currentDoc || currentDoc.id !== docId) return;
    const settings = this.ports.getSettings();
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
    await this.commitDocument(nextDoc, {
      persist: true,
      updateOptions: dirtyBlockIds ? { dirtyBlockIds } : undefined,
    });
  }

  /** S8 區塊新增/刪除/拆分（C-160…C-162）：edit-document 用例＋commit 入口 */
  private async handleBlockEdit(docId: string, op: BlockEditOp): Promise<void> {
    const currentDoc = this.latestDoc;
    if (!currentDoc || currentDoc.id !== docId) return;
    const settings = this.ports.getSettings();
    const next = applyBlockEdit(currentDoc, op, {
      mixedLangMode: settings.mixedLangMode,
      readingOptions: settings.readingOptions,
    });
    if (!next) {
      this.setAiNotice({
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
    await this.commitDocument(next, {
      persist: true,
      updateOptions:
        op.kind === 'delete'
          ? { deletedBlockIds: [op.blockId] }
          : undefined,
    });
  }

  private async handleApplyGlyphMap(glyphMap: Record<string, string>): Promise<void> {
    const activeDoc = this.latestDoc;
    if (!activeDoc) return;
    const settings = this.ports.getSettings();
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
    const contestedSet = new Set(
      Object.keys(
        this.state.ai.puaContested?.docId === activeDoc.id
          ? this.state.ai.puaContested.candidates
          : {},
      ),
    );
    await this.commitDocument(nextDoc, { persist: true });
    this.setPuaError(null, activeDoc.id);
    this.setPuaContested(null, activeDoc.id);
    // F3：僅將使用者本次實際異動或新確認（原先未套用／與原值不同／原為衝突字）的條目
    // 以 source:'user' 寫入跨文件表，避免改 1 字將其餘未核對 AI 結果全部漂白為 user。
    if (!isRevert) {
      const prevMap = activeDoc.glyphMap ?? {};
      const entries = Object.entries(glyphMap)
        .filter(([char, value]) => {
          const trimmed = value.trim();
          if (!trimmed) return false;
          const prevVal = prevMap[char]?.trim() ?? '';
          return prevVal !== trimmed || contestedSet.has(char);
        })
        .map(([char, value]) =>
          makeGlyphMapEntry({
            fontName: usablePuaFont(activeDoc.puaFonts, char),
            char,
            value,
            source: 'user',
          }),
        )
        .filter((entry): entry is GlyphMapEntry => Boolean(entry));
      if (entries.length > 0) {
        try {
          await (this.ports.stores?.glyphMap ?? glyphMapStore).upsert(entries);
        } catch {
          // 對映表寫入失敗：文件內 glyphMap 已生效，跨文件共用延後
        }
      }
    }
  }

  private async handleDismissPuaBanner(dismissedKey: string): Promise<void> {
    const activeDoc = this.latestDoc;
    if (!activeDoc) return;
    const nextDoc: DocumentRecord = {
      ...activeDoc,
      puaBannerDismissedKey: dismissedKey,
    };
    await this.commitDocument(nextDoc, { persist: true });
  }

  private async handleSaveLexiconEntry(entry: LexiconEntry): Promise<void> {
    const existing = this.ports.getLexicon().find((item) => item.match === entry.match);
    const saved: LexiconEntry = existing ? { ...entry, id: existing.id } : entry;
    const res = await withStorageNotice(
      () => this.lexicon.save(saved),
      this.ports.onAppNotice,
    );
    if (res.ok) this.ports.upsertLexiconEntry(saved);
  }

  // ── 重新分析／改類別／還原 ───────────────────────────────────────
  reanalyzeDocument = async (
    targetDoc: DocumentSummary | DocumentRecord,
    categoryOverride?: DocCategory,
    options: { confirmedBlockEditLoss?: boolean; onConfirm?: () => Promise<void> } = {},
  ): Promise<void> => {
    const fullTarget =
      this.latestDoc?.id === targetDoc.id
        ? this.latestDoc
        : await this.documents.get(targetDoc.id);
    if (!fullTarget) return;
    // S8/Q-10：full 重解析（有原始檔）使區塊編輯消失，先二次確認；
    // rules_only 保留編輯不提示。確認前不做任何異動。
    const source = await this.sources.getByDocumentId(fullTarget.id);
    const plan = planReanalyze(fullTarget, Boolean(source));
    if (plan.requiresConfirmation && !options.confirmedBlockEditLoss) {
      this.setState({
        pendingReanalyze: {
          title: fullTarget.title,
          userBlockEditCount: plan.userBlockEditCount,
          onConfirm:
            options.onConfirm ??
            (() =>
              this.reanalyzeDocument(targetDoc, categoryOverride, {
                confirmedBlockEditLoss: true,
              })),
        },
      });
      return;
    }
    // 取消進行中的 AI/PUA/續載背景任務，避免舊批次覆寫重新分析結果
    this.ports.cancelBackgroundDocument(fullTarget.id);
    // S6：先完整計算、最後單一交易寫入（commitDocument→saveDocument 同交易）；
    // 計算失敗原文件不動，僅顯示錯誤提示。
    const settings = this.ports.getSettings();
    let updated: DocumentRecord;
    let mode: 'full' | 'rules_only';
    let assets: { aiCarriedCount: number; aiDroppedCount: number; unmatchedCount: number };
    try {
      ({ doc: updated, mode, assets } = await (this.ports.reanalyze ?? reanalyzeDocument)(
        fullTarget,
        source,
        {
          category: categoryOverride,
          mixedLangMode: settings.mixedLangMode,
          readingOptions: settings.readingOptions,
          onNotice: this.ports.onAppNotice,
        },
      ));
    } catch (err) {
      this.setAiNotice({
        type: 'error',
        message: err instanceof Error ? `重新分析失敗，原文件未更動：${err.message}` : '重新分析失敗，原文件未更動。',
      });
      return;
    }
    if (await this.documents.isTombstoned(fullTarget.id)) return;
    const wasActive = this.latestDoc?.id === fullTarget.id;
    const saved = await this.commitDocument(updated, {
      persist: true,
      updateOptions: mode === 'full' ? { replaceDocument: true } : undefined,
    });
    if (!saved) return;
    if (wasActive) {
      const assetNotes = [
        assets.aiCarriedCount > 0 ? `保留 ${assets.aiCarriedCount} 筆完全一致的 AI 整理結果` : '',
        assets.unmatchedCount > 0
          ? `${assets.unmatchedCount} 筆手動修正未能自動對應，已列入提示清單`
          : '',
      ].filter(Boolean);
      this.setAiNotice({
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
        this.ports.triggerAi({ trigger: 'near-playback' });
      }
    }
  };

  private async handleChangeCategory(
    category: DocCategory,
    confirmedBlockEditLoss = false,
  ): Promise<void> {
    const activeDoc = this.latestDoc;
    if (!activeDoc) return;
    try {
      // S8/Q-10：改類別經重新分析，full 重解析前先二次確認（範本失效等異動之前）
      if (!confirmedBlockEditLoss) {
        const source = await this.sources.getByDocumentId(activeDoc.id);
        const plan = planReanalyze(activeDoc, Boolean(source));
        if (plan.requiresConfirmation) {
          this.setState({
            pendingReanalyze: {
              title: activeDoc.title,
              userBlockEditCount: plan.userBlockEditCount,
              onConfirm: () => this.handleChangeCategory(category, true),
            },
          });
          return;
        }
      }
      this.ports.cancelBackgroundDocument(activeDoc.id);
      const templates = this.ports.getTemplates();
      const targetTemplateId =
        activeDoc.analysis?.templateId ??
        (activeDoc.fingerprintSignature
          ? matchTemplate(activeDoc.fingerprintSignature, templates, { onlyConfirmed: false })?.id
          : undefined);
      const invalidated = invalidateTemplateOnUserOverride(templates, targetTemplateId, category);
      if (invalidated) {
        await this.templates.save(invalidated);
        this.ports.upsertTemplate(invalidated);
      }
      await this.reanalyzeDocument(activeDoc, category, { confirmedBlockEditLoss: true });
    } catch (err) {
      this.setAiNotice({
        type: 'error',
        message: err instanceof Error ? err.message : '重新分析失敗，請稍後再試。',
      });
    }
  }

  // C-168 還原二選一：有 user 修正先提示（預設保留），無修正直接還原（行為不變）
  private async doRestore(kind: RestoreKind, choice: RestoreChoice): Promise<void> {
    const activeDoc = this.latestDoc;
    if (!activeDoc) return;
    if (kind === 'snapshot' && !activeDoc.previousSnapshot) return;
    // 取消進行中的手動／自動 AI 與 PUA 批次，避免還原後被飛行中批次覆寫
    this.ports.cancelBackgroundDocument(activeDoc.id);
    const settings = this.ports.getSettings();
    const restored = restoreWithChoice(activeDoc, kind, choice, {
      mixedLangMode: settings.mixedLangMode,
      readingOptions: settings.readingOptions,
    });
    const saved = await this.commitDocument(restored, {
      persist: true,
      updateOptions: { replaceDocument: true },
    });
    if (!saved) return;
    const unmatchedCount = restored.unmatchedOverrides?.length ?? 0;
    this.setAiNotice({
      type: 'info',
      message:
        (kind === 'snapshot' ? '已還原至上一版分析結果。' : '已還原規則引擎原始判斷。') +
        (choice === 'keep-user' && unmatchedCount > 0
          ? `有 ${unmatchedCount} 筆手動修正未能自動套回，已列入提示清單。`
          : ''),
    });
  }

  private requestRestore(kind: RestoreKind): void {
    const activeDoc = this.latestDoc;
    if (!activeDoc) return;
    if (kind === 'snapshot' && !activeDoc.previousSnapshot) return;
    const plan = planRestore(activeDoc, kind);
    if (plan.requiresChoice) this.setState({ pendingRestore: plan });
    else void this.doRestore(kind, 'overwrite');
  }

  /** 還原二選一對話框意圖（App 殼層呈現，選擇語意在此） */
  confirmRestore(choice: RestoreChoice): void {
    const pending = this.state.pendingRestore;
    if (!pending) return;
    this.setState({ pendingRestore: null });
    void this.doRestore(pending.kind, choice);
  }

  cancelRestore(): void {
    this.setState({ pendingRestore: null });
  }

  /** 重新分析二次確認對話框意圖（busy 守衛與清除語意逐字複刻） */
  async confirmReanalyze(): Promise<void> {
    const pending = this.state.pendingReanalyze;
    if (!pending || this.state.reanalyzeConfirmBusy) return;
    this.setState({ reanalyzeConfirmBusy: true });
    try {
      await pending.onConfirm();
    } finally {
      this.setState({ reanalyzeConfirmBusy: false, pendingReanalyze: null });
    }
  }

  cancelReanalyze(): void {
    if (!this.state.reanalyzeConfirmBusy) {
      this.setState({ pendingReanalyze: null });
    }
  }

  private async dismissUnmatchedOverrides(): Promise<void> {
    const activeDoc = this.latestDoc;
    if (!activeDoc) return;
    const nextDoc = { ...activeDoc };
    delete nextDoc.unmatchedOverrides;
    await this.commitDocument(nextDoc, { persist: true });
  }

  // ── 自動觸發政策（抽出前 ReaderView effects 的判定與去重） ───────
  /**
   * 開啟後自動 AI（on-open）：ReaderView 延後至首幀繪製後呼叫；
   * 每文件只嘗試一次（保留手動暫停與冷卻防重試，守門在 enrichment）。
   */
  private observeAutoAiOnOpen(obs: AutoAiObservation): void {
    const doc = this.state.doc;
    if (!doc || doc.id !== obs.docId) return;
    if (!obs.enabled || obs.aiAutoPaused || obs.busy || obs.nextAiAction.mode === 'done') return;
    if (this.autoAttemptedDocs.has(doc.id)) return;
    if (
      this.ports.triggerAi({
        trigger: 'on-open',
        fromBlockIndex: obs.nextAiAction.startBlockIndex,
      })
    ) {
      this.autoAttemptedDocs.add(doc.id);
      this.lastAutoBlock.set(doc.id, obs.currentBlockIndex);
    }
  }

  /**
   * 播放／捲動靠近未整理區段時自動續跑下一安全 AI 視窗
   * （去重防連鎖／防失敗重打，門檻逐字複刻）。
   */
  private observeAutoAiNear(obs: AutoAiNearObservation): void {
    const doc = this.state.doc;
    if (!doc || doc.id !== obs.docId) return;
    if (!obs.enabled || obs.aiAutoPaused || obs.busy || obs.nextAiAction.mode === 'done') {
      return;
    }
    const playbackNear =
      obs.nextAiAction.startBlockIndex >= obs.currentBlockIndex &&
      obs.nextAiAction.startBlockIndex <= obs.currentBlockIndex + 10 &&
      (() => {
        const lastBlock = this.lastAutoBlock.get(doc.id);
        return lastBlock === undefined || obs.currentBlockIndex > lastBlock;
      })();
    const scrollNear =
      obs.nearBottom &&
      this.state.mode.kind === 'read' &&
      obs.nextAiAction.startBlockIndex <= obs.visibleEnd + 15 &&
      this.lastAutoAiStart.get(doc.id) !== obs.nextAiAction.startBlockIndex;

    if (!playbackNear && !scrollNear) return;
    if (
      this.ports.triggerAi({
        trigger: 'near-playback',
        fromBlockIndex: obs.nextAiAction.startBlockIndex,
      })
    ) {
      this.lastAutoAiStart.set(doc.id, obs.nextAiAction.startBlockIndex);
      if (playbackNear) this.lastAutoBlock.set(doc.id, obs.currentBlockIndex);
    }
  }

  /** 自動續載下一分段（每段只請求一次；busy／缺原始檔／錯誤時不打） */
  private observeAutoSegment(obs: AutoSegmentObservation): void {
    const doc = this.state.doc;
    if (!doc || doc.id !== obs.docId) return;
    if (obs.nextPendingIndex === null || obs.busy || obs.missingSource || obs.error) return;
    const key = `${doc.id}:${obs.nextPendingIndex}`;
    if (this.autoChunkRequested.has(key)) return;
    if (this.ports.loadNextSegment()) {
      this.autoChunkRequested.add(key);
    }
  }
}
