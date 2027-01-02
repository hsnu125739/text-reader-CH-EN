import type { ApiError } from '@reader/shared';
import type { TtsRequest } from '@reader/shared/contract';
import type { AudioCacheEntry } from '../../types/storage';

/**
 * 播放器注入介面（O2 DI 解耦）：core/player 不直依 api/client 與
 * adapters/db——合成函數、音訊快取與背景任務皆經本檔 port 注入，
 * 實作組裝在 app/player-assembly。行為與注入前逐字相同：
 * synthesizeFn 即 api/client.synthesizeTts、cacheStore 即
 * adapters/db.audioCacheStore 的 get/has/put 子集。
 */

export type { TtsRequest };

/** 合成結果（api/client.TtsResponse 的結構形狀，core 不 import api） */
export interface TtsSynthesisResult {
  blob: Blob;
  mimeType: string;
  charsCharged: number;
  tierRemaining: number;
}

/** TTS 合成函數 port（額度消耗點；冪等鍵＝音訊快取鍵，O1/D-16） */
export type SynthesizeFn = (
  req: TtsRequest,
  signal?: AbortSignal,
  idempotencyKey?: string,
) => Promise<TtsSynthesisResult>;

/** 音訊快取 port（adapters/db audioCacheStore 子集） */
export interface AudioCacheStorePort {
  get: (key: string) => Promise<AudioCacheEntry | undefined>;
  /** 快取存在探測（F3 預載估算；不載入 Blob、不觸碰 LRU） */
  has: (key: string) => Promise<boolean>;
  put: (entry: AudioCacheEntry, limitBytes: number) => Promise<boolean | void>;
}

/**
 * 背景任務 port（app/background-tasks.BackgroundTaskRunner 的結構子集；
 * core 不 import app）。speech 預跑共用防重入/取消/tombstone 抽象。
 */
export interface BackgroundTaskPort {
  tryRun(task: {
    id: string;
    kind: 'speech-prefetch';
    documentId: string;
    run: (signal: AbortSignal) => Promise<void>;
  }): boolean;
  cancel(filter: { kind?: 'speech-prefetch' }): number;
}

/**
 * 合成錯誤的結構判讀（取代 instanceof ApiClientError）：
 * api/client.ApiClientError 具 name='ApiClientError' 與 code 欄位；
 * 以結構判讀保持 core 零 api 依賴，訊息/code 語意不變。
 */
export interface SynthesisApiError {
  code: ApiError['code'];
  message: string;
}

export function asSynthesisApiError(err: unknown): SynthesisApiError | null {
  if (
    err instanceof Error &&
    err.name === 'ApiClientError' &&
    'code' in err &&
    typeof (err as { code: unknown }).code === 'string'
  ) {
    return { code: (err as { code: ApiError['code'] }).code, message: err.message };
  }
  return null;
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

/** ReaderPlayer 全部外部依賴（app 組裝注入；測試注入假實作） */
export interface PlayerAdapters {
  synthesizeFn: SynthesizeFn;
  cacheStore: AudioCacheStorePort;
  createAudio: () => PlayerAudioElement;
  createObjectURL: (blob: Blob) => string;
  revokeObjectURL: (url: string) => void;
  hashKey: (input: string) => Promise<string>;
  now: () => number;
  setInterval: (fn: () => void, ms: number) => number;
  clearInterval: (id: number) => void;
  mediaSession: MediaSession | null;
  /** S4：speech 預跑共用背景任務抽象（防重入/取消/tombstone）；未注入時維持原行為 */
  backgroundTasks?: BackgroundTaskPort;
}
