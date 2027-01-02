import type { DocumentRecord, SentenceItem, VoiceTier } from '@reader/shared';
import type { UserSettings } from '../../types/settings';
import type { LexiconEntry } from '../../types/storage';
import {
  prepareSentenceSpeech,
  type PreparedSentenceSpeech,
} from '../speech/prepare';
import type {
  PreloadEstimate,
  PreloadHandle,
  PreloadProgress,
  PreloadRange,
} from './facade';
import type { SentenceAudioSource } from './synthesis';
import { asSynthesisApiError } from './ports';

/**
 * 離線預載引擎（F3，player 內部）：範圍夾限與逐句朗讀稿計畫、
 * 快取探測估算、循序合成執行。合成／快取／去重全經
 * SentenceAudioSource（與播放、定位後預跑同一來源），本模組
 * 不直接接觸 TTS 請求與快取鍵以外的額度判定；額度警告政策
 * （對照剩餘額度、需否確認）在 app/offline-preload。
 */

export interface PreloadPlanItem {
  index: number;
  sentence: SentenceItem;
  prepared: PreparedSentenceSpeech;
}

export interface PreloadPlan {
  /** 夾限後範圍（空文件 fromIndex>toIndex） */
  range: PreloadRange;
  items: PreloadPlanItem[];
  /** 範圍內不可朗讀句數（政策略過／無可唸內容） */
  skipped: number;
}

/**
 * 範圍夾限至文件句數；原始 from>to、起點越界或終點為負時
 * 視為空範圍（不自動交換、不夾限成最後一句誤預載）。
 */
export function clampPreloadRange(
  range: PreloadRange,
  sentenceCount: number,
): PreloadRange {
  if (
    sentenceCount <= 0 ||
    range.fromIndex > range.toIndex ||
    range.fromIndex >= sentenceCount ||
    range.toIndex < 0
  ) {
    return { fromIndex: 0, toIndex: -1 };
  }
  const fromIndex = Math.max(0, range.fromIndex);
  const toIndex = Math.min(range.toIndex, sentenceCount - 1);
  return { fromIndex, toIndex };
}

/**
 * 建立預載計畫：範圍內逐句準備朗讀稿（prepareSentenceSpeech 與
 * 播放同一入口，memo 化；不可朗讀句計 skipped 不入計畫）。
 * 原文不改寫：朗讀稿僅供合成，與播放路徑完全相同。
 */
export function planPreload(
  doc: DocumentRecord,
  range: PreloadRange,
  settings: UserSettings,
  userLexicon: readonly LexiconEntry[],
): PreloadPlan {
  const clamped = clampPreloadRange(range, doc.sentences.length);
  const items: PreloadPlanItem[] = [];
  let skipped = 0;
  for (let index = clamped.fromIndex; index <= clamped.toIndex; index++) {
    const sentence = doc.sentences[index];
    const prepared = prepareSentenceSpeech(doc, sentence, settings, userLexicon);
    if (prepared) items.push({ index, sentence, prepared });
    else skipped++;
  }
  return { range: clamped, items, skipped };
}

/**
 * 預載前估算：以唯一朗讀稿（cacheKeyInput）去重探測快取——
 * 重複句共用同一音訊，字元只計一次；已快取與合成中不計入
 * 待合成字元（額度保護：估算即實際新增消耗上限）。
 */
export async function estimatePreloadPlan(
  source: SentenceAudioSource,
  plan: PreloadPlan,
): Promise<PreloadEstimate> {
  const unique = new Map<string, PreparedSentenceSpeech>();
  for (const item of plan.items) {
    if (!unique.has(item.prepared.cacheKeyInput)) {
      unique.set(item.prepared.cacheKeyInput, item.prepared);
    }
  }
  const stateByKey = new Map<string, 'cached' | 'inflight' | 'pending'>();
  // 探測為唯讀存在查詢；分批並行避免整本書逐句串行等待 IDB
  const entries = [...unique.entries()];
  const PROBE_BATCH = 32;
  for (let i = 0; i < entries.length; i += PROBE_BATCH) {
    const batch = entries.slice(i, i + PROBE_BATCH);
    const states = await Promise.all(
      batch.map(([, prepared]) => source.probe(prepared)),
    );
    batch.forEach(([key], j) => stateByKey.set(key, states[j]));
  }

  let cached = 0;
  let inFlight = 0;
  let pending = 0;
  for (const item of plan.items) {
    const state = stateByKey.get(item.prepared.cacheKeyInput);
    if (state === 'cached') cached++;
    else if (state === 'inflight') inFlight++;
    else pending++;
  }
  let pendingChars = 0;
  const pendingCharsByTier: Partial<Record<VoiceTier, number>> = {};
  for (const [key, prepared] of unique) {
    if (stateByKey.get(key) !== 'pending') continue;
    pendingChars += prepared.content.length;
    pendingCharsByTier[prepared.tier] =
      (pendingCharsByTier[prepared.tier] ?? 0) + prepared.content.length;
  }
  return {
    range: plan.range,
    total: plan.items.length,
    skipped: plan.skipped,
    cached,
    inFlight,
    pending,
    pendingChars,
    pendingCharsByTier,
  };
}

/** 致命錯誤：續跑只會逐句重複失敗（且徒增請求），整批提前停止 */
function fatalPreloadError(err: unknown): string | null {
  const apiErr = asSynthesisApiError(err);
  if (!apiErr) return null;
  if (apiErr.code === 'QUOTA_EXCEEDED') {
    return apiErr.message || '本月免費額度已用完，預載已停止。';
  }
  if (apiErr.code === 'UNAUTHORIZED') return '通行碼已失效，請重新解鎖後再預載。';
  if (apiErr.code === 'CONFIG_MISSING') {
    return apiErr.message || '後端尚未設定 GCP TTS 憑證，預載已停止。';
  }
  return null;
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

export interface RunPreloadArgs {
  doc: DocumentRecord;
  plan: PreloadPlan;
  source: SentenceAudioSource;
  cacheLimitBytes: number;
  onProgress?: (progress: PreloadProgress) => void;
  /**
   * 文件／設定／該句是否仍為計畫建立時的身分（ReaderPlayer
   * 注入，逐句檢查）：失效時整批以 cancelled 收尾，不為已
   * 失效句子消耗額度。
   */
  isCurrent: (item: PreloadPlanItem) => boolean;
}

/**
 * 循序執行預載：逐句經 SentenceAudioSource 取音訊（快取命中／
 * 加入進行中合成皆不新增額度，只有新合成計 synthesized）。
 * 單句失敗計 failed 續跑；取消在句間與進行中合成皆生效
 * （waiter 感知取消，不誤殺共用同一句的播放）；致命錯誤
 * （額度／通行碼／後端設定）整批停止並以 fatalError 回報。
 * done 永不 reject。
 */
export function runPreload(args: RunPreloadArgs): PreloadHandle {
  const controller = new AbortController();
  const progress: PreloadProgress = {
    total: args.plan.items.length,
    completed: 0,
    cached: 0,
    synthesized: 0,
    synthesizedChars: 0,
    failed: 0,
    cancelled: false,
    fatalError: null,
  };
  const emit = () => args.onProgress?.({ ...progress });

  const done = (async (): Promise<PreloadProgress> => {
    emit();
    for (const item of args.plan.items) {
      if (controller.signal.aborted || !args.isCurrent(item)) {
        progress.cancelled = true;
        break;
      }
      try {
        const result = await args.source.fetch(
          args.doc,
          item.sentence,
          item.prepared,
          args.cacheLimitBytes,
          { signal: controller.signal, kind: 'preload' },
        );
        if (result.source === 'synthesized') {
          progress.synthesized++;
          progress.synthesizedChars += item.prepared.content.length;
        } else {
          // cached／joined：未新增額度消耗
          progress.cached++;
        }
      } catch (err) {
        if (controller.signal.aborted || isAbortError(err)) {
          progress.cancelled = true;
          break;
        }
        const fatal = fatalPreloadError(err);
        if (fatal) {
          progress.fatalError = fatal;
          break;
        }
        progress.failed++;
      }
      progress.completed =
        progress.cached + progress.synthesized + progress.failed;
      emit();
    }
    progress.completed =
      progress.cached + progress.synthesized + progress.failed;
    emit();
    return { ...progress };
  })();

  return {
    done,
    cancel: () => controller.abort(),
  };
}
