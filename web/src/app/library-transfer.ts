/**
 * 書架匯出/匯入用例（S8，C-163/C-164，Q-16/D-07）。
 *
 * 匯出單一 JSON 檔：完整文件（含進度錨點/overrides/glyph/範本關聯等資產）、
 * 設定、詞典、範本、書籤（F2），附格式標記與版本號（與 IDB schemaVersion 分開演進）。
 * 書籤為可選欄位（版本號維持 1）：舊備份無此欄位可匯入且不動既有書籤，
 * 新備份被舊版匯入時書籤欄位被忽略、其餘照常（雙向相容）。
 * 書架摘要為完整文件的衍生資料，匯入時由 deriveSummary 重建，不重複匯出；
 * 進度以摘要層語意錨點為權威，匯出讀取時已併入完整文件（repository）。
 * 原始檔（sources）與音訊快取不含（體積；音訊可重新合成但花 TTS 額度，
 * UI 明示）；文件 sourceId 匯出/匯入皆剝除，不指向不存在的原始檔。
 *
 * 匯入兩段式（使用者 2027-01-01 新指示，取代 D-07 另存新 id）：
 * 選檔→全檔驗證（損毀/版本不符零寫入）→書目清單勾選（預設全選）→
 * 只匯入勾選的書，同 id 按書覆蓋（進度以備份為準），tombstone 同 id
 * 被勾選視為意圖復活；設定/詞典/範本獨立勾選，未勾選不取代。
 * 書籤隨書走：勾選書的書籤隨書覆蓋/新增，未勾選書的書籤不動。
 * sentences 由 blocks 重建（不信任檔案內的衍生句子）。
 */
import {
  DOC_CATEGORIES,
  type BlockRole,
  type DocumentRecord,
  type SourceFormat,
  type TemplateFingerprintRecord,
} from '@reader/shared';
import {
  updateDocumentReadingOptions,
} from '../core/rebuild';
import type { UserSettings } from '../types/settings';
import type { BookmarkRecord, LexiconEntry } from '../types/storage';

export const LIBRARY_EXPORT_FORMAT = 'text-reader-library';
export const LIBRARY_EXPORT_VERSION = 1;

export interface LibraryExportFile {
  format: typeof LIBRARY_EXPORT_FORMAT;
  version: typeof LIBRARY_EXPORT_VERSION;
  exportedAt: string;
  documents: DocumentRecord[];
  settings: UserSettings;
  lexicon: LexiconEntry[];
  templates: TemplateFingerprintRecord[];
  /** F2 書籤；舊備份（F2 前匯出）無此欄位，匯入時不動既有書籤 */
  bookmarks?: BookmarkRecord[];
}

export type LibraryTransferErrorCode =
  | 'invalid_json'
  | 'unsupported_version'
  | 'invalid_shape';

export class LibraryTransferError extends Error {
  readonly code: LibraryTransferErrorCode;
  constructor(code: LibraryTransferErrorCode, message: string) {
    super(message);
    this.name = 'LibraryTransferError';
    this.code = code;
  }
}

function invalid(field: string): LibraryTransferError {
  return new LibraryTransferError(
    'invalid_shape',
    `匯入檔案形狀異常（${field}），未匯入任何資料。請確認檔案為本應用程式匯出的書架備份。`,
  );
}

const BLOCK_ROLES: ReadonlySet<string> = new Set<BlockRole>([
  'heading', 'numbered', 'body', 'quote', 'noise', 'code', 'table',
  'footnote', 'verse', 'caption', 'sidenote', 'meta', 'toc',
]);
const SOURCE_FORMATS: ReadonlySet<string> = new Set<SourceFormat>([
  'txt', 'md', 'pdf', 'docx', 'epub', 'gdoc', 'url', 'paste',
]);
const DOC_CATEGORY_IDS: ReadonlySet<string> = new Set(DOC_CATEGORIES.map((c) => c.id));
const LAYOUTS: ReadonlySet<string> = new Set(['horizontal', 'vertical', 'mixed']);
const ROLE_SOURCES: ReadonlySet<string> = new Set(['rule', 'ai', 'user']);
const LEXICON_ACTIONS: ReadonlySet<string> = new Set(['replace', 'phoneme', 'sub']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireString(rec: Record<string, unknown>, field: string, path: string): void {
  if (typeof rec[field] !== 'string') throw invalid(`${path}.${field}`);
}

function requireNonEmptyString(
  rec: Record<string, unknown>,
  field: string,
  path: string,
): void {
  if (typeof rec[field] !== 'string' || rec[field].length === 0) {
    throw invalid(`${path}.${field}`);
  }
}

function requireFiniteNumber(
  rec: Record<string, unknown>,
  field: string,
  path: string,
): void {
  if (typeof rec[field] !== 'number' || !Number.isFinite(rec[field])) {
    throw invalid(`${path}.${field}`);
  }
}

function optionalFiniteNumber(
  rec: Record<string, unknown>,
  field: string,
  path: string,
): void {
  if (rec[field] !== undefined) requireFiniteNumber(rec, field, path);
}

function validateBlock(value: unknown, path: string): void {
  if (!isRecord(value)) throw invalid(path);
  requireNonEmptyString(value, 'id', path);
  requireFiniteNumber(value, 'order', path);
  requireString(value, 'text', path);
  if (typeof value.skipped !== 'boolean') throw invalid(`${path}.skipped`);
  if (!BLOCK_ROLES.has(value.role as string)) throw invalid(`${path}.role`);
  if (!BLOCK_ROLES.has(value.ruleRole as string)) throw invalid(`${path}.ruleRole`);
  if (value.origin !== undefined && value.origin !== 'user-edit') {
    throw invalid(`${path}.origin`);
  }
  for (const field of ['roleSource', 'levelSource'] as const) {
    if (value[field] !== undefined && !ROLE_SOURCES.has(value[field] as string)) {
      throw invalid(`${path}.${field}`);
    }
  }
  optionalFiniteNumber(value, 'pageNumber', path);
  optionalFiniteNumber(value, 'level', path);
  if (value.flags !== undefined && !Array.isArray(value.flags)) {
    throw invalid(`${path}.flags`);
  }
  for (const field of ['numbering', 'style'] as const) {
    if (value[field] !== undefined && !isRecord(value[field])) {
      throw invalid(`${path}.${field}`);
    }
  }
  if (value.anchor !== undefined && typeof value.anchor !== 'string') {
    throw invalid(`${path}.anchor`);
  }
  if (value.rawText !== undefined && typeof value.rawText !== 'string') {
    throw invalid(`${path}.rawText`);
  }
}

function validateDocument(value: unknown, path: string): void {
  if (!isRecord(value)) throw invalid(path);
  requireNonEmptyString(value, 'id', path);
  requireString(value, 'title', path);
  requireString(value, 'createdAt', path);
  requireString(value, 'updatedAt', path);
  if (!SOURCE_FORMATS.has(value.sourceFormat as string)) {
    throw invalid(`${path}.sourceFormat`);
  }
  if (!LAYOUTS.has(value.detectedLayout as string)) {
    throw invalid(`${path}.detectedLayout`);
  }
  if (value.primaryLang !== 'zh' && value.primaryLang !== 'en') {
    throw invalid(`${path}.primaryLang`);
  }
  if (value.category !== undefined && !DOC_CATEGORY_IDS.has(value.category as string)) {
    throw invalid(`${path}.category`);
  }
  requireFiniteNumber(value, 'lastSentenceIndex', path);
  requireFiniteNumber(value, 'totalEstimatedSeconds', path);
  optionalFiniteNumber(value, 'userBlockEditCount', path);
  // O3 rev：舊備份無此欄位視為 0（匯入時 rev 單調遞增重發）；
  // 新備份帶 rev 匯出、舊版匯入忽略未知欄位（雙向相容）。
  optionalFiniteNumber(value, 'rev', path);
  if (typeof value.rev === 'number' && value.rev < 0) throw invalid(`${path}.rev`);
  if (typeof value.aiCleaned !== 'boolean') throw invalid(`${path}.aiCleaned`);
  if (!Array.isArray(value.blocks) || value.blocks.length === 0) {
    throw invalid(`${path}.blocks`);
  }
  if (!Array.isArray(value.sentences)) throw invalid(`${path}.sentences`);
  // 巢狀資產容器形狀（內容由既有防禦性讀取處理，容器型別錯誤先拒絕防後續崩潰）
  for (const field of [
    'overrides', 'unmatchedOverrides', 'segments', 'features',
    'skippedImagePages', 'largeImagePages',
  ] as const) {
    if (value[field] !== undefined && !Array.isArray(value[field])) {
      throw invalid(`${path}.${field}`);
    }
  }
  for (const field of [
    'glyphMap', 'glyphSuggestions', 'aiPreviewCache', 'styleState',
    'fingerprintSignature', 'previousSnapshot', 'progressAnchor',
    'pageCategories', 'pageCategoryConfidences', 'analysis',
  ] as const) {
    if (value[field] !== undefined && !isRecord(value[field])) {
      throw invalid(`${path}.${field}`);
    }
  }
  if (
    isRecord(value.previousSnapshot) &&
    !Array.isArray(value.previousSnapshot.blocks)
  ) {
    throw invalid(`${path}.previousSnapshot.blocks`);
  }
  const blockIds = new Set<string>();
  value.blocks.forEach((block, i) => {
    validateBlock(block, `${path}.blocks[${i}]`);
    const id = (block as Record<string, unknown>).id as string;
    if (blockIds.has(id)) throw invalid(`${path}.blocks[${i}].id（重複）`);
    blockIds.add(id);
  });
}

function validateSettingsShape(value: unknown): void {
  if (!isRecord(value)) throw invalid('settings');
  // 影響邏輯的 enum 欄位：值域外拒絕（fillSettingsDefaults 只補缺省、不修正壞值）
  const enums: Record<string, ReadonlySet<string>> = {
    mixedLangMode: new Set(['auto_per_sentence', 'document_primary']),
    theme: new Set(['paper', 'dark']),
    defaultTier: new Set(['wavenet', 'neural2', 'chirp3_hd']),
  };
  for (const [field, allowed] of Object.entries(enums)) {
    if (value[field] !== undefined && !allowed.has(value[field] as string)) {
      throw invalid(`settings.${field}`);
    }
  }
  if (value.readingOptions !== undefined) {
    if (!isRecord(value.readingOptions)) throw invalid('settings.readingOptions');
    for (const [key, v] of Object.entries(value.readingOptions)) {
      if (typeof v !== 'boolean' && typeof v !== 'string') {
        throw invalid(`settings.readingOptions.${key}`);
      }
    }
  }
}

function validateLexiconEntry(value: unknown, path: string): void {
  if (!isRecord(value)) throw invalid(path);
  requireNonEmptyString(value, 'id', path);
  requireString(value, 'match', path);
  requireString(value, 'value', path);
  if (!LEXICON_ACTIONS.has(value.action as string)) throw invalid(`${path}.action`);
  if (value.source !== undefined && value.source !== 'builtin' && value.source !== 'user') {
    throw invalid(`${path}.source`);
  }
}

function validateTemplateRecord(value: unknown, path: string): void {
  if (!isRecord(value)) throw invalid(path);
  requireNonEmptyString(value, 'id', path);
  requireString(value, 'name', path);
  requireString(value, 'createdAt', path);
  requireString(value, 'updatedAt', path);
  requireFiniteNumber(value, 'hitCount', path);
  if (!DOC_CATEGORY_IDS.has(value.category as string)) throw invalid(`${path}.category`);
  if (value.sourceKind !== 'pdf' && value.sourceKind !== 'url') {
    throw invalid(`${path}.sourceKind`);
  }
  if (!isRecord(value.signature)) throw invalid(`${path}.signature`);
  if (typeof value.confirmed !== 'boolean') throw invalid(`${path}.confirmed`);
  if (typeof value.autoCreated !== 'boolean') throw invalid(`${path}.autoCreated`);
}

function validateBookmarkRecord(value: unknown, path: string): void {
  if (!isRecord(value)) throw invalid(path);
  requireNonEmptyString(value, 'id', path);
  requireNonEmptyString(value, 'documentId', path);
  requireFiniteNumber(value, 'sentenceIndex', path);
  requireString(value, 'preview', path);
  requireString(value, 'createdAt', path);
  if (!isRecord(value.anchor)) throw invalid(`${path}.anchor`);
  requireNonEmptyString(value.anchor, 'blockAnchor', `${path}.anchor`);
  requireFiniteNumber(value.anchor, 'sentenceOrdinal', `${path}.anchor`);
  if ((value.anchor.sentenceOrdinal as number) < 0) {
    throw invalid(`${path}.anchor.sentenceOrdinal`);
  }
  requireString(value.anchor, 'sentenceHash', `${path}.anchor`);
}

/** 由 repository 快照組裝匯出檔（剝除 sourceId：原始檔不隨匯出） */
export function buildLibraryExport(
  snapshot: {
    documents: DocumentRecord[];
    settings: UserSettings;
    lexicon: LexiconEntry[];
    templates: TemplateFingerprintRecord[];
    bookmarks: BookmarkRecord[];
  },
  exportedAt: Date,
): LibraryExportFile {
  return {
    format: LIBRARY_EXPORT_FORMAT,
    version: LIBRARY_EXPORT_VERSION,
    exportedAt: exportedAt.toISOString(),
    documents: snapshot.documents.map((doc) => {
      const copy = { ...doc };
      delete copy.sourceId;
      return copy;
    }),
    settings: snapshot.settings,
    lexicon: snapshot.lexicon,
    templates: snapshot.templates,
    bookmarks: snapshot.bookmarks,
  };
}

export function libraryExportFileName(at: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp =
    `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}` +
    `-${pad(at.getHours())}${pad(at.getMinutes())}`;
  return `text-reader-library-${stamp}.json`;
}

/**
 * 解析並全檔驗證匯入檔。任何錯誤皆 throw LibraryTransferError，
 * 呼叫端不得寫入任何資料（零寫入保證）。
 */
export function parseLibraryExport(text: string): LibraryExportFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new LibraryTransferError(
      'invalid_json',
      '匯入檔案不是有效的 JSON，未匯入任何資料。請確認檔案未損毀，且為本應用程式匯出的書架備份。',
    );
  }
  if (!isRecord(raw)) throw invalid('(root)');
  if (raw.format !== LIBRARY_EXPORT_FORMAT) throw invalid('format');
  if (typeof raw.version !== 'number' || !Number.isFinite(raw.version)) {
    throw invalid('version');
  }
  if (raw.version !== LIBRARY_EXPORT_VERSION) {
    throw new LibraryTransferError(
      'unsupported_version',
      `匯入檔案版本不符（檔案版本 ${raw.version}，本版支援版本 ${LIBRARY_EXPORT_VERSION}），未匯入任何資料。請以相容版本重新匯出。`,
    );
  }
  requireString(raw, 'exportedAt', '(root)');
  if (!Array.isArray(raw.documents)) throw invalid('documents');
  if (!Array.isArray(raw.lexicon)) throw invalid('lexicon');
  if (!Array.isArray(raw.templates)) throw invalid('templates');
  raw.documents.forEach((doc, i) => validateDocument(doc, `documents[${i}]`));
  const docIds = new Set<string>();
  raw.documents.forEach((doc, i) => {
    const id = (doc as Record<string, unknown>).id as string;
    if (docIds.has(id)) throw invalid(`documents[${i}].id（重複）`);
    docIds.add(id);
  });
  validateSettingsShape(raw.settings);
  raw.lexicon.forEach((entry, i) => validateLexiconEntry(entry, `lexicon[${i}]`));
  raw.templates.forEach((tpl, i) => validateTemplateRecord(tpl, `templates[${i}]`));
  if (raw.bookmarks !== undefined) {
    if (!Array.isArray(raw.bookmarks)) throw invalid('bookmarks');
    raw.bookmarks.forEach((bookmark, i) =>
      validateBookmarkRecord(bookmark, `bookmarks[${i}]`),
    );
    const bookmarkIds = new Set<string>();
    raw.bookmarks.forEach((bookmark, i) => {
      const record = bookmark as Record<string, unknown>;
      if (bookmarkIds.has(record.id as string)) {
        throw invalid(`bookmarks[${i}].id（重複）`);
      }
      bookmarkIds.add(record.id as string);
      // 書籤必須屬於備份內的文件，孤兒書籤視為形狀損毀全檔拒絕
      if (!docIds.has(record.documentId as string)) {
        throw invalid(`bookmarks[${i}].documentId（文件不在備份中）`);
      }
    });
  }
  return raw as unknown as LibraryExportFile;
}

/** 使用者匯入勾選：書目 id 集合＋設定/詞典/範本獨立開關 */
export interface LibraryImportSelection {
  documentIds: ReadonlySet<string>;
  includeSettings: boolean;
  includeLexicon: boolean;
  includeTemplates: boolean;
}

export interface LibraryImportPreviewBook {
  id: string;
  title: string;
  sentenceCount: number;
  /** F2：備份中此書的書籤數（勾選匯入隨書覆蓋）；舊備份為 null（不動既有書籤） */
  bookmarkCount: number | null;
  updatedAt: string;
  /** 與現有書架同 id：勾選匯入將按書覆蓋 */
  overwritesExisting: boolean;
  /** 已刪除（tombstone）同 id：勾選匯入將復活 */
  revivesDeleted: boolean;
}

export interface LibraryImportPreview {
  exportedAt: string;
  books: LibraryImportPreviewBook[];
  lexiconCount: number;
  templateCount: number;
}

/** 驗證通過後組裝勾選清單（純函數；現有/tombstone id 由 repository 提供） */
export function buildLibraryImportPreview(
  file: LibraryExportFile,
  state: { existingDocumentIds: string[]; tombstonedDocumentIds: string[] },
): LibraryImportPreview {
  const existing = new Set(state.existingDocumentIds);
  const tombstoned = new Set(state.tombstonedDocumentIds);
  return {
    exportedAt: file.exportedAt,
    books: file.documents.map((doc) => ({
      id: doc.id,
      title: doc.title,
      sentenceCount: doc.sentences.length,
      bookmarkCount:
        file.bookmarks === undefined
          ? null
          : file.bookmarks.filter((b) => b.documentId === doc.id).length,
      updatedAt: doc.updatedAt,
      overwritesExisting: existing.has(doc.id),
      revivesDeleted: tombstoned.has(doc.id),
    })),
    lexiconCount: file.lexicon.length,
    templateCount: file.templates.length,
  };
}

export interface PreparedLibraryImport {
  documents: DocumentRecord[];
  settings: Partial<UserSettings> | null;
  lexicon: LexiconEntry[];
  templates: TemplateFingerprintRecord[];
  /**
   * F2 勾選書的書籤（隨書覆蓋）；null＝舊備份無書籤欄位，
   * 匯入不動任何既有書籤（與備份明示零書籤區分）。
   */
  bookmarks: BookmarkRecord[] | null;
}

/**
 * 匯入前準備（純函數）：只保留勾選的書；剝除 sourceId、重建 sentences
 * （不信任檔案內衍生句子）、保留原 createdAt/updatedAt（書架排序不變）。
 * 句子重建用「匯入後生效的設定」：勾選設定用備份設定，否則用目前設定
 * （currentSettings 由呼叫端提供；未提供時退回備份設定僅供重建、不寫入）。
 */
export function prepareLibraryImport(
  file: LibraryExportFile,
  selection: LibraryImportSelection,
  currentSettings?: UserSettings,
): PreparedLibraryImport {
  const effective = selection.includeSettings
    ? file.settings
    : (currentSettings ?? file.settings);
  const documents = file.documents
    .filter((doc) => selection.documentIds.has(doc.id))
    .map((doc) => {
      const copy = { ...doc };
      delete copy.sourceId;
      const rebuilt = updateDocumentReadingOptions(
        copy,
        effective.readingOptions ?? {},
        effective.mixedLangMode ?? 'auto_per_sentence',
      );
      return { ...rebuilt, createdAt: doc.createdAt, updatedAt: doc.updatedAt };
    });
  return {
    documents,
    settings: selection.includeSettings ? file.settings : null,
    lexicon: selection.includeLexicon ? file.lexicon : [],
    templates: selection.includeTemplates ? file.templates : [],
    bookmarks:
      file.bookmarks === undefined
        ? null
        : file.bookmarks.filter((b) => selection.documentIds.has(b.documentId)),
  };
}
