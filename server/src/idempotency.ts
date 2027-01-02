/**
 * TTS 冪等記憶體短效去重（O1/D-16）：以 X-Idempotency-Key（前端音訊
 * 快取鍵，內容定址）為鍵，60 秒窗口內同鍵請求共用同一 in-flight
 * promise；完成後窗口內重送直接重播同一結果（不重扣配額、不重打
 * 上游）。失敗不保留（錯誤後同鍵可立即重試，退款路徑照常）。
 *
 * 取捨（D-16）：不用 D1 持久化（零寫入成本）；Worker isolate 回收或
 * 跨 isolate 時去重失效，退回前端防重送為第一道防線。條目上限防
 * 記憶體無界成長，超限淘汰最舊條目（僅失去去重，不影響正確性）。
 */
export interface TtsIdempotentResult {
  audio: Uint8Array;
  chargedChars: number;
  remainingChars: number;
}

interface IdempotencyEntry {
  promise: Promise<TtsIdempotentResult>;
  expiresAtMs: number;
}

export const TTS_IDEMPOTENCY_TTL_MS = 60_000;
const MAX_ENTRIES = 256;

export class TtsIdempotencyStore {
  private entries = new Map<string, IdempotencyEntry>();

  constructor(
    private readonly ttlMs: number = TTS_IDEMPOTENCY_TTL_MS,
    private readonly nowMs: () => number = () => Date.now()
  ) {}

  get size(): number {
    return this.entries.size;
  }

  /**
   * 執行或加入同鍵任務。回傳 deduped=true 表示加入既有 in-flight
   * 或重播窗口內已完成結果，task 未被呼叫。
   */
  run(
    key: string,
    task: () => Promise<TtsIdempotentResult>
  ): { promise: Promise<TtsIdempotentResult>; deduped: boolean } {
    const now = this.nowMs();
    this.pruneExpired(now);
    const existing = this.entries.get(key);
    if (existing) {
      return { promise: existing.promise, deduped: true };
    }
    const promise = task();
    const entry: IdempotencyEntry = { promise, expiresAtMs: now + this.ttlMs };
    this.entries.set(key, entry);
    while (this.entries.size > MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined || oldest === key) break;
      this.entries.delete(oldest);
    }
    // 失敗不保留：錯誤結果不得在窗口內重播，同鍵重試須能重新執行。
    // 僅刪除自己（可能已被淘汰/取代）；吞掉此分支 rejection 避免 unhandled。
    promise.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    });
    return { promise, deduped: false };
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAtMs <= now) this.entries.delete(key);
    }
  }
}
