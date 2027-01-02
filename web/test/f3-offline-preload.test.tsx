/**
 * F3 離線預載驗證：估算（已快取／合成中／重複句不計字元、分 tier）、
 * 循序預載填快取與進度區分、失敗不中斷、致命錯誤停批、取消
 * （waiter 感知，不誤殺共用播放）、與 prefetch／播放 in-flight
 * 去重、暫停不取消預載、文件／設定失效取消、離線快取命中播放、
 * 範圍解析（本章／前言／無標題）、額度評估警告門檻、ReaderView
 * 面板（估算→警告確認→進度→完成回報）。TTS 全用 fake，不真打。
 */
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DocumentRecord,
  QuotaStatus,
  SentenceItem,
  TextBlock,
} from '@reader/shared';
import { ApiClientError, type TtsRequest, type TtsResponse } from '../src/api/client';
import {
  assessPreloadQuota,
  chapterPreloadRange,
  resolvePreloadRange,
} from '../src/app/offline-preload';
import { ReaderSessionController, type ReaderSessionPorts } from '../src/app/session';
import { audioCacheStore, documentStore, DB_NAME } from '../src/adapters/db';
import { openDB } from 'idb';
import { ReaderView } from '../src/components/ReaderView';
import {
  ReaderPlayer,
  type PlayerState,
  type PreloadProgress,
} from '../src/core/player';
import type {
  PlayerAdapters,
  PlayerAudioElement,
} from '../src/core/player/synthesis';
import { DEFAULT_SETTINGS, type UserSettings } from '../src/types/settings';
import type { AudioCacheEntry } from '../src/types/storage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeAudio implements PlayerAudioElement {
  preload = 'auto';
  playbackRate = 1;
  src = '';
  ended = false;
  private listeners = new Map<string, Set<() => void>>();
  async play(): Promise<void> {
    this.ended = false;
    this.emit('play');
  }
  pause(): void {
    this.emit('pause');
  }
  addEventListener(type: string, listener: () => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }
  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  private emit(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn();
  }
}

let seq = 0;
function sentence(
  partial: Partial<SentenceItem> & Pick<SentenceItem, 'id' | 'text'>,
): SentenceItem {
  return {
    blockId: 'b1',
    index: 0,
    lang: 'zh',
    role: 'body',
    isBlockEnd: true,
    estimatedSeconds: 2,
    ...partial,
  };
}

function makeDoc(sentences: SentenceItem[]): DocumentRecord {
  seq += 1;
  const blocks: TextBlock[] = [
    {
      id: 'b1', order: 0, role: 'body', ruleRole: 'body', skipped: false,
      text: sentences.map((s) => s.text).join(''),
    } as TextBlock,
  ];
  return {
    id: `doc-f3-${seq}`,
    title: '預載測試文件',
    sourceFormat: 'paste',
    detectedLayout: 'horizontal',
    category: 'prose',
    primaryLang: 'zh',
    blocks,
    sentences: sentences.map((s, i) => ({ ...s, index: i })),
    lastSentenceIndex: 0,
    totalEstimatedSeconds: sentences.length * 2,
    aiCleaned: false,
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
  } as DocumentRecord;
}

function zhDoc(texts: string[]): DocumentRecord {
  return makeDoc(texts.map((text, i) => sentence({ id: `s${i}`, text })));
}

interface Harness {
  player: ReaderPlayer;
  audio: FakeAudio;
  cache: Map<string, AudioCacheEntry>;
  ttsCalls: Array<{ req: TtsRequest; signal?: AbortSignal }>;
  cacheChanges: string[];
}

function createHarness(
  synthesize?: PlayerAdapters['synthesizeFn'],
  settings: Partial<UserSettings> = {},
): Harness {
  const audio = new FakeAudio();
  const cache = new Map<string, AudioCacheEntry>();
  const ttsCalls: Harness['ttsCalls'] = [];
  const cacheChanges: string[] = [];
  let urlSeq = 0;
  const adapters: PlayerAdapters = {
    synthesizeFn: async (req, signal) => {
      ttsCalls.push({ req, signal });
      if (synthesize) return synthesize(req, signal);
      return {
        blob: new Blob([req.content], { type: 'audio/mpeg' }),
        mimeType: 'audio/mpeg',
        charsCharged: req.content.length,
        tierRemaining: 10_000,
      } satisfies TtsResponse;
    },
    cacheStore: {
      get: async (key) => cache.get(key),
      has: async (key) => cache.has(key),
      put: async (entry) => {
      cache.set(entry.key, entry);
      return true;
      },
    },
    createAudio: () => audio,
    createObjectURL: () => `blob:f3-${++urlSeq}`,
    revokeObjectURL: () => {},
    hashKey: async (input) => `k:${input}`,
    now: () => 1_000_000,
    setInterval: () => 1,
    clearInterval: () => {},
    mediaSession: null,
  };
  const player = new ReaderPlayer(
    { ...DEFAULT_SETTINGS, ssmlEnabled: false, prefetchCount: 0, ...settings },
    null,
    () => {},
    (docId) => cacheChanges.push(docId),
    adapters,
  );
  return { player, audio, cache, ttsCalls, cacheChanges };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const ttsOk = (req: TtsRequest): TtsResponse => ({
  blob: new Blob([req.content], { type: 'audio/mpeg' }),
  mimeType: 'audio/mpeg',
  charsCharged: req.content.length,
  tierRemaining: 10_000,
});

describe('F3 預載估算（額度保護：不耗額度、已快取不計）', () => {
  it('已快取／重複句／不可朗讀句正確區分，字元分 tier，零 TTS', async () => {
    const { player, ttsCalls } = createHarness(undefined, {
      enVoiceName: 'en-US-Neural2-D',
    });
    const doc = makeDoc([
      sentence({ id: 's0', text: '第一句。' }),
      sentence({ id: 's1', text: '重複句。' }),
      sentence({ id: 's2', text: '重複句。' }),
      sentence({ id: 's3', text: '噪聲行', role: 'noise' }),
      sentence({ id: 's4', text: 'Hello world.', lang: 'en' }),
    ]);
    player.setDocument(doc);
    // 先預載第一句使其進快取
    await player.preload({ fromIndex: 0, toIndex: 0 }).done;
    expect(ttsCalls).toHaveLength(1);

    const estimate = await player.estimatePreload({ fromIndex: 0, toIndex: 99 });
    expect(estimate.range).toEqual({ fromIndex: 0, toIndex: 4 });
    expect(estimate.total).toBe(4);
    expect(estimate.skipped).toBe(1);
    expect(estimate.cached).toBe(1);
    expect(estimate.inFlight).toBe(0);
    expect(estimate.pending).toBe(3);
    // 重複句只計一次：重複句。(4) + Hello world.(12)
    expect(estimate.pendingChars).toBe(4 + 12);
    expect(estimate.pendingCharsByTier).toEqual({ wavenet: 4, neural2: 12 });
    expect(ttsCalls).toHaveLength(1);
    player.destroy();
  });

  it('無文件／空範圍回空估算與空進度，不合成', async () => {
    const { player, ttsCalls } = createHarness();
    const estimate = await player.estimatePreload({ fromIndex: 0, toIndex: 10 });
    expect(estimate.total).toBe(0);
    expect(estimate.pendingChars).toBe(0);
    const progress = await player.preload({ fromIndex: 0, toIndex: 10 }).done;
    expect(progress.total).toBe(0);
    expect(progress.cancelled).toBe(false);
    player.setDocument(zhDoc(['只有一句。']));
    const reversed = await player.estimatePreload({ fromIndex: 5, toIndex: 2 });
    expect(reversed.total).toBe(0);
    expect(ttsCalls).toHaveLength(0);
    player.destroy();
  });
});

describe('F3 預載執行（填快取、進度區分、離線可播）', () => {
  it('循序合成進快取；再次預載全 cached 零合成；離線（合成全失敗）仍可播快取句', async () => {
    let offline = false;
    const { player, ttsCalls, cacheChanges } = createHarness(async (req) => {
      if (offline) throw new Error('network offline');
      return ttsOk(req);
    });
    const doc = zhDoc(['第一句。', '第二句。', '第三句。']);
    player.setDocument(doc);
    const seen: PreloadProgress[] = [];
    const progress = await player.preload(
      { fromIndex: 0, toIndex: 2 },
      (p) => seen.push(p),
    ).done;
    expect(progress).toMatchObject({
      total: 3, completed: 3, cached: 0, synthesized: 3, failed: 0,
      cancelled: false, fatalError: null,
    });
    expect(progress.synthesizedChars).toBe(12);
    expect(ttsCalls.map((c) => c.req.content)).toEqual(['第一句。', '第二句。', '第三句。']);
    // 進度逐句回報且單調遞增
    expect(seen.map((p) => p.completed)).toEqual([0, 1, 2, 3, 3]);
    // 快取變更通知合併為批次結束一次（不逐句重查額度）
    expect(cacheChanges).toEqual([doc.id]);

    const again = await player.preload({ fromIndex: 0, toIndex: 2 }).done;
    expect(again).toMatchObject({ cached: 3, synthesized: 0, synthesizedChars: 0 });
    expect(ttsCalls).toHaveLength(3);

    // 離線驗證：合成全失敗時快取命中仍可播放
    offline = true;
    await player.seek(1);
    expect(player.getState().status.kind).toBe('playing');
    expect(player.getState().currentIndex).toBe(1);
    expect(ttsCalls).toHaveLength(3);
    player.destroy();
  });

  it('單句失敗不中斷整批；重跑只補失敗句', async () => {
    let failSecond = true;
    const { player, ttsCalls } = createHarness(async (req) => {
      if (failSecond && req.content === '第二句。') throw new Error('upstream 500');
      return ttsOk(req);
    });
    player.setDocument(zhDoc(['第一句。', '第二句。', '第三句。']));
    const progress = await player.preload({ fromIndex: 0, toIndex: 2 }).done;
    expect(progress).toMatchObject({
      total: 3, completed: 3, synthesized: 2, failed: 1, fatalError: null,
    });
    failSecond = false;
    const retry = await player.preload({ fromIndex: 0, toIndex: 2 }).done;
    expect(retry).toMatchObject({ cached: 2, synthesized: 1, failed: 0 });
    expect(ttsCalls.map((c) => c.req.content)).toEqual([
      '第一句。', '第二句。', '第三句。', '第二句。',
    ]);
    player.destroy();
  });

  it('額度用完為致命錯誤：整批停止，未處理句不逐句重試', async () => {
    const { player, ttsCalls } = createHarness(async (req) => {
      if (req.content === '第二句。') {
        throw new ApiClientError(429, {
          code: 'QUOTA_EXCEEDED',
          message: '本月免費額度已用完。',
        });
      }
      return ttsOk(req);
    });
    player.setDocument(zhDoc(['第一句。', '第二句。', '第三句。', '第四句。']));
    const progress = await player.preload({ fromIndex: 0, toIndex: 3 }).done;
    expect(progress.synthesized).toBe(1);
    expect(progress.failed).toBe(0);
    expect(progress.completed).toBe(1);
    expect(progress.fatalError).toContain('額度已用完');
    expect(ttsCalls).toHaveLength(2);
    player.destroy();
  });

  it('取消：進行中合成真中止、後續句不開始、已完成保留快取', async () => {
    const gate = deferred<TtsResponse>();
    const { player, ttsCalls, cache } = createHarness(async (req) => {
      if (req.content === '第二句。') return gate.promise;
      return ttsOk(req);
    });
    player.setDocument(zhDoc(['第一句。', '第二句。', '第三句。']));
    const handle = player.preload({ fromIndex: 0, toIndex: 2 });
    await flush();
    await flush();
    expect(ttsCalls.map((c) => c.req.content)).toEqual(['第一句。', '第二句。']);
    handle.cancel();
    const progress = await handle.done;
    expect(progress).toMatchObject({
      total: 3, completed: 1, synthesized: 1, cancelled: true, fatalError: null,
    });
    expect(ttsCalls[1].signal?.aborted).toBe(true);
    expect(cache.size).toBe(1);
    player.destroy();
  });
});

describe('F3 與播放／預跑去重與取消語意', () => {
  it('播放加入預載進行中合成：同一句只合成一次', async () => {
    const gate = deferred<TtsResponse>();
    const { player, ttsCalls } = createHarness(async (req) => {
      if (req.content === '第一句。') return gate.promise;
      return ttsOk(req);
    });
    player.setDocument(zhDoc(['第一句。', '第二句。']));
    const handle = player.preload({ fromIndex: 0, toIndex: 1 });
    await flush();
    const seekPromise = player.seek(0);
    await flush();
    expect(ttsCalls).toHaveLength(1);
    gate.resolve(ttsOk(ttsCalls[0].req));
    await seekPromise;
    expect(player.getState().status.kind).toBe('playing');
    const progress = await handle.done;
    expect(progress.synthesized).toBe(2);
    expect(ttsCalls).toHaveLength(2);
    player.destroy();
  });

  it('預載加入播放進行中合成：估算計 inFlight 不計字元，進度計 cached', async () => {
    const gate = deferred<TtsResponse>();
    const { player, ttsCalls } = createHarness(async (req) => {
      if (req.content === '第一句。') return gate.promise;
      return ttsOk(req);
    });
    player.setDocument(zhDoc(['第一句。', '第二句。']));
    const seekPromise = player.seek(0);
    await flush();
    const estimate = await player.estimatePreload({ fromIndex: 0, toIndex: 1 });
    expect(estimate.inFlight).toBe(1);
    expect(estimate.pending).toBe(1);
    expect(estimate.pendingChars).toBe(4);
    const handle = player.preload({ fromIndex: 0, toIndex: 1 });
    await flush();
    expect(ttsCalls).toHaveLength(1);
    gate.resolve(ttsOk(ttsCalls[0].req));
    await seekPromise;
    const progress = await handle.done;
    expect(progress).toMatchObject({ cached: 1, synthesized: 1, failed: 0 });
    expect(ttsCalls).toHaveLength(2);
    player.destroy();
  });

  it('取消預載不誤殺共用同一句的播放（waiter 感知）', async () => {
    const gate = deferred<TtsResponse>();
    const { player, ttsCalls } = createHarness(async (req) => {
      if (req.content === '第一句。') return gate.promise;
      return ttsOk(req);
    });
    player.setDocument(zhDoc(['第一句。', '第二句。']));
    const handle = player.preload({ fromIndex: 0, toIndex: 1 });
    await flush();
    const seekPromise = player.seek(0);
    await flush();
    handle.cancel();
    const progress = await handle.done;
    expect(progress.cancelled).toBe(true);
    // 播放仍在等待同一合成，未被中止
    expect(ttsCalls[0].signal?.aborted).toBe(false);
    gate.resolve(ttsOk(ttsCalls[0].req));
    await seekPromise;
    expect(player.getState().status.kind).toBe('playing');
    expect(ttsCalls).toHaveLength(1);
    player.destroy();
  });

  it('暫停播放不取消預載批次', async () => {
    const gate = deferred<TtsResponse>();
    const { player } = createHarness(async (req) => {
      if (req.content === '第二句。') return gate.promise;
      return ttsOk(req);
    });
    player.setDocument(zhDoc(['第一句。', '第二句。', '第三句。']));
    const handle = player.preload({ fromIndex: 0, toIndex: 2 });
    await flush();
    await flush();
    player.pause();
    gate.resolve(ttsOk({ content: '第二句。' } as TtsRequest));
    const progress = await handle.done;
    expect(progress).toMatchObject({ synthesized: 3, cancelled: false });
    player.destroy();
  });

  it('切換文件／朗讀設定改變取消預載，不為失效句子耗額度', async () => {
    const gate = deferred<TtsResponse>();
    const { player, ttsCalls } = createHarness(async (req) => {
      if (req.content === '第一句。') return gate.promise;
      return ttsOk(req);
    });
    const doc = zhDoc(['第一句。', '第二句。']);
    player.setDocument(doc);
    const handle = player.preload({ fromIndex: 0, toIndex: 1 });
    await flush();
    player.setDocument(zhDoc(['另一本書。']));
    const progress = await handle.done;
    expect(progress.cancelled).toBe(true);
    expect(ttsCalls).toHaveLength(1);
    expect(ttsCalls[0].signal?.aborted).toBe(true);

    const gate2 = deferred<TtsResponse>();
    const h2 = createHarness(async (req) => {
      if (req.content === '第一句。') return gate2.promise;
      return ttsOk(req);
    });
    h2.player.setDocument(zhDoc(['第一句。', '第二句。']));
    const handle2 = h2.player.preload({ fromIndex: 0, toIndex: 1 });
    await flush();
    h2.player.updateSettings({
      ...DEFAULT_SETTINGS,
      ssmlEnabled: false,
      prefetchCount: 0,
      zhVoiceName: 'cmn-TW-Wavenet-B',
    });
    const progress2 = await handle2.done;
    expect(progress2.cancelled).toBe(true);
    expect(h2.ttsCalls).toHaveLength(1);
    player.destroy();
    h2.player.destroy();
  });
});

describe('F3 範圍解析（app/offline-preload）', () => {
  const doc = makeDoc([
    sentence({ id: 's0', text: '前言。' }),
    sentence({ id: 's1', text: '第一章', role: 'heading', level: 1 }),
    sentence({ id: 's2', text: '章內文。' }),
    sentence({ id: 's3', text: '第一節', role: 'heading', level: 2 }),
    sentence({ id: 's4', text: '節內文。' }),
    sentence({ id: 's5', text: '第二章', role: 'heading', level: 1 }),
    sentence({ id: 's6', text: '二章文。' }),
  ]);

  it('本章含子標題、止於下一個同級標題；前言段止於首個標題', () => {
    expect(chapterPreloadRange(doc, 2)).toEqual({ fromIndex: 1, toIndex: 4 });
    expect(chapterPreloadRange(doc, 4)).toEqual({ fromIndex: 3, toIndex: 4 });
    expect(chapterPreloadRange(doc, 0)).toEqual({ fromIndex: 0, toIndex: 0 });
    expect(chapterPreloadRange(doc, 6)).toEqual({ fromIndex: 5, toIndex: 6 });
  });

  it('無標題文件本章即全文件；next／remaining／document 夾限', () => {
    const plain = zhDoc(['一。', '二。', '三。']);
    expect(chapterPreloadRange(plain, 1)).toEqual({ fromIndex: 0, toIndex: 2 });
    expect(resolvePreloadRange(doc, 5, { kind: 'next', count: 50 })).toEqual({
      fromIndex: 5, toIndex: 6,
    });
    expect(resolvePreloadRange(doc, 5, { kind: 'remaining' })).toEqual({
      fromIndex: 5, toIndex: 6,
    });
    expect(resolvePreloadRange(doc, 5, { kind: 'document' })).toEqual({
      fromIndex: 0, toIndex: 6,
    });
  });
});

describe('F3 額度評估（警告／確認門檻）', () => {
  const quota = (used: number, hard = 1_000_000): QuotaStatus => ({
    monthKey: '2027-01',
    tiers: {
      wavenet: { tier: 'wavenet', usedChars: used, hardLimitChars: hard, freeTierChars: hard },
      neural2: { tier: 'neural2', usedChars: 0, hardLimitChars: hard, freeTierChars: hard },
      chirp3_hd: { tier: 'chirp3_hd', usedChars: 0, hardLimitChars: hard, freeTierChars: hard },
    },
    aiRequestsToday: 0,
  });
  const est = (pendingChars: number) => ({
    pendingChars,
    pendingCharsByTier: pendingChars > 0 ? { wavenet: pendingChars } : {},
  });

  it('全已快取（pending 0）永遠 ok；小批且額度充足 ok', () => {
    expect(assessPreloadQuota(est(0), null).level).toBe('ok');
    expect(assessPreloadQuota(est(0), null).requiresConfirmation).toBe(false);
    expect(assessPreloadQuota(est(5_000), quota(0)).level).toBe('ok');
  });

  it('超過剩餘額度 exceeds 需確認；接近上限 warn 需確認', () => {
    const exceeds = assessPreloadQuota(est(200_000), quota(900_000));
    expect(exceeds.level).toBe('exceeds');
    expect(exceeds.requiresConfirmation).toBe(true);
    expect(exceeds.reasons.join()).toContain('超過本月剩餘安全額度');
    const warn = assessPreloadQuota(est(60_000), quota(900_000));
    expect(warn.level).toBe('warn');
    expect(warn.requiresConfirmation).toBe(true);
  });

  it('額度未知 unknown 需確認；大批字元即使額度充足也需確認', () => {
    const unknown = assessPreloadQuota(est(5_000), null);
    expect(unknown.level).toBe('unknown');
    expect(unknown.requiresConfirmation).toBe(true);
    const large = assessPreloadQuota(est(150_000), quota(0, 3_600_000));
    expect(large.level).toBe('warn');
    expect(large.reasons.join()).toContain('大批預載');
  });
});

describe('F3 音訊快取存在探測（audioCacheStore.has）', () => {
  it('has 不載入 Blob 且不觸碰 LRU lastAccessedAt', async () => {
    const entry: AudioCacheEntry = {
      key: 'f3-has-key',
      documentId: 'doc-f3-has',
      sentenceId: 's0',
      voiceName: 'cmn-TW-Wavenet-A',
      mimeType: 'audio/mpeg',
      blob: new Blob(['x'], { type: 'audio/mpeg' }),
      byteLength: 1,
      createdAt: 1000,
      lastAccessedAt: 1000,
    };
    await audioCacheStore.put(entry, 10_000_000);
    expect(await audioCacheStore.has('f3-has-key')).toBe(true);
    expect(await audioCacheStore.has('f3-missing-key')).toBe(false);
    // 原始 IDB 讀取（不經 get 的 LRU 更新）確認 lastAccessedAt 未被探測觸碰
    const db = await openDB(DB_NAME);
    const raw = await db.get('audioCache', 'f3-has-key');
    expect(raw.lastAccessedAt).toBe(1000);
    db.close();
  });
});

// --- ReaderView UI ---

function makePorts() {
  return {
    getSettings: vi.fn(() => DEFAULT_SETTINGS),
    getTemplates: vi.fn(() => []),
    getLexicon: vi.fn(() => []),
    upsertSummary: vi.fn(),
    removeSummary: vi.fn(),
    applyProgressToSummary: vi.fn(),
    upsertTemplate: vi.fn(),
    upsertLexiconEntry: vi.fn(),
    onAppNotice: vi.fn(),
    patchSettings: vi.fn(),
    openSettings: vi.fn(),
    refreshCacheStats: vi.fn(async () => {}),
    cancelBackgroundExcept: vi.fn(),
    cancelBackgroundDocument: vi.fn(),
    triggerAi: vi.fn(() => false),
    triggerPua: vi.fn(),
    loadNextSegment: vi.fn(() => false),
    reuploadSource: vi.fn(async () => {}),
    pausePlayback: vi.fn(),
    playSentence: vi.fn(),
    positionSentence: vi.fn(),
    togglePlay: vi.fn(),
    prevSentence: vi.fn(),
    nextSentence: vi.fn(),
    setPlaybackRate: vi.fn(),
    setSleepTimer: vi.fn(),
    clearPlaybackError: vi.fn(),
    refreshQuota: vi.fn(),
    estimatePreload: vi.fn(async () => ({
      range: { fromIndex: 0, toIndex: 2 },
      total: 3, skipped: 0, cached: 1, inFlight: 0,
      pending: 2, pendingChars: 200_000,
      pendingCharsByTier: { wavenet: 200_000 },
    })),
    preload: vi.fn(
      (
        _range: unknown,
        onProgress?: (p: PreloadProgress) => void,
      ) => {
        const final: PreloadProgress = {
          total: 3, completed: 3, cached: 1, synthesized: 2,
          synthesizedChars: 200_000, failed: 0, cancelled: false,
          fatalError: null,
        };
        onProgress?.({ ...final, completed: 1, synthesized: 0 });
        return { done: Promise.resolve(final), cancel: vi.fn() };
      },
    ),
    stores: {
      document: {
        get: vi.fn(async () => undefined),
        save: vi.fn(async () => true),
        update: vi.fn(async (d: DocumentRecord) => ({
          status: 'saved' as const,
          doc: d,
          rev: (d.rev ?? 0) + 1,
          merged: false,
        })),
        delete: vi.fn(async () => {}),
        isTombstoned: vi.fn(async () => false),
        updateProgress: vi.fn(async () => {}),
      },
      source: { getByDocumentId: vi.fn(async () => undefined) },
      template: { save: vi.fn(async () => {}) },
      lexicon: { save: vi.fn(async () => {}) },
    },
  };
}

let roots: Root[] = [];
let containers: HTMLDivElement[] = [];

beforeEach(() => {
  window.matchMedia =
    window.matchMedia ??
    ((query: string) =>
      ({
        matches: false,
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList);
  window.scrollTo = vi.fn() as typeof window.scrollTo;
});

afterEach(() => {
  for (const root of roots) act(() => root.unmount());
  for (const c of containers) c.remove();
  roots = [];
  containers = [];
});

async function flushAsync() {
  for (let i = 0; i < 5; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

describe('F3 ReaderView 預載 UI（估算→額度警告確認→完成回報）', () => {
  it('開啟面板顯示估算，超額先警告、確認後才開始，完成回報區分快取／新合成', async () => {
    const doc = zhDoc(['第一句。', '第二句。', '第三句。']);
    await documentStore.save(doc);
    const ports = makePorts();
    const settings = { ...DEFAULT_SETTINGS, aiAssistEnabled: false };
    ports.getSettings = vi.fn(() => settings);
    const controller = new ReaderSessionController(
      ports as unknown as ReaderSessionPorts,
    );
    await controller.commitDocument(doc, { forceActivate: true });
    const playerState: PlayerState = {
      documentId: doc.id,
      currentIndex: 0,
      status: { kind: 'paused' },
      playbackRate: 1,
      sleepTimer: 'off',
      sleepRemainingSec: null,
    };
    const quotaStatus: QuotaStatus = {
      monthKey: '2027-01',
      tiers: {
        wavenet: { tier: 'wavenet', usedChars: 950_000, hardLimitChars: 1_000_000, freeTierChars: 1_000_000 },
        neural2: { tier: 'neural2', usedChars: 0, hardLimitChars: 900_000, freeTierChars: 1_000_000 },
        chirp3_hd: { tier: 'chirp3_hd', usedChars: 0, hardLimitChars: 900_000, freeTierChars: 1_000_000 },
      },
      aiRequestsToday: 0,
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    containers.push(container);
    act(() => {
      root.render(
        <ReaderView
          session={{ ...controller.getState(), doc: controller.getState().doc! }}
          playerState={playerState}
          settings={settings}
          userLexicon={[]}
          quota={quotaStatus}
          intents={controller.intents}
        />,
      );
    });

    const toggleBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="離線預載"]',
    )!;
    await act(async () => toggleBtn.click());
    await flushAsync();
    const panel = container.querySelector('.preload-panel')!;
    expect(panel.textContent).toContain('可朗讀 3 句');
    expect(panel.textContent).toContain('已快取 1 句');
    expect(panel.textContent).toContain('待合成 2 句');
    expect(panel.textContent).toContain('200,000 字元');
    expect(panel.textContent).toContain('剩餘安全額度');
    expect(ports.preload).not.toHaveBeenCalled();
    expect(ports.refreshQuota).toHaveBeenCalled();

    // 開始 → 先警告確認，不直接合成
    const startBtn = [...panel.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.includes('開始預載'),
    )!;
    await act(async () => startBtn.click());
    await flushAsync();
    expect(container.querySelector('.preload-panel-warning')?.textContent).toContain(
      '額度警告',
    );
    expect(container.querySelector('.preload-panel-warning')?.textContent).toContain(
      '超過本月剩餘安全額度',
    );
    expect(ports.preload).not.toHaveBeenCalled();

    // 確認後開始並完成回報
    const confirmBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.includes('仍要預載'),
    )!;
    await act(async () => confirmBtn.click());
    await flushAsync();
    expect(ports.preload).toHaveBeenCalledTimes(1);
    expect(ports.preload.mock.calls[0][0]).toEqual({ fromIndex: 0, toIndex: 2 });
    const result = container.querySelector('.preload-panel-result')!;
    expect(result.textContent).toContain('預載完成');
    expect(result.textContent).toContain('已快取 1');
    expect(result.textContent).toContain('新合成 2');

    // Esc 關閉
    act(() => {
      container
        .querySelector('.preload-panel')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('.preload-panel')).toBeNull();
    await documentStore.delete(doc.id);
  });
});
