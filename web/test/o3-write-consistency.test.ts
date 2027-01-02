import 'fake-indexeddb/auto';
import type { DocumentRecord, SentenceItem, TextBlock } from '@reader/shared';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  documentStore,
  libraryStore,
  subscribeDocChanges,
  type DocChangeMessage,
} from '../src/adapters/db';
import { deriveProgressAnchor } from '../src/domain/progress-anchor';
import {
  buildLibraryExport,
  parseLibraryExport,
} from '../src/app/library-transfer';
import { ReaderSessionController } from '../src/app/session';
import { DEFAULT_SETTINGS } from '../src/types/settings';

/**
 * O3 寫入一致性：rev 單調遞增＋IDB 同交易 CAS、expectedRev 不符
 * 欄位級 merge（AI 決策合併、不覆蓋使用者進度/編輯）、updateDoc
 * 統一入口、BroadcastChannel 跨分頁同步（mock）、舊書架/舊備份
 * 無 rev 相容（視為 0）。
 */

// ── mock BroadcastChannel（同名頻道互通、自己不收自己） ──────────────
class MockBroadcastChannel {
  static buses = new Map<string, Set<MockBroadcastChannel>>();
  private listeners = new Set<(event: { data: unknown }) => void>();
  constructor(private name: string) {
    let bus = MockBroadcastChannel.buses.get(name);
    if (!bus) {
      bus = new Set();
      MockBroadcastChannel.buses.set(name, bus);
    }
    bus.add(this);
  }
  postMessage(message: unknown): void {
    const bus = MockBroadcastChannel.buses.get(this.name);
    if (!bus) return;
    for (const peer of bus) {
      if (peer === this) continue;
      queueMicrotask(() => {
        for (const listener of peer.listeners) listener({ data: message });
      });
    }
  }
  addEventListener(_type: 'message', listener: (event: { data: unknown }) => void): void {
    this.listeners.add(listener);
  }
  removeEventListener(_type: 'message', listener: (event: { data: unknown }) => void): void {
    this.listeners.delete(listener);
  }
  close(): void {
    MockBroadcastChannel.buses.get(this.name)?.delete(this);
  }
}

beforeAll(() => {
  vi.stubGlobal('BroadcastChannel', MockBroadcastChannel);
});

let seq = 0;
const createdIds: string[] = [];
function makeDoc(blockCount = 3): DocumentRecord {
  seq += 1;
  const id = `o3-doc-${Date.now()}-${seq}`;
  createdIds.push(id);
  const blocks: TextBlock[] = Array.from({ length: blockCount }, (_, i) => ({
    id: `b${i + 1}`,
    order: i,
    role: 'body',
    ruleRole: 'body',
    text: `第 ${i + 1} 段合成正文，內容完整且可朗讀。`,
    skipped: false,
    anchor: `${i}|第${i + 1}段|0`,
  }));
  const sentences: SentenceItem[] = blocks.map((b, i) => ({
    id: `s${i}`,
    blockId: b.id,
    index: i,
    text: b.text,
    lang: 'zh',
    role: 'body',
    isBlockEnd: true,
    estimatedSeconds: 2,
  }));
  return {
    id,
    title: `O3 測試文件 ${seq}`,
    sourceFormat: 'txt',
    detectedLayout: 'horizontal',
    category: 'prose',
    primaryLang: 'zh',
    blocks,
    sentences,
    lastSentenceIndex: 0,
    totalEstimatedSeconds: sentences.length * 2,
    aiCleaned: false,
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
  };
}

afterEach(async () => {
  for (const id of createdIds.splice(0)) {
    await documentStore.delete(id);
  }
});

describe('O3 rev CAS＋欄位級 merge', () => {
  it('舊文件無 rev 視為 0：寫入 rev 單調遞增，摘要同步 rev', async () => {
    const doc = makeDoc();
    const first = await documentStore.update(doc, { origin: 'system' });
    expect(first).toMatchObject({ status: 'saved', rev: 1, merged: false });

    const second = await documentStore.update(
      { ...doc, rev: 1, title: '新標題' },
      { origin: 'user' },
    );
    expect(second).toMatchObject({ status: 'saved', rev: 2, merged: false });

    const summary = (await documentStore.listSummaries()).find((d) => d.id === doc.id);
    expect(summary?.rev).toBe(2);
    expect(summary?.title).toBe('新標題');
    expect((await documentStore.get(doc.id))?.rev).toBe(2);
  });

  it('進度只寫摘要、不遞增 rev，舊快照全文件寫入不回滾進度', async () => {
    const doc = makeDoc(4);
    await documentStore.update(doc, { origin: 'system' });
    await documentStore.updateProgress(doc.id, deriveProgressAnchor(doc, 2), 2);
    expect((await documentStore.get(doc.id))?.rev).toBe(1);

    // 舊快照（rev 1、進度 0）寫入：CAS 相符但進度以摘要為權威保留
    const saved = await documentStore.update(
      { ...doc, rev: 1, aiCleaned: true },
      { origin: 'ai' },
    );
    expect(saved.status).toBe('saved');
    const loaded = await documentStore.get(doc.id);
    expect(loaded?.lastSentenceIndex).toBe(2);
    expect(loaded?.progressAnchor?.blockAnchor).toBe(doc.blocks[2].anchor);
  });

  it('競態：AI 背景（舊 rev）vs 使用者編輯＋進度——AI 決策合併、使用者資產不被覆蓋', async () => {
    const base = makeDoc(3);
    await documentStore.update(base, { origin: 'system' }); // rev 1

    // 使用者先寫入（rev 1→2）：改 b1 文字＋角色 user＋override，進度到第 2 句
    const userEdit: DocumentRecord = {
      ...base,
      rev: 1,
      blocks: base.blocks.map((b) =>
        b.id === 'b1'
          ? { ...b, text: '使用者改寫的第一段。', role: 'quote' as const, roleSource: 'user' as const }
          : b,
      ),
      overrides: [{ anchor: base.blocks[0].anchor!, text: '使用者改寫的第一段。', role: 'quote' }],
      userBlockEditCount: 1,
    };
    await documentStore.update(userEdit, { origin: 'user' });
    await documentStore.updateProgress(base.id, deriveProgressAnchor(base, 1), 1);

    // AI 以舊基底 rev 1 完成：b2 角色決策、b1 決策（應被 user 擋）、快取
    const aiResult: DocumentRecord = {
      ...base,
      rev: 1,
      aiCleaned: true,
      aiAutoRan: true,
      aiPreviewCache: { 'prose|body|len<=60|第 2 段': { role: 'heading', confidence: 0.9 } },
      blocks: base.blocks.map((b) => {
        if (b.id === 'b1') return { ...b, role: 'noise' as const, roleSource: 'ai' as const, aiChecked: true };
        if (b.id === 'b2') return { ...b, role: 'heading' as const, level: 1, roleSource: 'ai' as const, levelSource: 'ai' as const, aiChecked: true };
        return b;
      }),
    };
    const merged = await documentStore.update(aiResult, { origin: 'ai' });
    expect(merged).toMatchObject({ status: 'saved', rev: 3, merged: true });

    const loaded = await documentStore.get(base.id);
    const b1 = loaded?.blocks.find((b) => b.id === 'b1');
    const b2 = loaded?.blocks.find((b) => b.id === 'b2');
    expect(b1?.text).toBe('使用者改寫的第一段。');
    expect(b1?.role).toBe('quote');
    expect(b1?.roleSource).toBe('user');
    expect(b2?.role).toBe('heading');
    expect(b2?.roleSource).toBe('ai');
    expect(loaded?.aiCleaned).toBe(true);
    expect(loaded?.aiPreviewCache).toBeDefined();
    expect(loaded?.overrides).toHaveLength(1);
    expect(loaded?.userBlockEditCount).toBe(1);
    expect(loaded?.lastSentenceIndex).toBe(1);
    expect(loaded?.rev).toBe(3);
    // sentences 與合併後 blocks 一致（b1 新文字入句）
    expect(loaded?.sentences.some((s) => s.text.includes('使用者改寫'))).toBe(true);
  });

  it('競態反向：使用者編輯（舊 rev）vs AI 已落盤——AI 決策保留、編輯套用', async () => {
    const base = makeDoc(3);
    await documentStore.update(base, { origin: 'system' }); // rev 1
    const aiFirst: DocumentRecord = {
      ...base,
      rev: 1,
      aiCleaned: true,
      blocks: base.blocks.map((b) =>
        b.id === 'b3' ? { ...b, role: 'heading' as const, level: 2, roleSource: 'ai' as const } : b,
      ),
    };
    await documentStore.update(aiFirst, { origin: 'ai' }); // rev 2

    const userStale: DocumentRecord = {
      ...base,
      rev: 1,
      blocks: base.blocks.map((b) =>
        b.id === 'b1' ? { ...b, text: '使用者後改的第一段。', origin: 'user-edit' as const } : b,
      ),
      userBlockEditCount: 1,
    };
    const merged = await documentStore.update(userStale, { origin: 'user' });
    expect(merged).toMatchObject({ status: 'saved', rev: 3, merged: true });
    const loaded = await documentStore.get(base.id);
    expect(loaded?.blocks.find((b) => b.id === 'b1')?.text).toBe('使用者後改的第一段。');
    expect(loaded?.blocks.find((b) => b.id === 'b3')?.role).toBe('heading');
    expect(loaded?.blocks.find((b) => b.id === 'b3')?.roleSource).toBe('ai');
    expect(loaded?.aiCleaned).toBe(true);
  });

  it('分段續載（system，舊 rev）追加區塊不覆蓋使用者編輯', async () => {
    const base = makeDoc(2);
    await documentStore.update(base, { origin: 'system' }); // rev 1
    await documentStore.update(
      {
        ...base,
        rev: 1,
        blocks: base.blocks.map((b) =>
          b.id === 'b1' ? { ...b, text: '使用者編輯保留。', origin: 'user-edit' as const } : b,
        ),
      },
      { origin: 'user' },
    ); // rev 2

    const appended: TextBlock = {
      id: 'b3', order: 2, role: 'body', ruleRole: 'body',
      text: '續載新增的第三段。', skipped: false, anchor: '2|第三段|0',
    };
    const segmentResult: DocumentRecord = {
      ...base,
      rev: 1,
      blocks: [...base.blocks, appended],
      sentences: [
        ...base.sentences,
        { id: 's2', blockId: 'b3', index: 2, text: appended.text, lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 2 },
      ],
      segments: [
        { index: 0, label: '段 1', parseStatus: 'parsed', blockCount: 2, sentenceCount: 2, sentenceStart: 0 },
        { index: 1, label: '段 2', parseStatus: 'parsed', blockCount: 1, sentenceCount: 1, sentenceStart: 2 },
      ],
    };
    const merged = await documentStore.update(segmentResult, { origin: 'system' });
    expect(merged).toMatchObject({ status: 'saved', rev: 3, merged: true });
    const loaded = await documentStore.get(base.id);
    expect(loaded?.blocks).toHaveLength(3);
    expect(loaded?.blocks[0].text).toBe('使用者編輯保留。');
    expect(loaded?.blocks[2].text).toBe('續載新增的第三段。');
    expect(loaded?.segments?.[1].parseStatus).toBe('parsed');
    expect(loaded?.sentences).toHaveLength(3);
  });

  it('並發同基底寫入（Promise.all）：兩者皆落盤合併、rev 連續遞增', async () => {
    const base = makeDoc(3);
    await documentStore.update(base, { origin: 'system' }); // rev 1
    const userWrite: DocumentRecord = {
      ...base,
      rev: 1,
      blocks: base.blocks.map((b) =>
        b.id === 'b1' ? { ...b, text: '並發使用者編輯。', origin: 'user-edit' as const } : b,
      ),
    };
    const aiWrite: DocumentRecord = {
      ...base,
      rev: 1,
      aiCleaned: true,
      blocks: base.blocks.map((b) =>
        b.id === 'b2' ? { ...b, role: 'heading' as const, level: 1, roleSource: 'ai' as const } : b,
      ),
    };
    const [r1, r2] = await Promise.all([
      documentStore.update(userWrite, { origin: 'user' }),
      documentStore.update(aiWrite, { origin: 'ai' }),
    ]);
    expect(r1.status).toBe('saved');
    expect(r2.status).toBe('saved');
    const loaded = await documentStore.get(base.id);
    expect(loaded?.rev).toBe(3);
    expect(loaded?.blocks.find((b) => b.id === 'b1')?.text).toBe('並發使用者編輯。');
    expect(loaded?.blocks.find((b) => b.id === 'b2')?.role).toBe('heading');
    expect(loaded?.aiCleaned).toBe(true);
  });

  it('已刪除文件 update 回 deleted 不復活（tombstone 紀律不變）', async () => {
    const doc = makeDoc();
    await documentStore.update(doc, { origin: 'system' });
    await documentStore.delete(doc.id);
    createdIds.splice(createdIds.indexOf(doc.id), 1);
    const result = await documentStore.update({ ...doc, rev: 1 }, { origin: 'ai' });
    expect(result).toEqual({ status: 'deleted' });
    expect(await documentStore.get(doc.id)).toBeUndefined();
  });
});

describe('O3 匯出/匯入相容', () => {
  it('匯入覆蓋 rev 單調遞增、進度以備份為準；舊備份無 rev 可匯入', async () => {
    const doc = makeDoc(3);
    await documentStore.update(doc, { origin: 'system' }); // rev 1
    await documentStore.update({ ...doc, rev: 1, title: '現行版' }, { origin: 'user' }); // rev 2
    await documentStore.updateProgress(doc.id, deriveProgressAnchor(doc, 2), 2);

    // 舊備份（無 rev、進度 0）覆蓋匯入
    const backup = { ...doc, title: '備份版', lastSentenceIndex: 0 };
    delete (backup as { rev?: number }).rev;
    const result = await libraryStore.importData({
      documents: [backup],
      settings: null,
      lexicon: [],
      templates: [],
      bookmarks: null,
    });
    expect(result.documents[0].rev).toBe(3);
    const loaded = await documentStore.get(doc.id);
    expect(loaded?.title).toBe('備份版');
    expect(loaded?.rev).toBe(3);
    expect(loaded?.lastSentenceIndex).toBe(0);
  });

  it('匯出帶 rev、舊備份無 rev 可解析、負 rev 拒絕', async () => {
    const doc = makeDoc(2);
    await documentStore.update(doc, { origin: 'system' });
    const snapshot = await libraryStore.readForExport();
    const exported = buildLibraryExport(snapshot, new Date());
    const mine = exported.documents.find((d) => d.id === doc.id);
    expect(mine?.rev).toBe(1);
    expect(parseLibraryExport(JSON.stringify(exported)).documents.length).toBeGreaterThan(0);

    const legacy = JSON.parse(JSON.stringify(exported)) as typeof exported;
    for (const d of legacy.documents) delete (d as { rev?: number }).rev;
    expect(parseLibraryExport(JSON.stringify(legacy)).documents.length).toBeGreaterThan(0);

    const bad = JSON.parse(JSON.stringify(exported)) as typeof exported;
    bad.documents[0].rev = -1;
    expect(() => parseLibraryExport(JSON.stringify(bad))).toThrow();
  });
});

describe('O3 BroadcastChannel 跨分頁', () => {
  it('寫入/刪除廣播 doc-updated/deleted；自身訂閱過濾自己', async () => {
    const received: DocChangeMessage[] = [];
    const unsubscribe = subscribeDocChanges((m) => received.push(m));
    const raw = new MockBroadcastChannel('text-reader-doc-changes');
    const rawReceived: unknown[] = [];
    raw.addEventListener('message', (e) => rawReceived.push(e.data));

    const doc = makeDoc();
    await documentStore.update(doc, { origin: 'system' });
    await documentStore.delete(doc.id);
    createdIds.splice(createdIds.indexOf(doc.id), 1);
    await vi.waitFor(() => expect(rawReceived).toHaveLength(2));
    expect(rawReceived[0]).toMatchObject({ type: 'doc-updated', docId: doc.id, rev: 1 });
    expect(rawReceived[1]).toMatchObject({ type: 'doc-deleted', docId: doc.id });
    // 自己廣播不觸發自身訂閱
    expect(received).toHaveLength(0);

    // 他分頁廣播進來
    const other = new MockBroadcastChannel('text-reader-doc-changes');
    other.postMessage({ type: 'doc-updated', docId: doc.id, rev: 9, originTabId: 'other-tab' });
    other.postMessage({ type: 'doc-deleted', docId: doc.id, originTabId: 'other-tab' });
    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received[0]).toMatchObject({ type: 'doc-updated', rev: 9 });
    expect(received[1]).toMatchObject({ type: 'doc-deleted' });
    unsubscribe();
    raw.close();
    other.close();
  });

  it('session：他分頁更新重載、編輯中延後、刪除關閉文件', async () => {
    const base = { ...makeDoc(2), rev: 1 };
    const fresh = { ...base, rev: 5, title: '他分頁新版' };
    const notices: Array<{ message: string }> = [];
    const ports = {
      getSettings: vi.fn(() => DEFAULT_SETTINGS),
      getTemplates: vi.fn(() => []),
      getLexicon: vi.fn(() => []),
      upsertSummary: vi.fn(),
      removeSummary: vi.fn(),
      applyProgressToSummary: vi.fn(),
      upsertTemplate: vi.fn(),
      upsertLexiconEntry: vi.fn(),
      onAppNotice: vi.fn((n: { message: string }) => notices.push(n)),
      patchSettings: vi.fn(),
      openSettings: vi.fn(),
      refreshCacheStats: vi.fn(async () => {}),
      cancelBackgroundExcept: vi.fn(),
      cancelBackgroundDocument: vi.fn(),
      triggerAi: vi.fn(() => true),
      triggerPua: vi.fn(),
      loadNextSegment: vi.fn(() => true),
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
          get: vi.fn(async () => fresh),
          save: vi.fn(async () => true),
          update: vi.fn(async (d: DocumentRecord) => ({
            status: 'saved' as const, doc: d, rev: (d.rev ?? 0) + 1, merged: false,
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
    const controller = new ReaderSessionController(ports as never);
    await controller.commitDocument(base, { forceActivate: true });
    expect(controller.getState().doc?.rev).toBe(1);

    // 編輯模式：先提示不重載
    controller.intents.toggleEditMode();
    await controller.handleExternalDocChange({
      type: 'doc-updated', docId: base.id, rev: 5, originTabId: 'other',
    });
    expect(controller.getState().doc?.title).toBe(base.title);
    expect(notices.at(-1)?.message).toContain('離開編輯模式後');
    // 離開編輯：套用同步
    controller.intents.toggleEditMode();
    await vi.waitFor(() => expect(controller.getState().doc?.title).toBe('他分頁新版'));
    expect(controller.getState().doc?.rev).toBe(5);

    // 刪除：關閉文件＋提示
    await controller.handleExternalDocChange({
      type: 'doc-deleted', docId: base.id, originTabId: 'other',
    });
    expect(controller.getState().doc).toBeNull();
    expect(notices.at(-1)?.message).toContain('其他分頁刪除');
    createdIds.splice(createdIds.indexOf(base.id), 1);
  });
});
