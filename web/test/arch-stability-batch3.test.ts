import 'fake-indexeddb/auto';
import type { DocumentRecord } from '@reader/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bookmarkStore,
  documentStore,
  fillSettingsDefaults,
  lexiconStore,
  settingsStore,
  subscribeDocChanges,
  templateStore,
  type DocChangeMessage,
} from '../src/adapters/db';
import { classificationService } from '../src/app/classification';
import {
  buildLibraryExport,
  parseLibraryExport,
} from '../src/app/library-transfer';
import { parsePastedText } from '../src/app/orchestrator';
import {
  deriveProgressAnchor,
  resolveProgressAnchor,
} from '../src/domain/progress-anchor';
import { DEFAULT_SETTINGS } from '../src/types/settings';

function makeDoc(id: string): DocumentRecord {
  return {
    id,
    title: '測試文件',
    sourceFormat: 'txt',
    detectedLayout: 'horizontal',
    category: 'prose',
    primaryLang: 'zh',
    blocks: [
      { id: 'b1', order: 0, role: 'body', ruleRole: 'body', text: '第一句。第二句。', skipped: false, anchor: 'a1' },
    ],
    sentences: [
      { id: 's0', blockId: 'b1', index: 0, text: '第一句。', lang: 'zh', role: 'body', isBlockEnd: false, estimatedSeconds: 1 },
      { id: 's1', blockId: 'b1', index: 1, text: '第二句。', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 1 },
    ],
    lastSentenceIndex: 0,
    totalEstimatedSeconds: 2,
    aiCleaned: false,
    createdAt: '2027-01-02T00:00:00.000Z',
    updatedAt: '2027-01-02T00:00:00.000Z',
  };
}

class FakeBroadcastChannel {
  static channels = new Map<string, Set<FakeBroadcastChannel>>();
  private listeners = new Set<(event: { data: unknown }) => void>();
  constructor(private readonly name: string) {
    let set = FakeBroadcastChannel.channels.get(name);
    if (!set) {
      set = new Set();
      FakeBroadcastChannel.channels.set(name, set);
    }
    set.add(this);
  }
  postMessage(data: unknown): void {
    for (const ch of FakeBroadcastChannel.channels.get(this.name) ?? []) {
      if (ch === this) continue;
      for (const fn of ch.listeners) fn({ data });
    }
  }
  addEventListener(_type: 'message', fn: (event: { data: unknown }) => void): void {
    this.listeners.add(fn);
  }
  removeEventListener(_type: 'message', fn: (event: { data: unknown }) => void): void {
    this.listeners.delete(fn);
  }
  close(): void {
    FakeBroadcastChannel.channels.get(this.name)?.delete(this);
  }
}

const origBroadcastChannel = globalThis.BroadcastChannel;

afterEach(() => {
  FakeBroadcastChannel.channels.clear();
  if (origBroadcastChannel) {
    globalThis.BroadcastChannel = origBroadcastChannel;
  } else {
    delete (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
  }
});

describe('批次 3 前端回歸測試（H6 / H9 / M8 / M13 / 已裁決 #6）', () => {
  it('H9：classificationService.decide 與 decidePages 遇 AbortError 必須原樣拋出，不得降級吞錯', async () => {
    const abort = () => Promise.reject(new DOMException('已取消', 'AbortError'));
    await expect(
      classificationService.decide({
        sample: { sampleText: '測試內容' },
        classify: abort,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    await expect(
      classificationService.decidePages({
        pages: [{ pageNumber: 1, sampleText: '第 1 頁' }],
        classifyPages: abort,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('M13：parsePastedText 同步入口強制 50 萬字硬上限', () => {
    expect(() => parsePastedText('字'.repeat(500_001))).toThrowError(/上限/);
  });

  it('H6：progressAnchor 夾限 NaN／負值／浮點數不崩潰', () => {
    const doc = makeDoc('anchor-doc');
    expect(deriveProgressAnchor(doc, Number.NaN)?.sentenceOrdinal).toBe(0);
    expect(deriveProgressAnchor(doc, -5)?.sentenceOrdinal).toBe(0);
    expect(deriveProgressAnchor(doc, 1.9)?.sentenceOrdinal).toBe(1);
    expect(
      resolveProgressAnchor(
        doc,
        { blockAnchor: 'a1', sentenceOrdinal: Number.NaN, sentenceHash: '00000000' },
        Number.NaN,
      ),
    ).toBe(0);
  });

  it('H6：fillSettingsDefaults 僅白名單鍵並濾除壞型別，parseLibraryExport 拒負索引／控制字元／重複 ID', () => {
    const cleaned = fillSettingsDefaults({
      ...DEFAULT_SETTINGS,
      playbackRate: Number.NaN,
      fontSizePx: 'big' as unknown as number,
      injectedEvil: 'nope',
    } as unknown as typeof DEFAULT_SETTINGS);
    expect(cleaned.playbackRate).toBe(DEFAULT_SETTINGS.playbackRate);
    expect(cleaned.fontSizePx).toBe(DEFAULT_SETTINGS.fontSizePx);
    expect('injectedEvil' in cleaned).toBe(false);

    const validExport = buildLibraryExport(
      {
        documents: [makeDoc('b3-doc')],
        settings: DEFAULT_SETTINGS,
        lexicon: [],
        templates: [],
        bookmarks: [],
      },
      new Date('2027-01-02T00:00:00.000Z'),
    );

    const badCases: Array<(clone: Record<string, unknown>) => void> = [
      (c) => { ((c.documents as Record<string, unknown>[])[0]).lastSentenceIndex = -1; },
      (c) => { ((c.documents as Record<string, unknown>[])[0]).progressAnchor = { blockAnchor: 'a1', sentenceOrdinal: -2, sentenceHash: 'x' }; },
      (c) => { ((c.documents as Record<string, unknown>[])[0]).glyphMap = { '\uE001': 'bad\u0000val' }; },
      (c) => {
        c.lexicon = [
          { id: 'dup', match: 'a', value: 'b', action: 'replace' },
          { id: 'dup', match: 'c', value: 'd', action: 'replace' },
        ];
      },
      (c) => {
        c.glyphMapEntries = [
          { fontName: 'myfont', codePoint: 0xe001, value: '\uE002', confidence: 0.9, source: 'user', updatedAt: '2027-01-02T00:00:00.000Z' },
        ];
      },
    ];
    for (const mutate of badCases) {
      const clone = JSON.parse(JSON.stringify(validExport)) as Record<string, unknown>;
      mutate(clone);
      expect(() => parseLibraryExport(JSON.stringify(clone))).toThrowError(/形狀異常/);
    }

    // 明示 source: 'import' 同樣受 0.6 信心封頂保護
    const importCapped = JSON.parse(JSON.stringify(validExport)) as Record<string, unknown>;
    importCapped.glyphMapEntries = [
      { fontName: 'myfont', codePoint: 0xe001, value: '龘', confidence: 0.99, source: 'import', updatedAt: '2027-01-02T00:00:00.000Z' },
    ];
    const parsed = parseLibraryExport(JSON.stringify(importCapped));
    expect(parsed.glyphMapEntries?.[0]?.confidence).toBe(0.6);
  });

  it('已裁決 #6：設定／詞典／範本／書籤異動皆透過 BroadcastChannel 廣播他分頁', async () => {
    globalThis.BroadcastChannel = FakeBroadcastChannel as unknown as typeof BroadcastChannel;
    const received: DocChangeMessage[] = [];
    // 模擬他分頁接收（直接監聽同頻道，驗證 broadcast 訊息類型）
    const peer = new FakeBroadcastChannel('text-reader-doc-changes');
    peer.addEventListener('message', (e) => received.push(e.data as DocChangeMessage));

    const unsub = subscribeDocChanges(() => {});
    const doc = makeDoc(`b3-bcast-${Date.now()}`);
    await documentStore.save(doc);
    await settingsStore.save({ ...DEFAULT_SETTINGS, theme: 'dark' });
    await lexiconStore.save({ id: 'lx-b3', match: '甲', action: 'replace', value: '乙', source: 'user' });
    await templateStore.save({
      id: 'tpl-b3',
      name: 't',
      category: 'prose',
      hitCount: 1,
      autoCreated: false,
      confirmed: true,
      createdAt: '2027-01-02T00:00:00.000Z',
      updatedAt: '2027-01-02T00:00:00.000Z',
      sourceKind: 'url',
      signature: { hostname: 'example.com', pathPrefix: '/' },
    });
    await bookmarkStore.save({
      id: 'bm-b3',
      documentId: doc.id,
      sentenceIndex: 0,
      preview: '第一句。',
      createdAt: '2027-01-02T00:00:00.000Z',
      anchor: { blockAnchor: 'a1', sentenceOrdinal: 0, sentenceHash: '00000000' },
    });

    const types = new Set(received.map((m) => m.type));
    expect(types.has('settings-updated')).toBe(true);
    expect(types.has('lexicon-updated')).toBe(true);
    expect(types.has('templates-updated')).toBe(true);
    expect(types.has('bookmarks-updated')).toBe(true);

    unsub();
    peer.close();
    await documentStore.delete(doc.id);
    await lexiconStore.delete('lx-b3');
    await templateStore.delete('tpl-b3');
  });
});
