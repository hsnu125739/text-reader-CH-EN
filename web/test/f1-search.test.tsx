/**
 * F1 文件內搜尋驗證：搜尋引擎（中文子字串／英文大小寫不敏感／空白彈性／
 * 上限截斷／已跳過區塊／跨句命中／原文不改）、高亮衍生、locate 解析與
 * controller 實作（play=false 不播放）、播放器 positionAt（不打 TTS）、
 * ReaderView 搜尋 UI（開啟／輸入／結果清單／上一個下一個／高亮／Esc）。
 * AI/TTS/儲存全用 fake，不真打、不碰 IDB。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentRecord, TextBlock } from '@reader/shared';
import {
  deriveSearchHighlights,
  searchDocument,
  SEARCH_HIT_LIMIT,
} from '../src/app/document-search';
import { ReaderSessionController, type ReaderSessionPorts } from '../src/app/session';
import { ReaderView } from '../src/components/ReaderView';
import { ReaderPlayer, type PlayerFacade, type PlayerState } from '../src/core/player';
import type { PlayerAdapters, PlayerAudioElement } from '../src/core/player/synthesis';
import { DEFAULT_SETTINGS } from '../src/types/settings';
import type { AudioCacheEntry } from '../src/types/storage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function block(partial: Partial<TextBlock> & Pick<TextBlock, 'id' | 'text'>): TextBlock {
  return { order: 0, role: 'body', ruleRole: 'body', skipped: false, ...partial };
}

function makeDoc(overrides: Partial<DocumentRecord> = {}): DocumentRecord {
  return {
    id: 'doc-f1',
    title: '搜尋測試文件',
    sourceFormat: 'paste',
    detectedLayout: 'horizontal',
    category: 'prose',
    primaryLang: 'zh',
    blocks: [
      block({ id: 'b1', order: 0, role: 'heading', ruleRole: 'heading', level: 1, text: '第一章 恩典之路' }),
      block({ id: 'b2', order: 1, text: '恩典夠用。Hello World，這是恩典的見證。' }),
      block({ id: 'b3', order: 2, role: 'noise', ruleRole: 'noise', skipped: true, text: '頁碼恩典廣告' }),
      block({ id: 'b4', order: 3, text: '結尾再提恩典。hello again。' }),
    ],
    sentences: [
      { id: 's1', blockId: 'b1', index: 0, text: '第一章 恩典之路', lang: 'zh', role: 'heading', level: 1, isBlockEnd: true, estimatedSeconds: 2 },
      { id: 's2', blockId: 'b2', index: 1, text: '恩典夠用。', lang: 'zh', role: 'body', isBlockEnd: false, estimatedSeconds: 2 },
      { id: 's3', blockId: 'b2', index: 2, text: 'Hello World，這是恩典的見證。', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 3 },
      { id: 's4', blockId: 'b4', index: 3, text: '結尾再提恩典。', lang: 'zh', role: 'body', isBlockEnd: false, estimatedSeconds: 2 },
      { id: 's5', blockId: 'b4', index: 4, text: 'hello again。', lang: 'en', role: 'body', isBlockEnd: true, estimatedSeconds: 2 },
    ],
    lastSentenceIndex: 0,
    totalEstimatedSeconds: 11,
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
    ...overrides,
  } as DocumentRecord;
}

describe('F1 搜尋引擎（app/document-search）', () => {
  it('中文子字串：跨區塊命中含已跳過區塊，映射句子正確', () => {
    const doc = makeDoc();
    const result = searchDocument(doc, '恩典');
    expect(result.hits).toHaveLength(5);
    expect(result.truncated).toBe(false);
    // b1 標題句、b2 兩句、b3 已跳過（落其後第一句 s4=3）、b4 第一句
    expect(result.hits.map((h) => h.sentenceIndex)).toEqual([0, 1, 2, 3, 3]);
    expect(result.hits.map((h) => h.blockId)).toEqual(['b1', 'b2', 'b2', 'b3', 'b4']);
    for (const hit of result.hits) {
      const text = doc.blocks[hit.blockIndex].text;
      expect(text.slice(hit.start, hit.end)).toBe('恩典');
      expect(hit.preview.match).toBe('恩典');
    }
  });

  it('英文大小寫不敏感＋查詢空白彈性匹配原文換行', () => {
    const doc = makeDoc({
      blocks: [block({ id: 'b1', text: 'Hello\n  World and HELLO world' })],
      sentences: [
        { id: 's1', blockId: 'b1', index: 0, text: 'Hello\n  World and HELLO world', lang: 'en', role: 'body', isBlockEnd: true, estimatedSeconds: 2 },
      ],
    });
    const result = searchDocument(doc, 'hello world');
    expect(result.hits).toHaveLength(2);
    expect(doc.blocks[0].text.slice(result.hits[0].start, result.hits[0].end)).toBe('Hello\n  World');
    expect(searchDocument(makeDoc(), 'HELLO').hits).toHaveLength(2);
  });

  it('空查詢與無命中回空；regex 特殊字元跳脫不誤匹配', () => {
    const doc = makeDoc();
    expect(searchDocument(doc, '   ').hits).toEqual([]);
    expect(searchDocument(doc, '不存在的詞').hits).toEqual([]);
    const dotDoc = makeDoc({
      blocks: [block({ id: 'b1', text: 'a.b axb a.b' })],
      sentences: [],
    });
    expect(searchDocument(dotDoc, 'a.b').hits).toHaveLength(2);
    expect(searchDocument(dotDoc, 'a.b').hits[0].sentenceIndex).toBeNull();
  });

  it('命中達上限停掃並回報 truncated（大文件效能護欄）', () => {
    const doc = makeDoc({
      blocks: [block({ id: 'b1', text: '的'.repeat(SEARCH_HIT_LIMIT + 100) })],
      sentences: [],
    });
    const result = searchDocument(doc, '的');
    expect(result.hits).toHaveLength(SEARCH_HIT_LIMIT);
    expect(result.truncated).toBe(true);
    const limited = searchDocument(makeDoc(), '恩典', { limit: 2 });
    expect(limited.hits).toHaveLength(2);
    expect(limited.truncated).toBe(true);
  });

  it('預覽上下文截斷標記；搜尋不改動文件原文', () => {
    const doc = makeDoc({
      blocks: [block({ id: 'b1', text: `${'前'.repeat(40)}目標${'後'.repeat(40)}` })],
      sentences: [],
    });
    const before = JSON.stringify(doc);
    const [hit] = searchDocument(doc, '目標').hits;
    expect(hit.preview.truncatedBefore).toBe(true);
    expect(hit.preview.truncatedAfter).toBe(true);
    expect(hit.preview.before).toHaveLength(28);
    expect(JSON.stringify(doc)).toBe(before);
  });

  it('高亮衍生：句內偏移、active 標記、區塊偏移（-1）並存', () => {
    const doc = makeDoc();
    const { hits } = searchDocument(doc, '恩典');
    const highlights = deriveSearchHighlights(doc, hits, 1);
    // 第 2 筆命中在 s2「恩典夠用。」句首
    expect(highlights.get('b2')?.get(1)).toEqual([{ start: 0, end: 2, active: true }]);
    // 已跳過區塊 b3 只有區塊偏移片段
    expect(highlights.get('b3')?.get(-1)).toEqual([{ start: 2, end: 4, active: false }]);
    expect(highlights.get('b3')?.size).toBe(1);
  });

  it('跨句命中：高亮在兩句各夾限片段，跳轉落命中起始句', () => {
    const doc = makeDoc({
      blocks: [block({ id: 'b1', text: '恩典夠用。恩典常存。' })],
      sentences: [
        { id: 's1', blockId: 'b1', index: 0, text: '恩典夠用。', lang: 'zh', role: 'body', isBlockEnd: false, estimatedSeconds: 2 },
        { id: 's2', blockId: 'b1', index: 1, text: '恩典常存。', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 2 },
      ],
    });
    const { hits } = searchDocument(doc, '用。恩');
    expect(hits).toHaveLength(1);
    expect(hits[0].sentenceIndex).toBe(0);
    const highlights = deriveSearchHighlights(doc, hits, 0);
    expect(highlights.get('b1')?.get(0)).toEqual([{ start: 3, end: 5, active: true }]);
    expect(highlights.get('b1')?.get(1)).toEqual([{ start: 0, end: 1, active: true }]);
  });
});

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

describe('F1 locate 實作（session controller implements SessionLocatePort）', () => {
  it('sentence 目標夾限、play=false 只定位不播放', async () => {
    const ports = makePorts();
    const controller = new ReaderSessionController(ports as unknown as ReaderSessionPorts);
    await controller.commitDocument(makeDoc(), { forceActivate: true });
    const result = await controller.locate({ kind: 'sentence', sentenceIndex: 99 });
    expect(result).toEqual({ sentenceIndex: 4, blockId: 'b4' });
    expect(ports.positionSentence).toHaveBeenCalledWith(4);
    expect(ports.playSentence).not.toHaveBeenCalled();
  });

  it('block 目標：有句區塊落第一句、無句區塊落其後第一句、未知區塊回 null', async () => {
    const ports = makePorts();
    const controller = new ReaderSessionController(ports as unknown as ReaderSessionPorts);
    await controller.commitDocument(makeDoc(), { forceActivate: true });
    expect(await controller.locate({ kind: 'block', blockId: 'b2' })).toEqual({
      sentenceIndex: 1,
      blockId: 'b2',
    });
    expect(await controller.locate({ kind: 'block', blockId: 'b3' })).toEqual({
      sentenceIndex: 3,
      blockId: 'b3',
    });
    expect(await controller.locate({ kind: 'block', blockId: 'nope' })).toBeNull();
    expect(ports.positionSentence).toHaveBeenCalledTimes(2);
  });

  it('anchor 目標經語意錨點 resolve；play=true 定位播放', async () => {
    const ports = makePorts();
    const controller = new ReaderSessionController(ports as unknown as ReaderSessionPorts);
    const doc = makeDoc();
    await controller.commitDocument(doc, { forceActivate: true });
    const { deriveProgressAnchor } = await import('../src/domain/progress-anchor');
    const anchor = deriveProgressAnchor(doc, 2)!;
    const result = await controller.intents.locate({ kind: 'anchor', anchor }, { play: true });
    expect(result).toEqual({ sentenceIndex: 2, blockId: 'b2' });
    expect(ports.playSentence).toHaveBeenCalledWith(2);
    expect(ports.positionSentence).not.toHaveBeenCalled();
  });

  it('無目前文件回 null 不動作', async () => {
    const ports = makePorts();
    const controller = new ReaderSessionController(ports as unknown as ReaderSessionPorts);
    expect(await controller.locate({ kind: 'sentence', sentenceIndex: 0 })).toBeNull();
    expect(ports.positionSentence).not.toHaveBeenCalled();
    expect(ports.playSentence).not.toHaveBeenCalled();
  });
});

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

describe('F1 播放器 positionAt（只定位不播放）', () => {
  it('定位不觸發 TTS、狀態 paused、進度落盤；同句定位等同暫停', async () => {
    const audio = new FakeAudio();
    const cache = new Map<string, AudioCacheEntry>();
    const ttsContents: string[] = [];
    const progress: Array<[string, number]> = [];
    let urlSeq = 0;
    const adapters: PlayerAdapters = {
      synthesizeFn: async (req) => {
        ttsContents.push(req.content);
        return {
          blob: new Blob([req.content]),
          mimeType: 'audio/mpeg',
          charsCharged: req.content.length,
          tierRemaining: 10_000,
        };
      },
      cacheStore: {
        get: async (key) => cache.get(key),
        has: async (key) => cache.has(key),
        put: async (entry) => {
        cache.set(entry.key, entry);
        },
      },
      createAudio: () => audio,
      createObjectURL: () => `blob:f1-${++urlSeq}`,
      revokeObjectURL: () => {},
      hashKey: async (input) => `k:${input}`,
      now: () => 1_000_000,
      setInterval: () => 1,
      clearInterval: () => {},
      mediaSession: null,
    };
    const player: PlayerFacade = new ReaderPlayer(
      { ...DEFAULT_SETTINGS, ssmlEnabled: false, prefetchCount: 0 },
      null,
      (docId, index) => progress.push([docId, index]),
      undefined,
      adapters,
    );
    player.setDocument(makeDoc());
    player.positionAt(3);
    expect(player.getState()).toMatchObject({ currentIndex: 3, status: { kind: 'paused' } });
    expect(ttsContents).toEqual([]);
    expect(progress).toEqual([['doc-f1', 3]]);

    await player.seek(3);
    expect(player.getState().status.kind).toBe('playing');
    const ttsAfterSeek = ttsContents.length;
    player.positionAt(3);
    expect(player.getState()).toMatchObject({ currentIndex: 3, status: { kind: 'paused' } });
    expect(ttsContents).toHaveLength(ttsAfterSeek);
    player.destroy();
  });
});

// --- ReaderView UI ---

const pausedPlayer: PlayerState = {
  documentId: 'doc-f1',
  currentIndex: 0,
  status: { kind: 'paused' },
  playbackRate: 1,
  sleepTimer: 'off',
  sleepRemainingSec: null,
};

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

let roots: Root[] = [];
let containers: HTMLDivElement[] = [];

afterEach(() => {
  for (const root of roots) act(() => root.unmount());
  for (const c of containers) c.remove();
  roots = [];
  containers = [];
  vi.useRealTimers();
});

function renderReader() {
  const doc = makeDoc();
  const ports = makePorts();
  const settings = { ...DEFAULT_SETTINGS, aiAssistEnabled: false };
  ports.getSettings = vi.fn(() => settings);
  const controller = new ReaderSessionController(ports as unknown as ReaderSessionPorts);
  void controller.commitDocument(doc, { forceActivate: true });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  containers.push(container);
  act(() => {
    root.render(
      <ReaderView
        session={{ ...controller.getState(), doc: controller.getState().doc! }}
        playerState={pausedPlayer}
        settings={settings}
        userLexicon={[]}
        quota={null}
        intents={controller.intents}
      />,
    );
  });
  return { container, ports, controller };
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value',
  )?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('F1 ReaderView 搜尋 UI', () => {
  it('開啟面板、輸入關鍵字、結果清單與原文高亮、點選跳轉只定位', () => {
    vi.useFakeTimers();
    const { container, ports } = renderReader();
    const searchBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="文件內搜尋"]',
    )!;
    act(() => searchBtn.click());
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="搜尋關鍵字"]',
    )!;
    expect(input).not.toBeNull();
    setInputValue(input, '恩典');
    act(() => {
      vi.advanceTimersByTime(250);
    });
    const hits = container.querySelectorAll('.search-panel-hit');
    expect(hits).toHaveLength(5);
    expect(container.querySelector('.search-panel-count')?.textContent).toContain('共 5 處');
    // 原文高亮：閱讀區 mark 內容逐字為關鍵字（已跳過區塊未展開不計）
    const marks = [...container.querySelectorAll('.reader-article .search-mark')];
    expect(marks.length).toBeGreaterThanOrEqual(4);
    expect(marks.every((m) => m.textContent === '恩典')).toBe(true);

    act(() => (hits[2] as HTMLButtonElement).click());
    expect(ports.positionSentence).toHaveBeenCalledWith(2);
    expect(ports.playSentence).not.toHaveBeenCalled();
    expect(container.querySelector('.search-panel-count')?.textContent).toContain('第 3 / 5 處');
    expect(container.querySelector('.reader-article .search-mark--active')).not.toBeNull();
  });

  it('Enter 下一個／Shift+Enter 上一個循環、Esc 關閉', () => {
    vi.useFakeTimers();
    const { container, ports } = renderReader();
    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="文件內搜尋"]')!
        .click(),
    );
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="搜尋關鍵字"]',
    )!;
    setInputValue(input, 'hello');
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(container.querySelectorAll('.search-panel-hit')).toHaveLength(2);
    const pressEnter = (shiftKey = false) =>
      act(() => {
        input.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', shiftKey, bubbles: true }),
        );
      });
    pressEnter();
    expect(ports.positionSentence).toHaveBeenLastCalledWith(2);
    pressEnter();
    expect(ports.positionSentence).toHaveBeenLastCalledWith(4);
    pressEnter(); // 循環回第一處
    expect(ports.positionSentence).toHaveBeenLastCalledWith(2);
    pressEnter(true); // 上一個循環至最後一處
    expect(ports.positionSentence).toHaveBeenLastCalledWith(4);
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(container.querySelector('.search-panel')).toBeNull();
  });
});
