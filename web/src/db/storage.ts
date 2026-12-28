import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import {
  DEFAULT_SETTINGS,
  type AudioCacheEntry,
  type DocumentRecord,
  type UserSettings,
} from '@reader/shared';

interface ReaderDB extends DBSchema {
  documents: {
    key: string;
    value: DocumentRecord;
  };
  audioCache: {
    key: string;
    value: AudioCacheEntry;
    indexes: {
      'by-lastAccessedAt': number;
      'by-documentId': string;
    };
  };
  settings: {
    key: 'user';
    value: UserSettings;
  };
}

let dbPromise: Promise<IDBPDatabase<ReaderDB>> | null = null;

function getDb(): Promise<IDBPDatabase<ReaderDB>> {
  if (!dbPromise) {
    dbPromise = openDB<ReaderDB>('reader-db', 1, {
      upgrade(db) {
        db.createObjectStore('documents', { keyPath: 'id' });
        const cache = db.createObjectStore('audioCache', { keyPath: 'key' });
        cache.createIndex('by-lastAccessedAt', 'lastAccessedAt');
        cache.createIndex('by-documentId', 'documentId');
        db.createObjectStore('settings');
      },
    });
  }
  return dbPromise;
}

export async function listDocuments(): Promise<DocumentRecord[]> {
  const db = await getDb();
  const docs = await db.getAll('documents');
  return docs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function getDocument(id: string): Promise<DocumentRecord | undefined> {
  const db = await getDb();
  return db.get('documents', id);
}

export async function saveDocument(doc: DocumentRecord): Promise<void> {
  const db = await getDb();
  await db.put('documents', doc);
}

export async function updateDocumentProgress(
  id: string,
  lastSentenceIndex: number,
): Promise<void> {
  const db = await getDb();
  const tx = db.transaction('documents', 'readwrite');
  const doc = await tx.store.get(id);
  if (doc) {
    doc.lastSentenceIndex = lastSentenceIndex;
    doc.updatedAt = new Date().toISOString();
    await tx.store.put(doc);
  }
  await tx.done;
}

export async function deleteDocument(id: string): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(['documents', 'audioCache'], 'readwrite');
  await tx.objectStore('documents').delete(id);
  const index = tx.objectStore('audioCache').index('by-documentId');
  let cursor = await index.openCursor(IDBKeyRange.only(id));
  while (cursor) {
    await cursor.delete();
    cursor = await cursor.continue();
  }
  await tx.done;
}

export async function getAudio(key: string): Promise<AudioCacheEntry | undefined> {
  const db = await getDb();
  const tx = db.transaction('audioCache', 'readwrite');
  const entry = await tx.store.get(key);
  if (!entry) {
    await tx.done;
    return undefined;
  }
  entry.lastAccessedAt = Date.now();
  await tx.store.put(entry);
  await tx.done;
  return entry;
}

export async function putAudio(entry: AudioCacheEntry, limitBytes: number): Promise<void> {
  const db = await getDb();
  const tx = db.transaction('audioCache', 'readwrite');
  await tx.store.put(entry);

  // LRU eviction by oldest lastAccessedAt
  const entries = await tx.store.index('by-lastAccessedAt').getAll();
  let totalBytes = entries.reduce((sum, item) => sum + item.byteLength, 0);
  for (const item of entries) {
    if (totalBytes <= limitBytes) break;
    if (item.key === entry.key && entries.length > 1) continue;
    await tx.store.delete(item.key);
    totalBytes -= item.byteLength;
  }
  await tx.done;
}

export async function getCacheUsage(): Promise<{ bytes: number; count: number }> {
  const db = await getDb();
  const entries = await db.getAll('audioCache');
  let bytes = 0;
  for (const item of entries) bytes += item.byteLength;
  return { bytes, count: entries.length };
}

export async function clearAudioCache(): Promise<void> {
  const db = await getDb();
  await db.clear('audioCache');
}

export async function getCachedDocumentIds(): Promise<Set<string>> {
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
}

export async function getSettings(): Promise<UserSettings> {
  const db = await getDb();
  const saved = await db.get('settings', 'user');
  return saved ? { ...DEFAULT_SETTINGS, ...saved } : { ...DEFAULT_SETTINGS };
}

export async function saveSettings(settings: UserSettings): Promise<void> {
  const db = await getDb();
  await db.put('settings', settings, 'user');
}
