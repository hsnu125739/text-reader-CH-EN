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
import { BIBLE_VERSE_LINE_RE } from './cleaner';
import { applyRulesForBlocksByPage, applyRulesForCategory } from './rule-registry';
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
  } catch (err) {
    console.warn('文件分類失敗，降級為一般文章規則：', err);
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
  patch?: Partial<Pick<DocumentRecord, 'aiCleaned' | 'category' | 'pageCategories'>>
): DocumentRecord {
  const { sentences, totalEstimatedSeconds } = buildSentencesFromBlocks(
    blocks,
    doc.primaryLang,
    mixedLangMode
  );
  const next: DocumentRecord = {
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
  if (next.pageCategories === undefined) {
    delete next.pageCategories;
  }
  return next;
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
 * 手動覆寫整份文件的互斥類別：清除逐頁分類、套用新類別區塊規則並重建句子清單。
 */
export function updateDocumentCategory(
  doc: DocumentRecord,
  category: DocCategory,
  mixedLangMode: MixedLangMode
): DocumentRecord {
  const blocks = applyRulesForCategory(doc.blocks, category);
  return rebuildDocument(doc, blocks, mixedLangMode, {
    category,
    pageCategories: undefined,
  });
}

const AI_PREVIEW_CHARS = 50;
const AI_PREV_TAIL_CHARS = 25;
const DEFINITE_HEADING_PREFIX_RE =
  /^(?:[壹貳參叁肆伍陸柒捌玖拾]+[\s、]|[一二三四五六七八九十]+[\s、.]|第.{1,5}[部篇卷章節回]|Chapter\s+\d+|Part\s+\d+)/i;
const SUSPICIOUS_PROSE_RE =
  /(?:https?:\/\/|www\.|@|©|Copyright|doi:|arXiv:|ISBN|延伸閱讀|相關|訂閱|分享|留言|版權)/i;
const LEADING_QUOTE_RE = /^[「『“"]/;
const TRAILING_PAREN_REF_RE = /[（(][^（）()]{1,24}\d[^（）()]{0,12}[）)]\s*$/;
const NOISE_SYMBOL_OR_DIGIT_RE = /[0-9|｜•·─━—–_=+*/\\<>[\]{}#@$%^&~]/g;

export interface AiCleanCandidate {
  id: string;
  preview: string;
  charCount: number;
  pageNumber?: number;
  prevTail?: string;
}

function extractPrevTail(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  if (trimmed.length <= AI_PREV_TAIL_CHARS) return trimmed;
  return `…${trimmed.slice(-(AI_PREV_TAIL_CHARS - 1))}`;
}

function isDefinitelyNotNeedingAi(
  block: TextBlock,
  index: number,
  total: number,
  pageEdgeIds: Set<string>
): boolean {
  // 1. 規則已確認為雜訊且預設跳過
  if (block.ruleRole === 'noise' && block.skipped) return true;

  const trimmed = block.text.trim();
  // 2. 明確章節／綱目序號標題
  if (
    (block.role === 'h1' || block.role === 'h2' || block.role === 'h3') &&
    DEFINITE_HEADING_PREFIX_RE.test(trimmed)
  ) {
    return true;
  }

  if (block.role !== 'body') return false;

  // 3. 縮排附經文或讀經行維持一般正文
  if (BIBLE_VERSE_LINE_RE.test(trimmed)) return true;

  // 4. 非文件首尾、非短頁邊緣且無異常特徵的長正文段落
  if (index < 5 || index >= total - 5) return false;
  if (pageEdgeIds.has(block.id) && trimmed.length < 100) return false;
  if (trimmed.length < 65) return false;
  if (!/[。！？.!?]/.test(trimmed)) return false;
  if (LEADING_QUOTE_RE.test(trimmed)) return false;
  if (TRAILING_PAREN_REF_RE.test(trimmed)) return false;
  if (SUSPICIOUS_PROSE_RE.test(trimmed)) return false;
  const noisyCount = trimmed.match(NOISE_SYMBOL_OR_DIGIT_RE)?.length ?? 0;
  if (noisyCount / trimmed.length >= 0.3) return false;
  return true;
}

/**
 * 篩選出最關鍵／最易出錯的區塊交給 Gemini Decision 2 判斷，並對完全相同內容去重。
 */
export function selectBlocksForAiClean(blocks: TextBlock[]): {
  candidates: AiCleanCandidate[];
  duplicateGroups: Map<string, string[]>;
} {
  const pageFirst = new Map<number, string>();
  const pageLast = new Map<number, string>();
  for (const b of blocks) {
    if (b.pageNumber === undefined || (b.ruleRole === 'noise' && b.skipped)) continue;
    if (!pageFirst.has(b.pageNumber)) pageFirst.set(b.pageNumber, b.id);
    pageLast.set(b.pageNumber, b.id);
  }
  const pageEdgeIds = new Set<string>([...pageFirst.values(), ...pageLast.values()]);

  const candidates: AiCleanCandidate[] = [];
  const keyToRepId = new Map<string, string>();
  const duplicateGroups = new Map<string, string[]>();
  let lastValidText = '';

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const isConfirmedNoise = block.ruleRole === 'noise' && block.skipped;
    const prevTail = extractPrevTail(lastValidText);
    if (!isConfirmedNoise) {
      lastValidText = block.text;
    }
    if (isDefinitelyNotNeedingAi(block, i, blocks.length, pageEdgeIds)) continue;
    const preview = block.text.slice(0, AI_PREVIEW_CHARS);
    const key = `${block.role}|${preview}`;
    const repId = keyToRepId.get(key);
    if (repId) {
      duplicateGroups.get(repId)!.push(block.id);
      continue;
    }
    keyToRepId.set(key, block.id);
    duplicateGroups.set(block.id, [block.id]);
    candidates.push({
      id: block.id,
      preview,
      charCount: block.text.length,
      ...(block.pageNumber !== undefined ? { pageNumber: block.pageNumber } : {}),
      ...(prevTail ? { prevTail } : {}),
    });
  }

  return { candidates, duplicateGroups };
}

/**
 * 將代表區塊的 AI 決策展開至所有內容相同的重複區塊。
 */
export function expandAiDecisions(
  decisions: { id: string; role: BlockRole }[],
  duplicateGroups: Map<string, string[]>
): { id: string; role: BlockRole }[] {
  const expanded: { id: string; role: BlockRole }[] = [];
  for (const d of decisions) {
    const ids = duplicateGroups.get(d.id) ?? [d.id];
    for (const id of ids) {
      expanded.push({ id, role: d.role });
    }
  }
  return expanded;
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
