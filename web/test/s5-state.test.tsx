/**
 * S5 狀態紀律測試：useAsyncTask 防重入/取消、prepareSentenceSpeech memo、
 * slider debounce、LibraryView 匯入意圖轉發（防重入/取消/tabs 鍵盤）、
 * ScriptView 渲染視窗。fake ports，不真打 AI/TTS、不用通行碼。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentRecord, TextBlock } from '@reader/shared';
import { LibraryView } from '../src/components/LibraryView';
import { ReaderView } from '../src/components/ReaderView';
import { ReaderSessionController } from '../src/app/session';
import { SettingsDrawer } from '../src/components/SettingsDrawer';
import { prepareSentenceSpeech } from '../src/core/speech/prepare';
import { useAsyncTask, type AsyncTask } from '../src/hooks/useAsyncTask';
import { DEFAULT_SETTINGS } from '../src/types/settings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mount(node: React.ReactNode): { container: HTMLDivElement; root: Root } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  return { container, root };
}

function click(el: HTMLElement) {
  act(() => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const btn = Array.from(container.querySelectorAll('button')).find((b) =>
    b.textContent?.includes(text),
  );
  if (!btn) throw new Error(`button not found: ${text}`);
  return btn;
}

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
  // jsdom 未實作 <dialog> showModal/close
  HTMLDialogElement.prototype.showModal =
    HTMLDialogElement.prototype.showModal ??
    function (this: HTMLDialogElement) {
      this.open = true;
    };
  HTMLDialogElement.prototype.close =
    HTMLDialogElement.prototype.close ??
    function (this: HTMLDialogElement) {
      this.open = false;
    };
});

afterEach(() => {
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('S5 useAsyncTask', () => {
  it('同步防重入：執行中第二次 run 回傳 false 且不執行', async () => {
    let task: AsyncTask | null = null;
    function Probe() {
      task = useAsyncTask();
      return null;
    }
    const { root } = mount(<Probe />);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fn = vi.fn(async () => gate);
    let first!: Promise<boolean>;
    act(() => {
      first = task!.run(fn);
    });
    expect(task!.busy).toBe(true);
    const second = await task!.run(fn);
    expect(second).toBe(false);
    expect(fn).toHaveBeenCalledTimes(1);
    await act(async () => {
      release();
      await first;
    });
    expect(task!.busy).toBe(false);
    act(() => root.unmount());
  });

  it('cancel 中止 signal 並立即解除 busy，舊任務完成不覆寫', async () => {
    let task: AsyncTask | null = null;
    function Probe() {
      task = useAsyncTask();
      return null;
    }
    const { root } = mount(<Probe />);
    let seenSignal: AbortSignal | null = null;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let runPromise!: Promise<boolean>;
    act(() => {
      runPromise = task!.run(async (signal) => {
        seenSignal = signal;
        await gate;
      });
    });
    act(() => task!.cancel());
    expect(seenSignal!.aborted).toBe(true);
    expect(task!.busy).toBe(false);
    await act(async () => {
      release();
      await runPromise;
    });
    expect(task!.busy).toBe(false);
    act(() => root.unmount());
  });
});

describe('S5 prepareSentenceSpeech memo', () => {
  const doc = {
    category: 'prose',
    blocks: [
      { id: 'b1', order: 0, role: 'body', ruleRole: 'body', text: '第一句。', skipped: false },
    ] as TextBlock[],
    sentences: [
      { id: 's1', blockId: 'b1', index: 0, text: '第一句。', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 2 },
    ],
  } as unknown as DocumentRecord;
  const settings = { ...DEFAULT_SETTINGS };

  it('同 doc＋settings＋lexicon 回傳同一物件（memo 命中），新 settings 重算但內容相同', () => {
    const a = prepareSentenceSpeech(doc, doc.sentences[0], settings, []);
    const lexicon: never[] = [];
    const b = prepareSentenceSpeech(doc, doc.sentences[0], settings, lexicon);
    const c = prepareSentenceSpeech(doc, doc.sentences[0], settings, lexicon);
    expect(a).not.toBeNull();
    expect(c).toBe(b);
    const d = prepareSentenceSpeech(doc, doc.sentences[0], { ...settings }, lexicon);
    expect(d).not.toBe(b);
    expect(d?.content).toBe(b?.content);
    expect(d?.cacheKeyInput).toBe(b?.cacheKeyInput);
  });
});

describe('S5 slider debounce', () => {
  it('拖曳字體大小不逐 tick patch，靜止後一次 patch', () => {
    vi.useFakeTimers();
    const onPatch = vi.fn();
    const { container, root } = mount(
      <SettingsDrawer
        open
        onClose={vi.fn()}
        settings={DEFAULT_SETTINGS}
        onPatch={onPatch}
        voices={[]}
        quota={{ status: null, error: null, onRefresh: vi.fn() }}
        storage={{
          cacheUsage: { bytes: 0, count: 0 },
          onClearCache: vi.fn(),
          sourcesUsage: { bytes: 0, count: 0 },
          onClearSources: vi.fn(),
        }}
        templates={{ items: [], onDelete: vi.fn(), onClear: vi.fn() }}
        lexicon={{ items: [], onSave: vi.fn(), onDelete: vi.fn(), onClear: vi.fn() }}
        onLock={vi.fn()}
      />,
    );
    const slider = container.querySelector('#font-size-slider') as HTMLInputElement;
    expect(slider).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    for (const v of ['20', '22', '24']) {
      act(() => {
        setter.call(slider, v);
        slider.dispatchEvent(new Event('input', { bubbles: true }));
        slider.dispatchEvent(new Event('change', { bubbles: true }));
      });
    }
    expect(onPatch).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(350));
    expect(onPatch).toHaveBeenCalledTimes(1);
    expect(onPatch).toHaveBeenCalledWith({ fontSizePx: 24 });
    act(() => root.unmount());
  });
});

describe('S5 LibraryView 匯入意圖轉發', () => {
  const librarySettings = {
    theme: 'paper' as const,
    aiAssistEnabled: false,
    perPageClassify: false,
    saveSourceLocally: true,
    templateFingerprintEnabled: true,
    mixedLangMode: 'auto_per_sentence' as const,
  };

  it('busy 時拖放第二次匯入被擋（同步防重入），取消後可再匯入', async () => {
    let release!: (doc: DocumentRecord) => void;
    const onImport = vi.fn(
      (_intent: unknown, _onProgress: unknown, _signal: AbortSignal) =>
        new Promise<DocumentRecord>((r) => (release = r)),
    );
    const onOpenDoc = vi.fn();
    const { container, root } = mount(
      <LibraryView
        docs={[]}
        cachedDocIds={new Set()}
        settings={librarySettings}
        actions={{
          onToggleTheme: vi.fn(),
          onOpenSettings: vi.fn(),
          onOpenDoc,
          onImport,
          onReanalyzeDoc: vi.fn(async () => undefined),
          onDeleteDoc: vi.fn(async () => undefined),
          transfer: { onExportLibrary: vi.fn(), onInspectLibraryImport: vi.fn(), onImportLibrary: vi.fn() },
        }}
      />,
    );
    click(buttonByText(container, '匯入第一篇文章'));
    click(buttonByText(container, '檔案匯入'));
    const dropzone = container.querySelector('.dropzone') as HTMLElement;
    const file = new File(['hello'], 'a.txt', { type: 'text/plain' });
    const drop = () => {
      const e = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
      Object.defineProperty(e, 'dataTransfer', { value: { files: [file] } });
      act(() => dropzone.dispatchEvent(e));
    };
    drop();
    expect(onImport).toHaveBeenCalledTimes(1);
    expect(onImport.mock.calls[0][0]).toMatchObject({ kind: 'file' });
    drop();
    expect(onImport).toHaveBeenCalledTimes(1);

    // 取消：busy 解除，之後完成舊任務不開書
    click(buttonByText(container, '取消匯入'));
    await act(async () => {
      release({ id: 'd1' } as DocumentRecord);
      await Promise.resolve();
    });
    expect(onOpenDoc).not.toHaveBeenCalled();
    drop();
    expect(onImport).toHaveBeenCalledTimes(2);
    act(() => root.unmount());
  });

  it('匯入 tabs 方向鍵切換並有 tabpanel 關聯', () => {
    const { container, root } = mount(
      <LibraryView
        docs={[]}
        cachedDocIds={new Set()}
        settings={librarySettings}
        actions={{
          onToggleTheme: vi.fn(),
          onOpenSettings: vi.fn(),
          onOpenDoc: vi.fn(),
          onImport: vi.fn(async () => ({}) as DocumentRecord),
          onReanalyzeDoc: vi.fn(async () => undefined),
          onDeleteDoc: vi.fn(async () => undefined),
          transfer: { onExportLibrary: vi.fn(), onInspectLibraryImport: vi.fn(), onImportLibrary: vi.fn() },
        }}
      />,
    );
    click(buttonByText(container, '匯入第一篇文章'));
    const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
    expect(tabs.length).toBe(3);
    expect(container.querySelector('[role="tabpanel"]')).not.toBeNull();
    act(() => {
      tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(container.querySelector('.dropzone')).not.toBeNull();
    act(() => root.unmount());
  });
});

describe('S5 ScriptView 渲染視窗', () => {
  it('長文件朗讀稿只渲染視窗內句數，可展開後段', () => {
    const blocks: TextBlock[] = [];
    const sentences: DocumentRecord['sentences'] = [];
    for (let i = 0; i < 200; i++) {
      blocks.push({
        id: `b${i}`, order: i, role: 'body', ruleRole: 'body',
        text: `第 ${i} 句文字。`, skipped: false,
      });
      sentences.push({
        id: `s${i}`, blockId: `b${i}`, index: i, text: `第 ${i} 句文字。`,
        lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 2,
      });
    }
    const doc = {
      id: 'doc-long', title: '長文件', sourceFormat: 'paste', detectedLayout: 'horizontal',
      category: 'prose', primaryLang: 'zh', blocks, sentences,
      lastSentenceIndex: 0, totalEstimatedSeconds: 400,
      createdAt: '2027-01-01T00:00:00.000Z', updatedAt: '2027-01-01T00:00:00.000Z',
    } as DocumentRecord;
    const settings = { ...DEFAULT_SETTINGS, aiAssistEnabled: false };
    const controller = new ReaderSessionController({
      getSettings: () => settings,
      getTemplates: () => [],
      getLexicon: () => [],
      upsertSummary: vi.fn(),
      removeSummary: vi.fn(),
      applyProgressToSummary: vi.fn(),
      upsertTemplate: vi.fn(),
      upsertLexiconEntry: vi.fn(),
      onAppNotice: vi.fn(),
      patchSettings: vi.fn(),
      openSettings: vi.fn(),
      refreshCacheStats: vi.fn(),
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
        range: { fromIndex: 0, toIndex: -1 },
        total: 0, skipped: 0, cached: 0, inFlight: 0,
        pending: 0, pendingChars: 0, pendingCharsByTier: {},
      })),
      preload: vi.fn(() => ({
        done: Promise.resolve({
          total: 0, completed: 0, cached: 0, synthesized: 0,
          synthesizedChars: 0, failed: 0, cancelled: false, fatalError: null,
        }),
        cancel: vi.fn(),
      })),
      stores: {
        document: {
          get: vi.fn(async () => doc),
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
    });
    void controller.commitDocument(doc, { forceActivate: true });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = () => {
      const state = controller.getState();
      root.render(
        <ReaderView
          session={{ ...state, doc: state.doc! }}
          playerState={{
            documentId: doc.id, currentIndex: 0, status: { kind: 'paused' },
            playbackRate: 1, sleepTimer: 'off', sleepRemainingSec: null,
          }}
          settings={settings}
          userLexicon={[]}
          quota={null}
          intents={controller.intents}
        />,
      );
    };
    const unsubscribe = controller.subscribe(render);
    act(() => render());
    click(buttonByText(container, '朗讀稿'));
    const items = container.querySelectorAll('.script-item');
    expect(items.length).toBeLessThan(200);
    expect(items.length).toBeGreaterThan(0);
    const before = items.length;
    click(buttonByText(container, '顯示後段'));
    expect(container.querySelectorAll('.script-item').length).toBeGreaterThan(before);
    unsubscribe();
    act(() => root.unmount());
  });
});
