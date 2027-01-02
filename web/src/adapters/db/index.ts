import {
  clearAllSources,
  deleteBookmark,
  clearAudioCache,
  clearLexicon,
  clearTemplates,
  deleteDocument,
  deleteLexiconEntry,
  deleteTemplate,
  getAudio,
  getCachedDocumentIds,
  getCacheUsage,
  getDocument,
  getLibraryImportState,
  getSettings,
  getSourceByDocumentId,
  getSourcesUsage,
  hasAudio,
  importLibraryData,
  isTombstoned,
  listBookmarks,
  listGlyphMapEntries,
  listLexicon,
  listSummaries,
  listTemplates,
  putAudio,
  readLibraryForExport,
  requestPersistentStorage,
  saveBookmark,
  saveDocument,
  upsertGlyphMapEntries,
  saveLexiconEntry,
  saveSettings,
  saveSource,
  saveTemplate,
  updateDocument,
  updateDocumentProgress,
  type DocWriteOrigin,
  type LibraryImportInput,
  type LibraryImportResult,
  type GlyphMapUpsertResult,
  type LibrarySnapshot,
  type UpdateDocumentOptions,
  type UpdateDocumentResult,
} from './repository';

export { DB_NAME } from './repository';
export type {
  DocWriteOrigin,
  GlyphMapUpsertResult,
  LibraryImportInput,
  LibraryImportResult,
  LibrarySnapshot,
  UpdateDocumentOptions,
  UpdateDocumentResult,
};
export {
  subscribeDocChanges,
  type DocChangeMessage,
} from './broadcast';
export { revOf, type AiWriteOp } from './doc-merge';
export { deriveSummary, fillSettingsDefaults } from './schema';
export { StorageError, classifyStorageError, type StorageErrorCode } from './errors';

/**
 * repository 門面（主流程階段契約設計 §7.1，M4 落地）：
 * repository.ts 33 個扁平 export 不再直通消費端（舊 index 為 export *）；
 * 對外只暴露依聚合分組的窄介面——消費端只 import 自己用到的 store，
 * Persist 階段更只取其中四個操作組窄 port（app/persist PersistStore）。
 * repository 內部拆分不在本設計範圍（§7.1），本層僅分組轉發、零行為改變；
 * 直 import './repository' 由 eslint 禁止（adapters/db 內部除外）。
 * deriveSummary／fillSettingsDefaults 為 schema 純函數（非儲存操作），
 * 維持具名 export；錯誤型別同理。
 */

/**
 * 文件兩層（摘要＋完整文件同交易；刪除寫 tombstone）。
 * update 為 O3 統一寫入入口（CAS rev＋欄位級 merge＋跨分頁廣播）；
 * save 為相容包裝，新程式碼用 update 取回落盤文件同步 rev。
 */
export const documentStore = {
  listSummaries,
  get: getDocument,
  save: saveDocument,
  update: updateDocument,
  updateProgress: updateDocumentProgress,
  delete: deleteDocument,
  isTombstoned,
} as const;
export type DocumentStore = typeof documentStore;

/** 原始檔（source blob）與持久儲存請求 */
export const sourceStore = {
  save: saveSource,
  getByDocumentId: getSourceByDocumentId,
  usage: getSourcesUsage,
  clearAll: clearAllSources,
  requestPersistent: requestPersistentStorage,
} as const;
export type SourceStore = typeof sourceStore;

/** 範本指紋（學習／失效由 core/templates 決策，此處只存取） */
export const templateStore = {
  list: listTemplates,
  save: saveTemplate,
  delete: deleteTemplate,
  clear: clearTemplates,
} as const;
export type TemplateStore = typeof templateStore;

/** 使用者詞典 */
export const lexiconStore = {
  list: listLexicon,
  save: saveLexiconEntry,
  delete: deleteLexiconEntry,
  clear: clearLexicon,
} as const;
export type LexiconStore = typeof lexiconStore;

/** 音訊快取（LRU 淘汰在 repository 內部） */
export const audioCacheStore = {
  get: getAudio,
  has: hasAudio,
  put: putAudio,
  usage: getCacheUsage,
  clear: clearAudioCache,
  cachedDocumentIds: getCachedDocumentIds,
} as const;
export type AudioCacheStore = typeof audioCacheStore;

/** 使用者設定 */
export const settingsStore = {
  get: getSettings,
  save: saveSettings,
} as const;
export type SettingsStore = typeof settingsStore;

/** 文件內書籤（F2；錨點語意在 app/bookmarks，此處只存取） */
export const bookmarkStore = {
  list: listBookmarks,
  save: saveBookmark,
  delete: deleteBookmark,
} as const;
export type BookmarkStore = typeof bookmarkStore;

/** PUA 跨文件對映表（F3；查表／衝突規則在 core/glyph-map，此處只存取） */
export const glyphMapStore = {
  list: listGlyphMapEntries,
  upsert: upsertGlyphMapEntries,
} as const;
export type GlyphMapStore = typeof glyphMapStore;

/** 書架匯出／匯入快照（S8 兩段式匯入的儲存面） */
export const libraryStore = {
  readForExport: readLibraryForExport,
  importState: getLibraryImportState,
  importData: importLibraryData,
} as const;
export type LibraryStore = typeof libraryStore;
