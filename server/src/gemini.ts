import { DOC_CATEGORIES, type BlockRole, type DocCategory } from '@reader/shared';
import { HttpError } from './errors.js';

export interface AiCleanBlockInput {
  id: string;
  currentRole: BlockRole;
  preview: string;
  charCount: number;
}

export interface AiCleanDecision {
  id: string;
  role: BlockRole;
}

export interface GeminiClientOptions {
  apiKey: string | undefined;
  model?: string;
  fetchFn?: typeof fetch;
}

const DEFAULT_MODEL = 'gemini-decision-2';
const DECISIONS_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions';
const VALID_ROLES = new Set<BlockRole>(['h1', 'h2', 'h3', 'body', 'quote', 'noise']);
const VALID_CATEGORIES = new Set<DocCategory>(DOC_CATEGORIES.map((c) => c.id));
export const MAX_BLOCKS_PER_BATCH = 80;
export const MAX_PAGES_PER_BATCH = 40;
export const MAX_PREVIEW_CHARS = 160;
export const MAX_CLASSIFY_TEXT_CHARS = 2000;
export const MAX_PAGE_SAMPLE_CHARS = 500;

export function isValidBlockRole(value: unknown): value is BlockRole {
  return typeof value === 'string' && VALID_ROLES.has(value as BlockRole);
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

const ROLE_CRITERIA: Record<BlockRole, string> = {
  h1: '主標題或書名／大章標題',
  h2: '副標題或章節標題',
  h3: '小標題或條目子標題',
  body: '一般正文段落內容',
  quote: '引言、引用語句或 block quote',
  noise: '頁首、頁尾、頁碼、導覽列、廣告、版權聲明、時間戳、留言數、樂譜和弦／調號／簡譜記號或裝飾分隔線等非朗讀正文雜訊',
};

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
    throw new HttpError(429, 'RATE_LIMITED', rateLimitMessage);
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

  const input = blocks
    .map(
      (b, i) =>
        `[q_${i}] (rule=${b.currentRole}, chars=${b.charCount}) ${b.preview.slice(0, MAX_PREVIEW_CHARS)}`
    )
    .join('\n');

  const questions: Record<string, unknown> = {};
  for (let i = 0; i < blocks.length; i++) {
    questions[`q_${i}`] = {
      type: 'choice',
      instructions: `判斷段落 [q_${i}] 在文件中的結構角色。`,
      criteria: ROLE_CRITERIA,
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
    if (!answer || !isValidBlockRole(answer.choice)) continue;
    decisions.push({ id: blocks[i].id, role: answer.choice });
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
            inline_data: {
              mime_type: input.imageMimeType,
              data: input.imageBase64,
            },
          },
          { text: trimmedText },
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
  const confidence =
    typeof answer.confidence === 'number' && Number.isFinite(answer.confidence)
      ? answer.confidence
      : 0;

  return { category: answer.choice, confidence };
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

  const criteria = buildCategoryCriteria();
  const input = pages
    .map((p) => `[page_${p.pageNumber}] ${p.sampleText.trim().slice(0, MAX_PAGE_SAMPLE_CHARS)}`)
    .join('\n\n');

  const questions: Record<string, unknown> = {};
  for (const p of pages) {
    questions[`page_${p.pageNumber}`] = {
      type: 'choice',
      instructions: `判斷第 ${p.pageNumber} 頁 [page_${p.pageNumber}] 屬於哪一個互斥的文件類別。僅依據該頁自身特徵判斷，不受其他頁面類別影響。`,
      criteria,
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
    const confidence =
      typeof answer.confidence === 'number' && Number.isFinite(answer.confidence)
        ? answer.confidence
        : 0;
    results.push({
      pageNumber: p.pageNumber,
      category: answer.choice,
      confidence,
    });
  }
  if (results.length === 0) {
    throw new HttpError(502, 'UPSTREAM_ERROR', 'Gemini Decisions API 未回傳任何有效的分頁類別。');
  }
  return results;
}
