import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type {
  ProgressAnchor,
  TemplateFingerprintRecord,
} from '@reader/shared';
import type { DocumentSummary, FullDocument } from '../../domain/types';
import { resolveProgressAnchor } from '../../domain/progress-anchor';
import type { UserSettings } from '../../types/settings';
import {
  canonicalizeGlyphMapEntry,
  mergeGlyphMapEntries,
  resolveGlyphMapUpsert,
  type GlyphMapUpsertOutcome,
} from '../../core/glyph-map';
import {
  CURRENT_SCHEMA_VERSION,
  type AudioCacheEntry,
  type BookmarkRecord,
  type GlyphMapEntry,
  type LexiconEntry,
  type SourceBlobRecord,
  type TombstoneRecord,
} from '../../types/storage';
import { broadcastDocChange } from './broadcast';
import {
  mergeDocuments,
  revOf,
  type DocMergeOptions,
  type DocWriteOrigin,
} from './doc-merge';
import { classifyStorageError, StorageError } from './errors';

export type { DocWriteOrigin } from './doc-merge';
import {
  deriveSummary,
  fillSettingsDefaults,
  validateAudioEntry,
  validateBookmark,
  validateFullDocument,
  validateGlyphMapEntry,
  validateLexiconEntry,
  validateSettings,
  validateSource,
  validateSummary,
  validateTemplate,
  validateTombstone,
} from './schema';

/**
 * adapters/db repository（S2 新儲存層，架構書 v2 §9）：
 * 十 store 兩層模型——summaries（書架只讀）＋documents（開書載入）同交易寫入，
 * sources／audioCache／settings／templates／lexicon／tombstones／bookmarks（F2）／
 * glyphMap（F3 PUA 對映）。
 * 乾淨重設（Q-14/D-06）：新 DB 名稱＋schemaVersion 1 起，舊 reader-db 不遷移、不雙讀雙寫；
 * F2 升版 2 只增 bookmarks store、F3 升版 3 只增 glyphMap store，
 * 既有書架資料原地保留。
 * 刪除寫 tombstone 長期保留（C-166/D-07）；背景寫入查 tombstone，命中丟棄不復活。
 * audioCache LRU 以複合索引 key cursor 只讀 metadata（lastAccessedAt+byteLength），
 * 不全表載入 Blob（P24）。所有錯誤經 classifyStorageError 分類。
 */

interface ReaderDB extends DBSchema {
  summaries: { key: string; value: DocumentSummary };
  documents: { key: string; value: FullDocument };
  sources: {
    key: string;
    value: SourceBlobRecord;
    indexes: { 'by-documentId': string };
  };
  audioCache: {
    key: string;
    value: AudioCacheEntry;
    indexes: {
      // 複合索引：key cursor 的 key 即 [lastAccessedAt, byteLength] metadata，免載 Blob
      'by-lastAccessedAt': [number, number];
      'by-documentId': string;
    };
  };
  settings: { key: 'user'; value: UserSettings };
  templates: { key: string; value: TemplateFingerprintRecord };
  lexicon: { key: string; value: LexiconEntry };
  tombstones: { key: string; value: TombstoneRecord };
  bookmarks: {
    key: string;
    value: BookmarkRecord;
    indexes: { 'by-documentId': string };
  };
  glyphMap: { key: string; value: GlyphMapEntry };
}

export const DB_NAME = 'text-reader-db';

let dbPromise: Promise<IDBPDatabase<ReaderDB>> | null = null;

function getDb(): Promise<IDBPDatabase<ReaderDB>> {
  if (!dbPromise) {
    dbPromise = openDB<ReaderDB>(DB_NAME, CURRENT_SCHEMA_VERSION, {
      upgrade(db, oldVersion) {
        if (oldVersion < 1) {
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
        }
        if (oldVersion < 2) {
          // F2 書籤：只增 store，既有書架資料原地保留（能力 superset）
          const bookmarks = db.createObjectStore('bookmarks', { keyPath: 'id' });
          bookmarks.createIndex('by-documentId', 'documentId');
        }
        if (oldVersion < 3) {
          // F3 PUA 對映表：只增 store（鍵=字體名+碼點），既有書架原地保留
          db.createObjectStore('glyphMap', { keyPath: 'key' });
        }
      },
      blocking(_currentVersion, _blockedVersion, event) {
        // 他分頁欲升版時主動讓出舊連線，避免多頁籤升版永久卡在 loading
        (event.target as IDBDatabase | null)?.close();
        dbPromise = null;
      },
      terminated() {
        // 瀏覽器異常回收連線後清空快取，下次存取可自動重連
        dbPromise = null;
      },
    }).catch((err: unknown) => {
      dbPromise = null;
      throw new StorageError(
        'open_failed',
        classifyStorageError(err).message,
        err,
      );
    });
  }
  return dbPromise;
}

/** 多 store 交易原子性：任一步驟失敗（含同步 clone 錯誤）明確 abort，整筆 rollback */
async function withTx<T>(
  tx: { done: Promise<void>; abort: () => void },
  op: () => Promise<T>,
): Promise<T> {
  try {
    const result = await op();
    await tx.done;
    return result;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // 交易可能已完成/中止，忽略
    }
    await tx.done.catch(() => undefined);
    throw err;
  }
}

/** 統一錯誤邊界：所有 repository 操作失敗皆分類為 StorageError */
async function guard<T>(op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (err) {
    throw classifyStorageError(err);
  }
}

// ── 文件兩層 ────────────────────────────────────────────────────────────────

/** 書架只讀摘要層（不載 blocks/sentences），依更新時間新到舊 */
export async function listSummaries(): Promise<DocumentSummary[]> {
  return guard(async () => {
    const db = await getDb();
    const raw = await db.getAll('summaries');
    return raw
      .map((item) => validateSummary(item))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  });
}

/**
 * 開書載完整文件；進度以摘要層語意錨點為權威恢復 index（C-165）。
 * 已刪除（tombstone）或不存在回傳 undefined。
 */
export async function getDocument(id: string): Promise<FullDocument | undefined> {
  return guard(async () => {
    const db = await getDb();
    const tx = db.transaction(['documents', 'summaries', 'tombstones'], 'readonly');
    const [rawDoc, rawSummary, tombstone] = await Promise.all([
      tx.objectStore('documents').get(id),
      tx.objectStore('summaries').get(id),
      tx.objectStore('tombstones').get(id),
    ]);
    await tx.done;
    if (tombstone || !rawDoc) return undefined;
    const doc = validateFullDocument(rawDoc);
    const summary = rawSummary ? validateSummary(rawSummary) : undefined;
    const anchor = summary?.progressAnchor ?? doc.progressAnchor;
    const index = resolveProgressAnchor(
      doc,
      anchor,
      summary?.lastSentenceIndex ?? doc.lastSentenceIndex,
    );
    return {
      ...doc,
      lastSentenceIndex: index,
      ...(anchor ? { progressAnchor: anchor } : {}),
    };
  });
}

export interface UpdateDocumentOptions extends DocMergeOptions {
  /**
   * 寫入者基底版本（CAS）：省略時取 doc.rev（舊文件無 rev 視為 0）。
   * 與 IDB 現行 rev 不符時同交易重讀並欄位級 merge（doc-merge），
   * 不做 last-write-wins 覆蓋。
   */
  expectedRev?: number;
  /** 寫入來源（merge 欄位所有權判定）；預設 'user' */
  origin?: DocWriteOrigin;
  /**
   * 意圖性整體覆蓋（匯入覆蓋等）：跳過 merge、以 incoming 為準，
   * rev 仍單調遞增（max(現行, incoming)+1）。進度亦以 incoming 為準。
   */
  force?: boolean;
  /**
   * 意圖性結構替換（full 重新分析／還原規則／還原快照）：跳過 merge、
   * 接受 incoming 結構與清除資產，但仍保留摘要層現行進度。
   */
  replaceDocument?: boolean;
}

export type UpdateDocumentResult =
  | { status: 'saved'; doc: FullDocument; rev: number; merged: boolean }
  | { status: 'deleted' };

/**
 * updateDoc 統一寫入入口（O3）：全部全文件寫入（使用者編輯/AI 背景/
 * 分段續載/匯入/重新分析）皆經此，禁止繞過直寫 documents store。
 * IDB 同交易內：查 tombstone（命中丟棄不復活 C-166）→ 重讀現行
 * 文件與摘要 → CAS 檢查 expectedRev：相符直接寫入、rev+1；
 * 不符欄位級 merge（AI 決策合併、不覆蓋使用者進度/編輯，見
 * doc-merge）後 rev=現行+1。進度以摘要層錨點為權威（C-165）：
 * 非 force 寫入一律保留現行摘要進度，全文件快照的舊進度不回滾。
 * 成功後 BroadcastChannel 廣播 doc-updated（跨分頁同步）。
 */
export async function updateDocument(
  doc: FullDocument,
  options: UpdateDocumentOptions = {},
): Promise<UpdateDocumentResult> {
  const result = await guard(async () => {
    const db = await getDb();
    const tx = db.transaction(['summaries', 'documents', 'tombstones'], 'readwrite');
    return withTx(tx, async (): Promise<UpdateDocumentResult> => {
      const tombstone = await tx.objectStore('tombstones').get(doc.id);
      if (tombstone) return { status: 'deleted' };
      const [rawStored, rawSummary] = await Promise.all([
        tx.objectStore('documents').get(doc.id),
        tx.objectStore('summaries').get(doc.id),
      ]);
      const stored = rawStored ? validateFullDocument(rawStored) : undefined;
      const storedRev = revOf(stored);
      const expectedRev = options.expectedRev ?? revOf(doc);
      const origin = options.origin ?? 'user';
      let merged = false;
      let next: FullDocument;
      if (!stored || options.force || options.replaceDocument) {
        next = { ...doc };
      } else if (expectedRev === storedRev) {
        next = { ...doc };
      } else {
        next = mergeDocuments(stored, doc, origin, options);
        merged = true;
      }
      // 進度權威在摘要層：非 force 且已有摘要時保留現行進度，
      // 避免舊快照（AI 背景/他分頁）把進度回滾。
      if (!options.force && rawSummary) {
        const summary = validateSummary(rawSummary);
        next = { ...next, lastSentenceIndex: summary.lastSentenceIndex };
        if (summary.progressAnchor) next.progressAnchor = summary.progressAnchor;
        else delete next.progressAnchor;
      }
      const rev = Math.max(storedRev, revOf(doc)) + 1;
      next = { ...next, rev };
      await tx.objectStore('summaries').put(deriveSummary(next));
      await tx.objectStore('documents').put(next);
      return { status: 'saved', doc: next, rev, merged };
    });
  });
  if (result.status === 'saved') {
    broadcastDocChange({ type: 'doc-updated', docId: doc.id, rev: result.rev });
  }
  return result;
}

/**
 * 相容包裝（既有呼叫端/測試）：語意同 updateDocument 預設
 * （origin='user'、CAS+merge），回傳是否落盤。新程式碼應直接用
 * updateDocument 取回實際落盤文件（含新 rev/merge 結果）同步狀態。
 */
export async function saveDocument(doc: FullDocument): Promise<boolean> {
  const result = await updateDocument(doc);
  return result.status === 'saved';
}

/**
 * 進度只寫摘要層（語意錨點＋index 快取，C-165），不觸碰完整文件。
 * 摘要不存在或已刪除時 no-op（背景寫入不復活）。
 */
export async function updateDocumentProgress(
  id: string,
  anchor: ProgressAnchor | undefined,
  lastSentenceIndex: number,
): Promise<void> {
  return guard(async () => {
    const db = await getDb();
    const tx = db.transaction(['summaries', 'tombstones'], 'readwrite');
    return withTx(tx, async () => {
    const tombstone = await tx.objectStore('tombstones').get(id);
    if (!tombstone) {
      const summary = await tx.objectStore('summaries').get(id);
      if (summary) {
        const next: DocumentSummary = {
          ...validateSummary(summary),
          lastSentenceIndex,
          updatedAt: new Date().toISOString(),
        };
        if (anchor) next.progressAnchor = anchor;
        else delete next.progressAnchor;
        await tx.objectStore('summaries').put(next);
      }
    }
    });
  });
}

/**
 * 刪除級聯單交易：摘要／完整文件／原始檔／音訊／書籤全刪＋寫 tombstone（長期保留 D-07）。
 * 不刪 templates／lexicon／settings（既有能力 C-146）。
 */
export async function deleteDocument(id: string): Promise<void> {
  await guard(async () => {
    const db = await getDb();
    const tx = db.transaction(
      ['summaries', 'documents', 'sources', 'audioCache', 'tombstones', 'bookmarks'],
      'readwrite',
    );
    return withTx(tx, async () => {
    await tx.objectStore('tombstones').put({ documentId: id, deletedAt: Date.now() });
    await tx.objectStore('summaries').delete(id);
    await tx.objectStore('documents').delete(id);
    for (const storeName of ['sources', 'audioCache', 'bookmarks'] as const) {
      const index = tx.objectStore(storeName).index('by-documentId');
      let cursor = await index.openCursor(IDBKeyRange.only(id));
      while (cursor) {
        await cursor.delete();
        cursor = await cursor.continue();
      }
    }
    });
  });
  // O3 跨分頁：他分頁關閉已刪文件並重載書架
  broadcastDocChange({ type: 'doc-deleted', docId: id });
}

export async function isTombstoned(documentId: string): Promise<boolean> {
  return guard(async () => {
    const db = await getDb();
    const raw = await db.get('tombstones', documentId);
    if (raw) validateTombstone(raw);
    return Boolean(raw);
  });
}

// ── 原始檔 sources ──────────────────────────────────────────────────────────

/** 已刪除文件不接受原始檔背景寫入（回傳 false） */
export async function saveSource(record: SourceBlobRecord): Promise<boolean> {
  return guard(async () => {
    const db = await getDb();
    const tx = db.transaction(['sources', 'tombstones'], 'readwrite');
    return withTx(tx, async () => {
      const tombstone = await tx.objectStore('tombstones').get(record.documentId);
      if (tombstone) return false;
      await tx.objectStore('sources').put(record);
      return true;
    });
  });
}

export async function getSourceByDocumentId(
  documentId: string,
): Promise<SourceBlobRecord | undefined> {
  return guard(async () => {
    const db = await getDb();
    const raw = await db.getFromIndex('sources', 'by-documentId', documentId);
    return raw ? validateSource(raw) : undefined;
  });
}

export async function getSourcesUsage(): Promise<{ bytes: number; count: number }> {
  return guard(async () => {
    const db = await getDb();
    const tx = db.transaction('sources', 'readonly');
    let bytes = 0;
    let count = 0;
    let cursor = await tx.store.openCursor();
    while (cursor) {
      bytes += validateSource(cursor.value).byteLength;
      count += 1;
      cursor = await cursor.continue();
    }
    await tx.done;
    return { bytes, count };
  });
}

/**
 * 清除全部原始檔，並於同一交易移除兩層的 sourceId（不誤覆寫內容）。
 * O3：受影響文件 rev+1（舊快照寫入將走 merge、不會把 sourceId 寫回），
 * 交易後逐本廣播 doc-updated。
 */
export async function clearAllSources(): Promise<void> {
  const changed = await guard(async () => {
    const db = await getDb();
    const tx = db.transaction(['sources', 'summaries', 'documents'], 'readwrite');
    return withTx(tx, async () => {
    await tx.objectStore('sources').clear();
    const affected = new Map<string, number>();
    for (const storeName of ['summaries', 'documents'] as const) {
      let cursor = await tx.objectStore(storeName).openCursor();
      while (cursor) {
        if (cursor.value.sourceId) {
          const next = { ...cursor.value };
          delete next.sourceId;
          next.rev = revOf(cursor.value) + 1;
          affected.set(cursor.value.id, next.rev);
          await cursor.update(next);
        }
        cursor = await cursor.continue();
      }
    }
    return [...affected.entries()].map(([docId, rev]) => ({ docId, rev }));
    });
  });
  for (const { docId, rev } of changed) {
    broadcastDocChange({ type: 'doc-updated', docId, rev });
  }
}

export async function requestPersistentStorage(): Promise<boolean> {
  if (typeof navigator === 'undefined' || typeof navigator.storage?.persist !== 'function') {
    return false;
  }
  try {
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

// ── 範本 templates／詞典 lexicon ────────────────────────────────────────────

export async function listTemplates(): Promise<TemplateFingerprintRecord[]> {
  return guard(async () => {
    const db = await getDb();
    const items = await db.getAll('templates');
    return items
      .map((item) => validateTemplate(item))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  });
}

export async function saveTemplate(record: TemplateFingerprintRecord): Promise<void> {
  await guard(async () => {
    const db = await getDb();
    await db.put('templates', record);
  });
  broadcastDocChange({ type: 'templates-updated' });
}

export async function deleteTemplate(id: string): Promise<void> {
  await guard(async () => {
    const db = await getDb();
    await db.delete('templates', id);
  });
  broadcastDocChange({ type: 'templates-updated' });
}

export async function clearTemplates(): Promise<void> {
  await guard(async () => {
    const db = await getDb();
    await db.clear('templates');
  });
  broadcastDocChange({ type: 'templates-updated' });
}

export async function listLexicon(): Promise<LexiconEntry[]> {
  return guard(async () => {
    const db = await getDb();
    const items = await db.getAll('lexicon');
    return items.map((item) => validateLexiconEntry(item));
  });
}

export async function saveLexiconEntry(entry: LexiconEntry): Promise<void> {
  await guard(async () => {
    const db = await getDb();
    await db.put('lexicon', entry);
  });
  broadcastDocChange({ type: 'lexicon-updated' });
}

export async function deleteLexiconEntry(id: string): Promise<void> {
  await guard(async () => {
    const db = await getDb();
    await db.delete('lexicon', id);
  });
  broadcastDocChange({ type: 'lexicon-updated' });
}

export async function clearLexicon(): Promise<void> {
  await guard(async () => {
    const db = await getDb();
    await db.clear('lexicon');
  });
  broadcastDocChange({ type: 'lexicon-updated' });
}

// ── 音訊快取 audioCache（cursor metadata LRU） ──────────────────────────────

export async function getAudio(key: string): Promise<AudioCacheEntry | undefined> {
  return guard(async () => {
    const db = await getDb();
    const raw = await db.get('audioCache', key);
    if (!raw) return undefined;
    const entry = validateAudioEntry(raw);
    const updated: AudioCacheEntry = { ...entry, lastAccessedAt: Date.now() };
    // LRU 觸碰走 best-effort：磁碟滿或交易競爭時仍回傳已讀到的快取音訊
    try {
      await db.put('audioCache', updated);
      return updated;
    } catch {
      return entry;
    }
  });
}

/**
 * 寫入音訊並以 LRU 淘汰至 limitBytes：key cursor 走複合索引，
 * 只讀 [lastAccessedAt, byteLength] metadata 與主鍵，不載入任何 Blob。
 * 已刪除文件丟棄寫入（回傳 false，不復活）。剛寫入者除非為唯一一筆不淘汰（既有語意）。
 */
/**
 * 音訊快取存在探測（F3 預載估算）：readonly getKey，不載入 Blob、
 * 不觸碰 lastAccessedAt（估算本身不應改變 LRU 淘汰順序）。
 */
export async function hasAudio(key: string): Promise<boolean> {
  return guard(async () => {
    const db = await getDb();
    const found = await db.getKey('audioCache', key);
    return found !== undefined;
  });
}

export async function putAudio(entry: AudioCacheEntry, limitBytes: number): Promise<boolean> {
  return guard(async () => {
    const db = await getDb();
    const tx = db.transaction(['audioCache', 'tombstones'], 'readwrite');
    return withTx(tx, async () => {
      const tombstone = await tx.objectStore('tombstones').get(entry.documentId);
      if (tombstone) return false;
      const store = tx.objectStore('audioCache');

      // 先騰出空間再寫入，避免寫入瞬間超過儲存配額上限
      const metas: Array<{ key: string; byteLength: number }> = [];
      let cursor = await store.index('by-lastAccessedAt').openKeyCursor();
      while (cursor) {
        if (cursor.primaryKey !== entry.key) {
          metas.push({ key: cursor.primaryKey, byteLength: cursor.key[1] });
        }
        cursor = await cursor.continue();
      }
      let totalBytes = metas.reduce((sum, item) => sum + item.byteLength, 0) + entry.byteLength;
      for (const item of metas) {
        if (totalBytes <= limitBytes) break;
        await store.delete(item.key);
        totalBytes -= item.byteLength;
      }
      if (limitBytes <= 0 || (entry.byteLength > limitBytes && metas.length === 0)) {
        // 單筆即超限時不寫入死撐配額
        if (entry.byteLength > limitBytes) return true;
      }
      await store.put(entry);
      return true;
    });
  });
}

export async function getCacheUsage(): Promise<{ bytes: number; count: number }> {
  return guard(async () => {
    const db = await getDb();
    const tx = db.transaction('audioCache', 'readonly');
    let bytes = 0;
    let count = 0;
    let cursor = await tx.store.index('by-lastAccessedAt').openKeyCursor();
    while (cursor) {
      bytes += cursor.key[1];
      count += 1;
      cursor = await cursor.continue();
    }
    await tx.done;
    return { bytes, count };
  });
}

export async function clearAudioCache(): Promise<void> {
  return guard(async () => {
    const db = await getDb();
    await db.clear('audioCache');
  });
}

export async function getCachedDocumentIds(): Promise<Set<string>> {
  return guard(async () => {
    const db = await getDb();
    const ids = new Set<string>();
    const tx = db.transaction('audioCache', 'readonly');
    let cursor = await tx.store.index('by-documentId').openKeyCursor();
    while (cursor) {
      ids.add(cursor.key);
      cursor = await cursor.continue();
    }
    await tx.done;
    return ids;
  });
}

// ── 書籤 bookmarks（F2）────────────────────────────────────────────────────

/** 文件內書籤清單（建立時間先後；文件位置排序由 app/bookmarks 衍生） */
export async function listBookmarks(documentId: string): Promise<BookmarkRecord[]> {
  return guard(async () => {
    const db = await getDb();
    const raw = await db.getAllFromIndex('bookmarks', 'by-documentId', documentId);
    return raw
      .map((item) => validateBookmark(item))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  });
}

/** 已刪除文件不接受書籤寫入（回傳 false，不復活；比照背景寫入紀律 C-166） */
export async function saveBookmark(record: BookmarkRecord): Promise<boolean> {
  const saved = await guard(async () => {
    const db = await getDb();
    const tx = db.transaction(['bookmarks', 'tombstones'], 'readwrite');
    return withTx(tx, async () => {
      const tombstone = await tx.objectStore('tombstones').get(record.documentId);
      if (tombstone) return false;
      await tx.objectStore('bookmarks').put(record);
      return true;
    });
  });
  if (saved) broadcastDocChange({ type: 'bookmarks-updated', docId: record.documentId });
  return saved;
}

export async function deleteBookmark(id: string): Promise<void> {
  const deletedDocId = await guard(async () => {
    const db = await getDb();
    const tx = db.transaction('bookmarks', 'readwrite');
    return withTx(tx, async () => {
      const existing = await tx.store.get(id);
      await tx.store.delete(id);
      return existing ? validateBookmark(existing).documentId : undefined;
    });
  });
  broadcastDocChange({
    type: 'bookmarks-updated',
    ...(deletedDocId ? { docId: deletedDocId } : {}),
  });
}

// ── PUA 對映 glyphMap（F3）─────────────────────────────────────────────────

interface GlyphMapStoreLike {
  getAll: () => Promise<unknown[]>;
  delete: (key: string) => Promise<void>;
  put: (entry: GlyphMapEntry) => Promise<unknown>;
}

function sameGlyphMapEntries(
  raw: readonly GlyphMapEntry[],
  merged: readonly GlyphMapEntry[],
): boolean {
  if (raw.length !== merged.length) return false;
  const byKey = new Map(raw.map((e) => [e.key, e]));
  if (byKey.size !== raw.length) return false;
  for (const m of merged) {
    const r = byKey.get(m.key);
    if (
      !r ||
      r.fontName !== m.fontName ||
      r.codePoint !== m.codePoint ||
      r.value !== m.value ||
      r.confidence !== m.confidence ||
      r.source !== m.source ||
      r.updatedAt !== m.updatedAt ||
      r.contested?.value !== m.contested?.value ||
      r.contested?.confidence !== m.contested?.confidence ||
      r.contested?.source !== m.contested?.source
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 舊鍵遷移（EUDC 家族合併）：store 內 tte 生成名鍵 canonical 化為 eudc、
 * 同碼點多鍵經衝突裁決合一、降級清單條目移除；有實質欄位變更才落盤重寫。
 * 回傳遷移後全部條目。呼叫端須在 readwrite 交易內。
 */
async function migrateGlyphMapStore(
  store: GlyphMapStoreLike,
): Promise<GlyphMapEntry[]> {
  const raw = (await store.getAll()).map((item) => validateGlyphMapEntry(item));
  const merged = mergeGlyphMapEntries(raw);
  if (!sameGlyphMapEntries(raw, merged)) {
    for (const entry of raw) await store.delete(entry.key);
    for (const entry of merged) await store.put(entry);
  }
  return merged;
}

/** 全部對映紀錄：先 readonly 讀取，僅在真需舊鍵遷移時才開 readwrite 寫回。 */
export async function listGlyphMapEntries(): Promise<GlyphMapEntry[]> {
  return guard(async () => {
    const db = await getDb();
    const raw = (await db.getAll('glyphMap')).map((item) =>
      validateGlyphMapEntry(item),
    );
    const merged = mergeGlyphMapEntries(raw);
    if (sameGlyphMapEntries(raw, merged)) return merged;
    const tx = db.transaction('glyphMap', 'readwrite');
    return withTx(tx, () => migrateGlyphMapStore(tx.store));
  });
}

export interface GlyphMapUpsertResult {
  key: string;
  outcome: GlyphMapUpsertOutcome;
  entry: GlyphMapEntry;
}

/**
 * 批次 upsert（單交易）：先舊鍵遷移，incoming canonical 化（降級清單
 * 不寫表），同鍵衝突依 core/glyph-map 裁決（異值達門檻標記 contested
 * 停止自動套用、使用者確認清除），回傳逐筆結果供呼叫端統計／提示。
 * 刪除文件不刪對映（知識資產）。
 */
export async function upsertGlyphMapEntries(
  entries: readonly GlyphMapEntry[],
): Promise<GlyphMapUpsertResult[]> {
  const results = await guard(async () => {
    const db = await getDb();
    const tx = db.transaction('glyphMap', 'readwrite');
    return withTx(tx, async () => {
      const current = new Map(
        (await migrateGlyphMapStore(tx.store)).map((e) => [e.key, e]),
      );
      const out: GlyphMapUpsertResult[] = [];
      for (const rawIncoming of entries) {
        const incoming = canonicalizeGlyphMapEntry(rawIncoming);
        if (!incoming) {
          out.push({
            key: rawIncoming.key,
            outcome: 'kept',
            entry: rawIncoming,
          });
          continue;
        }
        const { entry, outcome } = resolveGlyphMapUpsert(
          current.get(incoming.key),
          incoming,
        );
        if (
          outcome === 'inserted' ||
          outcome === 'replaced' ||
          outcome === 'contested'
        ) {
          await tx.store.put(entry);
          current.set(entry.key, entry);
        }
        out.push({ key: incoming.key, outcome, entry });
      }
      return out;
    });
  });
  if (
    results.some(
      (r) =>
        r.outcome === 'inserted' ||
        r.outcome === 'replaced' ||
        r.outcome === 'contested',
    )
  ) {
    broadcastDocChange({ type: 'glyphmap-updated' });
  }
  return results;
}

// ── 設定 settings（只補缺省，Q-19） ─────────────────────────────────────────

export async function getSettings(): Promise<UserSettings> {
  return guard(async () => {
    const db = await getDb();
    const raw = await db.get('settings', 'user');
    const filled = fillSettingsDefaults(raw ? validateSettings(raw) : undefined);
    // 補齊後與已存形狀不同（缺欄位或版號舊）才開單交易重讀寫回，避免覆蓋並發 saveSettings
    if (raw && JSON.stringify(raw) !== JSON.stringify(filled)) {
      const tx = db.transaction('settings', 'readwrite');
      return withTx(tx, async () => {
        const latest = await tx.store.get('user');
        const next = fillSettingsDefaults(latest ? validateSettings(latest) : undefined);
        if (latest && JSON.stringify(latest) !== JSON.stringify(next)) {
          await tx.store.put(next, 'user');
        }
        return next;
      });
    }
    return filled;
  });
}

export async function saveSettings(settings: UserSettings): Promise<void> {
  await guard(async () => {
    const db = await getDb();
    await db.put('settings', settings, 'user');
  });
  broadcastDocChange({ type: 'settings-updated' });
}

// ── S8 書架匯出/匯入（C-163/C-164）────────────────────────────────────────

export interface LibrarySnapshot {
  documents: FullDocument[];
  settings: UserSettings;
  lexicon: LexiconEntry[];
  templates: TemplateFingerprintRecord[];
  /** F2：全部書籤（已刪除文件的書籤不匯出） */
  bookmarks: BookmarkRecord[];
  /** F3：全部 PUA 對映紀錄（跨文件知識資產，隨書架匯出可選攜帶） */
  glyphMapEntries: GlyphMapEntry[];
}

/**
 * 匯出快照：單一唯讀交易讀全部書架資產（文件/設定/詞典/範本/書籤）。
 * 進度以摘要層語意錨點為權威併入完整文件（同 getDocument）；
 * 原始檔與音訊快取不讀（匯出不含，Q-16）。已刪除文件不匯出。
 */
export async function readLibraryForExport(): Promise<LibrarySnapshot> {
  return guard(async () => {
    const db = await getDb();
    const tx = db.transaction(
      ['summaries', 'documents', 'settings', 'templates', 'lexicon', 'tombstones', 'bookmarks', 'glyphMap'],
      'readonly',
    );
    const [rawDocs, rawSummaries, rawSettings, rawTemplates, rawLexicon, tombstones, rawBookmarks, rawGlyphMap] =
      await Promise.all([
        tx.objectStore('documents').getAll(),
        tx.objectStore('summaries').getAll(),
        tx.objectStore('settings').get('user'),
        tx.objectStore('templates').getAll(),
        tx.objectStore('lexicon').getAll(),
        tx.objectStore('tombstones').getAllKeys(),
        tx.objectStore('bookmarks').getAll(),
        tx.objectStore('glyphMap').getAll(),
      ]);
    await tx.done;
    const tombstoned = new Set(tombstones);
    const summaryById = new Map(
      rawSummaries.map((s) => {
        const summary = validateSummary(s);
        return [summary.id, summary] as const;
      }),
    );
    const documents = rawDocs
      .map((raw) => validateFullDocument(raw))
      .filter((doc) => !tombstoned.has(doc.id))
      .map((doc) => {
        const summary = summaryById.get(doc.id);
        const anchor = summary?.progressAnchor ?? doc.progressAnchor;
        const index = resolveProgressAnchor(
          doc,
          anchor,
          summary?.lastSentenceIndex ?? doc.lastSentenceIndex,
        );
        return {
          ...doc,
          lastSentenceIndex: index,
          ...(anchor ? { progressAnchor: anchor } : {}),
        };
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return {
      documents,
      settings: fillSettingsDefaults(rawSettings ? validateSettings(rawSettings) : undefined),
      lexicon: rawLexicon.map((item) => validateLexiconEntry(item)),
      templates: rawTemplates.map((item) => validateTemplate(item)),
      bookmarks: rawBookmarks
        .map((item) => validateBookmark(item))
        .filter((bookmark) => !tombstoned.has(bookmark.documentId))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      // 匯出 canonical 化（tte→eudc 合併、降級條目不帶出；唯讀交易不落盤遷移）
      glyphMapEntries: mergeGlyphMapEntries(
        rawGlyphMap.map((item) => validateGlyphMapEntry(item)),
      ),
    };
  });
}

export interface LibraryImportInput {
  /** 已勾選的文件（按書覆蓋：同 id 取代既有文件＋摘要） */
  documents: FullDocument[];
  /** null＝未勾選設定，不取代目前設定 */
  settings: Partial<UserSettings> | null;
  /** 未勾選時傳空陣列，不動既有詞典 */
  lexicon: LexiconEntry[];
  /** 未勾選時傳空陣列，不動既有範本 */
  templates: TemplateFingerprintRecord[];
  /**
   * F2 勾選書的書籤（隨書覆蓋：勾選書既有書籤全數取代為此清單中
   * 該書的書籤，未勾選書不動）；null＝舊備份無書籤欄位，不動任何
   * 既有書籤（與「備份明示零書籤」區分，能力 superset）。
   */
  bookmarks: BookmarkRecord[] | null;
  /**
   * F3 PUA 對映紀錄（勾選匯入時傳入；未勾選或舊備份無欄位傳空陣列，
   * 不動既有對映）。合併走衝突裁決（不整表覆蓋、不刪既有）。
   */
  glyphMapEntries?: GlyphMapEntry[];
}

export interface LibraryImportResult {
  documents: FullDocument[];
  settings: UserSettings;
  lexicon: LexiconEntry[];
  templates: TemplateFingerprintRecord[];
  /** 同 id 覆蓋既有文件的本數（使用者勾選匯入的意圖，取代 D-07 另存新 id） */
  overwrittenDocumentCount: number;
  /** tombstone 同 id 被勾選匯入而復活的本數 */
  revivedDocumentCount: number;
  overwrittenLexiconCount: number;
  overwrittenTemplateCount: number;
  /** 實際寫入的書籤數（舊備份 null 時為 0，既有書籤未動） */
  bookmarkCount: number;
  /** F3 實際寫入（新增或勝出覆寫）的對映數 */
  glyphMapWrittenCount: number;
  /** F3 同鍵異值弱證據、保留既有（未被備份覆寫）的對映數 */
  glyphMapConflictKeptCount: number;
  /** 同鍵異值達門檻、標記 contested 待使用者確認的對映數 */
  glyphMapContestedCount: number;
}

/** 匯入預覽用：現有書架 id 與 tombstone id（標示覆蓋/復活） */
export async function getLibraryImportState(): Promise<{
  existingDocumentIds: string[];
  tombstonedDocumentIds: string[];
}> {
  return guard(async () => {
    const db = await getDb();
    const [summaryKeys, tombstoneKeys] = await Promise.all([
      db.getAllKeys('summaries'),
      db.getAllKeys('tombstones'),
    ]);
    return {
      existingDocumentIds: summaryKeys.map(String),
      tombstonedDocumentIds: tombstoneKeys.map(String),
    };
  });
}

/**
 * 匯入寫入：單一交易全有全無，只寫入勾選項目。
 * 文件按書覆蓋（同 id 文件＋摘要同交易取代、進度以備份為準）；
 * 書籤隨書覆蓋（勾選書書籤取代、未勾選不動；舊備份無欄位不動）；
 * tombstone 同 id 被勾選匯入視為使用者意圖復活，清除 tombstone。
 * 詞典/範本同 id 覆蓋；settings 為 null 時不動目前設定。
 * （使用者 2027-01-01 新指示取代 D-07 另存新 id。）
 */
export async function importLibraryData(
  input: LibraryImportInput,
): Promise<LibraryImportResult> {
  const result = await guard(async () => {
    const db = await getDb();
    const tx = db.transaction(
      ['summaries', 'documents', 'sources', 'settings', 'templates', 'lexicon', 'tombstones', 'bookmarks', 'glyphMap'],
      'readwrite',
    );
    return withTx(tx, async () => {
      const [summaryKeys, tombstoneKeys, lexiconKeys, templateKeys] =
        await Promise.all([
          tx.objectStore('summaries').getAllKeys(),
          tx.objectStore('tombstones').getAllKeys(),
          tx.objectStore('lexicon').getAllKeys(),
          tx.objectStore('templates').getAllKeys(),
        ]);
      const existingDocs = new Set(summaryKeys.map(String));
      const tombstoned = new Set(tombstoneKeys.map(String));
      const existingLexicon = new Set(lexiconKeys.map(String));
      const existingTemplates = new Set(templateKeys.map(String));

      let overwrittenDocumentCount = 0;
      let revivedDocumentCount = 0;
      let writtenBookmarkCount = 0;
      const writtenDocuments: FullDocument[] = [];
      for (const doc of input.documents) {
        if (existingDocs.has(doc.id)) overwrittenDocumentCount += 1;
        if (tombstoned.has(doc.id)) {
          revivedDocumentCount += 1;
          await tx.objectStore('tombstones').delete(doc.id);
        }
        // 備份不含原始檔：覆蓋/復活時清掉舊原始檔，避免與新內容誤配
        const sourceKeys = await tx
          .objectStore('sources')
          .index('by-documentId')
          .getAllKeys(doc.id);
        for (const key of sourceKeys) {
          await tx.objectStore('sources').delete(key);
        }
        // O3：匯入覆蓋為意圖性 force（進度以備份為準），rev 單調遞增
        // （max(現行, 備份)+1；舊備份無 rev 視為 0），舊快照後續寫入走 merge。
        const existing = await tx.objectStore('documents').get(doc.id);
        const written: FullDocument = {
          ...doc,
          rev: Math.max(revOf(existing), revOf(doc)) + 1,
        };
        writtenDocuments.push(written);
        await tx.objectStore('summaries').put(deriveSummary(written));
        await tx.objectStore('documents').put(written);
        if (input.bookmarks !== null) {
          // 書籤隨書覆蓋：先清該書既有書籤，再寫入備份中該書的書籤
          const bookmarkKeys = await tx
            .objectStore('bookmarks')
            .index('by-documentId')
            .getAllKeys(doc.id);
          for (const key of bookmarkKeys) {
            await tx.objectStore('bookmarks').delete(key);
          }
          for (const bookmark of input.bookmarks) {
            if (bookmark.documentId === doc.id) {
              await tx.objectStore('bookmarks').put(bookmark);
              writtenBookmarkCount += 1;
            }
          }
        }
      }
      let overwrittenLexiconCount = 0;
      for (const entry of input.lexicon) {
        if (existingLexicon.has(entry.id)) overwrittenLexiconCount += 1;
        await tx.objectStore('lexicon').put(entry);
      }
      let overwrittenTemplateCount = 0;
      for (const template of input.templates) {
        if (existingTemplates.has(template.id)) overwrittenTemplateCount += 1;
        await tx.objectStore('templates').put(template);
      }
      // F3 對映合併：先舊鍵遷移，衝突裁決（異值達門檻 contested），
      // 不整表覆蓋、不刪既有
      let glyphMapWrittenCount = 0;
      let glyphMapConflictKeptCount = 0;
      let glyphMapContestedCount = 0;
      const glyphStore = tx.objectStore('glyphMap');
      const currentGlyphs = new Map(
        (await migrateGlyphMapStore(glyphStore)).map((e) => [e.key, e]),
      );
      for (const rawIncoming of input.glyphMapEntries ?? []) {
        const incoming = canonicalizeGlyphMapEntry(rawIncoming);
        if (!incoming) continue;
        const { entry, outcome } = resolveGlyphMapUpsert(
          currentGlyphs.get(incoming.key),
          incoming,
          'merge',
        );
        if (outcome === 'inserted' || outcome === 'replaced') {
          await glyphStore.put(entry);
          currentGlyphs.set(entry.key, entry);
          glyphMapWrittenCount += 1;
        } else if (outcome === 'contested') {
          await glyphStore.put(entry);
          currentGlyphs.set(entry.key, entry);
          glyphMapContestedCount += 1;
        } else if (outcome === 'conflict-kept') {
          glyphMapConflictKeptCount += 1;
        }
      }
      let settings: UserSettings;
      if (input.settings) {
        settings = fillSettingsDefaults(validateSettings(input.settings));
        await tx.objectStore('settings').put(settings, 'user');
      } else {
        const raw = await tx.objectStore('settings').get('user');
        settings = fillSettingsDefaults(raw ? validateSettings(raw) : undefined);
      }

      return {
        documents: writtenDocuments,
        settings,
        lexicon: input.lexicon,
        templates: input.templates,
        overwrittenDocumentCount,
        revivedDocumentCount,
        overwrittenLexiconCount,
        overwrittenTemplateCount,
        bookmarkCount: writtenBookmarkCount,
        glyphMapWrittenCount,
        glyphMapConflictKeptCount,
        glyphMapContestedCount,
      };
    });
  });
  for (const doc of result.documents) {
    broadcastDocChange({ type: 'doc-updated', docId: doc.id, rev: revOf(doc) });
  }
  if (input.settings) broadcastDocChange({ type: 'settings-updated' });
  if (input.lexicon.length > 0) broadcastDocChange({ type: 'lexicon-updated' });
  if (input.templates.length > 0) broadcastDocChange({ type: 'templates-updated' });
  if (input.bookmarks !== null && result.documents.length > 0) {
    broadcastDocChange({ type: 'bookmarks-updated' });
  }
  if (result.glyphMapWrittenCount > 0 || result.glyphMapContestedCount > 0) {
    broadcastDocChange({ type: 'glyphmap-updated' });
  }
  return result;
}
