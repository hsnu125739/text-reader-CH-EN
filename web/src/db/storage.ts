import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import {
  CURRENT_SETTINGS_VERSION,
  DEFAULT_SETTINGS,
  type AudioCacheEntry,
  type BlockRole,
  type DocCategory,
  type DocChunkMeta,
  type DocChunkRecord,
  type DocumentRecord,
  type LexiconEntry,
  type SourceBlobRecord,
  type TemplateFingerprintRecord,
  type TextBlock,
  type UserSettings,
} from '@reader/shared';
import { SKIP_NUMBERING_ROLES } from '../core/structure/hierarchy';
import { detectNumberings, toBlockNumberingMeta } from '../core/structure/numbering';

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
  docChunks: {
    key: string;
    value: DocChunkRecord;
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

/** 超過此區塊數的文件自動拆分為 `docChunks` 儲存，保持書架清單輕量 */
export const CHUNK_STORAGE_THRESHOLD = 120;
const PDF_CHUNK_PAGES = 10;
const GENERIC_CHUNK_BLOCKS = 60;

/**
 * 將已解析的長文件切分為 Chunk 紀錄與輕量中繼清單（純函式，供儲存與測試共用）。
 */
export function splitDocumentIntoChunks(doc: DocumentRecord): {
  metas: DocChunkMeta[];
  records: DocChunkRecord[];
} {
  if (doc.blocks.length === 0) return { metas: [], records: [] };

  const groups: TextBlock[][] = [];
  const blockToChunk = new Map<string, number>();
  const usePageGroups =
    (doc.sourceFormat === 'pdf' || doc.sourceFormat === 'epub') &&
    doc.blocks.some((b) => b.pageNumber !== undefined);

  if (usePageGroups) {
    let current: TextBlock[] = [];
    let bucketStart = -1;
    for (const block of doc.blocks) {
      const page = block.pageNumber ?? (bucketStart >= 0 ? bucketStart : 1);
      const bucketSize = doc.sourceFormat === 'epub' ? 1 : PDF_CHUNK_PAGES;
      if (current.length > 0 && (page < bucketStart || page >= bucketStart + bucketSize)) {
        groups.push(current);
        current = [];
      }
      if (current.length === 0) bucketStart = page;
      blockToChunk.set(block.id, groups.length);
      current.push(block);
    }
    if (current.length > 0) groups.push(current);
  } else {
    for (let i = 0; i < doc.blocks.length; i += GENERIC_CHUNK_BLOCKS) {
      const slice = doc.blocks.slice(i, i + GENERIC_CHUNK_BLOCKS);
      const chunkIdx = groups.length;
      for (const b of slice) blockToChunk.set(b.id, chunkIdx);
      groups.push(slice);
    }
  }

  // 保留 doc.sentences 原始順序（避免 sheet_music repeatChorus 重複副歌句被拉回首段）
  const chunkSentences: DocumentRecord['sentences'][] = groups.map(() => []);
  let cursorChunk = 0;
  for (const s of doc.sentences) {
    const ownerChunk = blockToChunk.get(s.blockId);
    if (ownerChunk !== undefined && ownerChunk > cursorChunk) {
      cursorChunk = ownerChunk;
    }
    chunkSentences[cursorChunk]?.push(s);
  }

  const metas: DocChunkMeta[] = [];
  const records: DocChunkRecord[] = [];
  let sentenceCursor = 0;
  for (let i = 0; i < groups.length; i++) {
    const blocks = groups[i];
    const sentences = chunkSentences[i];
    const pages = blocks
      .map((b) => b.pageNumber)
      .filter((p): p is number => p !== undefined);
    const pageStart = pages.length > 0 ? Math.min(...pages) : undefined;
    const pageEnd = pages.length > 0 ? Math.max(...pages) : undefined;
    const label =
      doc.sourceFormat === 'epub' && pageStart !== undefined
        ? `第 ${pageStart} 章`
        : doc.sourceFormat === 'pdf' && pageStart !== undefined && pageEnd !== undefined
          ? pageStart === pageEnd
            ? `第 ${pageStart} 頁`
            : `第 ${pageStart}–${pageEnd} 頁`
          : `第 ${i + 1} 段`;

    metas.push({
      index: i,
      label,
      ...(pageStart !== undefined ? { pageStart } : {}),
      ...(pageEnd !== undefined ? { pageEnd } : {}),
      parseStatus: 'parsed',
      blockCount: blocks.length,
      sentenceCount: sentences.length,
      sentenceStart: sentenceCursor,
    });
    records.push({
      key: `${doc.id}:${i}`,
      documentId: doc.id,
      index: i,
      blocks,
      sentences,
    });
    sentenceCursor += sentences.length;
  }

  return { metas, records };
}

/** 產出給書架清單使用的輕量文件摘要（僅剝離已分塊文件之 blocks/sentences） */
export function toDocumentSummary(doc: DocumentRecord): DocumentRecord {
  const hasStoredChunks = Boolean(doc.chunks && doc.chunks.length > 0);
  if (!hasStoredChunks) return doc;
  const totalSentencesCount =
    doc.sentences.length > 0 ? doc.sentences.length : (doc.totalSentencesCount ?? 0);
  return {
    ...doc,
    blocks: [],
    sentences: [],
    totalSentencesCount,
  };
}

let dbPromise: Promise<IDBPDatabase<ReaderDB>> | null = null;

function getDb(): Promise<IDBPDatabase<ReaderDB>> {
  if (!dbPromise) {
    dbPromise = openDB<ReaderDB>('reader-db', 3, {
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
        if (oldVersion < 3) {
          const docChunks = db.createObjectStore('docChunks', { keyPath: 'key' });
          docChunks.createIndex('by-documentId', 'documentId');
        }
      },
    });
  }
  return dbPromise;
}

function legacyHeadingLevel(role: string): number | null {
  if (role === 'h1') return 1;
  if (role === 'h2') return 2;
  if (role === 'h3') return 3;
  return null;
}

/** 將舊版 IndexedDB 文件中的 h1/h2/h3 遷移為 heading/numbered + level */
export function migrateDocumentRoles(doc: DocumentRecord): { doc: DocumentRecord; changed: boolean } {
  const hasLegacyIn = (list?: { role?: string; ruleRole?: string }[]) =>
    Boolean(
      list?.some(
        (item) =>
          (item.role !== undefined && legacyHeadingLevel(item.role) !== null) ||
          (item.ruleRole !== undefined && legacyHeadingLevel(item.ruleRole) !== null)
      )
    );

  if (
    !hasLegacyIn(doc.blocks) &&
    !hasLegacyIn(doc.sentences) &&
    !hasLegacyIn(doc.overrides) &&
    !hasLegacyIn(doc.previousSnapshot?.blocks)
  ) {
    return { doc, changed: false };
  }

  const category: DocCategory = doc.category ?? 'prose';
  const migrateBlockList = (list: TextBlock[]): TextBlock[] => {
    const nums = detectNumberings(
      list.map((b) => ({ text: b.text, skip: SKIP_NUMBERING_ROLES.has(b.role) })),
      category
    );
    return list.map((b, i) => {
      const roleLvl = legacyHeadingLevel(b.role as string);
      const ruleLvl = legacyHeadingLevel(b.ruleRole as string);
      if (roleLvl === null && ruleLvl === null) return b;
      const num = nums[i];
      const nextRole: BlockRole = roleLvl !== null ? (num ? 'numbered' : 'heading') : b.role;
      const nextRuleRole: BlockRole = ruleLvl !== null ? (num ? 'numbered' : 'heading') : b.ruleRole;
      const level = b.level ?? roleLvl ?? undefined;
      const ruleLevel = b.ruleLevel ?? ruleLvl ?? undefined;
      return {
        ...b,
        role: nextRole,
        ruleRole: nextRuleRole,
        ...(level !== undefined ? { level } : {}),
        ...(ruleLevel !== undefined ? { ruleLevel } : {}),
        ...(num && nextRole === 'numbered' ? { numbering: toBlockNumberingMeta(num) } : {}),
      };
    });
  };

  const blocks = migrateBlockList(doc.blocks);
  const blockMap = new Map(blocks.map((b) => [b.id, b]));
  const sentences = doc.sentences.map((s) => {
    const lvl = legacyHeadingLevel(s.role as string);
    if (lvl === null) return s;
    const owner = blockMap.get(s.blockId);
    const nextRole: BlockRole = owner && (owner.role === 'heading' || owner.role === 'numbered') ? owner.role : 'heading';
    return {
      ...s,
      role: nextRole,
      level: s.level ?? owner?.level ?? lvl,
      ...(owner?.numbering ? { numbering: owner.numbering } : {}),
    };
  });

  const overrides = doc.overrides?.map((o) => {
    const lvl = o.role ? legacyHeadingLevel(o.role as string) : null;
    if (lvl === null) return o;
    return { ...o, role: 'heading' as BlockRole, level: o.level ?? lvl };
  });

  const previousSnapshot = doc.previousSnapshot
    ? { ...doc.previousSnapshot, blocks: migrateBlockList(doc.previousSnapshot.blocks) }
    : undefined;

  return {
    doc: {
      ...doc,
      blocks,
      sentences,
      ...(overrides ? { overrides } : {}),
      ...(previousSnapshot ? { previousSnapshot } : {}),
    },
    changed: true,
  };
}

export async function listDocuments(): Promise<DocumentRecord[]> {
  const db = await getDb();
  const rawDocs = await db.getAll('documents');
  const migrated: DocumentRecord[] = [];
  for (const raw of rawDocs) {
    const res = migrateDocumentRoles(raw);
    if (res.changed) await db.put('documents', res.doc);
    migrated.push(toDocumentSummary(res.doc));
  }
  return migrated.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function getDocument(id: string): Promise<DocumentRecord | undefined> {
  const db = await getDb();
  const raw = await db.get('documents', id);
  if (!raw) return undefined;
  let hydrated: DocumentRecord = raw;
  if (raw.blocks.length === 0 && raw.chunks && raw.chunks.length > 0) {
    const chunkIndex = db.transaction('docChunks', 'readonly').store.index('by-documentId');
    const chunkRecords = (await chunkIndex.getAll(IDBKeyRange.only(id))).sort(
      (a, b) => a.index - b.index
    );
    const blocks: TextBlock[] = [];
    const sentences: DocumentRecord['sentences'] = [];
    for (const chunk of chunkRecords) {
      blocks.push(...chunk.blocks);
      sentences.push(...chunk.sentences);
    }
    hydrated = { ...raw, blocks, sentences };
  }
  const res = migrateDocumentRoles(hydrated);
  if (res.changed) await saveDocument(res.doc);
  return res.doc;
}

export async function saveDocument(doc: DocumentRecord): Promise<void> {
  const db = await getDb();
  const hasPendingChunks = Boolean(doc.chunks?.some((c) => c.parseStatus === 'pending'));
  if (!hasPendingChunks && doc.blocks.length === 0 && doc.chunks?.some((c) => c.parseStatus === 'parsed')) {
    throw new Error('拒絕以輕量摘要物件覆寫已分塊文件，請先透過 getDocument 載入完整內容。');
  }
  const shouldChunk = doc.blocks.length > CHUNK_STORAGE_THRESHOLD && !hasPendingChunks;

  const tx = db.transaction(['documents', 'docChunks'], 'readwrite');
  const chunkStore = tx.objectStore('docChunks');
  const docStore = tx.objectStore('documents');

  if (shouldChunk) {
    const { metas, records } = splitDocumentIntoChunks(doc);
    const keepKeys = new Set(records.map((r) => r.key));
    const idx = chunkStore.index('by-documentId');
    let cursor = await idx.openCursor(IDBKeyRange.only(doc.id));
    while (cursor) {
      if (!keepKeys.has(cursor.primaryKey as string)) {
        await cursor.delete();
      }
      cursor = await cursor.continue();
    }
    for (const record of records) {
      await chunkStore.put(record);
    }
    await docStore.put({
      ...doc,
      blocks: [],
      sentences: [],
      totalSentencesCount: doc.sentences.length,
      chunks: metas,
    });
  } else if (hasPendingChunks) {
    // 分段解析中的文件：依已解析 chunks 優先用 ID 前綴（c{index}-）回寫 docChunks，避免編輯遺失或摘要誤寫
    const parsedMetas = doc
      .chunks!.filter((c) => c.parseStatus === 'parsed')
      .sort((a, b) => a.index - b.index);
    if (doc.blocks.length === 0 && parsedMetas.some((m) => m.blockCount > 0)) {
      throw new Error('拒絕以輕量摘要物件覆寫分段解析中的文件，請先透過 getDocument 載入已解析內容。');
    }
    if (doc.blocks.length > 0 && parsedMetas.length > 0) {
      const parsedIndexSet = new Set(parsedMetas.map((m) => m.index));
      const blockToChunk = new Map<string, number>();
      const blocksByChunk = new Map<number, TextBlock[]>();
      const sentencesByChunk = new Map<number, DocumentRecord['sentences']>();
      for (const m of parsedMetas) {
        blocksByChunk.set(m.index, []);
        sentencesByChunk.set(m.index, []);
      }
      for (const b of doc.blocks) {
        const prefixMatch = b.id.match(/^c(\d+)-/);
        const prefixIdx = prefixMatch ? Number.parseInt(prefixMatch[1], 10) : 0;
        let ownerIdx: number | undefined;
        if (parsedIndexSet.has(prefixIdx)) {
          ownerIdx = prefixIdx;
        } else {
          const byPage = parsedMetas.find(
            (m) =>
              m.pageStart !== undefined &&
              m.pageEnd !== undefined &&
              b.pageNumber !== undefined &&
              b.pageNumber >= m.pageStart &&
              b.pageNumber <= m.pageEnd
          );
          ownerIdx = byPage?.index ?? parsedMetas[parsedMetas.length - 1].index;
        }
        blockToChunk.set(b.id, ownerIdx);
        blocksByChunk.get(ownerIdx)!.push(b);
      }
      for (const s of doc.sentences) {
        const ownerIdx = blockToChunk.get(s.blockId) ?? parsedMetas[parsedMetas.length - 1].index;
        sentencesByChunk.get(ownerIdx)?.push(s);
      }
      let sentenceCursor = 0;
      const updatedChunks = doc.chunks!.map((m) => {
        if (m.parseStatus !== 'parsed') {
          return { ...m, sentenceStart: sentenceCursor };
        }
        const cBlocks = blocksByChunk.get(m.index) ?? [];
        const cSentences = sentencesByChunk.get(m.index) ?? [];
        const nextMeta: DocChunkMeta = {
          ...m,
          blockCount: cBlocks.length,
          sentenceCount: cSentences.length,
          sentenceStart: sentenceCursor,
        };
        sentenceCursor += cSentences.length;
        return nextMeta;
      });
      for (const m of parsedMetas) {
        await chunkStore.put({
          key: `${doc.id}:${m.index}`,
          documentId: doc.id,
          index: m.index,
          blocks: blocksByChunk.get(m.index) ?? [],
          sentences: sentencesByChunk.get(m.index) ?? [],
        });
      }
      await docStore.put({
        ...doc,
        blocks: [],
        sentences: [],
        chunks: updatedChunks,
        totalSentencesCount: sentenceCursor,
      });
    } else {
      await docStore.put({
        ...doc,
        blocks: [],
        sentences: [],
        totalSentencesCount: doc.chunks!.reduce((sum, c) => sum + c.sentenceCount, 0),
      });
    }
  } else {
    const idx = chunkStore.index('by-documentId');
    let cursor = await idx.openCursor(IDBKeyRange.only(doc.id));
    while (cursor) {
      await cursor.delete();
      cursor = await cursor.continue();
    }
    const cleanDoc = { ...doc };
    delete cleanDoc.chunks;
    delete cleanDoc.totalSentencesCount;
    await docStore.put(cleanDoc);
  }
  await tx.done;
}

export async function commitLoadedChunk(
  doc: DocumentRecord,
  chunk: DocChunkRecord
): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(['documents', 'docChunks'], 'readwrite');
  await tx.objectStore('docChunks').put(chunk);
  await tx.objectStore('documents').put({
    ...doc,
    blocks: [],
    sentences: [],
    totalSentencesCount: doc.sentences.length,
  });
  await tx.done;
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
  const tx = db.transaction(['documents', 'audioCache', 'sources', 'docChunks'], 'readwrite');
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
  const chunkIndex = tx.objectStore('docChunks').index('by-documentId');
  let chunkCursor = await chunkIndex.openCursor(IDBKeyRange.only(id));
  while (chunkCursor) {
    await chunkCursor.delete();
    chunkCursor = await chunkCursor.continue();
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
  const tx = db.transaction(['sources', 'documents'], 'readwrite');
  await tx.objectStore('sources').clear();
  let cursor = await tx.objectStore('documents').openCursor();
  while (cursor) {
    const doc = cursor.value;
    if (doc.sourceId) {
      const next = { ...doc };
      delete next.sourceId;
      await cursor.update(next);
    }
    cursor = await cursor.continue();
  }
  await tx.done;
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
 * - settingsVersion < 3 時移除舊版寫死的 'bible.skipCitations': false，讓經文綱目套用預設略過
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
  if (savedVersion < 2) {
    for (const id of TEXT_PROCESSING_OPTION_IDS) {
      readingOptions[id] = true;
    }
  }
  if (savedVersion < 3 && readingOptions['bible.skipCitations'] === false) {
    delete readingOptions['bible.skipCitations'];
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
