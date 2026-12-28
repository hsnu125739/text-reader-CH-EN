import type { BlockRole } from '@reader/shared';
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
const MAX_BLOCKS_PER_BATCH = 80;
const MAX_PREVIEW_CHARS = 160;

export function isValidBlockRole(value: unknown): value is BlockRole {
  return typeof value === 'string' && VALID_ROLES.has(value as BlockRole);
}

const ROLE_CRITERIA: Record<BlockRole, string> = {
  h1: '主標題或書名／大章標題',
  h2: '副標題或章節標題',
  h3: '小標題或條目子標題',
  body: '一般正文段落內容',
  quote: '引言、引用語句或 block quote',
  noise: '頁首、頁尾、頁碼、導覽列、廣告、版權聲明或裝飾分隔線等應跳過雜訊',
};

interface DecisionAnswer {
  type?: string;
  choice?: unknown;
  confidence?: unknown;
}

export async function classifyBlocksWithGemini(
  blocks: AiCleanBlockInput[],
  options: GeminiClientOptions
): Promise<AiCleanDecision[]> {
  if (!options.apiKey || options.apiKey.trim() === '') {
    throw new HttpError(500, 'CONFIG_MISSING', '尚未設定 GEMINI_API_KEY。');
  }
  if (blocks.length === 0) {
    throw new HttpError(400, 'INVALID_INPUT', 'blocks 不可為空陣列。');
  }
  if (blocks.length > MAX_BLOCKS_PER_BATCH) {
    throw new HttpError(400, 'INVALID_INPUT', `單批區塊數上限為 ${MAX_BLOCKS_PER_BATCH}。`);
  }

  const model = options.model?.trim() || DEFAULT_MODEL;
  if (!model.startsWith('gemini-decision-')) {
    throw new HttpError(
      500,
      'CONFIG_MISSING',
      `GEMINI_MODEL 必須為 Decisions API 模型（例如 gemini-decision-2），目前為：${model}`
    );
  }

  const fetchFn = options.fetchFn ?? fetch;

  const input = blocks
    .map(
      (b, i) =>
        `[q_${i}] (rule=${b.currentRole}, chars=${b.charCount}) ${b.preview.slice(0, MAX_PREVIEW_CHARS)}`
    )
    .join('\n');

  const questions: Record<
    string,
    { type: 'choice'; instructions: string; criteria: Record<BlockRole, string> }
  > = {};
  for (let i = 0; i < blocks.length; i++) {
    questions[`q_${i}`] = {
      type: 'choice',
      instructions: `判斷段落 [q_${i}] 在文件中的結構角色。`,
      criteria: ROLE_CRITERIA,
    };
  }

  const res = await fetchFn(DECISIONS_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': options.apiKey,
    },
    body: JSON.stringify({
      model,
      input,
      questions,
    }),
  });

  if (res.status === 429) {
    throw new HttpError(
      429,
      'RATE_LIMITED',
      '免費 AI 額度已達目前速率限制，請稍後再試或改用手動跳過區塊。'
    );
  }
  if (!res.ok) {
    const detail = await res.text();
    throw new HttpError(
      502,
      'UPSTREAM_ERROR',
      `Gemini Decisions API 呼叫失敗（HTTP ${res.status}）：${detail.slice(0, 200)}`
    );
  }

  const payload = (await res.json()) as { answers?: Record<string, DecisionAnswer> };
  if (!payload.answers || typeof payload.answers !== 'object' || Array.isArray(payload.answers)) {
    throw new HttpError(502, 'UPSTREAM_ERROR', 'Gemini Decisions API 回應缺少 answers 物件。');
  }

  const decisions: AiCleanDecision[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const answer = payload.answers[`q_${i}`];
    if (!answer || !isValidBlockRole(answer.choice)) continue;
    decisions.push({ id: blocks[i].id, role: answer.choice });
  }
  return decisions;
}
