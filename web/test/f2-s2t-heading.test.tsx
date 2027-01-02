/**
 * F2 簡轉繁＋標題／書名／首屏驗證：
 * - 簡體偵測（繁體零誤判、簡體命中、繁體引用少量簡體不誤判、短綱目命中）
 * - 轉換層（s2tw 不轉台灣用詞、sourceText 原文保留、已轉不重轉、force 續載、同步未載入降級）
 * - 管線（貼上／txt／docx 簡體樣式名／PDF 首頁書名＋章標題，搜尋繁體命中）
 * - 標題（章節編號升 heading、bible_outline 不升、零 heading 間距小標）
 * - 首屏（firstReadableBlockIndex＋ReaderView 開啟捲到第一個未跳過區塊）
 * - 保全（匯出匯入 sourceText／旗標、split 清除、AI 合併重建原文）
 * 字典為本機 opencc-js 查表，不真打 AI/TTS、不碰 IDB。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentRecord, TextBlock } from '@reader/shared';
import { searchDocument } from '../src/app/document-search';
import { splitBlock } from '../src/app/edit-document';
import { buildLibraryExport, parseLibraryExport } from '../src/app/library-transfer';
import { parseLocalFile, parsePastedTextAsync } from '../src/app/orchestrator';
import { ReaderSessionController, type ReaderSessionPorts } from '../src/app/session';
import { ReaderView } from '../src/components/ReaderView';
import { firstReadableBlockIndex } from '../src/components/reader/visible-anchor';
import { applyAiMergeDecisions } from '../src/core/ai-decisions';
import type { PlayerState } from '../src/core/player';
import {
  convertBlocksIfSimplified,
  convertBlocksIfSimplifiedSync,
  detectSimplifiedChinese,
  SIMPLIFIED_ONLY_CHARS,
  TRADITIONAL_ONLY_CHARS,
} from '../src/core/script-convert';
import { analyzeDocumentStructure } from '../src/core/structure/hierarchy';
import { DEFAULT_SETTINGS } from '../src/types/settings';
import { buildPdfBytes } from './pdf-builder';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SIMPLIFIED_TEXT =
  '这本书讲述了学习中文的方法与乐趣，读者可以从目录开始阅读每个章节的内容。';
const TRADITIONAL_TEXT =
  '這本書講述了學習中文的方法與樂趣，讀者可以從目錄開始閱讀每個章節的內容。';

describe('F2 簡體偵測', () => {
  it('同步入口字典未載入時降級保留簡體並回報（須在 async 載入前執行）', () => {
    const result = convertBlocksIfSimplifiedSync([{ text: SIMPLIFIED_TEXT }]);
    expect(result.converted).toBe(false);
    expect(result.blocks[0].text).toBe(SIMPLIFIED_TEXT);
    expect(result.degradations[0]?.code).toBe('S2T_CONVERSION_UNAVAILABLE');
  });

  it('繁體不判簡體、簡體判簡體、英文不判', () => {
    expect(detectSimplifiedChinese([TRADITIONAL_TEXT]).isSimplified).toBe(false);
    expect(detectSimplifiedChinese([SIMPLIFIED_TEXT]).isSimplified).toBe(true);
    expect(detectSimplifiedChinese(['Hello world, this is English.']).isSimplified).toBe(false);
    expect(detectSimplifiedChinese([]).isSimplified).toBe(false);
  });

  it('繁體文件引用少量簡體不誤判；短簡體綱目可命中', () => {
    const quoted = `${TRADITIONAL_TEXT.repeat(3)}原文引述「这本书」三字。`;
    expect(detectSimplifiedChinese([quoted]).isSimplified).toBe(false);
    const outline = ['读经：创世记', '贰、进入真理', '这本书的目录与标题'];
    expect(detectSimplifiedChinese(outline).isSimplified).toBe(true);
  });

  it('偵測字集簡繁不交疊', () => {
    for (const ch of SIMPLIFIED_ONLY_CHARS) {
      expect(TRADITIONAL_ONLY_CHARS.includes(ch)).toBe(false);
    }
    expect(SIMPLIFIED_ONLY_CHARS.length).toBeGreaterThan(500);
  });
});

describe('F2 轉換層', () => {
  it('s2tw 轉換、sourceText 保留簡體、未變區塊不帶原文', async () => {
    const result = await convertBlocksIfSimplified<{ text: string; sourceText?: string }>([
      { text: SIMPLIFIED_TEXT },
      { text: 'Hello 123' },
    ]);
    expect(result.converted).toBe(true);
    expect(result.blocks[0].text).toBe(TRADITIONAL_TEXT);
    expect(result.blocks[0].sourceText).toBe(SIMPLIFIED_TEXT);
    expect(result.blocks[1].text).toBe('Hello 123');
    expect(result.blocks[1].sourceText).toBeUndefined();
    expect(result.convertText?.('目录与标题')).toBe('目錄與標題');
    // 使用者裁決不轉台灣用詞（s2tw 非 s2twp）：信息／軟件／網絡／視頻保持原詞
    expect(result.convertText?.('信息软件网络视频')).toBe('信息軟件網絡視頻');
  });

  it('繁體文件不轉換（區塊原樣）；已轉換區塊不重轉不覆寫原文', async () => {
    const trad = [{ text: TRADITIONAL_TEXT }];
    const untouched = await convertBlocksIfSimplified(trad);
    expect(untouched.converted).toBe(false);
    expect(untouched.blocks[0]).toBe(trad[0]);

    const once = await convertBlocksIfSimplified<{ text: string; sourceText?: string }>([
      { text: SIMPLIFIED_TEXT },
    ]);
    const twice = await convertBlocksIfSimplified(once.blocks, { force: true });
    expect(twice.blocks[0].text).toBe(TRADITIONAL_TEXT);
    expect(twice.blocks[0].sourceText).toBe(SIMPLIFIED_TEXT);
  });

  it('force 強制轉換（分段續載：短段落不足偵測門檻仍轉）', async () => {
    const short = [{ text: '这本书' }];
    expect((await convertBlocksIfSimplified(short)).converted).toBe(false);
    const forced = await convertBlocksIfSimplified<{ text: string; sourceText?: string }>(
      short,
      { force: true },
    );
    expect(forced.converted).toBe(true);
    expect(forced.blocks[0].text).toBe('這本書');
    expect(forced.blocks[0].sourceText).toBe('这本书');
  });
});

describe('F2 管線整合', () => {
  it('簡體貼上：呈現／朗讀／搜尋繁體，原文保留，書名轉繁', async () => {
    const doc = await parsePastedTextAsync(
      `第一章 导论\n\n${SIMPLIFIED_TEXT}\n\n图一 显示了结构关系。`,
      '学习中文的书',
    );
    expect(doc.convertedFromSimplified).toBe(true);
    expect(doc.title).toBe('學習中文的書');
    const texts = doc.blocks.map((b) => b.text);
    expect(texts).toContain('第一章 導論');
    expect(texts).toContain(TRADITIONAL_TEXT);
    const body = doc.blocks.find((b) => b.text === TRADITIONAL_TEXT)!;
    expect(body.sourceText).toBe(SIMPLIFIED_TEXT);
    expect(doc.blocks.find((b) => b.text === '第一章 導論')?.role).toBe('heading');
    expect(doc.blocks.find((b) => b.text.startsWith('圖一'))?.role).toBe('caption');
    // 朗讀句繁體；搜尋繁體命中、簡體查詢不命中（互通另案）
    expect(doc.sentences.every((s) => !s.text.includes('这本书'))).toBe(true);
    expect(searchDocument(doc, '這本書').hits.length).toBeGreaterThan(0);
    expect(searchDocument(doc, '这本书').hits).toHaveLength(0);
  });

  it('繁體貼上零轉換：無旗標、無 sourceText', async () => {
    const doc = await parsePastedTextAsync(`第一章 導論\n\n${TRADITIONAL_TEXT}`);
    expect(doc.convertedFromSimplified).toBeUndefined();
    expect(doc.blocks.every((b) => b.sourceText === undefined)).toBe(true);
  });

  it('簡體 txt 檔名書名轉繁；docx 簡體樣式名「标题 1」判 heading', async () => {
    const txt = await parseLocalFile(
      new File([SIMPLIFIED_TEXT], '学习笔记.txt', { type: 'text/plain' }),
    );
    expect(txt.convertedFromSimplified).toBe(true);
    expect(txt.title).toBe('學習筆記');

    const zip = new JSZip();
    zip.file(
      '[Content_Types].xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Default Extension="xml" ContentType="application/xml"/>
        <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
        <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
      </Types>`,
    );
    zip.file(
      '_rels/.rels',
      `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
      </Relationships>`,
    );
    zip.file(
      'word/styles.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:style w:type="paragraph" w:styleId="Title1"><w:name w:val="标题 1"/></w:style>
      </w:styles>`,
    );
    zip.file(
      'word/document.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:pPr><w:pStyle w:val="Title1"/></w:pPr><w:r><w:t>学习的方法</w:t></w:r></w:p>
          <w:p><w:r><w:t>${SIMPLIFIED_TEXT}</w:t></w:r></w:p>
        </w:body>
      </w:document>`,
    );
    const docx = await parseLocalFile(
      new File([await zip.generateAsync({ type: 'arraybuffer' })], 'notes.docx'),
    );
    expect(docx.convertedFromSimplified).toBe(true);
    const heading = docx.blocks.find((b) => b.text === '學習的方法');
    expect(heading?.role).toBe('heading');
    expect(heading?.sourceText).toBe('学习的方法');
  });

  it('簡體 PDF：首頁最大字體行作書名、章名升 heading、目錄跳過、原文保留', async () => {
    const bodyLine = '这本书讲述了学习中文的方法与乐趣，读者应当认真阅读。';
    const bytes = buildPdfBytes([
      {
        ops: [
          { text: '目录', x: 72, y: 720, fontSize: 18, font: 'cjk-bold' },
          { text: '学习中文的方法与乐趣', x: 72, y: 680, fontSize: 20, font: 'cjk-bold' },
          { text: '第一章 导论', x: 72, y: 640, fontSize: 14, font: 'cjk-bold' },
          { text: '第二章 进阶', x: 72, y: 610, fontSize: 14, font: 'cjk-bold' },
        ],
      },
      {
        ops: [
          { text: '第一章 导论', x: 72, y: 720, fontSize: 14, font: 'cjk-bold' },
          { text: bodyLine, x: 72, y: 680, fontSize: 14, font: 'cjk-bold' },
          { text: bodyLine, x: 72, y: 640, fontSize: 14, font: 'cjk-bold' },
          { text: '第二章 进阶', x: 72, y: 580, fontSize: 14, font: 'cjk-bold' },
          { text: bodyLine, x: 72, y: 540, fontSize: 14, font: 'cjk-bold' },
        ],
      },
    ]);
    const doc = await parseLocalFile(new File([bytes], 'book.pdf'));
    expect(doc.convertedFromSimplified).toBe(true);
    expect(doc.title).toBe('學習中文的方法與樂趣');
    const chapters = doc.blocks.filter((b) => /^第[一二]章/.test(b.text));
    // 目錄區章名跳過；正文區章名升 heading
    expect(chapters.some((b) => b.skipped)).toBe(true);
    expect(chapters.filter((b) => !b.skipped).every((b) => b.role === 'heading')).toBe(true);
    const body = doc.blocks.find((b) => b.text.includes('這本書'));
    expect(body?.sourceText).toContain('这本书');
  });
});

describe('F2 標題修法', () => {
  const raw = (id: string, text: string, extra: object = {}) => ({
    id,
    order: 0,
    role: 'body' as const,
    ruleRole: 'body' as const,
    text,
    skipped: false,
    ...extra,
  });

  it('章節編號 prose 升 heading 保留 numbering；bible_outline 不升', () => {
    const prose = analyzeDocumentStructure(
      [raw('a', '第一章 導論'), raw('b', '這是正文內容，繼續說明。'), raw('c', '第二節 方法')],
      undefined,
      'prose',
    );
    expect(prose[0].role).toBe('heading');
    expect(prose[0].numbering?.value).toBe(1);
    expect(prose[2].role).toBe('heading');

    const outline = analyzeDocumentStructure(
      [raw('a', '第一章 導論'), raw('b', '壹、綱目要點')],
      undefined,
      'bible_outline',
    );
    expect(outline[0].role).toBe('numbered');
  });

  it('零 heading prose：大間距短行升小標；已有 heading 時不啟用', () => {
    const body = (id: string) =>
      raw(id, '這是一段夠長的正文內容，用來說明主題並提供足夠的上下文資訊，讀者可以繼續往下閱讀。', {
        style: { gapBeforeRatio: 2.0 },
      });
    const blocks = [
      raw('c1', '第一章 導論'),
      ...Array.from({ length: 6 }, (_, i) => body(`b${i}`)),
      raw('sub', '方法的原則', { style: { gapBeforeRatio: 4.41 } }),
      ...Array.from({ length: 6 }, (_, i) => body(`d${i}`)),
    ];
    const result = analyzeDocumentStructure(blocks, undefined, 'prose');
    expect(result.find((b) => b.id === 'sub')?.role).toBe('heading');
    expect(result.find((b) => b.id === 'sub')?.level).toBe(2);

    const withHeading = [
      raw('h', '既有標題', { role: 'heading', ruleRole: 'heading', level: 1 }),
      ...blocks.slice(1),
    ];
    const gated = analyzeDocumentStructure(withHeading, undefined, 'prose');
    expect(gated.find((b) => b.id === 'sub')?.role).toBe('body');
  });
});

describe('F2 首屏', () => {
  it('firstReadableBlockIndex 跳過開頭已跳過區塊', () => {
    const blocks = [{ skipped: true }, { skipped: true }, { skipped: false }];
    expect(firstReadableBlockIndex(blocks, (b) => b.skipped)).toBe(2);
    expect(firstReadableBlockIndex([{ skipped: false }], (b) => b.skipped)).toBe(0);
    expect(firstReadableBlockIndex([{ skipped: true }], (b) => b.skipped)).toBe(-1);
    expect(firstReadableBlockIndex([], () => false)).toBe(-1);
  });
});

// --- ReaderView 開啟捲動 ---

function makeDoc(blocks: TextBlock[]): DocumentRecord {
  return {
    id: 'doc-f2',
    title: '首屏測試',
    sourceFormat: 'paste',
    detectedLayout: 'horizontal',
    category: 'prose',
    primaryLang: 'zh',
    blocks,
    sentences: blocks
      .filter((b) => !b.skipped)
      .map((b, i) => ({
        id: `s${i}`,
        blockId: b.id,
        index: i,
        text: b.text,
        lang: 'zh' as const,
        role: b.role,
        isBlockEnd: true,
        estimatedSeconds: 2,
      })),
    lastSentenceIndex: 0,
    totalEstimatedSeconds: 10,
    createdAt: '2027-01-02T00:00:00.000Z',
    updatedAt: '2027-01-02T00:00:00.000Z',
  } as DocumentRecord;
}

function block(partial: Partial<TextBlock> & Pick<TextBlock, 'id' | 'text'>): TextBlock {
  return { order: 0, role: 'body', ruleRole: 'body', skipped: false, ...partial };
}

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
    seekRelative: vi.fn(),
    updateDocument: vi.fn(async () => ({ status: 'ok' as const })),
    deleteDocument: vi.fn(async () => {}),
    saveBookmark: vi.fn(async () => {}),
    removeBookmark: vi.fn(async () => {}),
    getBookmarks: vi.fn(() => []),
    exportLibrary: vi.fn(async () => {}),
    importLibrary: vi.fn(async () => {}),
    reanalyzeDocument: vi.fn(async () => {}),
    restoreSnapshot: vi.fn(async () => {}),
    openDocument: vi.fn(async () => {}),
    closeDocument: vi.fn(),
    setCategory: vi.fn(),
    setReadingOption: vi.fn(),
    applyTemplate: vi.fn(),
    saveTemplate: vi.fn(),
    deleteTemplate: vi.fn(),
    addLexicon: vi.fn(),
    removeLexicon: vi.fn(),
    clearAudioCache: vi.fn(async () => {}),
    getCacheStats: vi.fn(async () => null),
  };
}

const pausedPlayer: PlayerState = {
  documentId: 'doc-f2',
  currentIndex: 0,
  status: { kind: 'paused' },
  playbackRate: 1,
  sleepTimer: 'off',
  sleepRemainingSec: null,
};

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

function renderReader(doc: DocumentRecord, playerState: PlayerState = pausedPlayer) {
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
        playerState={playerState}
        settings={settings}
        userLexicon={[]}
        quota={null}
        intents={controller.intents}
      />,
    );
  });
  return container;
}

describe('F2 ReaderView 首屏捲動', () => {
  it('開頭全是已跳過目錄：開啟 instant 捲到第一個未跳過區塊', () => {
    const doc = makeDoc([
      block({ id: 't1', order: 0, role: 'toc', ruleRole: 'toc', skipped: true, text: '目錄' }),
      block({ id: 't2', order: 1, role: 'toc', ruleRole: 'toc', skipped: true, text: '第一章 導論' }),
      block({ id: 'h1', order: 2, role: 'heading', ruleRole: 'heading', level: 1, text: '第一章 導論' }),
      block({ id: 'b1', order: 3, text: '正文內容。' }),
    ]);
    renderReader(doc);
    const calls = (window.scrollTo as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.some(([arg]) => arg?.behavior === 'instant')).toBe(true);
  });

  it('開頭即未跳過：不做 instant 捲動', () => {
    const doc = makeDoc([
      block({ id: 'h1', order: 0, role: 'heading', ruleRole: 'heading', level: 1, text: '第一章 導論' }),
      block({ id: 'b1', order: 1, text: '正文內容。' }),
    ]);
    renderReader(doc);
    const calls = (window.scrollTo as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.some(([arg]) => arg?.behavior === 'instant')).toBe(false);
  });
});

describe('F2 原文保全', () => {
  it('匯出匯入保留 sourceText 與 convertedFromSimplified；壞型別拒絕', () => {
    const doc = makeDoc([
      block({ id: 'b1', text: TRADITIONAL_TEXT, sourceText: SIMPLIFIED_TEXT }),
    ]);
    doc.convertedFromSimplified = true;
    (doc as { aiCleaned?: boolean }).aiCleaned = false;
    const exported = buildLibraryExport(
      {
        documents: [doc],
        settings: DEFAULT_SETTINGS,
        lexicon: [],
        templates: [],
        bookmarks: [],
      } as Parameters<typeof buildLibraryExport>[0],
      new Date(),
    );
    const parsed = parseLibraryExport(JSON.stringify(exported));
    expect(parsed.documents[0].convertedFromSimplified).toBe(true);
    expect(parsed.documents[0].blocks[0].sourceText).toBe(SIMPLIFIED_TEXT);

    const bad = JSON.parse(JSON.stringify(exported)) as typeof exported;
    (bad.documents[0].blocks[0] as { sourceText?: unknown }).sourceText = 42;
    expect(() => parseLibraryExport(JSON.stringify(bad))).toThrow();
  });

  it('split 兩半清除 sourceText；AI 合併以相同 join 重建原文', () => {
    const doc = makeDoc([
      block({ id: 'b1', order: 0, text: '這本書講述了學習', sourceText: '这本书讲述了学习' }),
      block({ id: 'b2', order: 1, text: '中文的方法。', sourceText: '中文的方法。' }),
    ]);
    const split = splitBlock(doc, 'b1', 4, doc.blocks[0].text, {
      mixedLangMode: 'auto_per_sentence',
      readingOptions: {},
    })!;
    expect(split.blocks[0].sourceText).toBeUndefined();
    expect(split.blocks[1].sourceText).toBeUndefined();
    // 未拆的 b2 原文保留
    expect(split.blocks[2].sourceText).toBe('中文的方法。');

    const merged = applyAiMergeDecisions(
      doc,
      [{ id: 'b1|b2', merge: true, confidence: 0.95 }],
      'auto_per_sentence',
    );
    expect(merged.mergedCount).toBe(1);
    const mergedBlock = merged.doc.blocks.find((b) => b.id === 'b1')!;
    expect(mergedBlock.text).toContain('這本書');
    expect(mergedBlock.sourceText).toContain('这本书');
  });
});
