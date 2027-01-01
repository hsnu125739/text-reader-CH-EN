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
import { audioCacheStore } from '../adapters/db';
import type { BackgroundTaskRunner } from '../app/background-tasks';
import {
  getDocOptionContext,
  getReadingOption,
  isNavigableHeading,
  type ReadingOptionId,
} from './speech';
import { prepareSentenceSpeech, type PreparedSentenceSpeech } from './speech';
import { resolveProgressAnchor } from '../domain/progress-anchor';

export type SleepTimerMode = 'off' | '15' | '30' | '45' | '60' | 'chapter';

/**
 * 播放狀態判別聯合（S5，架構書 §7.5）：旗標式狀態改為單一 status，
 * 非法組合（同時 loading 又 error 等）編譯期不可能。
 * idle＝未播放（無文件／播畢／切換文件）；paused＝有定位句可續播。
 */
export type PlayerStatus =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'playing' }
  | { kind: 'paused' }
  | { kind: 'error'; message: string };

export interface PlayerState {
  documentId: string | null;
  currentIndex: number;
  status: PlayerStatus;
  playbackRate: number;
  sleepTimer: SleepTimerMode;
  sleepRemainingSec: number | null;
}

export const playerIsPlaying = (state: PlayerState): boolean =>
  state.status.kind === 'playing';
export const playerIsLoading = (state: PlayerState): boolean =>
  state.status.kind === 'loading';
export const playerErrorMessage = (state: PlayerState): string | null =>
  state.status.kind === 'error' ? state.status.message : null;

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
    getAudio: audioCacheStore.get,
    putAudio: audioCacheStore.put,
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

/**
 * C-170 speech 重合成原則：重新整理／分析後只依設定預跑朗讀定位後 N 句，
 * 永不預跑定位前句子（定位前快取完全一致才命中內容定址鍵，不一致自然不重用）。
 * N 夾限 0–3（既有 prefetchCount 語意不變）。
 */
export function planPrefetchIndices(
  sentenceCount: number,
  currentIndex: number,
  prefetchCount: number,
): number[] {
  const count = Math.max(0, Math.min(3, prefetchCount));
  const indices: number[] = [];
  for (let offset = 1; offset <= count; offset++) {
    const idx = currentIndex + offset;
    if (idx >= sentenceCount) break;
    indices.push(idx);
  }
  return indices;
}

/** 定位句起預跑窗內的朗讀身分（文字/角色/層級/語系），供文件更新後判斷預跑是否失效 */
function speechWindowIdentity(doc: DocumentRecord, currentIndex: number, count: number): string {
  return doc.sentences
    .slice(currentIndex, currentIndex + count + 1)
    .map((s) => `${s.text}|${s.role}|${s.level ?? ''}|${s.lang}`)
    .join('\n');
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
      // C-170：重新分析／整理後定位窗朗讀內容改變時，中止進行中的預跑合成
      // （避免為已不存在的句子消耗 TTS 額度並寫入無用快取）；未改變者預跑與快取原樣保留。
      const windowChanged =
        speechWindowIdentity(this.doc, this.state.currentIndex, this.settings.prefetchCount) !==
        speechWindowIdentity(doc, this.state.currentIndex, this.settings.prefetchCount);
      this.doc = doc;
      if (categoryChanged || windowChanged) {
        this.abortAllInFlight();
        // 中止進行中的當前句合成時退回 paused，避免 status 卡在 loading
        if (this.state.status.kind === 'loading') {
          this.generation++;
          this.patchState({ status: { kind: 'paused' } });
        }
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
      this.patchState({ status: { kind: 'idle' } });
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
      status: { kind: 'loading' },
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
    if (this.unlocking || !this.doc) return;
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
