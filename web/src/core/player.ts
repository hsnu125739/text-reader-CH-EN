import {
  DocCategory,
  DocumentRecord,
  SentenceItem,
} from '@reader/shared';
import {
  UserSettings,
} from '../types/settings';
import {
  AudioCacheEntry,
  LexiconEntry,
} from '../types/storage';
import {
  ApiClientError,
  synthesizeTts,
  type TtsRequest,
  type TtsResponse,
} from '../api/client';
import { getAudio, putAudio } from '../adapters/db';
import type { BackgroundTaskRunner } from '../app/background-tasks';
import {
  getDocOptionContext,
  getReadingOption,
  isNavigableHeading,
  type ReadingOptionId,
} from './speech';
import { prepareSentenceSpeech, type PreparedSentenceSpeech } from './ssml';

export type SleepTimerMode = 'off' | '15' | '30' | '45' | '60' | 'chapter';

export interface PlayerState {
  documentId: string | null;
  currentIndex: number;
  isPlaying: boolean;
  isLoading: boolean;
  errorMessage: string | null;
  playbackRate: number;
  sleepTimer: SleepTimerMode;
  sleepRemainingSec: number | null;
}

export interface PlayerAudioElement {
  preload: string;
  playbackRate: number;
  src: string;
  readonly ended: boolean;
  play(): Promise<void>;
  pause(): void;
  addEventListener(type: 'ended' | 'error' | 'pause' | 'play', listener: () => void): void;
  removeEventListener(type: 'ended' | 'error' | 'pause' | 'play', listener: () => void): void;
}

export interface PlayerAdapters {
  synthesizeTts: (req: TtsRequest, signal?: AbortSignal) => Promise<TtsResponse>;
  getAudio: (key: string) => Promise<AudioCacheEntry | undefined>;
  putAudio: (entry: AudioCacheEntry, limitBytes: number) => Promise<boolean | void>;
  createAudio: () => PlayerAudioElement;
  createObjectURL: (blob: Blob) => string;
  revokeObjectURL: (url: string) => void;
  hashKey: (input: string) => Promise<string>;
  now: () => number;
  setInterval: (fn: () => void, ms: number) => number;
  clearInterval: (id: number) => void;
  mediaSession: MediaSession | null;
  /** S4：speech 預跑共用背景任務抽象（防重入/取消/tombstone）；未注入時維持原行為 */
  backgroundTasks?: BackgroundTaskRunner;
}

// 8-sample 靜音 WAV（8kHz 16-bit mono），於 user gesture 內同步解鎖單一 <audio> 元素
const SILENT_WAV_DATA_URI =
  'data:audio/wav;base64,UklGRjQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YRAAAAAAAAAAAAAAAAAAAAAAAAAA';

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

function isNotAllowedError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'NotAllowedError';
}

async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function createDefaultPlayerAdapters(): PlayerAdapters {
  return {
    synthesizeTts,
    getAudio,
    putAudio,
    createAudio: () => new Audio(),
    createObjectURL: (blob) => URL.createObjectURL(blob),
    revokeObjectURL: (url) => URL.revokeObjectURL(url),
    hashKey: sha256Hex,
    now: () => Date.now(),
    setInterval: (fn, ms) => window.setInterval(fn, ms),
    clearInterval: (id) => window.clearInterval(id),
    mediaSession:
      typeof navigator !== 'undefined' && 'mediaSession' in navigator
        ? navigator.mediaSession
        : null,
  };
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
  if (err instanceof ApiClientError) {
    if (err.code === 'QUOTA_EXCEEDED') return err.message;
    if (err.code === 'UNAUTHORIZED') return '通行碼已失效，請重新解鎖。';
    if (err.code === 'CONFIG_MISSING') return err.message || '後端尚未設定 GCP TTS 憑證。';
    return err.message;
  }
  if (err instanceof Error) return `音訊載入失敗：${err.message}`;
  return '網路連線異常，已暫停播放。';
}

export class ReaderPlayer {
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
  private inFlight = new Map<string, { promise: Promise<Blob>; controller: AbortController }>();
  private sleepInterval: number | null = null;
  private sleepEndAt: number | null = null;
  private chapterStartBlockId: string | null = null;

  constructor(
    settings: UserSettings,
    onState: (state: PlayerState) => void,
    onProgress: (documentId: string, index: number) => void,
    onCacheChange?: (documentId: string) => void,
    adapters?: Partial<PlayerAdapters>
  ) {
    this.adapters = { ...createDefaultPlayerAdapters(), ...adapters };
    this.settings = settings;
    this.onState = onState;
    this.onProgress = onProgress;
    this.onCacheChange = onCacheChange ?? null;
    this.audio = this.adapters.createAudio();
    this.audio.preload = 'auto';
    this.audio.playbackRate = settings.playbackRate;

    this.state = {
      documentId: null,
      currentIndex: 0,
      isPlaying: false,
      isLoading: false,
      errorMessage: null,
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
    if (this.state.isPlaying && !this.state.isLoading && !this.audio.ended) {
      this.patchState({ isPlaying: false });
      this.updateMediaSessionState('paused');
    }
  };

  private handlePlay = (): void => {
    if (this.unlocking) return;
    if (!this.state.isLoading) {
      this.patchState({ isPlaying: true });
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
  }

  private revokeBlobUrl(): void {
    if (this.activeBlobUrl) {
      this.adapters.revokeObjectURL(this.activeBlobUrl);
      this.activeBlobUrl = null;
    }
  }

  private abortAllInFlight(): void {
    this.adapters.backgroundTasks?.cancel({ kind: 'speech-prefetch' });
    for (const item of this.inFlight.values()) {
      item.controller.abort();
    }
    this.inFlight.clear();
  }

  setDocument(doc: DocumentRecord | null): void {
    if (doc && this.doc && doc.id === this.doc.id) {
      const categoryChanged =
        doc.category !== this.doc.category ||
        Boolean(doc.pageCategories) !== Boolean(this.doc.pageCategories);
      this.doc = doc;
      if (categoryChanged) {
        this.abortAllInFlight();
      }
      if (doc.sentences.length > 0 && this.state.currentIndex >= doc.sentences.length) {
        this.patchState({ currentIndex: doc.sentences.length - 1 });
      }
      this.updateMediaSessionMetadata();
      return;
    }

    this.generation++;
    this.abortAllInFlight();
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
      isPlaying: false,
      isLoading: false,
      errorMessage: null,
    });
    this.updateMediaSessionMetadata();
  }

  updateSettings(settings: UserSettings): void {
    const category = this.doc ? getDocOptionContext(this.doc).category : undefined;
    const speechOptionsChanged = !sameSpeechOptions(this.settings, settings, category);
    this.settings = settings;
    this.audio.playbackRate = settings.playbackRate;
    if (speechOptionsChanged) {
      this.abortAllInFlight();
    }
    if (this.state.playbackRate !== settings.playbackRate) {
      this.patchState({ playbackRate: settings.playbackRate });
    }
  }

  updateLexicon(entries: readonly LexiconEntry[]): void {
    this.userLexicon = entries;
    this.abortAllInFlight();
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
      this.patchState({ isPlaying: false, isLoading: false });
      this.updateMediaSessionState('paused');
      return;
    }

    const gen = ++this.generation;
    this.abortAllInFlight();
    this.unlocking = false;
    this.audio.pause();
    this.revokeBlobUrl();

    if (this.state.sleepTimer === 'chapter' && !this.chapterStartBlockId) {
      this.chapterStartBlockId = this.doc.sentences[clamped].blockId;
    }

    this.patchState({
      currentIndex: clamped,
      isPlaying: true,
      isLoading: true,
      errorMessage: null,
    });
    this.onProgress(this.doc.id, clamped);
    this.updateMediaSessionMetadata();
    // 須在第一個 await 前同步呼叫，避免等待 TTS 後遺失 user gesture 導致 NotAllowedError
    this.unlockAudio();

    try {
      const blob = await this.fetchSentenceAudio(
        this.doc,
        this.doc.sentences[clamped],
        prepared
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
      this.patchState({ isLoading: false, isPlaying: true });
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
        isLoading: false,
        isPlaying: false,
        errorMessage: formatError(err, blocked ? this.lastUnlockError : null),
      });
      this.updateMediaSessionState('paused');
    }
  }

  async play(): Promise<void> {
    if (!this.doc || this.doc.sentences.length === 0) return;
    if (this.activeBlobUrl && this.audio.src === this.activeBlobUrl && !this.audio.ended) {
      const gen = ++this.generation;
      try {
        this.unlocking = false;
        this.audio.playbackRate = this.settings.playbackRate;
        this.patchState({ isPlaying: true, isLoading: false, errorMessage: null });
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
            isPlaying: false,
            isLoading: false,
            errorMessage: formatError(err, this.lastUnlockError),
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
    this.patchState({ isPlaying: false, isLoading: false });
    this.updateMediaSessionState('paused');
  }

  togglePlay(): void {
    if (this.state.isPlaying || this.state.isLoading) {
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
    if (this.state.errorMessage) {
      this.patchState({ errorMessage: null });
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
    if (this.unlocking || !this.doc) return;
    const nextIdx = this.state.currentIndex + 1;
    if (nextIdx >= this.doc.sentences.length) {
      this.patchState({ isPlaying: false, isLoading: false });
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
          isPlaying: false,
          isLoading: false,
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
    if (this.unlocking || !this.state.isPlaying) return;
    this.patchState({
      isPlaying: false,
      isLoading: false,
      errorMessage: '音訊解碼或播放失敗，請重試。',
    });
  };

  private async fetchSentenceAudio(
    doc: DocumentRecord,
    sentence: SentenceItem,
    prepared: PreparedSentenceSpeech,
    externalSignal?: AbortSignal
  ): Promise<Blob> {
    const cacheKey = await this.adapters.hashKey(prepared.cacheKeyInput);

    const cached = await this.adapters.getAudio(cacheKey);
    if (cached) return cached.blob;

    const existing = this.inFlight.get(cacheKey);
    if (existing) return existing.promise;

    const controller = new AbortController();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else {
        externalSignal.addEventListener('abort', () => controller.abort(), { once: true });
      }
    }
    const promise = (async () => {
      try {
        const res = await this.adapters.synthesizeTts(
          {
            inputType: prepared.inputType,
            content: prepared.content,
            voiceName: prepared.voiceName,
            languageCode: prepared.languageCode,
            tier: prepared.tier,
          },
          controller.signal
        );
        const now = this.adapters.now();
        await this.adapters.putAudio(
          {
            key: cacheKey,
            documentId: doc.id,
            sentenceId: sentence.id,
            voiceName: prepared.voiceName,
            mimeType: res.mimeType,
            blob: res.blob,
            byteLength: res.blob.size,
            createdAt: now,
            lastAccessedAt: now,
          },
          this.settings.cacheLimitBytes
        );
        this.onCacheChange?.(doc.id);
        return res.blob;
      } finally {
        this.inFlight.delete(cacheKey);
      }
    })();

    this.inFlight.set(cacheKey, { promise, controller });
    return promise;
  }

  private prefetchNext(doc: DocumentRecord, currentIndex: number, gen: number): void {
    const count = Math.max(0, Math.min(3, this.settings.prefetchCount));
    for (let offset = 1; offset <= count; offset++) {
      const idx = currentIndex + offset;
      if (idx >= doc.sentences.length) break;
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
            await this.fetchSentenceAudio(doc, sentence, prepared, signal).catch(() => {
              if (gen !== this.generation) return;
            });
          },
        });
      } else {
        this.fetchSentenceAudio(doc, sentence, prepared).catch(() => {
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
    this.generation++;
    this.abortAllInFlight();
    this.clearSleepTimer();
    this.audio.removeEventListener('ended', this.handleEnded);
    this.audio.removeEventListener('error', this.handleAudioError);
    this.audio.removeEventListener('pause', this.handlePause);
    this.audio.removeEventListener('play', this.handlePlay);
    this.audio.pause();
    this.revokeBlobUrl();
  }
}
