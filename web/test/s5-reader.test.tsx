/**
 * S5 Reader/UI 拆分 characterization 測試（拆分前先補，拆分後斷言不變）：
 * 模式切換、待確認佇列、PUA banner、句子點擊、渲染隔離量測、編輯 debounce、
 * a11y 鍵盤流程。fake props，不真打 AI/TTS、不用通行碼。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentRecord, TextBlock } from '@reader/shared';
import { ReaderView } from '../src/components/ReaderView';
import { groupReadItems } from '../src/components/reader/ReaderBlock';
import { ReaderSessionController } from '../src/app/session';
import { readerRenderStats } from '../src/components/reader/render-stats';
import type { PlayerState } from '../src/core/player';
import { DEFAULT_SETTINGS } from '../src/types/settings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PUA = '\uE000';

function block(partial: Partial<TextBlock> & Pick<TextBlock, 'id' | 'text'>): TextBlock {
  return {
    order: 0,
    role: 'body',
    ruleRole: 'body',
    skipped: false,
    ...partial,
  };
}

function makeDoc(overrides: Partial<DocumentRecord> = {}): DocumentRecord {
  const blocks: TextBlock[] = [
    block({ id: 'b1', order: 0, role: 'heading', ruleRole: 'heading', level: 1, text: '第一章 導論' }),
    block({ id: 'b2', order: 1, text: '這是正文第一句。這是第二句。' }),
    block({
      id: 'b3',
      order: 2,
      text: 'AI 不確定的區塊文字。',
      flags: ['ai_rule_disagree'],
    }),
    block({
      id: 'b4',
      order: 3,
      role: 'heading',
      ruleRole: 'heading',
      level: 2,
      text: '這是一個非常長的標題文字用來觸發結構異常旗標的檢查流程說明文字內容補充到超過五十個字元的長度限制範圍之內',
      flags: ['heading_too_long'],
    }),
  ];
  return {
    id: 'doc-1',
    title: '測試文件',
    sourceFormat: 'paste',
    detectedLayout: 'horizontal',
    category: 'prose',
    primaryLang: 'zh',
    blocks,
    sentences: [
      { id: 's1', blockId: 'b1', index: 0, text: '第一章 導論', lang: 'zh', role: 'heading', level: 1, isBlockEnd: true, estimatedSeconds: 2 },
      { id: 's2', blockId: 'b2', index: 1, text: '這是正文第一句。', lang: 'zh', role: 'body', isBlockEnd: false, estimatedSeconds: 3 },
      { id: 's3', blockId: 'b2', index: 2, text: '這是第二句。', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 2 },
      { id: 's4', blockId: 'b3', index: 3, text: 'AI 不確定的區塊文字。', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 3 },
    ],
    lastSentenceIndex: 0,
    totalEstimatedSeconds: 10,
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
    ...overrides,
  } as DocumentRecord;
}

const idlePlayer: PlayerState = {
  documentId: 'doc-1',
  currentIndex: 1,
  status: { kind: 'paused' },
  playbackRate: 1,
  sleepTimer: 'off',
  sleepRemainingSec: null,
};

interface Harness {
  container: HTMLDivElement;
  root: Root;
  callbacks: Record<string, ReturnType<typeof vi.fn>>;
  rerender: (patch?: Partial<Parameters<typeof ReaderView>[0]>) => void;
}

/**
 * A3：ReaderView 吃 session snapshot＋intents，harness 以真 controller
 * ＋fake ports 驅動（模式切換／編輯 commit 走 controller，斷言落盤文件）。
 */
function renderReader(
  doc: DocumentRecord = makeDoc(),
  extra: Partial<Parameters<typeof ReaderView>[0]> = {},
): Harness {
  const callbacks: Record<string, ReturnType<typeof vi.fn>> = {
    onPlaySentence: vi.fn(),
    onSaveDocument: vi.fn(async () => true),
    onAiClean: vi.fn(() => false),
    onLoadNextChunk: vi.fn(() => false),
  };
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
    triggerAi: callbacks.onAiClean as () => boolean,
    triggerPua: vi.fn(),
    loadNextSegment: callbacks.onLoadNextChunk as () => boolean,
    reuploadSource: vi.fn(async () => {}),
    pausePlayback: vi.fn(),
    playSentence: callbacks.onPlaySentence as (index: number) => void,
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
        save: callbacks.onSaveDocument as (d: DocumentRecord) => Promise<boolean>,
        update: (async (d: DocumentRecord) => {
          await callbacks.onSaveDocument(d);
          return { status: 'saved', doc: d, rev: (d.rev ?? 0) + 1, merged: false };
        }) as never,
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
  let patch: Partial<Parameters<typeof ReaderView>[0]> = { ...extra };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = () => {
    const state = controller.getState();
    root.render(
      <ReaderView
        session={{ ...state, doc: state.doc! }}
        playerState={idlePlayer}
        settings={settings}
        userLexicon={[]}
        quota={null}
        intents={controller.intents}
        {...patch}
      />,
    );
  };
  const unsubscribe = controller.subscribe(render);
  act(() => {
    render();
  });
  const originalUnmount = root.unmount.bind(root);
  root.unmount = () => {
    unsubscribe();
    originalUnmount();
  };
  return {
    container,
    root,
    callbacks,
    rerender: (nextPatch = {}) => {
      patch = { ...patch, ...nextPatch };
      act(() => {
        render();
      });
    },
  };
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const btn = Array.from(container.querySelectorAll('button')).find((b) =>
    b.textContent?.includes(text),
  );
  if (!btn) throw new Error(`button not found: ${text}`);
  return btn;
}

function click(el: HTMLElement) {
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

beforeEach(() => {
  window.matchMedia =
    window.matchMedia ??
    ((query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }) as unknown as MediaQueryList);
  window.scrollTo = vi.fn() as typeof window.scrollTo;
});

afterEach(() => {
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('S5 characterization：模式切換', () => {
  it('read → edit → read → script → read 行為不變', () => {
    const { container, root } = renderReader();
    // read：句子可見、無編輯 textarea
    expect(container.textContent).toContain('這是正文第一句。');
    expect(container.querySelector('textarea')).toBeNull();

    click(buttonByText(container, '編輯／跳過'));
    expect(container.querySelectorAll('textarea').length).toBeGreaterThan(0);
    expect(buttonByText(container, '完成編輯')).toBeTruthy();

    click(buttonByText(container, '完成編輯'));
    expect(container.querySelector('textarea')).toBeNull();

    click(buttonByText(container, '朗讀稿'));
    expect(container.textContent).toContain('本篇預估消耗');
    expect(container.querySelector('.script-list')).not.toBeNull();

    click(buttonByText(container, '朗讀稿'));
    expect(container.querySelector('.script-list')).toBeNull();
    expect(container.textContent).toContain('這是正文第一句。');
    act(() => root.unmount());
  });

  it('句子點擊從該句朗讀（a11y：句子為 button 可鍵盤操作）', () => {
    const { container, root, callbacks } = renderReader();
    const sentence = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === '這是第二句。',
    );
    expect(sentence).toBeTruthy();
    click(sentence!);
    expect(callbacks.onPlaySentence).toHaveBeenCalledWith(2);
    act(() => root.unmount());
  });
});

describe('S5 characterization：待確認佇列', () => {
  it('開啟佇列、下一項、分類 tab、確認沒問題', () => {
    const { container, root, callbacks } = renderReader();
    click(buttonByText(container, '編輯／跳過'));
    click(buttonByText(container, '待確認 2 處'));
    expect(container.textContent).toContain('待確認 1 / 2');
    expect(container.textContent).toContain('AI 與規則不一致');

    click(buttonByText(container, '下一項'));
    expect(container.textContent).toContain('待確認 2 / 2');
    expect(container.textContent).toContain('標題文字過長');

    // 分類 tab：結構異常只有 1 項（限定 review-bar 範圍，避免目錄標題同字）
    const reviewBar = container.querySelector('.review-bar') as HTMLElement;
    click(buttonByText(reviewBar, '結構異常'));
    expect(container.textContent).toContain('待確認 1 / 1');

    click(buttonByText(reviewBar, '全部'));
    expect(container.textContent).toContain('待確認 1 / 2');

    const confirmButtons = Array.from(container.querySelectorAll('button')).filter(
      (b) => b.textContent?.trim() === '確認沒問題',
    );
    click(confirmButtons[0]);
    expect(callbacks.onSaveDocument).toHaveBeenCalledTimes(1);
    const [savedDoc] = callbacks.onSaveDocument.mock.calls[0] as [DocumentRecord];
    const nextBlocks = savedDoc.blocks;
    const confirmed = nextBlocks.find((b) => b.id === 'b3');
    expect(confirmed?.roleSource).toBe('user');
    expect(confirmed?.flags).toBeUndefined();
    act(() => root.unmount());
  });

  it('review tab 方向鍵切換（a11y tablist 鍵盤流程）', () => {
    const { container, root } = renderReader();
    click(buttonByText(container, '編輯／跳過'));
    click(buttonByText(container, '待確認 2 處'));
    const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
    expect(tabs.length).toBe(3);
    act(() => {
      tabs[0].dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      );
    });
    expect(container.textContent).toContain('待確認 1 / 1');
    act(() => root.unmount());
  });
});

describe('S5 characterization：PUA banner', () => {
  const puaDoc = (overrides: Partial<DocumentRecord> = {}) =>
    makeDoc({
      blocks: [
        block({ id: 'b1', order: 0, text: `含有造字${PUA}的段落。` }),
      ],
      sentences: [
        { id: 's1', blockId: 'b1', index: 0, text: `含有造字${PUA}的段落。`, lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 3 },
      ],
      ...overrides,
    });

  it('AI 關閉＋未對映：強提醒 banner', () => {
    const { container, root } = renderReader(puaDoc());
    expect(container.textContent).toContain('尚未填入');
    expect(buttonByText(container, '查看並替換')).toBeTruthy();
    act(() => root.unmount());
  });

  it('AI 已預填建議：顯示預填 banner，忽略以未對映簽章回呼', () => {
    const doc = puaDoc({
      glyphSuggestions: { [PUA]: { best: '字', alts: [] } } as DocumentRecord['glyphSuggestions'],
    });
    const { container, root, callbacks } = renderReader(doc, {
      settings: { ...DEFAULT_SETTINGS, aiAssistEnabled: true },
    });
    expect(container.textContent).toContain('AI 已在背景預填');
    click(buttonByText(container, '忽略'));
    expect(callbacks.onSaveDocument).toHaveBeenCalledTimes(1);
    expect(
      (callbacks.onSaveDocument.mock.calls[0][0] as DocumentRecord).puaBannerDismissedKey,
    ).toBe('U+E000');
    act(() => root.unmount());
  });

  it('已忽略簽章相同時 banner 不顯示', () => {
    const { container, root } = renderReader(
      puaDoc({ puaBannerDismissedKey: 'U+E000' }),
    );
    expect(container.textContent).not.toContain('尚未填入');
    act(() => root.unmount());
  });
});

describe('S5 渲染隔離量測', () => {
  it('播放換句只重渲染受影響區塊，不隨文件長度線性放大', () => {
    const blocks: TextBlock[] = [];
    const sentences: DocumentRecord['sentences'] = [];
    for (let i = 0; i < 60; i++) {
      blocks.push(block({ id: `b${i}`, order: i, text: `第 ${i} 段文字內容。` }));
      sentences.push({
        id: `s${i}`, blockId: `b${i}`, index: i, text: `第 ${i} 段文字內容。`,
        lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 2,
      });
    }
    const doc = makeDoc({ blocks, sentences });
    const { root, rerender } = renderReader(doc);
    readerRenderStats.blockRenders = 0;
    rerender({ playerState: { ...idlePlayer, currentIndex: 2 } });
    // 換句僅舊句與新句所在區塊重渲染（60 區塊中 ≤ 4，含可能的父層連帶）
    expect(readerRenderStats.blockRenders).toBeLessThanOrEqual(4);
    expect(readerRenderStats.blockRenders).toBeGreaterThan(0);
    act(() => root.unmount());
  });
});

describe('S5 編輯 debounce＋本地草稿', () => {
  it('打字不立即 commit，debounce 後一次 commit；離開編輯模式 flush', () => {
    vi.useFakeTimers();
    const { container, root, callbacks } = renderReader();
    click(buttonByText(container, '編輯／跳過'));
    const textarea = container.querySelectorAll('textarea')[1] as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype, 'value',
    )!.set!;
    act(() => {
      setter.call(textarea, '修改後的正文。');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(textarea.value).toBe('修改後的正文。');
    expect(callbacks.onSaveDocument).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(callbacks.onSaveDocument).toHaveBeenCalledTimes(1);
    const [savedDoc] = callbacks.onSaveDocument.mock.calls[0] as [DocumentRecord];
    const nextBlocks = savedDoc.blocks;
    expect(savedDoc.id).toBe('doc-1');
    expect(nextBlocks.find((b) => b.id === 'b2')?.text).toBe('修改後的正文。');
    act(() => root.unmount());
  });

  it('debounce 未到期切換模式：卸載 flush 不遺失草稿', () => {
    vi.useFakeTimers();
    const { container, root, callbacks } = renderReader();
    click(buttonByText(container, '編輯／跳過'));
    const textarea = container.querySelectorAll('textarea')[1] as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype, 'value',
    )!.set!;
    act(() => {
      setter.call(textarea, '切換模式前的草稿。');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    click(buttonByText(container, '完成編輯'));
    expect(callbacks.onSaveDocument).toHaveBeenCalledTimes(1);
    const [savedDoc] = callbacks.onSaveDocument.mock.calls[0] as [DocumentRecord];
    const nextBlocks = savedDoc.blocks;
    expect(nextBlocks.find((b) => b.id === 'b2')?.text).toBe('切換模式前的草稿。');
    act(() => root.unmount());
  });
});

describe('已跳過區塊摺疊（純呈現層）', () => {
  it('groupReadItems：連續 ≥2 段已跳過摺疊為群組、單段維持單一區塊、空標題不拆群組亦不計數', () => {
    const blocks: TextBlock[] = [
      block({ id: 's1', order: 0, role: 'toc', ruleRole: 'toc', skipped: true, text: '目錄' }),
      block({ id: 'empty-h', order: 1, role: 'heading', ruleRole: 'heading', level: 2, text: '   ' }),
      block({ id: 's2', order: 2, role: 'toc', ruleRole: 'toc', skipped: true, text: '第一章' }),
      block({ id: 'b1', order: 3, text: '正文段落。' }),
      block({ id: 's3', order: 4, role: 'noise', ruleRole: 'noise', skipped: true, text: '頁碼 1' }),
      block({ id: 'b2', order: 5, text: '第二段正文。' }),
      block({ id: 's4', order: 6, role: 'footnote', ruleRole: 'footnote', skipped: true, text: '註一' }),
      block({ id: 's5', order: 7, role: 'footnote', ruleRole: 'footnote', skipped: true, text: '註二' }),
    ];
    const items = groupReadItems(blocks, (b) => b.skipped || b.role === 'noise');
    expect(items.map((i) => (i.kind === 'skipped-group' ? `group:${i.blocks.length}` : `${i.skipped ? 'skip' : 'body'}:${i.block.id}`))).toEqual([
      'group:2',
      'body:b1',
      'skip:s3',
      'body:b2',
      'group:2',
    ]);
  });

  it('閱讀模式連續已跳過區塊預設摺疊為摘要，可點擊展開／收合並維持 aria-expanded 與 aria-controls', () => {
    const doc = makeDoc({
      blocks: [
        block({ id: 't1', order: 0, role: 'toc', ruleRole: 'toc', skipped: true, text: '目錄' }),
        block({ id: 't2', order: 1, role: 'toc', ruleRole: 'toc', skipped: true, text: '第一章 導論' }),
        block({ id: 't3', order: 2, role: 'toc', ruleRole: 'toc', skipped: true, text: '第二章 實作' }),
        block({ id: 'b1', order: 3, text: '正文第一句。' }),
      ],
      sentences: [
        { id: 's1', blockId: 'b1', index: 0, text: '正文第一句。', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 2 },
      ],
    });
    const { container, root, callbacks } = renderReader(doc, {
      playerState: { ...idlePlayer, currentIndex: 0 },
    });

    const toggle = container.querySelector<HTMLButtonElement>('.skipped-group-toggle');
    expect(toggle).not.toBeNull();
    expect(toggle!.tagName).toBe('BUTTON');
    expect(toggle!.getAttribute('aria-expanded')).toBe('false');
    expect(toggle!.getAttribute('aria-controls')).toBeNull();
    expect(toggle!.textContent).toContain('已跳過 3 段');
    expect(toggle!.textContent).toContain('展開');
    expect(container.querySelector('.skipped-group-list')).toBeNull();
    expect(container.textContent).not.toContain('第二章 實作');
    expect(container.textContent).toContain('正文第一句。');

    // 點擊展開：顯示各段原文並綁定 aria-controls
    click(toggle!);
    expect(toggle!.getAttribute('aria-expanded')).toBe('true');
    const panelId = toggle!.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();
    const panel = document.getElementById(panelId!);
    expect(panel).not.toBeNull();
    const items = [...container.querySelectorAll('.skipped-group-item')];
    expect(items.map((el) => el.textContent)).toEqual(['目錄', '第一章 導論', '第二章 實作']);
    expect(toggle!.textContent).toContain('收合');

    // 再點收合
    click(toggle!);
    expect(toggle!.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('.skipped-group-list')).toBeNull();

    // 純呈現層：未觸發文件落盤，且正文句子點擊仍對應原本句索引 0
    expect(callbacks.onSaveDocument).not.toHaveBeenCalled();
    click(buttonByText(container, '正文第一句。'));
    expect(callbacks.onPlaySentence).toHaveBeenCalledWith(0);
    act(() => root.unmount());
  });

  it('單一已跳過區塊維持原單行 chip，多組連續區段獨立展開／收合，編輯模式不受影響', () => {
    const doc = makeDoc({
      blocks: [
        block({ id: 't1', order: 0, role: 'toc', ruleRole: 'toc', skipped: true, text: '目錄甲' }),
        block({ id: 't2', order: 1, role: 'toc', ruleRole: 'toc', skipped: true, text: '目錄乙' }),
        block({ id: 'b1', order: 2, text: '第一段正文。' }),
        block({ id: 'n1', order: 3, role: 'noise', ruleRole: 'noise', skipped: true, text: '單獨頁碼 12' }),
        block({ id: 'b2', order: 4, text: '第二段正文。' }),
        block({ id: 'f1', order: 5, role: 'footnote', ruleRole: 'footnote', skipped: true, text: '註解一' }),
        block({ id: 'f2', order: 6, role: 'footnote', ruleRole: 'footnote', skipped: true, text: '註解二' }),
        block({ id: 'f3', order: 7, role: 'footnote', ruleRole: 'footnote', skipped: true, text: '註解三' }),
      ],
      sentences: [
        { id: 's1', blockId: 'b1', index: 0, text: '第一段正文。', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 2 },
        { id: 's2', blockId: 'b2', index: 1, text: '第二段正文。', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 2 },
      ],
    });
    const { container, root } = renderReader(doc, {
      playerState: { ...idlePlayer, currentIndex: 0 },
    });

    const groupToggles = [...container.querySelectorAll<HTMLButtonElement>('.skipped-group-toggle')];
    expect(groupToggles).toHaveLength(2);
    expect(groupToggles[0].textContent).toContain('已跳過 2 段');
    expect(groupToggles[1].textContent).toContain('已跳過 3 段');
    // 單一已跳過區塊維持 .skipped-chip（檢視按鈕）
    expect(container.querySelector('.skipped-preview')?.textContent).toContain('單獨頁碼 12');

    // 展開第一組不影響第二組
    click(groupToggles[0]);
    expect(groupToggles[0].getAttribute('aria-expanded')).toBe('true');
    expect(groupToggles[1].getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelectorAll('.skipped-group-item')).toHaveLength(2);

    // 切換編輯模式：全部 8 個區塊各自呈現 textarea，不摺疊
    click(buttonByText(container, '編輯／跳過'));
    expect(container.querySelectorAll('textarea')).toHaveLength(8);
    expect(container.querySelector('.skipped-group')).toBeNull();
    act(() => root.unmount());
  });

  it('搜尋命中摺疊群組內的已跳過區塊時自動展開群組並高亮關鍵字', () => {
    vi.useFakeTimers();
    const doc = makeDoc({
      blocks: [
        block({ id: 't1', order: 0, role: 'toc', ruleRole: 'toc', skipped: true, text: '目錄' }),
        block({ id: 't2', order: 1, role: 'toc', ruleRole: 'toc', skipped: true, text: '附錄 專屬關鍵詞' }),
        block({ id: 'b1', order: 2, text: '正文內容。' }),
      ],
      sentences: [
        { id: 's1', blockId: 'b1', index: 0, text: '正文內容。', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 2 },
      ],
    });
    const { container, root } = renderReader(doc, {
      playerState: { ...idlePlayer, currentIndex: 0 },
    });

    const toggle = container.querySelector<HTMLButtonElement>('.skipped-group-toggle')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    click(container.querySelector<HTMLButtonElement>('button[aria-label="文件內搜尋"]')!);
    const input = container.querySelector<HTMLInputElement>('input[aria-label="搜尋關鍵字"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, '專屬關鍵詞');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(250);
    });

    const hit = container.querySelector<HTMLButtonElement>('.search-panel-hit');
    expect(hit).not.toBeNull();
    click(hit!);

    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const activeMark = container.querySelector('.skipped-group-item .search-mark--active');
    expect(activeMark?.textContent).toBe('專屬關鍵詞');
    act(() => root.unmount());
  });
});
