import { DOC_CATEGORIES, parseRetryAfterSec, type BlockRole, type DocCategory } from '@reader/shared';
import { HttpError } from './errors.js';

export interface AiCleanBlockInput {
  id: string;
  preview: string;
  charCount: number;
  pageNumber?: number;
  prevTail?: string;
}

export interface AiCleanDecision {
  id: string;
  role: BlockRole | 'none';
  confidence: number;
}

export interface GeminiClientOptions {
  apiKey: string | undefined;
  model?: string;
  fetchFn?: typeof fetch;
}

type AiCleanRole = 'heading' | 'numbered' | 'body' | 'quote' | 'noise';

const DEFAULT_MODEL = 'gemini-decision-2';
const DECISIONS_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions';
const VALID_ROLES = new Set<AiCleanRole>(['heading', 'numbered', 'body', 'quote', 'noise']);
const VALID_CATEGORIES = new Set<DocCategory>(DOC_CATEGORIES.map((c) => c.id));
export const MAX_BLOCKS_PER_BATCH = 80;
export const MAX_PAGES_PER_BATCH = 40;
export const MAX_PREVIEW_CHARS = 50;
export const MAX_PREV_TAIL_CHARS = 25;
export const MAX_CLASSIFY_TEXT_CHARS = 2000;
export const MAX_PAGE_SAMPLE_CHARS = 500;

export function isValidBlockRole(value: unknown): value is AiCleanRole {
  return typeof value === 'string' && VALID_ROLES.has(value as AiCleanRole);
}

function toFiniteConfidence(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function isValidDocCategory(value: unknown): value is DocCategory {
  return typeof value === 'string' && VALID_CATEGORIES.has(value as DocCategory);
}

export interface AiClassifyInput {
  sampleText: string;
  imageBase64?: string;
  imageMimeType?: 'image/jpeg' | 'image/png';
}

export interface AiClassifyResult {
  category: DocCategory;
  confidence: number;
}

export interface AiClassifyPageInput {
  pageNumber: number;
  sampleText: string;
}

export interface AiClassifyPageResult {
  pageNumber: number;
  category: DocCategory;
  confidence: number;
}

function buildCategoryCriteria(): Record<DocCategory, string> {
  return DOC_CATEGORIES.reduce(
    (acc, item) => {
      acc[item.id] = item.decisionCriteria;
      return acc;
    },
    {} as Record<DocCategory, string>
  );
}

function resolveDecisionModel(options: GeminiClientOptions): { apiKey: string; model: string } {
  if (!options.apiKey || options.apiKey.trim() === '') {
    throw new HttpError(500, 'CONFIG_MISSING', '尚未設定 GEMINI_API_KEY。');
  }
  const model = options.model?.trim() || DEFAULT_MODEL;
  if (!model.startsWith('gemini-decision-')) {
    throw new HttpError(
      500,
      'CONFIG_MISSING',
      `GEMINI_MODEL 必須為 Decisions API 模型（例如 gemini-decision-2），目前為：${model}`
    );
  }
  return { apiKey: options.apiKey, model };
}

const ROLE_GUIDE = [
  '角色定義：heading=無序號標題/書名/章名；numbered=有序號或項目符號的大點/中點/小點/條列；body=一般正文；quote=引言/經文引用；noise=頁首頁尾/頁碼/導覽/廣告/版權/時間戳/和弦/裝飾線等非正文雜訊；none=無法判別或混合兩種以上角色。',
  '每筆格式：[編號] 頁碼(若有) 全段字數 | 前段末尾：前一區塊的最後一小段(若有) | 本段開頭：待判斷區塊前50字',
].join('\n');

const COMPACT_ROLE_CRITERIA: Record<AiCleanRole | 'none', string> = {
  heading: '無序號標題',
  numbered: '有編號/符號標題',
  body: '正文',
  quote: '引言',
  noise: '雜訊',
  none: '無法判別或混合角色',
};

const CATEGORY_GUIDE = `類別定義：${DOC_CATEGORIES.map((c) => `${c.id}=${c.decisionCriteria}`).join('；')}`;

const COMPACT_CATEGORY_CRITERIA: Record<DocCategory, string> = DOC_CATEGORIES.reduce(
  (acc, item) => {
    acc[item.id] = item.label;
    return acc;
  },
  {} as Record<DocCategory, string>
);

interface DecisionAnswer {
  type?: string;
  choice?: unknown;
  confidence?: unknown;
}

async function requestDecisions(
  payload: { input: unknown; questions: Record<string, unknown> },
  options: GeminiClientOptions,
  rateLimitMessage: string
): Promise<Record<string, DecisionAnswer>> {
  const { apiKey, model } = resolveDecisionModel(options);
  const fetchFn = options.fetchFn ?? fetch;

  const res = await fetchFn(DECISIONS_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({ model, input: payload.input, questions: payload.questions }),
  });

  if (res.status === 429) {
    const retryAfterSec = parseRetryAfterSec(res.headers.get('retry-after'));
    throw new HttpError(429, 'RATE_LIMITED', rateLimitMessage, retryAfterSec);
  }
  if (!res.ok) {
    const detail = await res.text();
    throw new HttpError(
      502,
      'UPSTREAM_ERROR',
      `Gemini Decisions API 呼叫失敗（HTTP ${res.status}）：${detail.slice(0, 200)}`
    );
  }

  const body = (await res.json()) as { answers?: Record<string, DecisionAnswer> };
  if (!body.answers || typeof body.answers !== 'object' || Array.isArray(body.answers)) {
    throw new HttpError(502, 'UPSTREAM_ERROR', 'Gemini Decisions API 回應缺少 answers 物件。');
  }
  return body.answers;
}

export async function classifyBlocksWithGemini(
  blocks: AiCleanBlockInput[],
  options: GeminiClientOptions
): Promise<AiCleanDecision[]> {
  if (blocks.length === 0) {
    throw new HttpError(400, 'INVALID_INPUT', 'blocks 不可為空陣列。');
  }
  if (blocks.length > MAX_BLOCKS_PER_BATCH) {
    throw new HttpError(400, 'INVALID_INPUT', `單批區塊數上限為 ${MAX_BLOCKS_PER_BATCH}。`);
  }

  const input = [
    ROLE_GUIDE,
    ...blocks.map((b, i) => {
      const pagePart = b.pageNumber !== undefined ? `第${b.pageNumber}頁 ` : '';
      const tail = b.prevTail ? b.prevTail.slice(-MAX_PREV_TAIL_CHARS).trim() : '';
      const tailPart = tail ? ` | 前段末尾：${tail}` : '';
      return `[q_${i}] ${pagePart}全段${b.charCount}字${tailPart} | 本段開頭：${b.preview.slice(0, MAX_PREVIEW_CHARS)}`;
    }),
  ].join('\n');

  const questions: Record<string, unknown> = {};
  for (let i = 0; i < blocks.length; i++) {
    questions[`q_${i}`] = {
      type: 'choice',
      instructions: `[q_${i}]角色`,
      criteria: COMPACT_ROLE_CRITERIA,
    };
  }

  const answers = await requestDecisions(
    { input, questions },
    options,
    '免費 AI 額度已達目前速率限制，請稍後再試或改用手動跳過區塊。'
  );

  const decisions: AiCleanDecision[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const answer = answers[`q_${i}`];
    if (!answer) continue;
    if (answer.choice === 'none' || isValidBlockRole(answer.choice)) {
      decisions.push({
        id: blocks[i].id,
        role: answer.choice,
        confidence: toFiniteConfidence(answer.confidence),
      });
    }
  }
  return decisions;
}

export async function classifyDocumentCategoryWithGemini(
  input: AiClassifyInput,
  options: GeminiClientOptions
): Promise<AiClassifyResult> {
  const trimmedText = input.sampleText.trim().slice(0, MAX_CLASSIFY_TEXT_CHARS);
  if (trimmedText.length === 0) {
    throw new HttpError(400, 'INVALID_INPUT', 'sampleText 不可為空。');
  }

  const criteria = buildCategoryCriteria();
  const multimodalInput =
    input.imageBase64 && input.imageMimeType
      ? [
          {
            type: 'image',
            data: input.imageBase64,
            mime_type: input.imageMimeType,
          },
          { type: 'text', text: trimmedText },
        ]
      : trimmedText;

  const answers = await requestDecisions(
    {
      input: multimodalInput,
      questions: {
        doc_category: {
          type: 'choice',
          instructions: '判斷這份文件屬於哪一個互斥的文件類別。',
          criteria,
        },
      },
    },
    options,
    '免費 AI 額度已達目前速率限制，請稍後再試或改用通用規則。'
  );

  const answer = answers.doc_category;
  if (!answer || !isValidDocCategory(answer.choice)) {
    throw new HttpError(502, 'UPSTREAM_ERROR', 'Gemini Decisions API 回傳了無效的文件類別。');
  }
  return { category: answer.choice, confidence: toFiniteConfidence(answer.confidence) };
}

export type AiHierarchyKind = 'heading' | 'numbered';

export interface AiHierarchyItemInput {
  id: string;
  text: string;
  prefix?: string;
  pageNumber?: number;
  styleHint?: string;
  groupId?: string;
  groupCount?: number;
}

export interface AiHierarchyDecision {
  id: string;
  level: number | 'none';
  confidence: number;
}

export const MAX_HIERARCHY_TEXT_CHARS = 50;
export const MAX_HIERARCHY_PREFIX_CHARS = 16;
export const MAX_HIERARCHY_STYLE_CHARS = 40;

const VALID_HIERARCHY_KINDS = new Set<AiHierarchyKind>(['heading', 'numbered']);
const HIERARCHY_LEVEL_CHOICES = new Set(['1', '2', '3', '4', '5', '6']);

const HIERARCHY_CRITERIA: Record<string, string> = {
  '1': '第1層（最頂層）',
  '2': '第2層',
  '3': '第3層',
  '4': '第4層',
  '5': '第5層',
  '6': '第6層（最深層）',
  none: '無法判別',
};

export function isValidHierarchyKind(value: unknown): value is AiHierarchyKind {
  return typeof value === 'string' && VALID_HIERARCHY_KINDS.has(value as AiHierarchyKind);
}

export async function classifyHierarchyWithGemini(
  kind: AiHierarchyKind,
  items: AiHierarchyItemInput[],
  options: GeminiClientOptions
): Promise<AiHierarchyDecision[]> {
  if (!isValidHierarchyKind(kind)) {
    throw new HttpError(400, 'INVALID_INPUT', 'kind 必須為 heading 或 numbered。');
  }
  if (items.length === 0) {
    throw new HttpError(400, 'INVALID_INPUT', 'items 不可為空陣列。');
  }
  if (items.length > MAX_BLOCKS_PER_BATCH) {
    throw new HttpError(400, 'INVALID_INPUT', `單批項目數上限為 ${MAX_BLOCKS_PER_BATCH}。`);
  }

  const guide =
    kind === 'heading'
      ? '任務：比較全文所有無序號標題，為每一筆指定階層深度（1=最頂層書名/主標/篇名，2=次標/節題，依序至 6；無法判別選 none）。'
      : '任務：比較全文所有有編號或項目符號的條目，依前綴類型、出現脈絡與樣式提示判斷階層深度（1=最頂層如壹/第一章，2=次層如一，3=1.，4=a.，依序至 6；同群組樣本原則上屬同一層；無法判別選 none）。';

  const input = [
    guide,
    ...items.map((item, i) => {
      const parts: string[] = [];
      if (item.pageNumber !== undefined) parts.push(`第${item.pageNumber}頁`);
      if (item.groupId) {
        parts.push(
          item.groupCount !== undefined
            ? `群組${item.groupId}(共${item.groupCount}筆)`
            : `群組${item.groupId}`
        );
      }
      if (item.prefix) parts.push(`前綴：${item.prefix.slice(0, MAX_HIERARCHY_PREFIX_CHARS)}`);
      if (item.styleHint) parts.push(`樣式：${item.styleHint.slice(0, MAX_HIERARCHY_STYLE_CHARS)}`);
      const header = parts.length > 0 ? `${parts.join(' ')} | ` : '';
      return `[q_${i}] ${header}內文：${item.text.slice(0, MAX_HIERARCHY_TEXT_CHARS)}`;
    }),
  ].join('\n');

  const questions: Record<string, unknown> = {};
  for (let i = 0; i < items.length; i++) {
    questions[`q_${i}`] = {
      type: 'choice',
      instructions: `[q_${i}]層級`,
      criteria: HIERARCHY_CRITERIA,
    };
  }

  const answers = await requestDecisions(
    { input, questions },
    options,
    '免費 AI 額度已達目前速率限制，請稍後再試或保留規則判斷層級。'
  );

  const decisions: AiHierarchyDecision[] = [];
  for (let i = 0; i < items.length; i++) {
    const answer = answers[`q_${i}`];
    if (!answer) continue;
    if (answer.choice === 'none') {
      decisions.push({
        id: items[i].id,
        level: 'none',
        confidence: toFiniteConfidence(answer.confidence),
      });
    } else if (typeof answer.choice === 'string' && HIERARCHY_LEVEL_CHOICES.has(answer.choice)) {
      decisions.push({
        id: items[i].id,
        level: Number.parseInt(answer.choice, 10),
        confidence: toFiniteConfidence(answer.confidence),
      });
    }
  }
  return decisions;
}

export async function classifyPagesWithGemini(
  pages: AiClassifyPageInput[],
  options: GeminiClientOptions
): Promise<AiClassifyPageResult[]> {
  if (pages.length === 0) {
    throw new HttpError(400, 'INVALID_INPUT', 'pages 不可為空陣列。');
  }
  if (pages.length > MAX_PAGES_PER_BATCH) {
    throw new HttpError(400, 'INVALID_INPUT', `單批頁數上限為 ${MAX_PAGES_PER_BATCH}。`);
  }

  const input = [
    CATEGORY_GUIDE,
    ...pages.map(
      (p) => `[page_${p.pageNumber}] ${p.sampleText.trim().slice(0, MAX_PAGE_SAMPLE_CHARS)}`
    ),
  ].join('\n\n');

  const questions: Record<string, unknown> = {};
  for (const p of pages) {
    questions[`page_${p.pageNumber}`] = {
      type: 'choice',
      instructions: `[page_${p.pageNumber}]類別`,
      criteria: COMPACT_CATEGORY_CRITERIA,
    };
  }

  const answers = await requestDecisions(
    { input, questions },
    options,
    '免費 AI 額度已達目前速率限制，請稍後再試或改用通用規則。'
  );

  const results: AiClassifyPageResult[] = [];
  for (const p of pages) {
    const answer = answers[`page_${p.pageNumber}`];
    if (!answer || !isValidDocCategory(answer.choice)) continue;
    results.push({
      pageNumber: p.pageNumber,
      category: answer.choice,
      confidence: toFiniteConfidence(answer.confidence),
    });
  }
  if (results.length === 0) {
    throw new HttpError(502, 'UPSTREAM_ERROR', 'Gemini Decisions API 未回傳任何有效的分頁類別。');
  }
  return results;
}
