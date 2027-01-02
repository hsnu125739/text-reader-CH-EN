import { HttpError } from './errors.js';

/**
 * TTS 冪等記憶體短效去重（O1/D-16）：以 X-Idempotency-Key（前端音訊
 * 快取鍵，內容定址）為鍵，60 秒窗口內同鍵請求共用同一 in-flight
 * promise；完成後窗口內重送直接重播同一結果（不重扣配額、不重打
 * 上游）。失敗不保留（錯誤後同鍵可立即重試，退款路徑照常）。
 *
 * 強化（H11）：
 * - 綁定請求指紋（inputType/voiceName/languageCode/tier/content），同鍵異內容拒 409。
 * - inFlight 與已完成快取分離：執行中不被 TTL 或容量淘汰；TTL 自完成起算。
 * - 除條目上限外加總位元組上限（16 MB），避免大段音訊造成 Worker isolate OOM。
 */
export interface TtsIdempotentResult {
  audio: Uint8Array;
  chargedChars: number;
  remainingChars: number;
}

interface InFlightEntry {
  promise: Promise<TtsIdempotentResult>;
  fingerprint?: string;
}

interface CompletedEntry {
  result: TtsIdempotentResult;
  fingerprint?: string;
  expiresAtMs: number;
  bytes: number;
}

export const TTS_IDEMPOTENCY_TTL_MS = 60_000;
const MAX_ENTRIES = 256;
export const TTS_IDEMPOTENCY_MAX_BYTES = 16 * 1024 * 1024;

export class TtsIdempotencyStore {
  private inFlight = new Map<string, InFlightEntry>();
  private completed = new Map<string, CompletedEntry>();
  private totalBytes = 0;

  constructor(
    private readonly ttlMs: number = TTS_IDEMPOTENCY_TTL_MS,
    private readonly nowMs: () => number = () => Date.now(),
    private readonly maxTotalBytes: number = TTS_IDEMPOTENCY_MAX_BYTES
  ) {}

  get size(): number {
    return this.inFlight.size + this.completed.size;
  }

  /**
   * 執行或加入同鍵任務。回傳 deduped=true 表示加入既有 in-flight
   * 或重播窗口內已完成結果，task 未被呼叫。
   */
  run(
    key: string,
    task: () => Promise<TtsIdempotentResult>,
    fingerprint?: string
  ): { promise: Promise<TtsIdempotentResult>; deduped: boolean } {
    const now = this.nowMs();
    this.pruneExpired(now);

    const running = this.inFlight.get(key);
    if (running) {
      if (
        fingerprint !== undefined &&
        running.fingerprint !== undefined &&
        running.fingerprint !== fingerprint
      ) {
        throw new HttpError(409, 'INVALID_INPUT', 'X-Idempotency-Key 與進行中的請求內容不符。');
      }
      return { promise: running.promise, deduped: true };
    }

    const done = this.completed.get(key);
    if (done) {
      if (
        fingerprint !== undefined &&
        done.fingerprint !== undefined &&
        done.fingerprint !== fingerprint
      ) {
        throw new HttpError(409, 'INVALID_INPUT', 'X-Idempotency-Key 與先前的請求內容不符。');
      }
      return { promise: Promise.resolve(done.result), deduped: true };
    }

    const entry: InFlightEntry = {
      promise: Promise.resolve() as unknown as Promise<TtsIdempotentResult>,
      fingerprint,
    };
    const tracked = task().then(
      (result) => {
        if (this.inFlight.get(key) === entry) this.inFlight.delete(key);
        this.storeCompleted(key, result, fingerprint);
        return result;
      },
      (err) => {
        if (this.inFlight.get(key) === entry) this.inFlight.delete(key);
        throw err;
      }
    );
    entry.promise = tracked;
    this.inFlight.set(key, entry);
    // 防止內部沒有其他監聽者時出現 unhandled rejection（仍由呼叫端 await 接錯）
    tracked.catch(() => undefined);
    return { promise: tracked, deduped: false };
  }

  private storeCompleted(key: string, result: TtsIdempotentResult, fingerprint?: string): void {
    const bytes = result.audio.byteLength;
    if (bytes > this.maxTotalBytes) return;
    const now = this.nowMs();
    this.pruneExpired(now);
    const prev = this.completed.get(key);
    if (prev) {
      this.totalBytes -= prev.bytes;
      this.completed.delete(key);
    }
    this.completed.set(key, {
      result,
      fingerprint,
      expiresAtMs: now + this.ttlMs,
      bytes,
    });
    this.totalBytes += bytes;
    while (this.completed.size > MAX_ENTRIES || this.totalBytes > this.maxTotalBytes) {
      const oldestKey = this.completed.keys().next().value;
      if (oldestKey === undefined || oldestKey === key) break;
      const oldest = this.completed.get(oldestKey);
      if (oldest) this.totalBytes -= oldest.bytes;
      this.completed.delete(oldestKey);
    }
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.completed) {
      if (entry.expiresAtMs <= now) {
        this.totalBytes -= entry.bytes;
        this.completed.delete(key);
      }
    }
  }
}
