import type { DocumentRecord, SentenceItem } from '@reader/shared';
import type { PreparedSentenceSpeech } from '../speech/prepare';
import type { PlayerAdapters } from './ports';

export type {
  AudioCacheStorePort,
  BackgroundTaskPort,
  PlayerAdapters,
  PlayerAudioElement,
  SynthesizeFn,
  TtsSynthesisResult,
} from './ports';

/**
 * 合成／音訊快取封裝（A2）：TTS 請求、內容定址快取鍵、in-flight
 * 去重與取消全在此門面後，UI 與播放狀態機只拿到 Blob。
 * O2：合成／快取經 ports 注入（synthesizeFn／cacheStore），
 * 本模組不直依 api/client 與 adapters/db；組裝在 app/player-assembly。
 * 本模組為 player 內部，外部不得直引（eslint 強制；測試除外）。
 */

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
  abortAll(options?: { preservePreload?: boolean; keepCacheKey?: string }): void {
    for (const [key, item] of [...this.inFlight]) {
      if (options?.keepCacheKey && key === options.keepCacheKey) continue;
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

  /** 計算合成快取鍵（供 playFrom 保留同句進行中 prefetch） */
  async keyOf(prepared: PreparedSentenceSpeech): Promise<string> {
    return this.adapters.hashKey(prepared.cacheKeyInput);
  }

  /** F3 估算探測：已快取／合成中／待合成（不合成、不耗額度） */
  async probe(
    prepared: PreparedSentenceSpeech,
  ): Promise<'cached' | 'inflight' | 'pending'> {
    const cacheKey = await this.adapters.hashKey(prepared.cacheKeyInput);
    if (this.inFlight.has(cacheKey)) return 'inflight';
    return (await this.adapters.cacheStore.has(cacheKey)) ? 'cached' : 'pending';
  }

  async fetch(
    doc: DocumentRecord,
    sentence: SentenceItem,
    prepared: PreparedSentenceSpeech,
    cacheLimitBytes: number,
    options?: AudioFetchOptions,
  ): Promise<AudioFetchResult> {
    if (options?.signal?.aborted) throw abortError();
    const cacheKey = await this.adapters.hashKey(prepared.cacheKeyInput);
    if (options?.signal?.aborted) throw abortError();

    const cached = await this.adapters.cacheStore.get(cacheKey);
    if (options?.signal?.aborted) throw abortError();
    if (cached) return { blob: cached.blob, source: 'cached' };

    const existing = this.inFlight.get(cacheKey);
    if (existing && !existing.controller.signal.aborted) {
      const blob = await this.join(cacheKey, existing, options);
      return { blob, source: 'joined' };
    }
    if (existing) this.inFlight.delete(cacheKey);

    const controller = new AbortController();
    const holder: { entry?: InFlightSynthesis } = {};
    const entry: InFlightSynthesis = {
      controller,
      waiters: new Map(),
      promise: (async () => {
        try {
          const res = await this.adapters.synthesizeFn(
            {
              inputType: prepared.inputType,
              content: prepared.content,
              voiceName: prepared.voiceName,
              languageCode: prepared.languageCode,
              tier: prepared.tier,
            },
            controller.signal,
            // O1/D-16：冪等鍵＝音訊快取鍵，後端 60 秒去重防重送重扣
            cacheKey,
          );
          const now = this.adapters.now();
          try {
            await this.adapters.cacheStore.put(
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
          } catch {
            // 寫入快取失敗（如配額滿）降級：仍回傳已付費合成的音訊供當次播放
          }
          return res.blob;
        } finally {
          // 僅移除自己（abortAll 可能已移除並有新合成接手同鍵）
          if (this.inFlight.get(cacheKey) === holder.entry) {
            this.inFlight.delete(cacheKey);
          }
        }
      })(),
    };
    entry.promise.catch(() => undefined);
    holder.entry = entry;
    this.inFlight.set(cacheKey, entry);
    const blob = await this.join(cacheKey, entry, options);
    return { blob, source: 'synthesized' };
  }

  /**
   * 加入 in-flight 等待：呼叫端 signal 中止時僅自身退出（收到
   * AbortError），最後一位等待者退出時同步自 inFlight 移除並中止底層合成。
   */
  private join(
    cacheKey: string,
    entry: InFlightSynthesis,
    options?: AudioFetchOptions,
  ): Promise<Blob> {
    const waiter = Symbol('audio-fetch-waiter');
    entry.waiters.set(waiter, options?.kind ?? 'playback');
    const signal = options?.signal;
    return new Promise<Blob>((resolve, reject) => {
      let settled = false;
      const leave = () => {
        if (settled) return;
        settled = true;
        entry.waiters.delete(waiter);
        if (entry.waiters.size === 0) {
          if (this.inFlight.get(cacheKey) === entry) {
            this.inFlight.delete(cacheKey);
          }
          entry.controller.abort();
        }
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
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          entry.waiters.delete(waiter);
          resolve(blob);
        },
        (err: unknown) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          entry.waiters.delete(waiter);
          reject(err);
        },
      );
    });
  }
}
