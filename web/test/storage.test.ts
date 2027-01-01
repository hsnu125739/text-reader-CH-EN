import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import type { DocumentRecord, SentenceItem, TextBlock } from '@reader/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyStorageError,
  clearAudioCache,
  clearLexicon,
  clearTemplates,
  DB_NAME,
  deleteDocument,
  fillSettingsDefaults,
  getAudio,
  getCacheUsage,
  getDocument,
  getSettings,
  getSourceByDocumentId,
  isTombstoned,
  listLexicon,
  listSummaries,
  listTemplates,
  putAudio,
  saveDocument,
  saveLexiconEntry,
  saveSettings,
  saveSource,
  saveTemplate,
  StorageError,
  updateDocumentProgress,
} from '../src/adapters/db';
import { deriveProgressAnchor } from '../src/domain/progress-anchor';
import { DEFAULT_SETTINGS, type UserSettings } from '../src/types/settings';
import type { AudioCacheEntry } from '../src/types/storage';

/**
 * S2 新儲存層 fake-IDB 整合測試（C 類證據）：兩層 round-trip、交易原子性、
 * 刪除級聯＋tombstone 不復活（C-166）、audioCache cursor metadata LRU、
 * 配額錯誤分類、進度語意錨點恢復（C-165）、設定只補缺省（Q-19）、形狀驗證。
 * staged 分段解析與 reanalyze 由 document-lifecycle.test.ts 覆蓋（S10 自 core.test.ts 拆分）。
 */

let seq = 0;
function uniqueId(prefix: string): string {
  seq += 1;
  return `${prefix}-${Date.now()}-${seq}`;
}

function makeDoc(id: string, blockCount: number): DocumentRecord {
  const blocks: TextBlock[] = Array.from({ length: blockCount }, (_, i) => ({
    id: `b-${String(i + 1).padStart(3, '0')}`,
    order: i,
    role: 'body',
    ruleRole: 'body',
    text: `第 ${i + 1} 段合成正文，內容完整且可朗讀。`,
    skipped: false,
    anchor: `${i}|第${i + 1}段|0`,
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

function audioEntry(
  key: string,
  documentId: string,
  byteLength: number,
  lastAccessedAt: number,
): AudioCacheEntry {
  return {
    key,
    documentId,
    sentenceId: 's-0',
    voiceName: 'cmn-TW-Wavenet-A',
    mimeType: 'audio/mpeg',
    blob: new Blob(['x'], { type: 'audio/mpeg' }),
    byteLength,
    createdAt: lastAccessedAt,
    lastAccessedAt,
  };
}

afterEach(async () => {
  for (const id of createdIds.splice(0)) {
    await deleteDocument(id);
  }
  await clearAudioCache();
});

describe('S2 兩層儲存（fake-indexeddb）', () => {
  it('schema 為八 store 且無 docChunks', async () => {
    await listSummaries(); // 先經 repository 初始化 DB（upgrade 建 store）
    const db = await openDB(DB_NAME, 1);
    expect(Array.from(db.objectStoreNames).sort()).toEqual([
      'audioCache',
      'documents',
      'lexicon',
      'settings',
      'sources',
      'summaries',
      'templates',
      'tombstones',
    ]);
    db.close();
  });

  it('兩層 round-trip：書架只讀摘要、開書載完整文件（長文件亦然）', async () => {
    const doc = trackedDoc(150);
    expect(await saveDocument(doc)).toBe(true);

    const summary = (await listSummaries()).find((d) => d.id === doc.id);
    expect(summary).toBeDefined();
    expect(summary).not.toHaveProperty('blocks');
    expect(summary).not.toHaveProperty('sentences');
    expect(summary?.schemaVersion).toBe(1);
    expect(summary?.totalSentencesCount).toBe(150);
    expect(summary?.sentenceEstimatedSeconds).toHaveLength(150);
    expect(summary?.completeness).toBe('complete');

    const loaded = await getDocument(doc.id);
    expect(loaded?.blocks).toHaveLength(150);
    expect(loaded?.blocks.map((b) => b.id)).toEqual(doc.blocks.map((b) => b.id));
    expect(loaded?.sentences.map((s) => s.id)).toEqual(doc.sentences.map((s) => s.id));
    expect(loaded?.blocks[149].text).toBe(doc.blocks[149].text);
  });

  it('交易原子性：完整文件寫入失敗時摘要不被覆寫（同交易 rollback）', async () => {
    const doc = trackedDoc(3);
    await saveDocument(doc);

    const broken = {
      ...doc,
      title: '不應寫入的標題',
      blocks: [{ ...doc.blocks[0], text: (() => 'uncloneable') as unknown as string }],
    };
    await expect(saveDocument(broken)).rejects.toBeInstanceOf(StorageError);

    const summary = (await listSummaries()).find((d) => d.id === doc.id);
    expect(summary?.title).toBe(doc.title);
    const loaded = await getDocument(doc.id);
    expect(loaded?.title).toBe(doc.title);
    expect(loaded?.blocks).toHaveLength(3);
  });

  it('刪除級聯＋tombstone：背景寫入不復活，templates/lexicon 不受影響', async () => {
    const victim = trackedDoc(5);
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
    await putAudio(audioEntry(`audio-${victim.id}`, victim.id, 100, Date.now()), 1_000_000);
    await saveTemplate({
      id: uniqueId('tpl'),
      name: '測試範本',
      category: 'prose',
      hitCount: 1,
      autoCreated: false,
      confirmed: true,
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
      sourceKind: 'url',
      signature: { hostname: 'example.com', pathPrefix: '/a' },
    });
    await saveLexiconEntry({
      id: uniqueId('lex'),
      match: '測試詞',
      action: 'replace',
      value: '測 試 詞',
      source: 'user',
    });

    await deleteDocument(victim.id);
    createdIds.splice(createdIds.indexOf(victim.id), 1);

    expect(await isTombstoned(victim.id)).toBe(true);
    expect(await getDocument(victim.id)).toBeUndefined();
    expect(await getSourceByDocumentId(victim.id)).toBeUndefined();
    expect(await getAudio(`audio-${victim.id}`)).toBeUndefined();
    expect((await listSummaries()).some((d) => d.id === victim.id)).toBe(false);
    expect(await listTemplates()).toHaveLength(1);
    expect(await listLexicon()).toHaveLength(1);

    // 背景寫入（enrichment commit／延遲 save／segment 載入／音訊／原始檔／進度）全數丟棄
    expect(await saveDocument(victim)).toBe(false);
    expect(
      await saveSource({
        id: `src2-${victim.id}`,
        documentId: victim.id,
        format: 'txt',
        mimeType: 'text/plain',
        data: 'x',
        byteLength: 1,
        sha256: '0'.repeat(64),
        createdAt: Date.now(),
      }),
    ).toBe(false);
    expect(
      await putAudio(audioEntry(`audio2-${victim.id}`, victim.id, 10, Date.now()), 1_000_000),
    ).toBe(false);
    await updateDocumentProgress(victim.id, deriveProgressAnchor(victim, 1), 1);
    expect(await getDocument(victim.id)).toBeUndefined();
    expect((await listSummaries()).some((d) => d.id === victim.id)).toBe(false);

    const stillThere = await getDocument(survivor.id);
    expect(stillThere?.blocks).toHaveLength(2);
    await clearTemplates();
    await clearLexicon();
  });

  it('audioCache LRU：cursor metadata 淘汰最舊，getAudio 更新存取時間', async () => {
    const doc = trackedDoc(1);
    await saveDocument(doc);
    const now = Date.now();
    await putAudio(audioEntry('lru-a', doc.id, 400, now - 3000), 1000);
    await putAudio(audioEntry('lru-b', doc.id, 400, now - 2000), 1000);
    await putAudio(audioEntry('lru-c', doc.id, 400, now - 1000), 1000);
    // 總量 1200 > 1000：最舊 lru-a 被淘汰
    expect(await getAudio('lru-a')).toBeUndefined();
    expect(await getCacheUsage()).toEqual({ bytes: 800, count: 2 });

    // 存取 lru-b 後其 lastAccessedAt 更新，下一次淘汰改淘汰 lru-c
    expect((await getAudio('lru-b'))?.key).toBe('lru-b');
    await putAudio(audioEntry('lru-d', doc.id, 400, now + 1000), 1000);
    expect(await getAudio('lru-c')).toBeUndefined();
    expect((await getAudio('lru-b'))?.key).toBe('lru-b');
    expect((await getAudio('lru-d'))?.key).toBe('lru-d');
  });

  it('儲存錯誤分類：配額／交易中止／開啟失敗／未知', () => {
    const quota = classifyStorageError(new DOMException('full', 'QuotaExceededError'));
    expect(quota).toBeInstanceOf(StorageError);
    expect(quota.code).toBe('quota_exceeded');
    expect(quota.message).toContain('儲存空間不足');

    expect(classifyStorageError(new DOMException('x', 'AbortError')).code).toBe(
      'transaction_aborted',
    );
    expect(classifyStorageError(new DOMException('x', 'VersionError')).code).toBe('open_failed');
    expect(classifyStorageError(new Error('boom')).code).toBe('unknown');
    const already = new StorageError('invalid_shape', 'bad');
    expect(classifyStorageError(already)).toBe(already);
  });

  it('讀出形狀驗證：摘要形狀異常拋 invalid_shape 而非遠處爆發', async () => {
    const badId = uniqueId('bad-summary');
    const db = await openDB(DB_NAME, 1);
    await db.put('summaries', { id: badId, title: 42 });
    db.close();
    await expect(listSummaries()).rejects.toMatchObject({ code: 'invalid_shape' });
    const db2 = await openDB(DB_NAME, 1);
    await db2.delete('summaries', badId);
    db2.close();
    await expect(listSummaries()).resolves.toBeDefined();
  });

  it('進度語意錨點（C-165）：只寫摘要層，rebuild 位移後恢復同一句', async () => {
    const doc = trackedDoc(4);
    await saveDocument(doc);
    const anchor = deriveProgressAnchor(doc, 2);
    expect(anchor?.blockAnchor).toBe(doc.blocks[2].anchor);
    await updateDocumentProgress(doc.id, anchor, 2);

    const summary = (await listSummaries()).find((d) => d.id === doc.id);
    expect(summary?.progressAnchor).toEqual(anchor);
    expect(summary?.lastSentenceIndex).toBe(2);
    expect((await getDocument(doc.id))?.lastSentenceIndex).toBe(2);

    // rebuild：句首插入一句造成 index 位移，錨點仍恢復原句（index 2 → 3）
    const inserted: SentenceItem = {
      id: 's-inserted',
      blockId: doc.blocks[0].id,
      index: 0,
      text: '插入的開場句。',
      lang: 'zh',
      role: 'body',
      isBlockEnd: false,
      estimatedSeconds: 1,
    };
    const rebuilt: DocumentRecord = {
      ...doc,
      sentences: [inserted, ...doc.sentences].map((s, i) => ({ ...s, index: i })),
      lastSentenceIndex: 2,
      progressAnchor: anchor,
    };
    await saveDocument(rebuilt);
    const restored = await getDocument(doc.id);
    expect(restored?.lastSentenceIndex).toBe(3);
    expect(restored?.sentences[3].id).toBe(doc.sentences[2].id);
    const summaryAfter = (await listSummaries()).find((d) => d.id === doc.id);
    expect(summaryAfter?.lastSentenceIndex).toBe(3);
    expect(summaryAfter?.progressAnchor).toEqual(anchor);
  });

  it('設定只補缺省（Q-19）：已存 false/空字串保留，缺漏補預設，版號 1', async () => {
    const filled = fillSettingsDefaults({
      aiAssistEnabled: false,
      zhDialogueVoiceName: '',
      fontSizePx: 22,
      readingOptions: { 'speech.normalize': false },
    });
    expect(filled.settingsVersion).toBe(1);
    expect(filled.aiAssistEnabled).toBe(false);
    expect(filled.zhDialogueVoiceName).toBe('');
    expect(filled.fontSizePx).toBe(22);
    expect(filled.readingOptions['speech.normalize']).toBe(false);
    expect(filled.readingOptions['bible.expandRefs']).toBe(true);
    expect(filled.theme).toBe(DEFAULT_SETTINGS.theme);

    const settings: UserSettings = {
      ...DEFAULT_SETTINGS,
      fontSizePx: 22,
      aiAssistEnabled: false,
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
    expect(loaded.aiAssistEnabled).toBe(false);
    expect(loaded.mixedLangMode).toBe('document_primary');
    expect(loaded.readingOptions['bible.skipCitations']).toBe(true);
    expect(loaded.settingsVersion).toBe(1);

    await saveSettings(DEFAULT_SETTINGS);
    const restored = await getSettings();
    expect(restored.fontSizePx).toBe(DEFAULT_SETTINGS.fontSizePx);
    expect(restored.aiAssistEnabled).toBe(DEFAULT_SETTINGS.aiAssistEnabled);
  });
});
