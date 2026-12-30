import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import {
  CURRENT_SETTINGS_VERSION,
  DEFAULT_SETTINGS,
  type AudioCacheEntry,
  type DocumentRecord,
  type LexiconEntry,
  type SourceBlobRecord,
  type TemplateFingerprintRecord,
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
  sources: {
    key: string;
    value: SourceBlobRecord;
    indexes: {
      'by-documentId': string;
    };
  };
  templates: {
    key: string;
    value: TemplateFingerprintRecord;
  };
  lexicon: {
    key: string;
    value: LexiconEntry;
  };
}

let dbPromise: Promise<IDBPDatabase<ReaderDB>> | null = null;

function getDb(): Promise<IDBPDatabase<ReaderDB>> {
  if (!dbPromise) {
    dbPromise = openDB<ReaderDB>('reader-db', 2, {
      upgrade(db, oldVersion) {
        if (oldVersion < 1) {
          db.createObjectStore('documents', { keyPath: 'id' });
          const cache = db.createObjectStore('audioCache', { keyPath: 'key' });
          cache.createIndex('by-lastAccessedAt', 'lastAccessedAt');
          cache.createIndex('by-documentId', 'documentId');
          db.createObjectStore('settings');
        }
        if (oldVersion < 2) {
          const sources = db.createObjectStore('sources', { keyPath: 'id' });
          sources.createIndex('by-documentId', 'documentId');
          db.createObjectStore('templates', { keyPath: 'id' });
          db.createObjectStore('lexicon', { keyPath: 'id' });
        }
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
  const tx = db.transaction(['documents', 'audioCache', 'sources'], 'readwrite');
  await tx.objectStore('documents').delete(id);
  const audioIndex = tx.objectStore('audioCache').index('by-documentId');
  let audioCursor = await audioIndex.openCursor(IDBKeyRange.only(id));
  while (audioCursor) {
    await audioCursor.delete();
    audioCursor = await audioCursor.continue();
  }
  const sourceIndex = tx.objectStore('sources').index('by-documentId');
  let sourceCursor = await sourceIndex.openCursor(IDBKeyRange.only(id));
  while (sourceCursor) {
    await sourceCursor.delete();
    sourceCursor = await sourceCursor.continue();
  }
  await tx.done;
}

export async function saveSource(record: SourceBlobRecord): Promise<void> {
  const db = await getDb();
  await db.put('sources', record);
}

export async function getSource(id: string): Promise<SourceBlobRecord | undefined> {
  const db = await getDb();
  return db.get('sources', id);
}

export async function getSourceByDocumentId(
  documentId: string
): Promise<SourceBlobRecord | undefined> {
  const db = await getDb();
  return db.getFromIndex('sources', 'by-documentId', documentId);
}

export async function deleteSourceByDocumentId(documentId: string): Promise<void> {
  const db = await getDb();
  const tx = db.transaction('sources', 'readwrite');
  const index = tx.store.index('by-documentId');
  let cursor = await index.openCursor(IDBKeyRange.only(documentId));
  while (cursor) {
    await cursor.delete();
    cursor = await cursor.continue();
  }
  await tx.done;
}

export async function getSourcesUsage(): Promise<{ bytes: number; count: number }> {
  const db = await getDb();
  const entries = await db.getAll('sources');
  let bytes = 0;
  for (const item of entries) bytes += item.byteLength;
  return { bytes, count: entries.length };
}

export async function clearAllSources(): Promise<void> {
  const db = await getDb();
  await db.clear('sources');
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

export async function listTemplates(): Promise<TemplateFingerprintRecord[]> {
  const db = await getDb();
  const items = await db.getAll('templates');
  return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function saveTemplate(record: TemplateFingerprintRecord): Promise<void> {
  const db = await getDb();
  await db.put('templates', record);
}

export async function deleteTemplate(id: string): Promise<void> {
  const db = await getDb();
  await db.delete('templates', id);
}

export async function clearTemplates(): Promise<void> {
  const db = await getDb();
  await db.clear('templates');
}

export async function listLexicon(): Promise<LexiconEntry[]> {
  const db = await getDb();
  return db.getAll('lexicon');
}

export async function saveLexiconEntry(entry: LexiconEntry): Promise<void> {
  const db = await getDb();
  await db.put('lexicon', entry);
}

export async function deleteLexiconEntry(id: string): Promise<void> {
  const db = await getDb();
  await db.delete('lexicon', id);
}

export async function clearLexicon(): Promise<void> {
  const db = await getDb();
  await db.clear('lexicon');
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

const TEXT_PROCESSING_OPTION_IDS = [
  'prose.dialogueProsody',
  'speech.normalize',
  'speech.lexicon',
  'bible.expandRefs',
] as const;

/**
 * 合併預設設定並執行版本遷移：
 * - 舊欄位 skipBibleCitations → readingOptions['bible.skipCitations']
 * - 舊欄位 dialogueVoiceName → 依前綴遷至 zhDialogueVoiceName / enDialogueVoiceName
 * - 已移除之 reading.preset='verses_only' → 'full'
 * - settingsVersion < 2 時一次性將四項朗讀文字處理重設為預設開啟（true）
 */
export function migrateSettings(
  saved?: Partial<UserSettings> & { dialogueVoiceName?: string }
): UserSettings {
  const savedVersion = saved?.settingsVersion ?? 1;
  const readingOptions: Record<string, boolean | string> = {
    ...DEFAULT_SETTINGS.readingOptions,
    ...(saved?.readingOptions ?? {}),
  };
  const hasSavedSkipOption =
    saved?.readingOptions !== undefined &&
    Object.prototype.hasOwnProperty.call(saved.readingOptions, 'bible.skipCitations');
  if (!hasSavedSkipOption && saved?.skipBibleCitations === true) {
    readingOptions['bible.skipCitations'] = true;
  }
  if (readingOptions['reading.preset'] === 'verses_only') {
    readingOptions['reading.preset'] = 'full';
  }
  if (savedVersion < CURRENT_SETTINGS_VERSION) {
    for (const id of TEXT_PROCESSING_OPTION_IDS) {
      readingOptions[id] = true;
    }
  }
  const legacyDialogue = saved?.dialogueVoiceName?.trim() ?? '';
  const zhDialogueVoiceName =
    saved?.zhDialogueVoiceName ??
    (legacyDialogue && !legacyDialogue.startsWith('en-')
      ? legacyDialogue
      : DEFAULT_SETTINGS.zhDialogueVoiceName);
  const enDialogueVoiceName =
    saved?.enDialogueVoiceName ??
    (legacyDialogue && legacyDialogue.startsWith('en-')
      ? legacyDialogue
      : DEFAULT_SETTINGS.enDialogueVoiceName);

  const merged: UserSettings & { dialogueVoiceName?: string } = {
    ...DEFAULT_SETTINGS,
    ...saved,
    settingsVersion: CURRENT_SETTINGS_VERSION,
    zhDialogueVoiceName,
    enDialogueVoiceName,
    skipBibleCitations: Boolean(readingOptions['bible.skipCitations']),
    readingOptions,
    saveSourceLocally: saved?.saveSourceLocally ?? DEFAULT_SETTINGS.saveSourceLocally,
    templateFingerprintEnabled:
      saved?.templateFingerprintEnabled ?? DEFAULT_SETTINGS.templateFingerprintEnabled,
  };
  delete merged.dialogueVoiceName;
  return merged;
}

export async function getSettings(): Promise<UserSettings> {
  const db = await getDb();
  const saved = (await db.get('settings', 'user')) as
    | (UserSettings & { dialogueVoiceName?: string })
    | undefined;
  const migrated = migrateSettings(saved);
  if (
    saved &&
    ((saved.settingsVersion ?? 1) < CURRENT_SETTINGS_VERSION ||
      saved.dialogueVoiceName !== undefined ||
      saved.templateFingerprintEnabled === undefined)
  ) {
    await db.put('settings', migrated, 'user');
  }
  return migrated;
}

export async function saveSettings(settings: UserSettings): Promise<void> {
  const db = await getDb();
  await db.put('settings', settings, 'user');
}
