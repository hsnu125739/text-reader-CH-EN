import type {
  DocCategory,
  DocumentRecord,
} from '@reader/shared';
import type { UserSettings } from '../../types/settings';
import type { LexiconEntry } from '../../types/storage';
import {
  getDocOptionContext,
  getReadingOption,
  isNavigableHeading,
  type ReadingOptionId,
} from '../speech';
import {
  prepareSentenceSpeech,
  type PreparedSentenceSpeech,
} from '../speech/prepare';
import { resolveProgressAnchor } from '../../domain/progress-anchor';
import type {
  PlayerFacade,
  PlayerPreloadPort,
  PlayerState,
  PlayerStateListener,
  PreloadEstimate,
  PreloadHandle,
  PreloadProgress,
  PreloadRange,
  SleepTimerMode,
} from './facade';
import { estimatePreloadPlan, planPreload, runPreload } from './preload';
import {
  planPrefetchIndices,
  SentenceAudioSource,
} from './synthesis';
import {
  asSynthesisApiError,
  type PlayerAdapters,
  type PlayerAudioElement,
} from './ports';

// 8-sample 靜音 WAV（8kHz 16-bit mono），於 user gesture 內同步解鎖單一 <audio> 元素
const SILENT_WAV_DATA_URI =
  'data:audio/wav;base64,UklGRjQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YRAAAAAAAAAAAAAAAAAAAAAAAAAA';

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

function isNotAllowedError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'NotAllowedError';
}

function sameSpeechOptions(
  prev: UserSettings,
  next: UserSettings,
  category?: DocCategory
): boolean {
  if (
    prev.zhVoiceName !== next.zhVoiceName ||
    prev.enVoiceName !== next.enVoiceName ||
    prev.zhDialogueVoiceName !== next.zhDialogueVoiceName ||
    prev.enDialogueVoiceName !== next.enDialogueVoiceName ||
    prev.ssmlEnabled !== next.ssmlEnabled
  ) {
    return false;
  }
  const keys = new Set([
    ...Object.keys(prev.readingOptions ?? {}),
    ...Object.keys(next.readingOptions ?? {}),
    'bible.skipCitations',
  ]);
  for (const key of keys) {
    if (getReadingOption(prev, key as ReadingOptionId, category) !==
      getReadingOption(next, key as ReadingOptionId, category)) {
      return false;
    }
  }
  return true;
}

function formatError(err: unknown, unlockError?: string | null): string {
  if (isNotAllowedError(err)) {
    const detail =
      (err instanceof Error || err instanceof DOMException) && err.message ? err.message : '';
    const extra = [detail, unlockError ? `unlock: ${unlockError}` : '']
      .filter(Boolean)
      .join('；');
    return extra
      ? `瀏覽器阻擋自動播放，請再點一次播放鍵。（${extra}）`
      : '瀏覽器阻擋自動播放，請再點一次播放鍵。';
  }
  const apiErr = asSynthesisApiError(err);
  if (apiErr) {
    if (apiErr.code === 'QUOTA_EXCEEDED') return apiErr.message;
    if (apiErr.code === 'UNAUTHORIZED') return '通行碼已失效，請重新解鎖。';
    if (apiErr.code === 'CONFIG_MISSING') return apiErr.message || '後端尚未設定 GCP TTS 憑證。';
    return apiErr.message;
  }
  if (err instanceof Error) return `音訊載入失敗：${err.message}`;
  return '網路連線異常，已暫停播放。';
}

/** 定位句起預跑窗內的朗讀身分（文字/角色/層級/語系），供文件更新後判斷預跑是否失效 */
function speechWindowIdentity(doc: DocumentRecord, currentIndex: number, count: number): string {
  return doc.sentences
    .slice(currentIndex, currentIndex + count + 1)
    .map((s) => `${s.text}|${s.role}|${s.level ?? ''}|${s.lang}`)
    .join('\n');
}

export class ReaderPlayer implements PlayerFacade, PlayerPreloadPort {
  private adapters: PlayerAdapters;
  private audio: PlayerAudioElement;
  private doc: DocumentRecord | null = null;
  private settings: UserSettings;
  private userLexicon: readonly LexiconEntry[] = [];
  private state: PlayerState;
  private onState: (state: PlayerState) => void;
  private onProgress: (documentId: string, index: number) => void;
  private onCacheChange: ((documentId: string) => void) | null = null;

  private activeBlobUrl: string | null = null;
  private audioUnlocked = false;
  private unlocking = false;
  private lastUnlockError: string | null = null;
  private generation = 0;
  private playbackController: AbortController | null = null;
  private audioSource: SentenceAudioSource;
  private listeners = new Set<PlayerStateListener>();
  private sleepInterval: number | null = null;
  private sleepEndAt: number | null = null;
  private chapterStartBlockId: string | null = null;
  /** F3 進行中預載批次（同時僅一批；新批取代舊批） */
  private activePreload: PreloadHandle | null = null;
  /**
   * 預載期間快取變更通知合併：逐句通知會讓 App 逐句重查額度與
   * 快取統計（整章數百次請求）；預載期間抑制，批次結束補發一次。
   */
  private cacheNotifySuppressed = 0;

  constructor(
    settings: UserSettings,
    // 相容舊呼叫端的狀態回呼；新呼叫端改用 subscribe()（A2 門面），可傳 null
    onState: ((state: PlayerState) => void) | null,
    onProgress: (documentId: string, index: number) => void,
    onCacheChange: ((documentId: string) => void) | undefined,
    // O2 DI：外部依賴全經 ports 注入，組裝在 app/player-assembly
    adapters: PlayerAdapters
  ) {
    this.adapters = adapters;
    this.settings = settings;
    this.onState = onState ?? (() => {});
    this.onProgress = onProgress;
    this.onCacheChange = onCacheChange ?? null;
    this.audioSource = new SentenceAudioSource(this.adapters, (docId) => {
      if (this.cacheNotifySuppressed === 0) this.onCacheChange?.(docId);
    });
    this.audio = this.adapters.createAudio();
    this.audio.preload = 'auto';
    this.audio.playbackRate = settings.playbackRate;

    this.state = {
      documentId: null,
      currentIndex: 0,
      status: { kind: 'idle' },
      playbackRate: settings.playbackRate,
      sleepTimer: 'off',
      sleepRemainingSec: null,
    };

    this.audio.addEventListener('ended', this.handleEnded);
    this.audio.addEventListener('error', this.handleAudioError);
    this.audio.addEventListener('pause', this.handlePause);
    this.audio.addEventListener('play', this.handlePlay);

    this.registerMediaSessionHandlers();
  }

  private handlePause = (): void => {
    if (this.unlocking) return;
    if (this.state.status.kind === 'playing' && !this.audio.ended) {
      this.patchState({ status: { kind: 'paused' } });
      this.updateMediaSessionState('paused');
    }
  };

  private handlePlay = (): void => {
    if (this.unlocking) return;
    if (this.state.status.kind !== 'loading') {
      this.patchState({ status: { kind: 'playing' } });
      this.updateMediaSessionState('playing');
    }
  };

  private unlockAudio(): void {
    if (this.audioUnlocked || this.unlocking) return;
    this.unlocking = true;
    this.lastUnlockError = null;
    this.audio.src = SILENT_WAV_DATA_URI;
    const p = this.audio.play();
    if (p && typeof p.then === 'function') {
      p.then(
        () => {
          this.audioUnlocked = true;
          this.lastUnlockError = null;
        },
        (err: unknown) => {
          // 忽略被後續真實音訊 src 切換中斷的 AbortError，其餘錯誤保留供診斷
          if (isAbortError(err)) return;
          this.lastUnlockError =
            err instanceof Error || err instanceof DOMException
              ? `${err.name}: ${err.message}`
              : String(err);
        }
      );
    }
  }

  private patchState(partial: Partial<PlayerState>): void {
    this.state = { ...this.state, ...partial };
    this.onState(this.state);
    for (const listener of [...this.listeners]) listener(this.state);
  }

  getState(): PlayerState {
    return this.state;
  }

  subscribe(listener: PlayerStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private revokeBlobUrl(): void {
    if (this.activeBlobUrl) {
      this.adapters.revokeObjectURL(this.activeBlobUrl);
      this.activeBlobUrl = null;
    }
  }

  /**
   * 中止播放／預跑合成。preservePreload（暫停、定位、跳句等播放
   * 中斷）保留使用者明示的預載批次；文件切換、朗讀設定／詞典
   * 失效時不保留並取消整批（呼叫端先 cancelPreload）。
   */
  private abortAllInFlight(preservePreload = true, keepCacheKey?: string): void {
    this.playbackController?.abort();
    this.playbackController = null;
    this.adapters.backgroundTasks?.cancel({ kind: 'speech-prefetch' });
    this.audioSource.abortAll({ preservePreload, keepCacheKey });
  }

  /** 語音設定／詞典／當前朗讀窗失效：中止 loading 避免卡死並釋放過期暫停音訊 */
  private invalidateCurrentSpeech(): void {
    this.cancelPreload();
    this.abortAllInFlight(false);
    if (this.state.status.kind === 'loading') {
      this.generation++;
      this.unlocking = false;
      this.audio.pause();
      this.revokeBlobUrl();
      this.audio.src = '';
      this.patchState({ status: { kind: 'paused' } });
      this.updateMediaSessionState('paused');
    } else if (this.state.status.kind !== 'playing') {
      this.revokeBlobUrl();
      this.audio.src = '';
    }
  }

  private cancelPreload(): void {
    this.activePreload?.cancel();
    this.activePreload = null;
  }

  /** F3 預載前估算：只探測快取，不合成、不耗額度（無文件回空估算） */
  async estimatePreload(range: PreloadRange): Promise<PreloadEstimate> {
    if (!this.doc) {
      return {
        range: { fromIndex: 0, toIndex: -1 },
        total: 0,
        skipped: 0,
        cached: 0,
        inFlight: 0,
        pending: 0,
        pendingChars: 0,
        pendingCharsByTier: {},
      };
    }
    const plan = planPreload(this.doc, range, this.settings, this.userLexicon);
    return estimatePreloadPlan(this.audioSource, plan);
  }

  /**
   * F3 離線預載：逐句循序填音訊快取（與播放／預跑共用合成來源
   * 去重，已快取不重合成）。新批取代舊批；批次期間快取變更
   * 通知合併為結束時一次（避免逐句重查額度）。文件身分、朗讀
   * 設定或詞典在批次中失效時自動取消（isCurrent 逐句檢查，
   * enrichment 等不觸及預載句的 commit 不中斷批次）。
   */
  preload(
    range: PreloadRange,
    onProgress?: (progress: PreloadProgress) => void,
  ): PreloadHandle {
    this.cancelPreload();
    const doc = this.doc;
    if (!doc) {
      const empty: PreloadProgress = {
        total: 0,
        completed: 0,
        cached: 0,
        synthesized: 0,
        synthesizedChars: 0,
        failed: 0,
        cancelled: false,
        fatalError: null,
      };
      onProgress?.({ ...empty });
      return { done: Promise.resolve(empty), cancel: () => {} };
    }
    const settingsAtStart = this.settings;
    const lexiconAtStart = this.userLexicon;
    const category = getDocOptionContext(doc).category;
    const plan = planPreload(doc, range, settingsAtStart, lexiconAtStart);
    this.cacheNotifySuppressed++;
    const handle = runPreload({
      doc,
      plan,
      source: this.audioSource,
      cacheLimitBytes: settingsAtStart.cacheLimitBytes,
      onProgress,
      isCurrent: (item) => {
        if (this.doc?.id !== doc.id) return false;
        if (this.userLexicon !== lexiconAtStart) return false;
        if (!sameSpeechOptions(settingsAtStart, this.settings, category)) {
          return false;
        }
        // 該句已被重新分析／編輯改動：朗讀稿失效，整批取消
        const current = this.doc.sentences[item.index];
        return (
          current !== undefined &&
          current.id === item.sentence.id &&
          current.text === item.sentence.text &&
          current.role === item.sentence.role &&
          current.lang === item.sentence.lang &&
          (current.level ?? null) === (item.sentence.level ?? null)
        );
      },
    });
    this.activePreload = handle;
    void handle.done.then((progress) => {
      this.cacheNotifySuppressed = Math.max(0, this.cacheNotifySuppressed - 1);
      if (this.activePreload === handle) this.activePreload = null;
      if (progress.synthesized > 0) this.onCacheChange?.(doc.id);
    });
    return handle;
  }

  setDocument(doc: DocumentRecord | null): void {
    if (doc && this.doc && doc.id === this.doc.id) {
      const samePageCategories = (
        a?: Record<number, DocCategory>,
        b?: Record<number, DocCategory>,
      ): boolean => {
        if (a === b) return true;
        if (!a || !b) return false;
        const ka = Object.keys(a);
        if (ka.length !== Object.keys(b).length) return false;
        return ka.every((k) => a[Number(k)] === b[Number(k)]);
      };
      const categoryChanged =
        doc.category !== this.doc.category ||
        !samePageCategories(doc.pageCategories, this.doc.pageCategories);
      // C-170：重新分析／整理後定位窗朗讀內容改變時，中止進行中的預跑合成
      // （避免為已不存在的句子消耗 TTS 額度並寫入無用快取）；未改變者預跑與快取原樣保留。
      const windowChanged =
        speechWindowIdentity(this.doc, this.state.currentIndex, this.settings.prefetchCount) !==
        speechWindowIdentity(doc, this.state.currentIndex, this.settings.prefetchCount);
      this.doc = doc;
      if (categoryChanged || windowChanged) {
        this.invalidateCurrentSpeech();
      }
      if (doc.sentences.length > 0) {
        // 非播放中且定位窗已變：依進度語意錨點重新定位（C-165），不沿用舊 index
        const notPlaying =
          this.state.status.kind !== 'playing' && this.state.status.kind !== 'loading';
        const anchored =
          windowChanged && notPlaying && doc.progressAnchor
            ? resolveProgressAnchor(doc, doc.progressAnchor, this.state.currentIndex)
            : Math.min(this.state.currentIndex, doc.sentences.length - 1);
        if (anchored !== this.state.currentIndex) {
          this.patchState({ currentIndex: anchored });
        }
      }
      this.updateMediaSessionMetadata();
      return;
    }

    this.generation++;
    this.cancelPreload();
    this.abortAllInFlight(false);
    this.unlocking = false;
    this.lastUnlockError = null;
    this.audio.pause();
    this.revokeBlobUrl();
    this.clearSleepTimer();

    this.doc = doc;
    const startIdx = doc
      ? Math.max(0, Math.min(doc.lastSentenceIndex, Math.max(0, doc.sentences.length - 1)))
      : 0;
    this.patchState({
      documentId: doc?.id ?? null,
      currentIndex: startIdx,
      status: { kind: 'idle' },
    });
    this.updateMediaSessionMetadata();
  }

  updateSettings(settings: UserSettings): void {
    const category = this.doc ? getDocOptionContext(this.doc).category : undefined;
    const speechOptionsChanged = !sameSpeechOptions(this.settings, settings, category);
    this.settings = settings;
    this.audio.playbackRate = settings.playbackRate;
    if (speechOptionsChanged) {
      this.invalidateCurrentSpeech();
    }
    if (this.state.playbackRate !== settings.playbackRate) {
      this.patchState({ playbackRate: settings.playbackRate });
    }
  }

  updateLexicon(entries: readonly LexiconEntry[]): void {
    this.userLexicon = entries;
    this.invalidateCurrentSpeech();
  }

  async playFrom(index: number): Promise<void> {
    if (!this.doc || this.doc.sentences.length === 0) return;
    let clamped = Math.max(0, Math.min(index, this.doc.sentences.length - 1));
    let prepared: PreparedSentenceSpeech | null = null;
    // 若勾選「略過引用經文」或清理後無可唸內容，自動跳到下一句
    while (clamped < this.doc.sentences.length) {
      prepared = prepareSentenceSpeech(
        this.doc,
        this.doc.sentences[clamped],
        this.settings,
        this.userLexicon
      );
      if (prepared) break;
      clamped++;
    }
    if (clamped >= this.doc.sentences.length || !prepared) {
      this.patchState({ status: { kind: 'idle' } });
      this.updateMediaSessionState('paused');
      return;
    }

    const gen = ++this.generation;
    this.playbackController?.abort();
    const playbackController = new AbortController();
    this.playbackController = playbackController;
    this.unlocking = false;
    this.audio.pause();
    this.revokeBlobUrl();

    if (this.state.sleepTimer === 'chapter' && !this.chapterStartBlockId) {
      this.chapterStartBlockId = this.doc.sentences[clamped].blockId;
    }

    this.patchState({
      currentIndex: clamped,
      status: { kind: 'loading' },
    });
    this.onProgress(this.doc.id, clamped);
    this.updateMediaSessionMetadata();
    // 須在第一個 await 前同步呼叫，避免等待 TTS 後遺失 user gesture 導致 NotAllowedError
    this.unlockAudio();

    try {
      const keepKey = await this.audioSource.keyOf(prepared);
      if (gen !== this.generation || !this.doc) return;
      this.adapters.backgroundTasks?.cancel({ kind: 'speech-prefetch' });
      this.audioSource.abortAll({ preservePreload: true, keepCacheKey: keepKey });
      const { blob } = await this.audioSource.fetch(
        this.doc,
        this.doc.sentences[clamped],
        prepared,
        this.settings.cacheLimitBytes,
        { kind: 'playback', signal: playbackController.signal },
      );
      if (gen !== this.generation) return;

      const url = this.adapters.createObjectURL(blob);
      this.unlocking = false;
      this.activeBlobUrl = url;
      this.audio.src = url;
      this.audio.playbackRate = this.settings.playbackRate;
      await this.audio.play();
      this.audioUnlocked = true;
      this.lastUnlockError = null;

      if (gen !== this.generation) return;
      this.patchState({ status: { kind: 'playing' } });
      this.updateMediaSessionState('playing');
      this.prefetchNext(this.doc, clamped, gen);
    } catch (err) {
      if (gen !== this.generation || isAbortError(err)) return;
      const blocked = isNotAllowedError(err);
      this.unlocking = false;
      if (blocked) {
        this.audioUnlocked = false;
        // 若真實音訊 URL 已掛上，保留供使用者下次點擊時同步直接呼叫 audio.play()，避免重走 await 迴圈
      } else {
        this.revokeBlobUrl();
      }
      this.patchState({
        status: {
          kind: 'error',
          message: formatError(err, blocked ? this.lastUnlockError : null),
        },
      });
      this.updateMediaSessionState('paused');
    }
  }

  /** 門面定位播放（playFrom 為相容別名，行為完全相同） */
  seek(index: number): Promise<void> {
    return this.playFrom(index);
  }

  /**
   * 只定位不播放（F1 搜尋跳轉／F2 書籤）：中止進行中合成、暫停音訊、
   * 丟棄舊句音訊（續播時重走快取／合成），不觸發 TTS。同句定位只暫停，
   * 保留已載入音訊供即時續播（與 pause 語意一致）。
   */
  positionAt(index: number): void {
    if (!this.doc || this.doc.sentences.length === 0) return;
    const clamped = Math.max(0, Math.min(index, this.doc.sentences.length - 1));
    if (clamped === this.state.currentIndex) {
      if (this.state.status.kind === 'playing' || this.state.status.kind === 'loading') {
        this.pause();
      }
      return;
    }
    this.generation++;
    this.abortAllInFlight();
    this.unlocking = false;
    this.lastUnlockError = null;
    this.audio.pause();
    this.revokeBlobUrl();
    this.patchState({ currentIndex: clamped, status: { kind: 'paused' } });
    this.onProgress(this.doc.id, clamped);
    this.updateMediaSessionMetadata();
    this.updateMediaSessionState('paused');
  }

  async play(): Promise<void> {
    if (!this.doc || this.doc.sentences.length === 0) return;
    if (this.activeBlobUrl && this.audio.src === this.activeBlobUrl && !this.audio.ended) {
      const gen = ++this.generation;
      try {
        this.unlocking = false;
        this.audio.playbackRate = this.settings.playbackRate;
        this.patchState({ status: { kind: 'playing' } });
        await this.audio.play();
        if (gen !== this.generation) return;
        this.audioUnlocked = true;
        this.lastUnlockError = null;
        this.updateMediaSessionState('playing');
        this.prefetchNext(this.doc, this.state.currentIndex, gen);
        return;
      } catch (err) {
        if (gen !== this.generation || isAbortError(err)) return;
        if (isNotAllowedError(err)) {
          this.audioUnlocked = false;
          this.patchState({
            status: { kind: 'error', message: formatError(err, this.lastUnlockError) },
          });
          this.updateMediaSessionState('paused');
          return;
        }
        this.revokeBlobUrl();
      }
    }
    await this.playFrom(this.state.currentIndex);
  }

  pause(): void {
    this.generation++;
    this.abortAllInFlight();
    this.unlocking = false;
    this.lastUnlockError = null;
    this.audio.pause();
    this.patchState({ status: { kind: 'paused' } });
    this.updateMediaSessionState('paused');
  }

  togglePlay(): void {
    if (this.state.status.kind === 'playing' || this.state.status.kind === 'loading') {
      this.pause();
    } else {
      void this.play();
    }
  }

  prev(): void {
    if (!this.doc) return;
    const target = Math.max(0, this.state.currentIndex - 1);
    void this.playFrom(target);
  }

  next(): void {
    if (!this.doc) return;
    const target = Math.min(this.doc.sentences.length - 1, this.state.currentIndex + 1);
    void this.playFrom(target);
  }

  clearError(): void {
    if (this.state.status.kind === 'error') {
      this.patchState({ status: { kind: 'paused' } });
    }
  }

  setPlaybackRate(rate: number): void {
    this.settings = { ...this.settings, playbackRate: rate };
    this.audio.playbackRate = rate;
    this.patchState({ playbackRate: rate });
  }

  setSleepTimer(mode: SleepTimerMode): void {
    this.clearSleepTimer();
    if (mode === 'off') {
      this.patchState({ sleepTimer: 'off', sleepRemainingSec: null });
      return;
    }
    if (mode === 'chapter') {
      this.chapterStartBlockId = this.doc?.sentences[this.state.currentIndex]?.blockId ?? null;
      this.patchState({ sleepTimer: 'chapter', sleepRemainingSec: null });
      return;
    }
    const minutes = Number(mode);
    this.sleepEndAt = this.adapters.now() + minutes * 60_000;
    this.patchState({ sleepTimer: mode, sleepRemainingSec: minutes * 60 });
    this.sleepInterval = this.adapters.setInterval(() => {
      if (!this.sleepEndAt) return;
      const remaining = Math.max(0, Math.ceil((this.sleepEndAt - this.adapters.now()) / 1000));
      if (remaining <= 0) {
        this.clearSleepTimer();
        this.pause();
        this.patchState({ sleepTimer: 'off', sleepRemainingSec: null });
      } else {
        this.patchState({ sleepRemainingSec: remaining });
      }
    }, 1000);
  }

  private clearSleepTimer(): void {
    if (this.sleepInterval !== null) {
      this.adapters.clearInterval(this.sleepInterval);
      this.sleepInterval = null;
    }
    this.sleepEndAt = null;
    this.chapterStartBlockId = null;
  }

  private handleEnded = (): void => {
    if (this.unlocking || !this.doc || this.state.status.kind !== 'playing') return;
    const nextIdx = this.state.currentIndex + 1;
    if (nextIdx >= this.doc.sentences.length) {
      this.patchState({ status: { kind: 'idle' } });
      this.updateMediaSessionState('paused');
      return;
    }

    if (this.state.sleepTimer === 'chapter') {
      const nextSentence = this.doc.sentences[nextIdx];
      const isHeading = isNavigableHeading(nextSentence);
      if (isHeading && nextSentence.blockId !== this.chapterStartBlockId) {
        this.clearSleepTimer();
        this.patchState({
          currentIndex: nextIdx,
          status: { kind: 'paused' },
          sleepTimer: 'off',
          sleepRemainingSec: null,
        });
        this.onProgress(this.doc.id, nextIdx);
        this.updateMediaSessionState('paused');
        return;
      }
    }

    void this.playFrom(nextIdx);
  };

  private handleAudioError = (): void => {
    if (this.unlocking || this.state.status.kind !== 'playing') return;
    this.patchState({
      status: { kind: 'error', message: '音訊解碼或播放失敗，請重試。' },
    });
  };

  private prefetchNext(doc: DocumentRecord, currentIndex: number, gen: number): void {
    // C-170：只預跑定位後 N 句
    for (const idx of planPrefetchIndices(doc.sentences.length, currentIndex, this.settings.prefetchCount)) {
      const sentence = doc.sentences[idx];
      const prepared = prepareSentenceSpeech(doc, sentence, this.settings, this.userLexicon);
      if (!prepared) continue;
      // S4：預跑經共用背景任務抽象（防重入、文件切換真取消、tombstone 不寫回）；
      // 未注入 runner 時維持原直接預跑。錯誤一律靜默，實際播放時再浮現。
      const runner = this.adapters.backgroundTasks;
      if (runner) {
        runner.tryRun({
          id: `speech:${doc.id}:${sentence.id}`,
          kind: 'speech-prefetch',
          documentId: doc.id,
          run: async (signal) => {
            await this.audioSource.fetch(doc, sentence, prepared, this.settings.cacheLimitBytes, { signal, kind: 'prefetch' }).catch(() => {
              if (gen !== this.generation) return;
            });
          },
        });
      } else {
        this.audioSource.fetch(doc, sentence, prepared, this.settings.cacheLimitBytes, { kind: 'prefetch' }).catch(() => {
          if (gen !== this.generation) return;
        });
      }
    }
  }

  private updateMediaSessionMetadata(): void {
    const session = this.adapters.mediaSession;
    if (!session || !this.doc) return;
    session.metadata = new MediaMetadata({
      title: this.doc.title,
      artist: '文字朗讀器',
      album: this.doc.sourceFormat.toUpperCase(),
    });
  }

  private updateMediaSessionState(state: MediaSessionPlaybackState): void {
    const session = this.adapters.mediaSession;
    if (!session) return;
    session.playbackState = state;
  }

  private registerMediaSessionHandlers(): void {
    const session = this.adapters.mediaSession;
    if (!session) return;
    const handlers: Array<[MediaSessionAction, MediaSessionActionHandler]> = [
      ['play', () => void this.play()],
      ['pause', () => this.pause()],
      ['previoustrack', () => this.prev()],
      ['nexttrack', () => this.next()],
    ];
    for (const [action, handler] of handlers) {
      try {
        session.setActionHandler(action, handler);
      } catch {
        // Unsupported action on current browser
      }
    }
  }

  destroy(): void {
    this.listeners.clear();
    this.generation++;
    this.cancelPreload();
    this.abortAllInFlight(false);
    this.clearSleepTimer();
    const session = this.adapters.mediaSession;
    if (session) {
      session.playbackState = 'none';
      session.metadata = null;
      for (const action of ['play', 'pause', 'previoustrack', 'nexttrack'] as MediaSessionAction[]) {
        try {
          session.setActionHandler(action, null);
        } catch {
          // Unsupported action on current browser
        }
      }
    }
    this.audio.removeEventListener('ended', this.handleEnded);
    this.audio.removeEventListener('error', this.handleAudioError);
    this.audio.removeEventListener('pause', this.handlePause);
    this.audio.removeEventListener('play', this.handlePlay);
    this.audio.pause();
    this.revokeBlobUrl();
  }
}
