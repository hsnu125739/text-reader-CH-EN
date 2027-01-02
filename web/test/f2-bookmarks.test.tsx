/**
 * F2 文件內書籤驗證：語意錨點建立／去重／排序與重新分析後還原、
 * IDB v1→v2 增量 upgrade（既有書架保留）、bookmarks store CRUD＋
 * 刪除級聯／tombstone、匯出/匯入隨書覆蓋與舊備份相容、
 * ReaderView 書籤 UI（新增／清單／跳轉只定位／刪除／Esc）。
 * AI/TTS 全用 fake，不真打；IDB 用 fake-indexeddb。
 */
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { openDB } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentRecord, TextBlock } from '@reader/shared';
import {
  createBookmark,
  findBookmarkAtAnchor,
  sortBookmarksForDisplay,
  type BookmarkRecord,
} from '../src/app/bookmarks';
import {
  buildLibraryExport,
  buildLibraryImportPreview,
  parseLibraryExport,
  prepareLibraryImport,
} from '../src/app/library-transfer';
import { ReaderSessionController, type ReaderSessionPorts } from '../src/app/session';
import {
  bookmarkStore,
  documentStore,
  libraryStore,
  DB_NAME,
} from '../src/adapters/db';
import { ReaderView } from '../src/components/ReaderView';
import type { PlayerState } from '../src/core/player';
import { DEFAULT_SETTINGS } from '../src/types/settings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function block(partial: Partial<TextBlock> & Pick<TextBlock, 'id' | 'text'>): TextBlock {
  return { order: 0, role: 'body', ruleRole: 'body', skipped: false, ...partial };
}

let seq = 0;
function makeDoc(overrides: Partial<DocumentRecord> = {}): DocumentRecord {
  seq += 1;
  return {
    id: `doc-f2-${seq}`,
    title: '書籤測試文件',
    sourceFormat: 'paste',
    detectedLayout: 'horizontal',
    category: 'prose',
    primaryLang: 'zh',
    blocks: [
      block({ id: 'b1', order: 0, role: 'heading', ruleRole: 'heading', level: 1, text: '第一章', anchor: 'a-b1' }),
      block({ id: 'b2', order: 1, text: '恩典夠用。這是第二句。', anchor: 'a-b2' }),
      block({ id: 'b3', order: 2, text: '結尾一句。', anchor: 'a-b3' }),
    ],
    sentences: [
      { id: 's1', blockId: 'b1', index: 0, text: '第一章', lang: 'zh', role: 'heading', level: 1, isBlockEnd: true, estimatedSeconds: 2 },
      { id: 's2', blockId: 'b2', index: 1, text: '恩典夠用。', lang: 'zh', role: 'body', isBlockEnd: false, estimatedSeconds: 2 },
      { id: 's3', blockId: 'b2', index: 2, text: '這是第二句。', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 2 },
      { id: 's4', blockId: 'b3', index: 3, text: '結尾一句。', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 2 },
    ],
    lastSentenceIndex: 0,
    totalEstimatedSeconds: 8,
    aiCleaned: false,
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
    ...overrides,
  } as DocumentRecord;
}

function bookmarkAt(doc: DocumentRecord, sentenceIndex: number, id: string): BookmarkRecord {
  const record = createBookmark(doc, sentenceIndex, {
    id,
    createdAt: '2027-01-02T00:00:00.000Z',
  });
  if (!record) throw new Error('bookmark expected');
  return record;
}

// 必須最先執行：先以 v1 形狀建 DB，repository 首次開啟觸發 v2 upgrade
describe('F2 IDB schema v1→v2 增量 upgrade', () => {
  it('只增 bookmarks store，既有書架資料原地保留', async () => {
    const legacy = await openDB(DB_NAME, 1, {
      upgrade(db) {
        db.createObjectStore('summaries', { keyPath: 'id' });
        db.createObjectStore('documents', { keyPath: 'id' });
        const sources = db.createObjectStore('sources', { keyPath: 'id' });
        sources.createIndex('by-documentId', 'documentId');
        const cache = db.createObjectStore('audioCache', { keyPath: 'key' });
        cache.createIndex('by-lastAccessedAt', ['lastAccessedAt', 'byteLength']);
        cache.createIndex('by-documentId', 'documentId');
        db.createObjectStore('settings');
        db.createObjectStore('templates', { keyPath: 'id' });
        db.createObjectStore('lexicon', { keyPath: 'id' });
        db.createObjectStore('tombstones', { keyPath: 'documentId' });
      },
    });
    const doc = makeDoc();
    await legacy.put('summaries', {
      id: doc.id,
      title: doc.title,
      updatedAt: doc.updatedAt,
      totalSentencesCount: doc.sentences.length,
      sentenceEstimatedSeconds: [2, 2, 2, 2],
      schemaVersion: 1,
    });
    await legacy.put('documents', doc);
    legacy.close();

    // repository 以現行版開啟：upgrade 補 bookmarks（及後續 store），舊資料可讀
    const summaries = await documentStore.listSummaries();
    expect(summaries.some((s) => s.id === doc.id)).toBe(true);
    expect((await documentStore.get(doc.id))?.title).toBe(doc.title);
    const record = bookmarkAt(doc, 1, 'bm-legacy');
    expect(await bookmarkStore.save(record)).toBe(true);
    expect(await bookmarkStore.list(doc.id)).toEqual([record]);
    const db = await openDB(DB_NAME, 3);
    expect(Array.from(db.objectStoreNames)).toContain('bookmarks');
    db.close();
    await documentStore.delete(doc.id);
  });
});

describe('F2 書籤純邏輯（app/bookmarks）', () => {
  it('目前句建立：語意錨點＋index 快取＋預覽節錄；無句子回 null', () => {
    const doc = makeDoc();
    const record = bookmarkAt(doc, 2, 'bm-1');
    expect(record.documentId).toBe(doc.id);
    expect(record.anchor.blockAnchor).toBe('a-b2');
    expect(record.anchor.sentenceOrdinal).toBe(1);
    expect(record.sentenceIndex).toBe(2);
    expect(record.preview).toBe('這是第二句。');

    const long = makeDoc({
      sentences: [
        { id: 's1', blockId: 'b1', index: 0, text: '長'.repeat(200), lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 2 },
      ],
    });
    expect(bookmarkAt(long, 0, 'bm-long').preview).toHaveLength(81); // 80＋…
    expect(createBookmark(makeDoc({ sentences: [] }), 0, { id: 'x', createdAt: '' })).toBeNull();
  });

  it('同位置去重判定與清單依文件位置排序', () => {
    const doc = makeDoc();
    const later = bookmarkAt(doc, 3, 'bm-later');
    const earlier = bookmarkAt(doc, 1, 'bm-earlier');
    expect(findBookmarkAtAnchor([later, earlier], earlier.anchor)?.id).toBe('bm-earlier');
    expect(findBookmarkAtAnchor([later], earlier.anchor)).toBeUndefined();
    const entries = sortBookmarksForDisplay(doc, [later, earlier]);
    expect(entries.map((e) => e.bookmark.id)).toEqual(['bm-earlier', 'bm-later']);
    expect(entries.map((e) => e.sentenceIndex)).toEqual([1, 3]);
  });

  it('重新分析後盡力還原：句位移靠錨點、區塊消失靠 hash、全失退 index 快取', () => {
    const doc = makeDoc();
    const record = bookmarkAt(doc, 2, 'bm-reanalyze'); // b2 第二句「這是第二句。」
    // 重建：b2 前插入一句造成 index 位移，錨點仍落原句（2→3）
    const shifted = makeDoc({
      id: doc.id,
      sentences: [
        doc.sentences[0],
        { id: 's-new', blockId: 'b1', index: 1, text: '插入的開場。', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 2 },
        ...doc.sentences.slice(1).map((s, i) => ({ ...s, index: i + 2 })),
      ],
    });
    expect(sortBookmarksForDisplay(shifted, [record])[0].sentenceIndex).toBe(3);
    // 區塊 anchor 消失但同句文字還在：hash 全文命中
    const reanchored = makeDoc({
      id: doc.id,
      blocks: doc.blocks.map((b) => ({ ...b, anchor: `new-${b.id}` })),
    });
    expect(sortBookmarksForDisplay(reanchored, [record])[0].sentenceIndex).toBe(2);
    // 錨點與 hash 全失：退建立當下 index 快取夾限（不跳去目前進度）
    const gone = makeDoc({
      id: doc.id,
      blocks: doc.blocks.map((b) => ({ ...b, anchor: `new-${b.id}` })),
      sentences: doc.sentences.map((s) => ({ ...s, text: `改寫${s.index}` })),
      lastSentenceIndex: 0,
    });
    expect(sortBookmarksForDisplay(gone, [record])[0].sentenceIndex).toBe(2);
  });
});

describe('F2 bookmarks store（fake-indexeddb）', () => {
  it('CRUD、文件隔離、刪除文件級聯、tombstone 後不接受寫入', async () => {
    const doc = makeDoc();
    const other = makeDoc();
    await documentStore.save(doc);
    await documentStore.save(other);
    const bm1 = bookmarkAt(doc, 1, `bm-${doc.id}-1`);
    const bm2 = bookmarkAt(doc, 3, `bm-${doc.id}-2`);
    const bmOther = bookmarkAt(other, 0, `bm-${other.id}-1`);
    expect(await bookmarkStore.save(bm2)).toBe(true);
    expect(await bookmarkStore.save(bm1)).toBe(true);
    expect(await bookmarkStore.save(bmOther)).toBe(true);
    expect((await bookmarkStore.list(doc.id)).map((b) => b.id).sort()).toEqual(
      [bm1.id, bm2.id].sort(),
    );

    await bookmarkStore.delete(bm1.id);
    expect((await bookmarkStore.list(doc.id)).map((b) => b.id)).toEqual([bm2.id]);

    await documentStore.delete(doc.id);
    expect(await bookmarkStore.list(doc.id)).toEqual([]);
    expect((await bookmarkStore.list(other.id)).map((b) => b.id)).toEqual([bmOther.id]);
    // 已刪除文件書籤寫入丟棄不復活
    expect(await bookmarkStore.save(bm1)).toBe(false);
    expect(await bookmarkStore.list(doc.id)).toEqual([]);
    await documentStore.delete(other.id);
  });
});

describe('F2 匯出/匯入書籤（隨書覆蓋、舊備份相容）', () => {
  const ALL = (ids: string[]) => ({
    documentIds: new Set(ids),
    includeSettings: true,
    includeLexicon: true,
    includeTemplates: true,
  });

  it('勾選書書籤隨書覆蓋、未勾選書不動、預覽明示每書書籤數', async () => {
    const keep = makeDoc();
    const overwrite = makeDoc();
    await documentStore.save(keep);
    await documentStore.save(overwrite);
    await bookmarkStore.save(bookmarkAt(keep, 1, `bm-keep-${keep.id}`));
    await bookmarkStore.save(bookmarkAt(overwrite, 1, `bm-old-${overwrite.id}`));

    const file = buildLibraryExport(
      {
        documents: [keep, overwrite],
        settings: DEFAULT_SETTINGS,
        lexicon: [],
        templates: [],
        bookmarks: [
          bookmarkAt(keep, 3, `bm-backup-keep-${keep.id}`),
          bookmarkAt(overwrite, 2, `bm-backup-${overwrite.id}`),
          bookmarkAt(overwrite, 3, `bm-backup2-${overwrite.id}`),
        ],
      },
      new Date(),
    );
    const parsed = parseLibraryExport(JSON.stringify(file));
    const preview = buildLibraryImportPreview(parsed, {
      existingDocumentIds: [keep.id, overwrite.id],
      tombstonedDocumentIds: [],
    });
    expect(preview.books.map((b) => b.bookmarkCount)).toEqual([1, 2]);

    const result = await libraryStore.importData(
      prepareLibraryImport(parsed, ALL([overwrite.id])),
    );
    expect(result.bookmarkCount).toBe(2);
    expect((await bookmarkStore.list(overwrite.id)).map((b) => b.id).sort()).toEqual(
      [`bm-backup-${overwrite.id}`, `bm-backup2-${overwrite.id}`].sort(),
    );
    // 未勾選書書籤不動
    expect((await bookmarkStore.list(keep.id)).map((b) => b.id)).toEqual([
      `bm-keep-${keep.id}`,
    ]);
    await documentStore.delete(keep.id);
    await documentStore.delete(overwrite.id);
  });

  it('舊備份無書籤欄位：可匯入且不動既有書籤；新備份明示零書籤則隨書清除', async () => {
    const doc = makeDoc();
    await documentStore.save(doc);
    await bookmarkStore.save(bookmarkAt(doc, 1, `bm-existing-${doc.id}`));

    const legacyFile = buildLibraryExport(
      { documents: [doc], settings: DEFAULT_SETTINGS, lexicon: [], templates: [], bookmarks: [] },
      new Date(),
    ) as unknown as Record<string, unknown>;
    delete legacyFile.bookmarks; // F2 前匯出的備份形狀
    const parsedLegacy = parseLibraryExport(JSON.stringify(legacyFile));
    expect(parsedLegacy.bookmarks).toBeUndefined();
    const preview = buildLibraryImportPreview(parsedLegacy, {
      existingDocumentIds: [doc.id],
      tombstonedDocumentIds: [],
    });
    expect(preview.books[0].bookmarkCount).toBeNull();
    const legacyResult = await libraryStore.importData(
      prepareLibraryImport(parsedLegacy, ALL([doc.id])),
    );
    expect(legacyResult.bookmarkCount).toBe(0);
    expect((await bookmarkStore.list(doc.id)).map((b) => b.id)).toEqual([
      `bm-existing-${doc.id}`,
    ]);

    // 新備份明示零書籤：勾選覆蓋後書籤隨書清除（與舊備份區分）
    const emptyFile = buildLibraryExport(
      { documents: [doc], settings: DEFAULT_SETTINGS, lexicon: [], templates: [], bookmarks: [] },
      new Date(),
    );
    await libraryStore.importData(
      prepareLibraryImport(parseLibraryExport(JSON.stringify(emptyFile)), ALL([doc.id])),
    );
    expect(await bookmarkStore.list(doc.id)).toEqual([]);
    await documentStore.delete(doc.id);
  });

  it('匯出快照含書籤；損毀書籤（孤兒/重複 id/壞錨點）全檔拒絕', async () => {
    const doc = makeDoc();
    await documentStore.save(doc);
    const record = bookmarkAt(doc, 2, `bm-export-${doc.id}`);
    await bookmarkStore.save(record);
    const snapshot = await libraryStore.readForExport();
    expect(snapshot.bookmarks.some((b) => b.id === record.id)).toBe(true);

    const base = buildLibraryExport(
      { documents: [doc], settings: DEFAULT_SETTINGS, lexicon: [], templates: [], bookmarks: [record] },
      new Date(),
    );
    const orphan = JSON.parse(JSON.stringify(base)) as typeof base;
    orphan.bookmarks![0].documentId = 'no-such-doc';
    expect(() => parseLibraryExport(JSON.stringify(orphan))).toThrowError(/不在備份中/);
    const dup = JSON.parse(JSON.stringify(base)) as typeof base;
    dup.bookmarks = [record, record];
    expect(() => parseLibraryExport(JSON.stringify(dup))).toThrowError(/重複/);
    const badAnchor = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
    (badAnchor.bookmarks as Array<Record<string, unknown>>)[0].anchor = { blockAnchor: 'a' };
    expect(() => parseLibraryExport(JSON.stringify(badAnchor))).toThrowError(/形狀異常/);
    await documentStore.delete(doc.id);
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

describe('F2 ReaderView 書籤 UI', () => {
  it('開啟面板、加於目前句、清單預覽/位置、重複提示、跳轉只定位、刪除、Esc 關閉', async () => {
    const doc = makeDoc();
    await documentStore.save(doc);
    const ports = makePorts();
    const settings = { ...DEFAULT_SETTINGS, aiAssistEnabled: false };
    ports.getSettings = vi.fn(() => settings);
    const controller = new ReaderSessionController(ports as unknown as ReaderSessionPorts);
    await controller.commitDocument(doc, { forceActivate: true });
    const playerState: PlayerState = {
      documentId: doc.id,
      currentIndex: 2,
      status: { kind: 'paused' },
      playbackRate: 1,
      sleepTimer: 'off',
      sleepRemainingSec: null,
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
          quota={null}
          intents={controller.intents}
        />,
      );
    });

    const toggleBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="文件內書籤"]',
    )!;
    expect(toggleBtn.getAttribute('aria-expanded')).toBe('false');
    await act(async () => toggleBtn.click());
    await flushAsync();
    expect(container.querySelector('.bookmark-panel-empty')?.textContent).toContain('尚無書籤');

    const addBtn = [...container.querySelectorAll<HTMLButtonElement>('.bookmark-panel button')]
      .find((b) => b.textContent?.includes('加書籤於目前句'))!;
    await act(async () => addBtn.click());
    await flushAsync();
    const items = container.querySelectorAll('.bookmark-panel-item');
    expect(items).toHaveLength(1);
    expect(items[0].textContent).toContain('這是第二句。');
    expect(items[0].textContent).toContain('第 3 句');
    expect(container.querySelector('.bookmark-panel-notice')?.textContent).toContain('已加書籤');
    // 已持久化
    expect(await bookmarkStore.list(doc.id)).toHaveLength(1);

    // 同位置重複新增去重提示
    await act(async () => addBtn.click());
    await flushAsync();
    expect(container.querySelectorAll('.bookmark-panel-item')).toHaveLength(1);
    expect(container.querySelector('.bookmark-panel-notice')?.textContent).toContain('已有書籤');

    // 點清單跳轉：只定位不播放
    const jumpBtn = container.querySelector<HTMLButtonElement>('.bookmark-panel-jump')!;
    await act(async () => jumpBtn.click());
    await flushAsync();
    expect(ports.positionSentence).toHaveBeenCalledWith(2);
    expect(ports.playSentence).not.toHaveBeenCalled();

    // 刪除
    const deleteBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="刪除書籤"]',
    )!;
    await act(async () => deleteBtn.click());
    await flushAsync();
    expect(container.querySelectorAll('.bookmark-panel-item')).toHaveLength(0);
    expect(await bookmarkStore.list(doc.id)).toEqual([]);

    // Esc 關閉
    const panel = container.querySelector('.bookmark-panel')!;
    act(() => {
      panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('.bookmark-panel')).toBeNull();
    await documentStore.delete(doc.id);
  });
});
