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
import { applyRulesForBlocksByPage, applyRulesForCategory } from './rule-registry';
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
  'h1',
  'h2',
  'h3',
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
  parsed: ParseResult,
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
  // PDF 解析器內部已完成 applyRulesForBlocksByPage，避免重複清理
  const ruledBlocks =
    parsed.sourceFormat === 'pdf'
      ? parsed.blocks
      : applyRulesForBlocksByPage(
          parsed.blocks,
          category,
          parsed.pageCategories,
          detectDocumentFeatures(parsed.blocks, category)
        );
  const blocks = detectBlockQualityFlags(assignBlockAnchors(ruledBlocks), category);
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

  let parsed: ParseResult;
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
 * 手動覆寫整份文件的互斥類別：清除逐頁分類、套用新類別區塊規則並重建句子清單。
 */
export function updateDocumentCategory(
  doc: DocumentRecord,
  category: DocCategory,
  mixedLangMode: MixedLangMode,
  readingOptions?: Record<string, boolean | string>
): DocumentRecord {
  const initialFeatures = detectDocumentFeatures(doc.blocks, category);
  const blocks = applyRulesForCategory(doc.blocks, category, initialFeatures);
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

function toggleFlag(
  flags: string[] | undefined,
  flag: string,
  present: boolean
): string[] | undefined {
  const set = new Set(flags ?? []);
  if (present) set.add(flag);
  else set.delete(flag);
  return set.size > 0 ? Array.from(set) : undefined;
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
      let nextFlags = toggleFlag(block.flags, 'ai_rule_disagree', false);
      nextFlags = toggleFlag(nextFlags, 'none_answer', true);
      const nextBlock: TextBlock = {
        ...block,
        ...confidencePatch,
      };
      if (nextFlags) nextBlock.flags = nextFlags;
      else delete nextBlock.flags;
      return nextBlock;
    }

    const nextRole = decision.role;
    const isAgree = nextRole === block.ruleRole;
    const isConfident =
      decision.confidence === undefined || decision.confidence >= LOW_CONFIDENCE_THRESHOLD;

    if (!isAgree && !isConfident) {
      let nextFlags = toggleFlag(block.flags, 'none_answer', false);
      nextFlags = toggleFlag(nextFlags, 'ai_rule_disagree', true);
      const nextBlock: TextBlock = {
        ...block,
        role: block.ruleRole,
        skipped: isDefaultSkippedRole(block.ruleRole),
        roleSource: 'rule',
        ...confidencePatch,
      };
      if (nextFlags) nextBlock.flags = nextFlags;
      else delete nextBlock.flags;
      return nextBlock;
    }

    let nextFlags = toggleFlag(block.flags, 'none_answer', false);
    nextFlags = toggleFlag(nextFlags, 'ai_rule_disagree', false);
    const nextBlock: TextBlock = {
      ...block,
      role: nextRole,
      skipped: isDefaultSkippedRole(nextRole),
      roleSource: 'ai',
      ...confidencePatch,
    };
    if (nextFlags) nextBlock.flags = nextFlags;
    else delete nextBlock.flags;
    return nextBlock;
  });

  return rebuildDocument(doc, updatedBlocks, mixedLangMode, { aiCleaned: true, aiAutoRan: true });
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
    if (nextFlags && nextFlags.length > 0) nextBlock.flags = nextFlags;
    else delete nextBlock.flags;
    return nextBlock;
  });

  return rebuildDocument(doc, restoredBlocks, mixedLangMode, { aiCleaned: false, aiAutoRan: true });
}
