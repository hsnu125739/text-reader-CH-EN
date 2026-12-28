import type {
  DocumentRecord,
  SentenceItem,
  UserSettings,
  VoiceTier,
} from '@reader/shared';
import { ApiClientError, synthesizeTts } from '../api/client';
import { getAudio, putAudio } from '../db/storage';
import { cleanTextForSpeech, hasSpeakableContent, stripBibleCitationsForSpeech } from './cleaner';
import { buildSpeakingPayload } from './ssml';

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

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

function inferTier(voiceName: string, fallback: VoiceTier): VoiceTier {
  const lower = voiceName.toLowerCase();
  if (lower.includes('chirp')) return 'chirp3_hd';
  if (lower.includes('neural2')) return 'neural2';
  if (lower.includes('wavenet')) return 'wavenet';
  return fallback;
}

async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function formatError(err: unknown): string {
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
  private audio: HTMLAudioElement;
  private doc: DocumentRecord | null = null;
  private settings: UserSettings;
  private state: PlayerState;
  private onState: (state: PlayerState) => void;
  private onProgress: (documentId: string, index: number) => void;
  private onCacheChange: ((documentId: string) => void) | null = null;

  private activeBlobUrl: string | null = null;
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
  ) {
    this.settings = settings;
    this.onState = onState;
    this.onProgress = onProgress;
    this.onCacheChange = onCacheChange ?? null;
    this.audio = new Audio();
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
    this.audio.addEventListener('pause', () => {
      if (this.state.isPlaying && !this.state.isLoading && !this.audio.ended) {
        this.patchState({ isPlaying: false });
        this.updateMediaSessionState('paused');
      }
    });
    this.audio.addEventListener('play', () => {
      this.patchState({ isPlaying: true });
      this.updateMediaSessionState('playing');
    });

    this.registerMediaSessionHandlers();
  }

  private patchState(partial: Partial<PlayerState>): void {
    this.state = { ...this.state, ...partial };
    this.onState(this.state);
  }

  private revokeBlobUrl(): void {
    if (this.activeBlobUrl) {
      URL.revokeObjectURL(this.activeBlobUrl);
      this.activeBlobUrl = null;
    }
  }

  private abortAllInFlight(): void {
    for (const item of this.inFlight.values()) {
      item.controller.abort();
    }
    this.inFlight.clear();
  }

  setDocument(doc: DocumentRecord | null): void {
    const isSameDoc = doc && this.doc && doc.id === this.doc.id;
    if (isSameDoc) {
      this.doc = doc;
      if (doc.sentences.length > 0 && this.state.currentIndex >= doc.sentences.length) {
        this.patchState({ currentIndex: doc.sentences.length - 1 });
      }
      this.updateMediaSessionMetadata();
      return;
    }

    this.generation++;
    this.abortAllInFlight();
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
    const speechOptionsChanged =
      settings.skipBibleCitations !== this.settings.skipBibleCitations ||
      settings.aiAssistEnabled !== this.settings.aiAssistEnabled;
    this.settings = settings;
    this.audio.playbackRate = settings.playbackRate;
    if (speechOptionsChanged) {
      this.abortAllInFlight();
    }
    if (this.state.playbackRate !== settings.playbackRate) {
      this.patchState({ playbackRate: settings.playbackRate });
    }
  }

  private shouldSkipBibleCitations(doc: DocumentRecord, sentence: SentenceItem): boolean {
    if (!this.settings.aiAssistEnabled || !this.settings.skipBibleCitations) return false;
    if (doc.pageCategories) {
      const pageNumber = doc.blocks.find((b) => b.id === sentence.blockId)?.pageNumber;
      if (pageNumber !== undefined) {
        return (doc.pageCategories[pageNumber] ?? doc.category) === 'bible_outline';
      }
    }
    return doc.category === 'bible_outline';
  }

  private isSentenceSpeakable(doc: DocumentRecord, sentence: SentenceItem): boolean {
    if (!this.shouldSkipBibleCitations(doc, sentence)) return true;
    const stripped = cleanTextForSpeech(stripBibleCitationsForSpeech(sentence.text));
    return hasSpeakableContent(stripped);
  }

  async playFrom(index: number): Promise<void> {
    if (!this.doc || this.doc.sentences.length === 0) return;
    let clamped = Math.max(0, Math.min(index, this.doc.sentences.length - 1));
    // 若勾選「略過引用經文」導致該句為純出處無可唸內容，自動跳到下一句
    while (
      clamped < this.doc.sentences.length &&
      !this.isSentenceSpeakable(this.doc, this.doc.sentences[clamped])
    ) {
      clamped++;
    }
    if (clamped >= this.doc.sentences.length) {
      this.patchState({ isPlaying: false, isLoading: false });
      this.updateMediaSessionState('paused');
      return;
    }
    const gen = ++this.generation;
    this.abortAllInFlight();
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

    try {
      const blob = await this.fetchSentenceAudio(this.doc, this.doc.sentences[clamped]);
      if (gen !== this.generation) return;

      const url = URL.createObjectURL(blob);
      this.activeBlobUrl = url;
      this.audio.src = url;
      this.audio.playbackRate = this.settings.playbackRate;
      await this.audio.play();

      if (gen !== this.generation) return;
      this.patchState({ isLoading: false, isPlaying: true });
      this.updateMediaSessionState('playing');
      this.prefetchNext(this.doc, clamped, gen);
    } catch (err) {
      if (gen !== this.generation || isAbortError(err)) return;
      this.patchState({
        isLoading: false,
        isPlaying: false,
        errorMessage: formatError(err),
      });
      this.updateMediaSessionState('paused');
    }
  }

  async play(): Promise<void> {
    if (!this.doc || this.doc.sentences.length === 0) return;
    if (this.activeBlobUrl && this.audio.src && !this.audio.ended && !this.state.errorMessage) {
      try {
        this.audio.playbackRate = this.settings.playbackRate;
        await this.audio.play();
        this.patchState({ isPlaying: true, errorMessage: null });
        this.updateMediaSessionState('playing');
        return;
      } catch {
        // Fall through to reload current sentence
      }
    }
    await this.playFrom(this.state.currentIndex);
  }

  pause(): void {
    this.generation++;
    this.abortAllInFlight();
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
    this.sleepEndAt = Date.now() + minutes * 60_000;
    this.patchState({ sleepTimer: mode, sleepRemainingSec: minutes * 60 });
    this.sleepInterval = window.setInterval(() => {
      if (!this.sleepEndAt) return;
      const remaining = Math.max(0, Math.ceil((this.sleepEndAt - Date.now()) / 1000));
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
      window.clearInterval(this.sleepInterval);
      this.sleepInterval = null;
    }
    this.sleepEndAt = null;
    this.chapterStartBlockId = null;
  }

  private handleEnded = (): void => {
    if (!this.doc) return;
    const nextIdx = this.state.currentIndex + 1;
    if (nextIdx >= this.doc.sentences.length) {
      this.patchState({ isPlaying: false, isLoading: false });
      this.updateMediaSessionState('paused');
      return;
    }

    if (this.state.sleepTimer === 'chapter') {
      const nextSentence = this.doc.sentences[nextIdx];
      const isHeading =
        nextSentence.role === 'h1' || nextSentence.role === 'h2' || nextSentence.role === 'h3';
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
    if (!this.state.isPlaying) return;
    this.patchState({
      isPlaying: false,
      isLoading: false,
      errorMessage: '音訊解碼或播放失敗，請重試。',
    });
  };

  private resolveVoice(sentence: SentenceItem): { voiceName: string; tier: VoiceTier } {
    const voiceName =
      sentence.lang === 'en' ? this.settings.enVoiceName : this.settings.zhVoiceName;
    return {
      voiceName,
      tier: inferTier(voiceName, this.settings.defaultTier),
    };
  }

  private async fetchSentenceAudio(doc: DocumentRecord, sentence: SentenceItem): Promise<Blob> {
    const { voiceName, tier } = this.resolveVoice(sentence);
    const skipBibleCitations = this.shouldSkipBibleCitations(doc, sentence);
    const payload = buildSpeakingPayload(
      sentence,
      voiceName,
      tier,
      this.settings.ssmlEnabled,
      { skipBibleCitations },
    );
    const cacheKey = await sha256Hex(
      `${voiceName}|${this.settings.ssmlEnabled}|${payload.content}`,
    );

    const cached = await getAudio(cacheKey);
    if (cached) return cached.blob;

    const existing = this.inFlight.get(cacheKey);
    if (existing) return existing.promise;

    const controller = new AbortController();
    const promise = (async () => {
      try {
        const res = await synthesizeTts(
          {
            inputType: payload.inputType,
            content: payload.content,
            voiceName,
            languageCode: payload.languageCode,
            tier,
          },
          controller.signal,
        );
        const now = Date.now();
        await putAudio(
          {
            key: cacheKey,
            documentId: doc.id,
            sentenceId: sentence.id,
            voiceName,
            mimeType: res.mimeType,
            blob: res.blob,
            byteLength: res.blob.size,
            createdAt: now,
            lastAccessedAt: now,
          },
          this.settings.cacheLimitBytes,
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
      if (!this.isSentenceSpeakable(doc, sentence)) continue;
      // Silently swallow abort/prefetch errors; actual play will surface error if needed
      this.fetchSentenceAudio(doc, sentence).catch(() => {
        if (gen !== this.generation) return;
      });
    }
  }

  private updateMediaSessionMetadata(): void {
    if (!('mediaSession' in navigator) || !this.doc) return;
    navigator.mediaSession.metadata = new MediaMetadata({
      title: this.doc.title,
      artist: '文字朗讀器',
      album: this.doc.sourceFormat.toUpperCase(),
    });
  }

  private updateMediaSessionState(state: MediaSessionPlaybackState): void {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.playbackState = state;
  }

  private registerMediaSessionHandlers(): void {
    if (!('mediaSession' in navigator)) return;
    const handlers: Array<[MediaSessionAction, MediaSessionActionHandler]> = [
      ['play', () => void this.play()],
      ['pause', () => this.pause()],
      ['previoustrack', () => this.prev()],
      ['nexttrack', () => this.next()],
    ];
    for (const [action, handler] of handlers) {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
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
    this.audio.pause();
    this.revokeBlobUrl();
  }
}
