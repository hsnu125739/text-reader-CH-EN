import {
  DEFAULT_SETTINGS,
  type BlockRole,
  type DocCategory,
  type DocumentRecord,
  type ImportProgress,
  type MixedLangMode,
  type ParseResult,
  type TextBlock,
} from '@reader/shared';
import { parseDocxFile } from '../parsers/docx';
import { parseEpubFile } from '../parsers/epub';
import { parseHtmlString } from '../parsers/html';
import { parseMarkdown } from '../parsers/md';
import { parsePdfFile } from '../parsers/pdf';
import { decodeTextBuffer, parsePlainText, parseTxtFile } from '../parsers/txt';
import { applyRulesForBlocksByPage } from './rule-registry';
import { buildSentencesFromBlocks, detectPrimaryLang } from './sentences';

export interface DocumentSample {
  sampleText: string;
  imageBase64?: string;
  imageMimeType?: 'image/jpeg';
}

export type DocumentClassifier = (sample: DocumentSample) => Promise<DocCategory>;

export type DocumentPagesClassifier = (
  pages: { pageNumber: number; sampleText: string }[]
) => Promise<Record<number, DocCategory>>;

export interface ParseOptions {
  /** 直接指定互斥類別（跳過 AI 分類） */
  category?: DocCategory;
  /** 直接指定各頁互斥類別（跳過 AI 分類） */
  pageCategories?: Record<number, DocCategory>;
  /** 開啟 AI 整理時傳入：先呼叫 Gemini Decision 2 判定類別，失敗則安全退回 'prose' */
  classify?: DocumentClassifier;
  /** 開啟「每一頁獨立判定類別」時傳入：針對 PDF 各頁批次呼叫 Decision 2 */
  classifyPages?: DocumentPagesClassifier;
  /** 分句與混讀模式（預設 DEFAULT_SETTINGS.mixedLangMode） */
  mixedLangMode?: MixedLangMode;
}

async function resolveCategory(
  sample: DocumentSample,
  options?: ParseOptions
): Promise<DocCategory> {
  if (options?.category) return options.category;
  if (!options?.classify || !sample.sampleText.trim()) return 'prose';
  try {
    return await options.classify(sample);
  } catch {
    return 'prose';
  }
}

function sampleFromBlocks(blocks: TextBlock[]): DocumentSample {
  const sampleText = blocks
    .slice(0, 20)
    .map((b) => b.text)
    .join('\n')
    .slice(0, 1500);
  return { sampleText };
}

const VALID_ROLES = new Set<BlockRole>([
  'h1',
  'h2',
  'h3',
  'body',
  'quote',
  'noise',
]);

function generateDocumentId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `doc-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function finalizeDocument(
  parsed: ParseResult,
  category: DocCategory = parsed.category ?? 'prose',
  mixedLangMode: MixedLangMode = DEFAULT_SETTINGS.mixedLangMode
): DocumentRecord {
  // PDF 解析器內部已完成 applyRulesForBlocksByPage，避免重複清理
  const blocks =
    parsed.sourceFormat === 'pdf'
      ? parsed.blocks
      : applyRulesForBlocksByPage(parsed.blocks, category, parsed.pageCategories);
  const primaryLang = detectPrimaryLang(blocks);
  const { sentences, totalEstimatedSeconds } = buildSentencesFromBlocks(
    blocks,
    primaryLang,
    mixedLangMode
  );
  const now = new Date().toISOString();

  return {
    id: generateDocumentId(),
    title: parsed.title,
    sourceFormat: parsed.sourceFormat,
    ...(parsed.sourceRef ? { sourceRef: parsed.sourceRef } : {}),
    detectedLayout: parsed.detectedLayout,
    category,
    ...(parsed.pageCategories ? { pageCategories: parsed.pageCategories } : {}),
    ...(parsed.skippedImagePages?.length ? { skippedImagePages: parsed.skippedImagePages } : {}),
    primaryLang,
    blocks,
    sentences,
    lastSentenceIndex: 0,
    totalEstimatedSeconds,
    aiCleaned: false,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * 解析直接貼上的純文字（同步，僅套用通用規則或指定 category）。
 */
export function parsePastedText(
  text: string,
  title?: string,
  options?: Pick<ParseOptions, 'category' | 'mixedLangMode'>
): DocumentRecord {
  const parsed = parsePlainText(text, title, 'paste');
  return finalizeDocument(parsed, options?.category ?? 'prose', options?.mixedLangMode);
}

/**
 * 解析直接貼上的純文字（非同步，若提供 classify 則先以 Gemini Decision 2 判定類別）。
 */
export async function parsePastedTextAsync(
  text: string,
  title?: string,
  options?: ParseOptions
): Promise<DocumentRecord> {
  const parsed = parsePlainText(text, title, 'paste');
  const category = await resolveCategory(sampleFromBlocks(parsed.blocks), options);
  return finalizeDocument(parsed, category, options?.mixedLangMode);
}

async function readFileAsArrayBuffer(file: File): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === 'function') {
    return file.arrayBuffer();
  }
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new Error('無法讀取檔案內容'));
    reader.readAsArrayBuffer(file);
  });
}

/**
 * 在瀏覽器端解析本機檔案（txt / md / pdf / docx / epub），零上傳後端。
 */
export async function parseLocalFile(
  file: File,
  onProgress?: (p: ImportProgress) => void,
  options?: ParseOptions
): Promise<DocumentRecord> {
  const fileName = file.name || '未命名檔案';
  const ext = fileName.includes('.')
    ? fileName.slice(fileName.lastIndexOf('.') + 1).toLowerCase()
    : '';

  if (ext === 'doc') {
    throw new Error('不支援舊版 .doc 格式，請先另存為 .docx 後再匯入。');
  }

  onProgress?.({ stage: 'reading', message: `正在讀取 ${fileName}…` });
  const buffer = await readFileAsArrayBuffer(file);

  let parsed: ParseResult;
  let category: DocCategory = options?.category ?? 'prose';

  if (ext === 'pdf') {
    onProgress?.({ stage: 'parsing', message: `正在解析 ${fileName}…` });
    parsed = await parsePdfFile(buffer, fileName, onProgress, options);
    category = parsed.category ?? category;
  } else {
    onProgress?.({ stage: 'parsing', message: `正在解析 ${fileName}…` });
    switch (ext) {
      case 'txt':
        parsed = parseTxtFile(buffer, fileName);
        break;
      case 'md':
      case 'markdown':
        parsed = parseMarkdown(decodeTextBuffer(buffer), fileName, fileName);
        break;
      case 'docx':
        parsed = await parseDocxFile(buffer, fileName);
        break;
      case 'epub':
        parsed = await parseEpubFile(buffer, fileName, onProgress);
        break;
      default:
        throw new Error(
          `不支援的檔案格式（.${ext || '未知'}），請選擇 txt、md、pdf、docx 或 epub 檔案。`
        );
    }
    category = await resolveCategory(sampleFromBlocks(parsed.blocks), options);
  }

  onProgress?.({ stage: 'analyzing', message: '正在進行分句與語系分析…' });
  const record = finalizeDocument(parsed, category, options?.mixedLangMode);
  onProgress?.({ stage: 'done', message: '匯入完成' });
  return record;
}

/**
 * 解析由後端 /api/fetch-url 抓回的公開網頁或 Google Docs HTML（同步，僅套用通用規則或指定 category）。
 */
export function parseFetchedHtml(
  html: string,
  sourceFormat: 'url' | 'gdoc',
  sourceRef: string,
  options?: Pick<ParseOptions, 'category' | 'mixedLangMode'>
): DocumentRecord {
  const parsed = parseHtmlString(html, sourceFormat, sourceRef);
  return finalizeDocument(parsed, options?.category ?? 'prose', options?.mixedLangMode);
}

/**
 * 解析公開網頁或 Google Docs HTML（非同步，若提供 classify 則先以 Gemini Decision 2 判定類別）。
 */
export async function parseFetchedHtmlAsync(
  html: string,
  sourceFormat: 'url' | 'gdoc',
  sourceRef: string,
  options?: ParseOptions
): Promise<DocumentRecord> {
  const parsed = parseHtmlString(html, sourceFormat, sourceRef);
  const category = await resolveCategory(sampleFromBlocks(parsed.blocks), options);
  return finalizeDocument(parsed, category, options?.mixedLangMode);
}

/**
 * 統一文件異動核心：重算句子與秒數、夾限 lastSentenceIndex、更新 updatedAt。
 */
function rebuildDocument(
  doc: DocumentRecord,
  blocks: TextBlock[],
  mixedLangMode: MixedLangMode,
  patch?: Partial<Pick<DocumentRecord, 'aiCleaned'>>
): DocumentRecord {
  const { sentences, totalEstimatedSeconds } = buildSentencesFromBlocks(
    blocks,
    doc.primaryLang,
    mixedLangMode
  );
  return {
    ...doc,
    ...patch,
    blocks,
    sentences,
    totalEstimatedSeconds,
    lastSentenceIndex: Math.min(
      doc.lastSentenceIndex,
      Math.max(0, sentences.length - 1)
    ),
    updatedAt: new Date().toISOString(),
  };
}

/**
 * 更新文件區塊並重建句子清單（維持 lastSentenceIndex 有效範圍）。
 */
export function updateDocumentBlocks(
  doc: DocumentRecord,
  blocks: TextBlock[],
  mixedLangMode: MixedLangMode
): DocumentRecord {
  return rebuildDocument(doc, blocks, mixedLangMode);
}

/**
 * 切換中英混讀模式並重建句子清單（維持 lastSentenceIndex 有效範圍）。
 */
export function updateDocumentMixedLangMode(
  doc: DocumentRecord,
  mixedLangMode: MixedLangMode
): DocumentRecord {
  return rebuildDocument(doc, doc.blocks, mixedLangMode);
}

/**
 * 套用 Gemini AI 智慧整理的區塊分類決策：
 * - 100% 保留原有 TextBlock.text 與 ruleRole 不改寫
 * - 僅更新 role 與 skipped（role === 'noise' 自動設為 skipped: true）
 */
export function applyAiDecisions(
  doc: DocumentRecord,
  decisions: { id: string; role: BlockRole }[],
  mixedLangMode: MixedLangMode
): DocumentRecord {
  const decisionMap = new Map<string, BlockRole>();
  for (const item of decisions) {
    if (VALID_ROLES.has(item.role)) {
      decisionMap.set(item.id, item.role);
    }
  }

  const updatedBlocks: TextBlock[] = doc.blocks.map((block) => {
    const nextRole = decisionMap.get(block.id);
    if (!nextRole) return block;
    return {
      ...block,
      role: nextRole,
      skipped: nextRole === 'noise',
    };
  });

  return rebuildDocument(doc, updatedBlocks, mixedLangMode, { aiCleaned: true });
}

/**
 * 一鍵還原所有區塊至規則引擎原始判定的 ruleRole 與 skipped 狀態。
 */
export function restoreRuleRoles(
  doc: DocumentRecord,
  mixedLangMode: MixedLangMode
): DocumentRecord {
  const restoredBlocks: TextBlock[] = doc.blocks.map((block) => ({
    ...block,
    role: block.ruleRole,
    skipped: block.ruleRole === 'noise',
  }));

  return rebuildDocument(doc, restoredBlocks, mixedLangMode, { aiCleaned: false });
}
