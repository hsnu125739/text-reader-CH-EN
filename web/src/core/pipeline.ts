import {
  CURRENT_PIPELINE_VERSION,
  DEFAULT_SETTINGS,
  type BlockRole,
  type DocCategory,
  type DocumentRecord,
  type FingerprintSignature,
  type ImportProgress,
  type MixedLangMode,
  type ParseResult,
  type TemplateFingerprintRecord,
  type TextBlock,
} from '@reader/shared';
import { parseDocxFile } from '../parsers/docx';
import { parseEpubFile } from '../parsers/epub';
import { parseHtmlString } from '../parsers/html';
import { parseMarkdown } from '../parsers/md';
import { parsePdfFile } from '../parsers/pdf';
import { decodeTextBuffer, parsePlainText, parseTxtFile } from '../parsers/txt';
import { BIBLE_VERSE_LINE_RE } from './cleaner';
import { detectBlockQualityFlags, LOW_CONFIDENCE_THRESHOLD } from './confidence';
import { detectDocumentFeatures } from './features';
import {
  applyRulesForBlocksByPage,
  ensureBibleHeadingSpaces,
} from './rule-registry';
import {
  analyzeDocumentStructure,
  analyzeNumberingHierarchy,
  selectNumberingGroupSamples,
  type WebParseResult,
} from './structure/hierarchy';
import {
  detectNumberings,
  toBlockNumberingMeta,
  type BlockLayoutHint,
} from './structure/numbering';
import { buildSentencesFromBlocks, detectPrimaryLang } from './sentences';
import { isPolicyOverridableSkippedRole, resolveRolePolicy } from './speech';

export interface DocumentSample {
  sampleText: string;
  imageBase64?: string;
  imageMimeType?: 'image/jpeg';
}

export interface DocumentClassifyResult {
  category: DocCategory;
  confidence: number;
}

export interface DocumentPagesClassifyResult {
  categories: Record<number, DocCategory>;
  confidences: Record<number, number>;
}

export type DocumentClassifier = (sample: DocumentSample) => Promise<DocumentClassifyResult>;

export type DocumentPagesClassifier = (
  pages: { pageNumber: number; sampleText: string }[]
) => Promise<DocumentPagesClassifyResult>;

export interface ParseOptions {
  /** 直接指定互斥類別（跳過 AI 分類） */
  category?: DocCategory;
  /** 直接指定各頁互斥類別（跳過 AI 分類） */
  pageCategories?: Record<number, DocCategory>;
  /** 強制每一頁獨立判定類別（false 時僅於低信心自動升級） */
  perPageClassify?: boolean;
  /** 比對已確認之本機範本指紋，命中時跳過 AI 分類呼叫 */
  matchTemplate?: (candidate: FingerprintSignature) => TemplateFingerprintRecord | null;
  /** 開啟 AI 整理時傳入：先呼叫 Gemini Decision 2 判定類別，失敗則安全退回 'prose' */
  classify?: DocumentClassifier;
  /** 開啟「每一頁獨立判定類別」或自適應升級時傳入：針對 PDF 各頁批次呼叫 Decision 2 */
  classifyPages?: DocumentPagesClassifier;
  /** 分句與混讀模式（預設 DEFAULT_SETTINGS.mixedLangMode） */
  mixedLangMode?: MixedLangMode;
}

interface ResolvedCategoryMeta {
  category: DocCategory;
  categorySource: 'ai' | 'fingerprint' | 'default';
  categoryConfidence?: number;
  templateId?: string;
}

async function resolveCategory(
  sample: DocumentSample,
  options?: ParseOptions
): Promise<ResolvedCategoryMeta> {
  if (options?.category) {
    return { category: options.category, categorySource: 'default' };
  }
  if (!options?.classify || !sample.sampleText.trim()) {
    return { category: 'prose', categorySource: 'default' };
  }
  try {
    const res = await options.classify(sample);
    return {
      category: res.category,
      categorySource: 'ai',
      categoryConfidence: res.confidence,
    };
  } catch (err) {
    console.warn('文件分類失敗，降級為一般文章規則：', err);
    return { category: 'prose', categorySource: 'default' };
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
  'heading',
  'numbered',
  'body',
  'quote',
  'noise',
  'code',
  'table',
  'footnote',
  'verse',
  'caption',
  'sidenote',
  'meta',
  'toc',
]);

function generateDocumentId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `doc-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 同步為每個區塊產生可讀且確定的穩定錨點（`${pageNumber ?? 0}|${正規化前24字}|${同錨重複序號}`），
 * 供後續重新分析時精準與前綴轉移使用者覆寫。
 */
export function assignBlockAnchors(blocks: TextBlock[]): TextBlock[] {
  const seen = new Map<string, number>();
  return blocks.map((block) => {
    const page = block.pageNumber ?? 0;
    const norm = block.text.replace(/[\s\u00A0\u3000|]+/g, '').slice(0, 24);
    const baseKey = `${page}|${norm}`;
    const occ = seen.get(baseKey) ?? 0;
    seen.set(baseKey, occ + 1);
    const anchor = `${baseKey}|${occ}`;
    return block.anchor === anchor ? block : { ...block, anchor };
  });
}

function finalizeDocument(
  parsed: WebParseResult,
  meta: {
    category: DocCategory;
    categorySource?: 'ai' | 'fingerprint' | 'user' | 'default';
    categoryConfidence?: number;
    templateId?: string;
  } = { category: parsed.category ?? 'prose' },
  mixedLangMode: MixedLangMode = DEFAULT_SETTINGS.mixedLangMode
): DocumentRecord {
  const { category } = meta;
  const categorySource = meta.categorySource ?? parsed.categorySource ?? 'default';
  const categoryConfidence = meta.categoryConfidence ?? parsed.categoryConfidence;
  const templateId = meta.templateId ?? parsed.templateId;
  // PDF 解析器內部已完成規則套用、結構分析與編號間距修正，避免重複處理
  let structuredBlocks: TextBlock[];
  if (parsed.sourceFormat === 'pdf') {
    structuredBlocks = parsed.blocks;
  } else {
    const hintsById = new Map<string, BlockLayoutHint>();
    const preBlocks = parsed.blocks.map((b, i) => {
      const id = b.id || `b-${String(i + 1).padStart(3, '0')}`;
      const hint = parsed.layoutHints?.[i];
      if (hint) hintsById.set(id, hint);
      return b.id === id ? b : { ...b, id };
    });
    const ruledBlocks = applyRulesForBlocksByPage(
      preBlocks,
      category,
      parsed.pageCategories,
      detectDocumentFeatures(preBlocks, category)
    );
    const alignedHints = ruledBlocks.map((b) => hintsById.get(b.id));
    structuredBlocks = ensureBibleHeadingSpaces(
      analyzeDocumentStructure(ruledBlocks, alignedHints, category, parsed.pageCategories),
      category,
      parsed.pageCategories
    );
  }
  const blocks = detectBlockQualityFlags(assignBlockAnchors(structuredBlocks), category);
  const features = detectDocumentFeatures(blocks, category);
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
    categorySource,
    ...(categoryConfidence !== undefined ? { categoryConfidence } : {}),
    ...(parsed.pageCategories ? { pageCategories: parsed.pageCategories } : {}),
    ...(parsed.pageCategoryConfidences
      ? { pageCategoryConfidences: parsed.pageCategoryConfidences }
      : {}),
    ...(parsed.skippedImagePages?.length ? { skippedImagePages: parsed.skippedImagePages } : {}),
    features,
    analysis: {
      pipelineVersion: CURRENT_PIPELINE_VERSION,
      categorySource,
      ...(categoryConfidence !== undefined ? { categoryConfidence } : {}),
      ...(templateId ? { templateId } : {}),
    },
    ...(parsed.fingerprintSignature ? { fingerprintSignature: parsed.fingerprintSignature } : {}),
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
  return finalizeDocument(
    parsed,
    { category: options?.category ?? 'prose', categorySource: 'default' },
    options?.mixedLangMode
  );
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
  const meta = await resolveCategory(sampleFromBlocks(parsed.blocks), options);
  return finalizeDocument(parsed, meta, options?.mixedLangMode);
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

  let parsed: WebParseResult;
  let meta: {
    category: DocCategory;
    categorySource?: 'ai' | 'fingerprint' | 'user' | 'default';
    categoryConfidence?: number;
    templateId?: string;
  } = { category: options?.category ?? 'prose', categorySource: 'default' };

  if (ext === 'pdf') {
    onProgress?.({ stage: 'parsing', message: `正在解析 ${fileName}…` });
    parsed = await parsePdfFile(buffer, fileName, onProgress, options);
    meta = {
      category: parsed.category ?? meta.category,
      categorySource: parsed.categorySource ?? 'default',
      categoryConfidence: parsed.categoryConfidence,
      ...(parsed.templateId ? { templateId: parsed.templateId } : {}),
    };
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
    meta = await resolveCategory(sampleFromBlocks(parsed.blocks), options);
  }

  onProgress?.({ stage: 'analyzing', message: '正在進行分句與語系分析…' });
  const record = finalizeDocument(parsed, meta, options?.mixedLangMode);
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
  return finalizeDocument(
    parsed,
    { category: options?.category ?? 'prose', categorySource: 'default' },
    options?.mixedLangMode
  );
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
  const matchedTemplate =
    !options?.category && parsed.fingerprintSignature && options?.matchTemplate
      ? options.matchTemplate(parsed.fingerprintSignature)
      : null;
  const meta: ResolvedCategoryMeta = matchedTemplate
    ? {
        category: matchedTemplate.category,
        categorySource: 'fingerprint',
        templateId: matchedTemplate.id,
      }
    : await resolveCategory(sampleFromBlocks(parsed.blocks), options);
  return finalizeDocument(parsed, meta, options?.mixedLangMode);
}

/**
 * 統一文件異動核心：重算句子與秒數、夾限 lastSentenceIndex、更新 updatedAt。
 */
function rebuildDocument(
  doc: DocumentRecord,
  blocks: TextBlock[],
  mixedLangMode: MixedLangMode,
  patch?: Partial<
    Pick<
      DocumentRecord,
      | 'aiCleaned'
      | 'aiAutoRan'
      | 'category'
      | 'categorySource'
      | 'categoryConfidence'
      | 'pageCategories'
      | 'pageCategoryConfidences'
    >
  >,
  readingOptions?: Record<string, boolean | string>
): DocumentRecord {
  const effectiveCategory = patch?.category ?? doc.category ?? 'prose';
  const flaggedBlocks = detectBlockQualityFlags(blocks, effectiveCategory);
  const features = detectDocumentFeatures(flaggedBlocks, effectiveCategory);
  const rolePolicy =
    readingOptions !== undefined ? resolveRolePolicy({ readingOptions }) : undefined;
  const { sentences, totalEstimatedSeconds } = buildSentencesFromBlocks(
    flaggedBlocks,
    doc.primaryLang,
    mixedLangMode,
    rolePolicy,
    {
      category: effectiveCategory,
      repeatChorus: Boolean(readingOptions?.['sheet.repeatChorus']),
    }
  );
  const next: DocumentRecord = {
    ...doc,
    ...patch,
    features,
    blocks: flaggedBlocks,
    sentences,
    totalEstimatedSeconds,
    lastSentenceIndex: Math.min(
      doc.lastSentenceIndex,
      Math.max(0, sentences.length - 1)
    ),
    updatedAt: new Date().toISOString(),
  };
  if (next.categoryConfidence === undefined) {
    delete next.categoryConfidence;
  }
  if (next.pageCategories === undefined) {
    delete next.pageCategories;
  }
  if (next.pageCategoryConfidences === undefined) {
    delete next.pageCategoryConfidences;
  }
  return next;
}

/**
 * 更新文件區塊並重建句子清單（維持 lastSentenceIndex 有效範圍）。
 */
export function updateDocumentBlocks(
  doc: DocumentRecord,
  blocks: TextBlock[],
  mixedLangMode: MixedLangMode,
  readingOptions?: Record<string, boolean | string>
): DocumentRecord {
  return rebuildDocument(doc, blocks, mixedLangMode, undefined, readingOptions);
}

/**
 * 切換中英混讀模式並重建句子清單（維持 lastSentenceIndex 有效範圍）。
 */
export function updateDocumentMixedLangMode(
  doc: DocumentRecord,
  mixedLangMode: MixedLangMode,
  readingOptions?: Record<string, boolean | string>
): DocumentRecord {
  return rebuildDocument(doc, doc.blocks, mixedLangMode, undefined, readingOptions);
}

/**
 * 切換朗讀模式預設或角色朗讀選項後重建句子清單（使開啟朗讀的 code／footnote／meta 進入句子列表）。
 */
export function updateDocumentReadingOptions(
  doc: DocumentRecord,
  readingOptions: Record<string, boolean | string> | undefined,
  mixedLangMode: MixedLangMode
): DocumentRecord {
  return rebuildDocument(doc, doc.blocks, mixedLangMode, undefined, readingOptions ?? {});
}

/**
 * 依指定類別（與可選逐頁分類）重跑規則與跨格式結構分析，並補齊經文綱目序號空白。
 */
export function restructureBlocksForCategory(
  blocks: TextBlock[],
  category: DocCategory,
  pageCategories?: Record<number, DocCategory>
): TextBlock[] {
  const initialFeatures = detectDocumentFeatures(blocks, category);
  const ruled = applyRulesForBlocksByPage(blocks, category, pageCategories, initialFeatures);
  const levelHints = ruled.map((b) =>
    b.role === 'heading' && b.level !== undefined ? { explicitHeadingLevel: b.level } : undefined
  );
  return ensureBibleHeadingSpaces(
    analyzeDocumentStructure(ruled, levelHints, category, pageCategories),
    category,
    pageCategories
  );
}

/**
 * 手動覆寫整份文件的互斥類別：清除逐頁分類、套用新類別區塊規則並重建句子清單。
 */
export function updateDocumentCategory(
  doc: DocumentRecord,
  category: DocCategory,
  mixedLangMode: MixedLangMode,
  readingOptions?: Record<string, boolean | string>
): DocumentRecord {
  const blocks = restructureBlocksForCategory(doc.blocks, category);
  return rebuildDocument(
    doc,
    blocks,
    mixedLangMode,
    {
      category,
      categorySource: 'user',
      categoryConfidence: undefined,
      pageCategories: undefined,
      pageCategoryConfidences: undefined,
    },
    readingOptions
  );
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

export function isDefaultSkippedRole(role: BlockRole): boolean {
  return role === 'noise' || isPolicyOverridableSkippedRole(role);
}

function isConfirmedSkipped(block: TextBlock): boolean {
  return isDefaultSkippedRole(block.ruleRole) && block.skipped;
}

function isDefinitelyNotNeedingAi(
  block: TextBlock,
  index: number,
  total: number,
  pageEdgeIds: Set<string>
): boolean {
  // 1. 規則已確認為雜訊／程式碼／註腳／目錄／中繼資訊且預設跳過，或已明確辨識為附經文
  if (isConfirmedSkipped(block) || block.role === 'verse') return true;

  const trimmed = block.text.trim();
  // 2. 明確章節／綱目序號標題或編號
  if (
    (block.role === 'heading' || block.role === 'numbered') &&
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
    if (b.pageNumber === undefined || isConfirmedSkipped(b)) continue;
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
    const isSkipped = isConfirmedSkipped(block);
    const prevTail = extractPrevTail(lastValidText);
    if (!isSkipped) {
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

export interface AiDecisionInput {
  id: string;
  role: BlockRole | 'none';
  confidence?: number;
}

function applyAiFlags(
  block: TextBlock,
  flag: 'none_answer' | 'ai_rule_disagree' | null
): void {
  const set = new Set(block.flags ?? []);
  set.delete('none_answer');
  set.delete('ai_rule_disagree');
  if (flag) set.add(flag);
  if (set.size > 0) block.flags = Array.from(set);
  else delete block.flags;
}

/**
 * 將代表區塊的 AI 決策展開至所有內容相同的重複區塊。
 */
export function expandAiDecisions(
  decisions: AiDecisionInput[],
  duplicateGroups: Map<string, string[]>
): AiDecisionInput[] {
  const expanded: AiDecisionInput[] = [];
  for (const d of decisions) {
    const ids = duplicateGroups.get(d.id) ?? [d.id];
    for (const id of ids) {
      expanded.push({
        id,
        role: d.role,
        ...(d.confidence !== undefined ? { confidence: d.confidence } : {}),
      });
    }
  }
  return expanded;
}

/**
 * 套用 Gemini AI 智慧整理的區塊分類決策：
 * - 100% 保留原有 TextBlock.text 與 ruleRole 不改寫
 * - 'none' 回應：維持規則判斷，記錄 roleConfidence 與 'none_answer' 待確認旗標
 * - AI 與規則一致：採納結果、清除待確認旗標
 * - AI 與規則不一致且信心 >= LOW_CONFIDENCE_THRESHOLD：以 AI 為準，不標記待確認（保留 ruleRole 供還原）
 * - AI 與規則不一致且信心 < LOW_CONFIDENCE_THRESHOLD：維持規則判斷，標記 'ai_rule_disagree' 待確認
 */
export function applyAiDecisions(
  doc: DocumentRecord,
  decisions: AiDecisionInput[],
  mixedLangMode: MixedLangMode
): DocumentRecord {
  const decisionMap = new Map<string, AiDecisionInput>();
  for (const item of decisions) {
    if (item.role === 'none' || VALID_ROLES.has(item.role)) {
      decisionMap.set(item.id, item);
    }
  }

  const updatedBlocks: TextBlock[] = doc.blocks.map((block) => {
    const decision = decisionMap.get(block.id);
    if (!decision) return block;

    const confidencePatch =
      decision.confidence !== undefined ? { roleConfidence: decision.confidence } : {};

    if (decision.role === 'none') {
      const nextBlock: TextBlock = { ...block, ...confidencePatch };
      applyAiFlags(nextBlock, 'none_answer');
      return nextBlock;
    }

    const nextRole = decision.role;
    const isAgree = nextRole === block.ruleRole;
    const isConfident =
      decision.confidence === undefined || decision.confidence >= LOW_CONFIDENCE_THRESHOLD;

    if (!isAgree && !isConfident) {
      const nextBlock: TextBlock = {
        ...block,
        role: block.ruleRole,
        skipped: isDefaultSkippedRole(block.ruleRole),
        roleSource: 'rule',
        ...confidencePatch,
      };
      applyAiFlags(nextBlock, 'ai_rule_disagree');
      return nextBlock;
    }

    const nextBlock: TextBlock = {
      ...block,
      role: nextRole,
      skipped: isDefaultSkippedRole(nextRole),
      roleSource: 'ai',
      ...confidencePatch,
    };
    if (nextRole === 'heading' || nextRole === 'numbered') {
      if (nextBlock.level === undefined) nextBlock.level = block.ruleLevel ?? 1;
      if (nextBlock.levelSource === undefined) nextBlock.levelSource = 'rule';
      if (nextRole !== 'numbered') delete nextBlock.numbering;
    } else {
      delete nextBlock.level;
      delete nextBlock.levelSource;
      delete nextBlock.levelConfidence;
      delete nextBlock.numbering;
    }
    applyAiFlags(nextBlock, null);
    return nextBlock;
  });

  let finalBlocks = updatedBlocks;
  if (finalBlocks.some((b) => b.role === 'numbered' && !b.numbering)) {
    const nums = detectNumberings(
      finalBlocks.map((b) => ({
        text: b.text,
        skip: b.role !== 'numbered',
      })),
      doc.category ?? 'prose'
    );
    finalBlocks = finalBlocks.map((b, i) => {
      if (b.role !== 'numbered' || b.numbering || !nums[i]) return b;
      return { ...b, numbering: toBlockNumberingMeta(nums[i]!) };
    });
  }

  return rebuildDocument(doc, finalBlocks, mixedLangMode, { aiCleaned: true, aiAutoRan: true });
}

export interface AiHierarchyRequestItem {
  id: string;
  text: string;
  prefix?: string;
  pageNumber?: number;
  styleHint?: string;
  groupId?: string;
  groupCount?: number;
}

export interface AiHierarchySelection {
  headingItems: AiHierarchyRequestItem[];
  numberedItems: AiHierarchyRequestItem[];
  /** groupId -> 該樣式群組內全部 block ID（僅 > 80 筆啟用方案一抽樣時有值） */
  numberedGroupMembers: Map<string, string[]>;
}

const MAX_HIERARCHY_SAMPLE_TOTAL = 80;

/**
 * 準備 M3 AI 第二階段層次確認請求包：
 * - heading（3.3）：收集全部未跳過標題
 * - numbered（3.4）：<= 80 筆全數送出；> 80 筆依方案一以 `selectNumberingGroupSamples` 群組抽樣（每組 5–8 筆，總數 <= 80）
 */
export function selectBlocksForAiHierarchy(
  blocks: readonly TextBlock[],
  category: DocCategory = 'prose'
): AiHierarchySelection {
  const headingItems: AiHierarchyRequestItem[] = [];
  const numberedIndices: number[] = [];

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.skipped) continue;
    if (b.role === 'heading') {
      const ruleLvl = b.ruleLevel ?? b.level;
      headingItems.push({
        id: b.id,
        text: b.text.slice(0, 50),
        ...(b.pageNumber !== undefined ? { pageNumber: b.pageNumber } : {}),
        ...(ruleLvl !== undefined ? { styleHint: `規則L${ruleLvl}` } : {}),
      });
    } else if (b.role === 'numbered') {
      numberedIndices.push(i);
    }
  }

  const numberedItems: AiHierarchyRequestItem[] = [];
  const numberedGroupMembers = new Map<string, string[]>();

  const toNumberedItem = (
    b: TextBlock,
    extra?: { groupId: string; groupCount: number }
  ): AiHierarchyRequestItem => {
    const prefix = b.numbering?.rawToken;
    const ruleLvl = b.ruleLevel ?? b.level;
    const styleParts: string[] = [];
    if (b.numbering) styleParts.push(b.numbering.tokenType);
    if (ruleLvl !== undefined) styleParts.push(`規則L${ruleLvl}`);
    return {
      id: b.id,
      text: b.text.slice(0, 50),
      ...(prefix ? { prefix } : {}),
      ...(b.pageNumber !== undefined ? { pageNumber: b.pageNumber } : {}),
      ...(styleParts.length > 0 ? { styleHint: styleParts.join(' ') } : {}),
      ...(extra ?? {}),
    };
  };

  if (numberedIndices.length <= MAX_HIERARCHY_SAMPLE_TOTAL) {
    for (const idx of numberedIndices) {
      numberedItems.push(toNumberedItem(blocks[idx]));
    }
    return { headingItems, numberedItems, numberedGroupMembers };
  }

  // > 80 筆：方案一群組代表抽樣；以 ruleLevel 作為 styleId 避免遺失 layoutHints 而誤併同樣式不同層群組
  const { hierarchy } = analyzeNumberingHierarchy(
    numberedIndices.map((idx) => {
      const b = blocks[idx];
      const ruleLvl = b.ruleLevel ?? b.level;
      return {
        text: b.text,
        ...(ruleLvl !== undefined ? { hint: { styleId: `L${ruleLvl}` } } : {}),
      };
    }),
    category
  );

  // 保留無法被 detectNumberings 辨識的 numbered 區塊（例如 aiClean 升級但前綴非標準）
  const coveredPositions = new Set<number>();
  for (const g of hierarchy.groups) {
    for (const pos of g.memberIndices) coveredPositions.add(pos);
  }
  const unmatchedPositions = numberedIndices
    .map((_, pos) => pos)
    .filter((pos) => !coveredPositions.has(pos));
  const unmatchedBudget = Math.min(
    unmatchedPositions.length,
    Math.floor(MAX_HIERARCHY_SAMPLE_TOTAL / 4)
  );
  const selections = selectNumberingGroupSamples(
    hierarchy.groups,
    MAX_HIERARCHY_SAMPLE_TOTAL - unmatchedBudget
  );
  for (const sel of selections) {
    if (sel.sampleIndices.length === 0) continue;
    const memberIds = sel.memberIndices.map((pos) => blocks[numberedIndices[pos]].id);
    numberedGroupMembers.set(sel.groupId, memberIds);
    for (const pos of sel.sampleIndices) {
      numberedItems.push(
        toNumberedItem(blocks[numberedIndices[pos]], {
          groupId: sel.groupId,
          groupCount: sel.totalCount,
        })
      );
    }
  }
  for (
    let i = 0;
    i < unmatchedPositions.length && numberedItems.length < MAX_HIERARCHY_SAMPLE_TOTAL;
    i++
  ) {
    numberedItems.push(toNumberedItem(blocks[numberedIndices[unmatchedPositions[i]]]));
  }

  return { headingItems, numberedItems, numberedGroupMembers };
}

export interface AiHierarchyDecisionInput {
  id: string;
  level: number | 'none';
  confidence?: number;
}

function applySingleLevelDecision(
  block: TextBlock,
  decision: { level: number | 'none'; confidence?: number }
): TextBlock {
  const nextBlock: TextBlock = { ...block };
  if (decision.confidence !== undefined) nextBlock.levelConfidence = decision.confidence;
  else delete nextBlock.levelConfidence;

  if (decision.level === 'none') {
    applyAiFlags(nextBlock, 'none_answer');
    return nextBlock;
  }

  const ruleLvl = block.ruleLevel ?? block.level;
  const isAgree = ruleLvl !== undefined && decision.level === ruleLvl;
  const isConfident =
    decision.confidence === undefined || decision.confidence >= LOW_CONFIDENCE_THRESHOLD;

  if (!isAgree && !isConfident) {
    if (ruleLvl !== undefined) nextBlock.level = ruleLvl;
    nextBlock.levelSource = 'rule';
    applyAiFlags(nextBlock, 'ai_rule_disagree');
    return nextBlock;
  }

  nextBlock.level = decision.level;
  nextBlock.levelSource = 'ai';
  applyAiFlags(nextBlock, null);
  return nextBlock;
}

/**
 * 套用 M3 AI 層次確認決策（含群組抽樣回填）：
 * - 100% 保留原有 TextBlock.text、ruleRole 與 ruleLevel
 * - 信心 >= LOW_CONFIDENCE_THRESHOLD 採納並標記 levelSource: 'ai'
 * - 群組抽樣回填採信心加權多數決，避免單一離群樣本覆寫整組
 */
export function applyAiHierarchyDecisions(
  doc: DocumentRecord,
  decisions: AiHierarchyDecisionInput[],
  mixedLangMode: MixedLangMode,
  groupMembers?: Map<string, string[]>
): DocumentRecord {
  const byBlockId = new Map<string, { level: number | 'none'; confidence?: number }>();
  for (const d of decisions) {
    if (d.level === 'none' || (Number.isInteger(d.level) && d.level >= 1 && d.level <= 6)) {
      byBlockId.set(d.id, { level: d.level, confidence: d.confidence });
    }
  }
  if (byBlockId.size === 0) return doc;

  const resolvedById = new Map<string, { level: number | 'none'; confidence?: number }>();
  const groupedBlockIds = new Set<string>();

  if (groupMembers && groupMembers.size > 0) {
    for (const memberIds of groupMembers.values()) {
      const weights = new Map<number, { sum: number; count: number }>();
      let totalWeight = 0;
      let noneWeight = 0;
      let anyNone = false;
      let maxNoneConf = 0;
      let anySample = false;

      for (const mId of memberIds) {
        groupedBlockIds.add(mId);
        const dec = byBlockId.get(mId);
        if (!dec) continue;
        anySample = true;
        const w = dec.confidence ?? 1;
        totalWeight += w;
        if (dec.level === 'none') {
          anyNone = true;
          noneWeight += w;
          maxNoneConf = Math.max(maxNoneConf, dec.confidence ?? 0);
          continue;
        }
        const entry = weights.get(dec.level) ?? { sum: 0, count: 0 };
        entry.sum += w;
        entry.count += 1;
        weights.set(dec.level, entry);
      }

      if (!anySample) continue;
      let winner: { level: number; avgConf: number; weight: number } | null = null;
      for (const [lvl, entry] of weights) {
        if (!winner || entry.sum > winner.weight) {
          winner = { level: lvl, avgConf: entry.sum / entry.count, weight: entry.sum };
        }
      }

      // 加極小容差避免 IEEE 754 浮點誤差（例如 0.8+0.8+0.8 > 4.8/2）讓真平票誤判為勝出
      const halfThreshold = totalWeight / 2 + 1e-9;
      let groupDecision: { level: number | 'none'; confidence?: number };
      if (winner && winner.weight > halfThreshold) {
        groupDecision = { level: winner.level, confidence: winner.avgConf };
      } else if (anyNone && (!winner || noneWeight > halfThreshold)) {
        groupDecision = { level: 'none', confidence: maxNoneConf };
      } else {
        // 平票或票數分散（不依賴輸入順序）：保留規則層級並標記 none_answer
        groupDecision = { level: 'none', confidence: 0.5 };
      }

      for (const mId of memberIds) {
        resolvedById.set(mId, groupDecision);
      }
    }
  }

  for (const [id, dec] of byBlockId) {
    if (!groupedBlockIds.has(id)) {
      resolvedById.set(id, dec);
    }
  }

  const updatedBlocks = doc.blocks.map((block) => {
    if (block.roleSource === 'user' || block.levelSource === 'user') return block;
    const dec = resolvedById.get(block.id);
    if (!dec) return block;
    return applySingleLevelDecision(block, dec);
  });

  return rebuildDocument(doc, updatedBlocks, mixedLangMode);
}

/**
 * 一鍵還原所有區塊至規則引擎原始判定的 ruleRole 與 skipped 狀態，並清除 AI 欄位。
 */
export function restoreRuleRoles(
  doc: DocumentRecord,
  mixedLangMode: MixedLangMode
): DocumentRecord {
  const restoredBlocks: TextBlock[] = doc.blocks.map((block) => {
    const nextFlags = block.flags?.filter(
      (f) => f !== 'none_answer' && f !== 'ai_rule_disagree' && f !== 'low_confidence'
    );
    const nextBlock: TextBlock = {
      ...block,
      role: block.ruleRole,
      skipped: isDefaultSkippedRole(block.ruleRole),
      roleSource: 'rule',
    };
    delete nextBlock.roleConfidence;
    delete nextBlock.levelConfidence;
    if (block.ruleLevel !== undefined) {
      nextBlock.level = block.ruleLevel;
      nextBlock.levelSource = 'rule';
    } else {
      delete nextBlock.level;
      delete nextBlock.levelSource;
    }
    if (block.ruleRole !== 'numbered') {
      delete nextBlock.numbering;
    }
    if (nextFlags && nextFlags.length > 0) nextBlock.flags = nextFlags;
    else delete nextBlock.flags;
    return nextBlock;
  });

  return rebuildDocument(doc, restoredBlocks, mixedLangMode, { aiCleaned: false, aiAutoRan: true });
}
