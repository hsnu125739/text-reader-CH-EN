import type { DocumentRecord, SentenceItem } from '@reader/shared';
import {
  synthesizeTts,
  type TtsRequest,
  type TtsResponse,
} from '../../api/client';
import { audioCacheStore } from '../../adapters/db';
import type { BackgroundTaskRunner } from '../../app/background-tasks';
import type { AudioCacheEntry } from '../../types/storage';
import type { PreparedSentenceSpeech } from '../speech/prepare';

/**
 * 合成／音訊快取封裝（A2）：TTS 請求、內容定址快取鍵、in-flight
 * 去重與取消全在此門面後，UI 與播放狀態機只拿到 Blob。
 * 本模組為 player 內部，外部不得直引（eslint 強制；測試除外）。
 */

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
  /** 快取存在探測（F3 預載估算；不載入 Blob、不觸碰 LRU） */
  hasAudio: (key: string) => Promise<boolean>;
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

async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function createDefaultPlayerAdapters(): PlayerAdapters {
  return {
    synthesizeTts,
    getAudio: audioCacheStore.get,
    hasAudio: audioCacheStore.has,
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

/**
 * C-170 speech 重合成原則：重新整理／分析後只依設定預跑朗讀定位後 N 句，
 * 永不預跑定位前句子（定位前快取完全一致才命中內容定址鍵，不一致自然不重用）。
 * N 夾限 0–3（既有 prefetchCount 語意不變）。F3 離線預載規劃亦經此窗語意延伸。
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

/** 音訊來源分類（F3 預載進度區分：只有 synthesized 新增額度消耗） */
export type AudioFetchSource = 'cached' | 'synthesized' | 'joined';

export interface AudioFetchResult {
  blob: Blob;
  source: AudioFetchSource;
}

/** 合成需求來源：播放／定位後預跑（C-170）／離線預載（F3） */
export type AudioFetchKind = 'playback' | 'prefetch' | 'preload';

export interface AudioFetchOptions {
  signal?: AbortSignal;
  kind?: AudioFetchKind;
}

interface InFlightSynthesis {
  promise: Promise<Blob>;
  controller: AbortController;
  /** 等待者（symbol→來源）：最後一位離開才真取消合成 */
  waiters: Map<symbol, AudioFetchKind>;
}

function abortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError');
}

/**
 * 逐句音訊來源：快取命中直接回 Blob；未命中才合成（額度消耗點），
 * 同鍵並發共用同一 in-flight promise（播放／預跑／預載去重，同一
 * 句只合成一次）；合成成功寫回快取並通知。
 *
 * 取消語意（waiter 感知）：單一呼叫端 signal 中止只讓該呼叫端
 * 收到 AbortError，其他等待者（例如預載與播放共用同一句）不受
 * 影響；最後一位等待者離開才中止底層 TTS 請求（不耗額度）。
 */
export class SentenceAudioSource {
  private adapters: PlayerAdapters;
  private onCacheChange: ((documentId: string) => void) | null;
  private inFlight = new Map<string, InFlightSynthesis>();

  constructor(
    adapters: PlayerAdapters,
    onCacheChange: ((documentId: string) => void) | null,
  ) {
    this.adapters = adapters;
    this.onCacheChange = onCacheChange;
  }

  /**
   * 中止進行中合成。preservePreload 時保留有預載等待者的合成
   * （暫停／定位播放不取消使用者明示的預載批次）；文件切換、
   * 朗讀設定失效等情境不保留。被中止者自 in-flight 表移除，
   * 後續同句需求重新合成（與原 abortAll 語意相同）。
   */
  abortAll(options?: { preservePreload?: boolean }): void {
    for (const [key, item] of [...this.inFlight]) {
      if (
        options?.preservePreload &&
        [...item.waiters.values()].includes('preload')
      ) {
        continue;
      }
      item.controller.abort();
      this.inFlight.delete(key);
    }
  }

  /** F3 估算探測：已快取／合成中／待合成（不合成、不耗額度） */
  async probe(
    prepared: PreparedSentenceSpeech,
  ): Promise<'cached' | 'inflight' | 'pending'> {
    const cacheKey = await this.adapters.hashKey(prepared.cacheKeyInput);
    if (this.inFlight.has(cacheKey)) return 'inflight';
    return (await this.adapters.hasAudio(cacheKey)) ? 'cached' : 'pending';
  }

  async fetch(
    doc: DocumentRecord,
    sentence: SentenceItem,
    prepared: PreparedSentenceSpeech,
    cacheLimitBytes: number,
    options?: AudioFetchOptions,
  ): Promise<AudioFetchResult> {
    const cacheKey = await this.adapters.hashKey(prepared.cacheKeyInput);

    const cached = await this.adapters.getAudio(cacheKey);
    if (cached) return { blob: cached.blob, source: 'cached' };

    const existing = this.inFlight.get(cacheKey);
    if (existing) {
      const blob = await this.join(existing, options);
      return { blob, source: 'joined' };
    }

    const controller = new AbortController();
    const holder: { entry?: InFlightSynthesis } = {};
    const entry: InFlightSynthesis = {
      controller,
      waiters: new Map(),
      promise: (async () => {
        try {
          const res = await this.adapters.synthesizeTts(
            {
              inputType: prepared.inputType,
              content: prepared.content,
              voiceName: prepared.voiceName,
              languageCode: prepared.languageCode,
              tier: prepared.tier,
            },
            controller.signal,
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
            cacheLimitBytes,
          );
          this.onCacheChange?.(doc.id);
          return res.blob;
        } finally {
          // 僅移除自己（abortAll 可能已移除並有新合成接手同鍵）
          if (this.inFlight.get(cacheKey) === holder.entry) {
            this.inFlight.delete(cacheKey);
          }
        }
      })(),
    };
    holder.entry = entry;
    this.inFlight.set(cacheKey, entry);
    const blob = await this.join(entry, options);
    return { blob, source: 'synthesized' };
  }

  /**
   * 加入 in-flight 等待：呼叫端 signal 中止時僅自身退出（收到
   * AbortError），最後一位等待者退出才中止底層合成。
   */
  private join(
    entry: InFlightSynthesis,
    options?: AudioFetchOptions,
  ): Promise<Blob> {
    const waiter = Symbol('audio-fetch-waiter');
    entry.waiters.set(waiter, options?.kind ?? 'playback');
    const signal = options?.signal;
    return new Promise<Blob>((resolve, reject) => {
      const leave = () => {
        entry.waiters.delete(waiter);
        if (entry.waiters.size === 0) entry.controller.abort();
      };
      const onAbort = () => {
        leave();
        reject(abortError());
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      entry.promise.then(
        (blob) => {
          signal?.removeEventListener('abort', onAbort);
          entry.waiters.delete(waiter);
          resolve(blob);
        },
        (err: unknown) => {
          signal?.removeEventListener('abort', onAbort);
          entry.waiters.delete(waiter);
          reject(err instanceof Error ? err : new Error(String(err)));
        },
      );
    });
  }
}
