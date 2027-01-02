import { describe, expect, it } from 'vitest';
import {
  type DocumentRecord,
} from '@reader/shared';
import {
  DEFAULT_SETTINGS,
  type UserSettings,
} from '../src/types/settings';
import {
  type AudioCacheEntry,
} from '../src/types/storage';
import type { TtsRequest, TtsResponse } from '../src/api/client';
import { ReaderPlayer, type PlayerState } from '../src/core/player';
import { type PlayerAdapters, type PlayerAudioElement } from '../src/core/player/synthesis';

class FakeAudio implements PlayerAudioElement {
  preload = 'auto';
  playbackRate = 1;
  src = '';
  ended = false;
  paused = true;
  private listeners = new Map<string, Set<() => void>>();

  async play(): Promise<void> {
    this.paused = false;
    this.ended = false;
    this.emit('play');
  }

  pause(): void {
    this.paused = true;
    this.emit('pause');
  }

  triggerEnded(): void {
    this.ended = true;
    this.paused = true;
    this.emit('ended');
  }

  addEventListener(type: 'ended' | 'error' | 'pause' | 'play', listener: () => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: 'ended' | 'error' | 'pause' | 'play', listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  private emit(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn();
  }
}

interface HarnessOptions {
  settings?: Partial<UserSettings>;
  synthesizeTts?: (req: TtsRequest, signal?: AbortSignal) => Promise<TtsResponse>;
}

function createHarness(opts: HarnessOptions = {}) {
  const audio = new FakeAudio();
  const cache = new Map<string, AudioCacheEntry>();
  const ttsCalls: Array<{ req: TtsRequest; signal?: AbortSignal }> = [];
  const states: PlayerState[] = [];
  const progress: Array<{ docId: string; index: number }> = [];
  const revoked: string[] = [];
  let urlSeq = 0;
  let nowMs = 1_000_000;
  let timerSeq = 0;
  const timers = new Map<number, () => void>();

  const defaultSynthesize = async (req: TtsRequest): Promise<TtsResponse> => ({
    blob: new Blob([req.content], { type: 'audio/mpeg' }),
    mimeType: 'audio/mpeg',
    charsCharged: req.content.length,
    tierRemaining: 10_000,
  });

  const adapters: PlayerAdapters = {
    synthesizeFn: async (req, signal) => {
      ttsCalls.push({ req, signal });
      return (opts.synthesizeTts ?? defaultSynthesize)(req, signal);
    },
    cacheStore: {
      get: async (key) => cache.get(key),
      has: async (key) => cache.has(key),
      put: async (entry) => {
      cache.set(entry.key, entry);
      },
    },
    createAudio: () => audio,
    createObjectURL: () => `blob:test-${++urlSeq}`,
    revokeObjectURL: (url) => {
      revoked.push(url);
    },
    hashKey: async (input) => `k:${input}`,
    now: () => nowMs,
    setInterval: (fn) => {
      const id = ++timerSeq;
      timers.set(id, fn);
      return id;
    },
    clearInterval: (id) => {
      timers.delete(id);
    },
    mediaSession: null,
  };

  const settings: UserSettings = {
    ...DEFAULT_SETTINGS,
    ssmlEnabled: false,
    prefetchCount: 2,
    ...opts.settings,
  };

  const player = new ReaderPlayer(
    settings,
    (s) => states.push(s),
    (docId, index) => progress.push({ docId, index }),
    undefined,
    adapters
  );

  const flush = () => new Promise<void>((r) => setTimeout(r, 0));
  const tickMs = (ms: number) => {
    nowMs += ms;
    for (const fn of Array.from(timers.values())) fn();
  };

  return {
    player,
    audio,
    cache,
    ttsCalls,
    states,
    progress,
    revoked,
    settings,
    flush,
    tickMs,
    lastState: () => states[states.length - 1],
  };
}

function makeDoc(partial: Partial<DocumentRecord> & Pick<DocumentRecord, 'id' | 'blocks' | 'sentences'>): DocumentRecord {
  return {
    title: '測試文件',
    sourceFormat: 'paste',
    detectedLayout: 'horizontal',
    category: 'prose',
    primaryLang: 'zh',
    lastSentenceIndex: 0,
    totalEstimatedSeconds: 10,
    aiCleaned: false,
    createdAt: '2026-12-29T00:00:00Z',
    updatedAt: '2026-12-29T00:00:00Z',
    ...partial,
  };
}

describe('ReaderPlayer（透過外部 adapter seam 測試）', () => {
  it('播放時快取命中 0 重複 TTS，並預載後方 prefetchCount 句', async () => {
    const h = createHarness({ settings: { prefetchCount: 2 } });
    const doc = makeDoc({
      id: 'd-1',
      blocks: [
        { id: 'b-1', order: 0, role: 'body', ruleRole: 'body', text: 'A。B。C。D。', skipped: false },
      ],
      sentences: [
        { id: 's-0', blockId: 'b-1', index: 0, text: '第一句。', lang: 'zh', role: 'body', isBlockEnd: false, estimatedSeconds: 1 },
        { id: 's-1', blockId: 'b-1', index: 1, text: '第二句。', lang: 'zh', role: 'body', isBlockEnd: false, estimatedSeconds: 1 },
        { id: 's-2', blockId: 'b-1', index: 2, text: '第三句。', lang: 'zh', role: 'body', isBlockEnd: false, estimatedSeconds: 1 },
        { id: 's-3', blockId: 'b-1', index: 3, text: '第四句。', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 1 },
      ],
    });

    h.player.setDocument(doc);
    await h.player.playFrom(0);
    await h.flush();

    expect(h.ttsCalls.map((c) => c.req.content)).toEqual(['第一句。', '第二句。', '第三句。']);
    expect(h.lastState().currentIndex).toBe(0);
    expect(h.lastState().status.kind).toBe('playing');

    // 重聽已快取的第 0 句 → TTS 呼叫次數不增加
    await h.player.playFrom(0);
    await h.flush();
    expect(h.ttsCalls.length).toBe(3);

    h.player.destroy();
  });

  it('快速跳句與切換文件會中止舊請求，並阻止過期回應覆蓋', async () => {
    const resolvers: Array<(res: TtsResponse) => void> = [];
    const h = createHarness({
      settings: { prefetchCount: 0 },
      synthesizeTts: async (_req, signal) =>
        new Promise<TtsResponse>((resolve, reject) => {
          signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError'))
          );
          resolvers.push(resolve);
        }),
    });

    const doc = makeDoc({
      id: 'd-abort',
      blocks: [{ id: 'b-1', order: 0, role: 'body', ruleRole: 'body', text: 'x', skipped: false }],
      sentences: [
        { id: 's-0', blockId: 'b-1', index: 0, text: '舊句。', lang: 'zh', role: 'body', isBlockEnd: false, estimatedSeconds: 1 },
        { id: 's-1', blockId: 'b-1', index: 1, text: '新句。', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 1 },
      ],
    });
    h.player.setDocument(doc);

    const p0 = h.player.playFrom(0);
    await h.flush();
    const p1 = h.player.playFrom(1);
    await h.flush();

    expect(h.ttsCalls[0].signal?.aborted).toBe(true);
    expect(h.ttsCalls[1].signal?.aborted).toBe(false);

    // 即使舊請求晚些 resolve 也不得蓋掉目前索引
    resolvers[1]({
      blob: new Blob(['new'], { type: 'audio/mpeg' }),
      mimeType: 'audio/mpeg',
      charsCharged: 3,
      tierRemaining: 99,
    });
    await p0;
    await p1;

    expect(h.lastState().currentIndex).toBe(1);
    expect(h.lastState().status.kind).toBe('playing');
    expect(h.lastState().status.kind).not.toBe('error');

    // 切換另一文件會撤銷 blob URL 並重設狀態
    h.player.setDocument(null);
    expect(h.revoked.length).toBeGreaterThan(0);
    expect(h.lastState().documentId).toBeNull();
    h.player.destroy();
  });

  it('inFlight 併發去重：預載相同 cache key 的相鄰句只發一次 TTS', async () => {
    const h = createHarness({
      settings: { prefetchCount: 2 },
      synthesizeTts: async (req) => {
        await new Promise((r) => setTimeout(r, 10));
        return {
          blob: new Blob([req.content], { type: 'audio/mpeg' }),
          mimeType: 'audio/mpeg',
          charsCharged: req.content.length,
          tierRemaining: 99,
        };
      },
    });

    const doc = makeDoc({
      id: 'd-dedup',
      blocks: [{ id: 'b-1', order: 0, role: 'body', ruleRole: 'body', text: 'x', skipped: false }],
      sentences: [
        { id: 's-0', blockId: 'b-1', index: 0, text: '開場白。', lang: 'zh', role: 'body', isBlockEnd: false, estimatedSeconds: 1 },
        { id: 's-1', blockId: 'b-1', index: 1, text: '重複句。', lang: 'zh', role: 'body', isBlockEnd: false, estimatedSeconds: 1 },
        { id: 's-2', blockId: 'b-1', index: 2, text: '重複句。', lang: 'zh', role: 'body', isBlockEnd: false, estimatedSeconds: 1 },
      ],
    });

    h.player.setDocument(doc);
    await h.player.playFrom(0);
    await new Promise((r) => setTimeout(r, 30));

    expect(h.ttsCalls.map((c) => c.req.content)).toEqual(['開場白。', '重複句。']);
    h.player.destroy();
  });

  it('多類別文件 skipBibleCitations：自動跳過 bible_outline 頁純出處句且不誤跳 prose 頁；切換設定中止預載', async () => {
    let prefetchSignal: AbortSignal | undefined;
    const h = createHarness({
      settings: { aiAssistEnabled: true, skipBibleCitations: true, prefetchCount: 1 },
      synthesizeTts: async (req, signal) => {
        if (req.content.includes('正文句')) {
          return {
            blob: new Blob([req.content], { type: 'audio/mpeg' }),
            mimeType: 'audio/mpeg',
            charsCharged: 3,
            tierRemaining: 99,
          };
        }
        prefetchSignal = signal;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError'))
          );
        });
      },
    });

    const doc = makeDoc({
      id: 'd-multi',
      category: 'prose',
      pageCategories: { 1: 'bible_outline', 2: 'prose' },
      blocks: [
        { id: 'b-1', order: 0, role: 'body', ruleRole: 'body', text: 'x', pageNumber: 1, skipped: false },
        { id: 'b-2', order: 1, role: 'body', ruleRole: 'body', text: 'y', pageNumber: 2, skipped: false },
      ],
      sentences: [
        // bible_outline 頁的純出處句應自動跳過
        { id: 's-0', blockId: 'b-1', index: 0, text: '（約六 57，林後一 9。）', lang: 'zh', role: 'body', isBlockEnd: false, estimatedSeconds: 1 },
        // prose 頁同樣字串不得被誤跳
        { id: 's-1', blockId: 'b-2', index: 1, text: '正文句。', lang: 'zh', role: 'body', isBlockEnd: false, estimatedSeconds: 1 },
        { id: 's-2', blockId: 'b-2', index: 2, text: '（約六 57。）', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 1 },
      ],
    });

    h.player.setDocument(doc);
    await h.player.playFrom(0);
    await h.flush();

    expect(h.lastState().currentIndex).toBe(1);
    expect(h.ttsCalls.map((c) => c.req.content)).toEqual(['正文句。', '（約六 57。）']);

    // 切換 readingOptions 會中止進行中的預載
    h.player.updateSettings({
      ...h.settings,
      readingOptions: { ...h.settings.readingOptions, 'bible.skipCitations': false },
    });
    expect(prefetchSignal?.aborted).toBe(true);
    h.player.destroy();
  });

  it('睡眠定時器：分鐘倒數到期自動暫停，chapter 模式在跨入下一標題區塊時停止', async () => {
    const h = createHarness({ settings: { prefetchCount: 0 } });
    const doc = makeDoc({
      id: 'd-sleep',
      blocks: [
        { id: 'b-1', order: 0, role: 'body', ruleRole: 'body', text: 'x', skipped: false },
        { id: 'b-2', order: 1, role: 'heading', ruleRole: 'heading', level: 2, ruleLevel: 2, text: 'y', skipped: false },
      ],
      sentences: [
        { id: 's-0', blockId: 'b-1', index: 0, text: '第一章正文。', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 1 },
        { id: 's-1', blockId: 'b-2', index: 1, text: '第二章標題', lang: 'zh', role: 'heading', level: 2, isBlockEnd: true, estimatedSeconds: 1 },
      ],
    });

    h.player.setDocument(doc);
    await h.player.playFrom(0);
    await h.flush();

    // 1. 分鐘倒數定時器
    h.player.setSleepTimer('15');
    expect(h.lastState().sleepRemainingSec).toBe(900);
    h.tickMs(900_000);
    expect(h.lastState().status.kind).not.toBe('playing');
    expect(h.lastState().sleepTimer).toBe('off');
    expect(h.lastState().sleepRemainingSec).toBeNull();

    // 2. 本章結束定時器
    await h.player.playFrom(0);
    await h.flush();
    h.player.setSleepTimer('chapter');
    h.audio.triggerEnded();
    await h.flush();

    expect(h.lastState().currentIndex).toBe(1);
    expect(h.lastState().status.kind).not.toBe('playing');
    expect(h.lastState().sleepTimer).toBe('off');
    h.player.destroy();
  });

  it('在 await TTS 前同步解鎖 <audio>，且靜音解鎖的 ended 事件不會誤跳下一句', async () => {
    let resolveTts!: (res: TtsResponse) => void;
    const h = createHarness({
      settings: { prefetchCount: 0 },
      synthesizeTts: async () =>
        new Promise<TtsResponse>((resolve) => {
          resolveTts = resolve;
        }),
    });
    const doc = makeDoc({
      id: 'd-unlock',
      blocks: [{ id: 'b-1', order: 0, role: 'body', ruleRole: 'body', text: 'x', skipped: false }],
      sentences: [
        { id: 's-0', blockId: 'b-1', index: 0, text: '第一句。', lang: 'zh', role: 'body', isBlockEnd: false, estimatedSeconds: 1 },
        { id: 's-1', blockId: 'b-1', index: 1, text: '第二句。', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 1 },
      ],
    });

    h.player.setDocument(doc);
    const p = h.player.playFrom(0);

    // 尚未 await TTS 回應前，已同步設定靜音 WAV 並呼叫 play()
    expect(h.audio.src.startsWith('data:audio/wav;base64,')).toBe(true);
    expect(h.audio.paused).toBe(false);

    // 解鎖期間觸發 ended 不可跳至第 1 句
    h.audio.triggerEnded();
    expect(h.lastState().currentIndex).toBe(0);

    await h.flush();
    // 真實音訊回來後順利切換並播放
    resolveTts({
      blob: new Blob(['ok'], { type: 'audio/mpeg' }),
      mimeType: 'audio/mpeg',
      charsCharged: 4,
      tierRemaining: 99,
    });
    await p;
    expect(h.audio.src.startsWith('blob:')).toBe(true);
    expect(h.lastState().currentIndex).toBe(0);
    expect(h.lastState().status.kind).toBe('playing');
    expect(h.lastState().status.kind).not.toBe('error');
    h.player.destroy();
  });

  it('NotAllowedError 時保留已載入 blob URL、顯示原始訊息，重按播放改為同步直播不重走 TTS／靜音解鎖', async () => {
    const h = createHarness({ settings: { prefetchCount: 0 } });
    const doc = makeDoc({
      id: 'd-not-allowed',
      blocks: [{ id: 'b-1', order: 0, role: 'body', ruleRole: 'body', text: 'x', skipped: false }],
      sentences: [
        { id: 's-0', blockId: 'b-1', index: 0, text: '測試句。', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 1 },
      ],
    });

    const playSrcs: string[] = [];
    const origPlay = h.audio.play.bind(h.audio);
    let rejectUnlock = true;
    let rejectBlobPlay = true;
    h.audio.play = async () => {
      playSrcs.push(h.audio.src);
      if (h.audio.src.startsWith('data:audio/wav') && rejectUnlock) {
        rejectUnlock = false;
        throw new DOMException('unlock blocked', 'NotAllowedError');
      }
      if (h.audio.src.startsWith('blob:') && rejectBlobPlay) {
        rejectBlobPlay = false;
        throw new DOMException('play() failed because user gesture expired', 'NotAllowedError');
      }
      return origPlay();
    };

    h.player.setDocument(doc);
    await h.player.playFrom(0);

    // 1. 保留 blob URL、不撤銷、錯誤訊息同時帶出真實 NotAllowedError 與 unlock 原因
    expect(h.audio.src.startsWith('blob:')).toBe(true);
    expect(h.revoked).toEqual([]);
    expect(h.lastState().status.kind).not.toBe('playing');
    expect(h.lastState().status).toMatchObject({ kind: 'error', message: expect.stringContaining('play() failed because user gesture expired') });
    expect(h.lastState().status).toMatchObject({ kind: 'error', message: expect.stringContaining('unlock: NotAllowedError: unlock blocked') });
    const firstBlobSrc = h.audio.src;

    // 2. 重按 play() 應直接在同一個 blob URL 上同步呼叫 audio.play()，不重新切回靜音 WAV 也不重抓 TTS
    const playPromise = h.player.play();
    expect(playSrcs[playSrcs.length - 1]).toBe(firstBlobSrc);
    await playPromise;

    expect(playSrcs.filter((s) => s.startsWith('data:audio/wav')).length).toBe(1);
    expect(h.ttsCalls.length).toBe(1);
    expect(h.lastState().status.kind).toBe('playing');
    expect(h.lastState().status.kind).not.toBe('error');
    h.player.destroy();
  });
});
