import 'fake-indexeddb/auto';
import {
  DEFAULT_SETTINGS,
  type DocumentRecord,
  type SentenceItem,
  type TextBlock,
  type UserSettings,
} from '@reader/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CHUNK_STORAGE_THRESHOLD,
  deleteDocument,
  getDocument,
  getSettings,
  getSourceByDocumentId,
  listDocuments,
  saveDocument,
  saveSettings,
  saveSource,
} from '../src/db/storage';

/**
 * IndexedDB 儲存 round-trip 骨架測試（fake-indexeddb，不碰真實瀏覽器資料）。
 * staged 分段解析與 reanalyze 重新分析由 core.test.ts 覆蓋：
 * - 「Phase 3 分段解析：PDF 固定 100 頁、EPUB 動態字數預算切段與 SHA-256 重傳核對」
 * - 「來源保留與重跑（P3）：reanalyzeDocument 有 PDF 原始檔完整重跑＋保留覆寫＋一鍵還原；無原始檔退回 rules_only」
 * 本檔補上儲存層：save/get/list round-trip、分塊文件、delete 級聯、settings round-trip。
 */

let seq = 0;
function uniqueId(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq}`;
}

function makeDoc(id: string, blockCount: number): DocumentRecord {
  const blocks: TextBlock[] = Array.from({ length: blockCount }, (_, i) => ({
    id: `b-${String(i + 1).padStart(3, '0')}`,
    order: i,
    role: 'body',
    ruleRole: 'body',
    text: `第 ${i + 1} 段合成正文，內容完整且可朗讀。`,
    skipped: false,
  }));
  const sentences: SentenceItem[] = blocks.map((b, i) => ({
    id: `s-${i}`,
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
    title: `儲存測試文件 ${id}`,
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

const createdIds: string[] = [];
function trackedDoc(blockCount: number): DocumentRecord {
  const doc = makeDoc(uniqueId('storage-doc'), blockCount);
  createdIds.push(doc.id);
  return doc;
}

afterEach(async () => {
  for (const id of createdIds.splice(0)) {
    await deleteDocument(id);
  }
});

describe('IndexedDB 儲存 round-trip（fake-indexeddb）', () => {
  it('小文件 saveDocument / getDocument / listDocuments round-trip', async () => {
    const doc = trackedDoc(3);
    await saveDocument(doc);

    const loaded = await getDocument(doc.id);
    expect(loaded?.title).toBe(doc.title);
    expect(loaded?.blocks.map((b) => b.text)).toEqual(doc.blocks.map((b) => b.text));
    expect(loaded?.sentences.map((s) => s.text)).toEqual(doc.sentences.map((s) => s.text));

    const listed = (await listDocuments()).find((d) => d.id === doc.id);
    expect(listed).toBeDefined();
    // 未分塊文件在書架清單保留完整 blocks/sentences
    expect(listed?.blocks).toHaveLength(3);
    expect(listed?.sentences).toHaveLength(3);
  });

  it(`分塊文件（>${CHUNK_STORAGE_THRESHOLD} blocks）：清單為輕量摘要，getDocument 完整還原`, async () => {
    const doc = trackedDoc(CHUNK_STORAGE_THRESHOLD + 30); // 150 blocks -> 60/60/30 三段
    await saveDocument(doc);

    const summary = (await listDocuments()).find((d) => d.id === doc.id);
    expect(summary).toBeDefined();
    expect(summary?.blocks).toEqual([]);
    expect(summary?.sentences).toEqual([]);
    expect(summary?.totalSentencesCount).toBe(doc.sentences.length);
    expect(summary?.chunks?.map((c) => c.blockCount)).toEqual([60, 60, 30]);
    expect(summary?.chunks?.every((c) => c.parseStatus === 'parsed')).toBe(true);

    const loaded = await getDocument(doc.id);
    expect(loaded?.blocks).toHaveLength(doc.blocks.length);
    expect(loaded?.blocks.map((b) => b.id)).toEqual(doc.blocks.map((b) => b.id));
    expect(loaded?.sentences.map((s) => s.id)).toEqual(doc.sentences.map((s) => s.id));
    expect(loaded?.blocks[149].text).toBe(doc.blocks[149].text);
  });

  it('deleteDocument 級聯刪除 docChunks 與 sources，且不影響其他文件', async () => {
    const victim = trackedDoc(CHUNK_STORAGE_THRESHOLD + 10);
    const survivor = trackedDoc(2);
    await saveDocument(victim);
    await saveDocument(survivor);
    await saveSource({
      id: `src-${victim.id}`,
      documentId: victim.id,
      format: 'txt',
      fileName: 'victim.txt',
      mimeType: 'text/plain;charset=utf-8',
      data: '合成原始檔內容',
      byteLength: 24,
      sha256: '0'.repeat(64),
      createdAt: Date.now(),
    });
    expect(await getSourceByDocumentId(victim.id)).toBeDefined();

    await deleteDocument(victim.id);
    createdIds.splice(createdIds.indexOf(victim.id), 1);

    expect(await getDocument(victim.id)).toBeUndefined();
    expect(await getSourceByDocumentId(victim.id)).toBeUndefined();
    expect((await listDocuments()).some((d) => d.id === victim.id)).toBe(false);

    const stillThere = await getDocument(survivor.id);
    expect(stillThere?.blocks).toHaveLength(2);
  });

  it('settings saveSettings / getSettings round-trip', async () => {
    const settings: UserSettings = {
      ...DEFAULT_SETTINGS,
      fontSizePx: 22,
      mixedLangMode: 'document_primary',
      readingOptions: {
        ...DEFAULT_SETTINGS.readingOptions,
        'bible.skipCitations': true,
      },
      skipBibleCitations: true,
    };
    await saveSettings(settings);

    const loaded = await getSettings();
    expect(loaded.fontSizePx).toBe(22);
    expect(loaded.mixedLangMode).toBe('document_primary');
    expect(loaded.readingOptions['bible.skipCitations']).toBe(true);
    expect(loaded.skipBibleCitations).toBe(true);
    expect(loaded.settingsVersion).toBe(DEFAULT_SETTINGS.settingsVersion);

    // 還原預設，避免影響同檔案後續測試
    await saveSettings(DEFAULT_SETTINGS);
    const restored = await getSettings();
    expect(restored.fontSizePx).toBe(DEFAULT_SETTINGS.fontSizePx);
    expect(restored.mixedLangMode).toBe(DEFAULT_SETTINGS.mixedLangMode);
  });
});
