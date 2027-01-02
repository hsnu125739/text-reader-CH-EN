import { DOC_CATEGORIES, parseRetryAfterSec, type BlockRole, type DocCategory } from '@reader/shared';
import type {
  AiCleanBlockInput as ContractAiCleanBlockInput,
  AiClassifyPageInput as ContractAiClassifyPageInput,
  AiClassifyRequest,
  AiHierarchyItemInput as ContractAiHierarchyItemInput,
  AiMergePairInput as ContractAiMergePairInput,
  AiOcrGlyphsRequest,
} from '@reader/shared/contract';
import { HttpError, upstreamFetchError } from './errors.js';

export type AiCleanBlockInput = ContractAiCleanBlockInput;

export interface AiCleanDecision {
  id: string;
  role: BlockRole | 'none';
  confidence: number;
}

export interface GeminiClientOptions {
  apiKey: string | undefined;
  model?: string;
  visionModel?: string;
  visionFallbackModel?: string;
  fetchFn?: typeof fetch;
}

type AiCleanRole = 'heading' | 'numbered' | 'body' | 'quote' | 'noise';

const DEFAULT_MODEL = 'gemini-decision-2';
const DEFAULT_VISION_MODEL = 'gemini-helium';
const DEFAULT_VISION_FALLBACK_MODEL = 'gemini-3.6-flash';
const DECISIONS_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions';
const GENERATE_CONTENT_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const VISION_TIMEOUT_MS = 50_000;
export const MAX_PUA_ITEMS_PER_BATCH = 20;
export const MAX_PUA_SAMPLE_CHARS = 80;
export const MAX_PUA_SAMPLES_PER_ITEM = 2;
const VALID_ROLES = new Set<AiCleanRole>(['heading', 'numbered', 'body', 'quote', 'noise']);
const VALID_CATEGORIES = new Set<DocCategory>(DOC_CATEGORIES.map((c) => c.id));
export const MAX_BLOCKS_PER_BATCH = 80;
export const MAX_PAGES_PER_BATCH = 40;
export const MAX_PREVIEW_CHARS = 50;
export const MAX_PREV_TAIL_CHARS = 25;
export const MAX_MERGE_SIDE_CHARS = 60;
export const MAX_CLASSIFY_TEXT_CHARS = 2000;
export const MAX_PAGE_SAMPLE_CHARS = 500;

export function isValidBlockRole(value: unknown): value is AiCleanRole {
  return typeof value === 'string' && VALID_ROLES.has(value as AiCleanRole);
}

function toFiniteConfidence(value: unknown): number {
  // 夾限 0–1（架構書 §12.1）：上游回傳異常值不外洩至契約
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(1, Math.max(0, value))
    : 0;
}

/** 上游錯誤消毒（S9）：細節只進 server log，對外通用訊息 */
function upstreamError(context: string, status: number, detail: string): HttpError {
  console.error(`[upstream] ${context} HTTP ${status}: ${detail.slice(0, 500)}`);
  return new HttpError(502, 'UPSTREAM_ERROR', `${context}失敗（HTTP ${status}），請稍後再試。`);
}

export function isValidDocCategory(value: unknown): value is DocCategory {
  return typeof value === 'string' && VALID_CATEGORIES.has(value as DocCategory);
}

export type AiClassifyInput = AiClassifyRequest;

export interface AiClassifyResult {
  category: DocCategory;
  confidence: number;
  degraded?: 'text-only';
}

export type AiClassifyPageInput = ContractAiClassifyPageInput;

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
      'GEMINI_MODEL 必須為 Decisions API 模型（例如 gemini-decision-2）。'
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

  let res: Response;
  try {
    res = await fetchFn(DECISIONS_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({ model, input: payload.input, questions: payload.questions }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    // O1：逾時 504、網路錯誤 502，不再以未攔截例外變 500
    throw upstreamFetchError('Gemini Decisions API 呼叫', err);
  }

  if (res.status === 429) {
    const retryAfterSec = parseRetryAfterSec(res.headers.get('retry-after'));
    throw new HttpError(429, 'RATE_LIMITED', rateLimitMessage, retryAfterSec);
  }
  if (!res.ok) {
    throw upstreamError('Gemini Decisions API 呼叫', res.status, await res.text());
  }

  const body = (await res.json().catch(() => {
    throw new HttpError(502, 'UPSTREAM_ERROR', 'Gemini Decisions API 回應格式無效。');
  })) as { answers?: Record<string, DecisionAnswer> };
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

export type AiMergePairInput = ContractAiMergePairInput;

export interface AiMergeDecision {
  id: string;
  merge: boolean;
  confidence: number;
}

const MERGE_PAIR_CRITERIA: Record<'merge' | 'split', string> = {
  merge: '同一句被分頁截斷，應合併',
  split: '兩段獨立內容，應分開',
};

export async function classifyMergePairsWithGemini(
  pairs: AiMergePairInput[],
  options: GeminiClientOptions
): Promise<AiMergeDecision[]> {
  if (pairs.length === 0) {
    throw new HttpError(400, 'INVALID_INPUT', 'pairs 不可為空陣列。');
  }
  if (pairs.length > MAX_BLOCKS_PER_BATCH) {
    throw new HttpError(400, 'INVALID_INPUT', `單批組數上限為 ${MAX_BLOCKS_PER_BATCH}。`);
  }

  const input = [
    '任務：判斷每組跨頁相鄰正文是否為同一句被分頁截斷。若語意未完、應接續朗讀則選 merge；若為獨立段落/條目/標題則選 split。',
    ...pairs.map((p, i) => {
      const pagePart = p.pageNumber !== undefined ? `第${p.pageNumber}頁 ` : '';
      return `[q_${i}] ${pagePart}前段尾：${p.prevTail.slice(-MAX_MERGE_SIDE_CHARS).trim()} | 後段頭：${p.nextHead.slice(0, MAX_MERGE_SIDE_CHARS).trim()}`;
    }),
  ].join('\n');

  const questions: Record<string, unknown> = {};
  for (let i = 0; i < pairs.length; i++) {
    questions[`q_${i}`] = {
      type: 'choice',
      instructions: `[q_${i}]是否合併`,
      criteria: MERGE_PAIR_CRITERIA,
    };
  }

  const answers = await requestDecisions(
    { input, questions },
    options,
    '免費 AI 額度已達目前速率限制，請稍後再試或保留分頁邊界。'
  );

  const decisions: AiMergeDecision[] = [];
  for (let i = 0; i < pairs.length; i++) {
    const answer = answers[`q_${i}`];
    if (!answer) continue;
    if (answer.choice === 'merge' || answer.choice === 'split') {
      decisions.push({
        id: pairs[i].id,
        merge: answer.choice === 'merge',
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

  const ask = (input: unknown) =>
    requestDecisions(
      {
        input,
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

  // D-01：AI 不設每日硬上限，靠上游 429 降級。附圖（Vision）分類遇 429
  // 改純文字分類一次；純文字仍 429 才回 RATE_LIMITED 供前端降級提示。
  let answers: Record<string, DecisionAnswer>;
  let degraded: 'text-only' | undefined;
  try {
    answers = await ask(multimodalInput);
  } catch (err) {
    const hasImage = Boolean(input.imageBase64 && input.imageMimeType);
    if (!hasImage || !(err instanceof HttpError) || err.code !== 'RATE_LIMITED') {
      throw err;
    }
    answers = await ask(trimmedText);
    degraded = 'text-only';
  }

  const answer = answers.doc_category;
  if (!answer || !isValidDocCategory(answer.choice)) {
    throw new HttpError(502, 'UPSTREAM_ERROR', 'Gemini Decisions API 回傳了無效的文件類別。');
  }
  return {
    category: answer.choice,
    confidence: toFiniteConfidence(answer.confidence),
    ...(degraded ? { degraded } : {}),
  };
}

export type AiHierarchyKind = 'heading' | 'numbered';

export type AiHierarchyItemInput = ContractAiHierarchyItemInput;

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

export type PuaOcrItemInput = AiOcrGlyphsRequest['items'][number];

export type PuaOcrInput = AiOcrGlyphsRequest;

export interface PuaOcrSuggestion {
  best: string;
  alts: string[];
}

export interface PuaOcrResult {
  results: Record<string, PuaOcrSuggestion>;
  modelUsed: string;
}

function buildPuaOcrPrompt(items: readonly PuaOcrItemInput[]): string {
  const n = items.length;
  const lines = [
    `附件圖片為一份中文直排書籍（PDF）中無法解碼的私用區（PUA）造字拼圖，共 ${n} 格，每格左上角標有 #1 至 #${n} 編號。`,
    '請同時依據「字形圖片的實際筆劃／外框」與「前後文語境（文中每一個待辨識字元皆已標記為【#編號】）」判斷每個編號對應的字元或標點。',
    '',
    '判斷原則：',
    '1. 以圖片的實際字形與結構為主要依據，語境僅用於輔助確認；切勿僅因語境順口而忽略圖片筆劃。',
    '2. 若圖片為直排排版而旋轉的標點符號，請將 `best` 轉為對應的橫排標準標點，並注意區分單線與雙線、左／開與右／關的成對關係。',
    '3. 若圖片為舊字形或異體字，請在 `best` 提供最適合現代繁體中文閱讀與語音朗讀的標準常用字，並將實際印刷的異體字形放入 `alts`。',
    '4. 若某編號同時存在合理的其他候選字或候選標點（例如單／雙線、常見異體或形近字），請列於 `alts` 陣列（最多 3 個、不重複、不含 `best`）；若無合理備選則給空陣列 `[]`。',
    '',
    '輸出格式：只回傳合法 JSON 物件，不要加任何說明文字。格式如下：',
    `{"1": {"best": "單一字元", "alts": ["備選1"]}, ..., "${n}": {"best": "單一字元", "alts": []}}`,
    '',
    '前後文範例：',
  ];
  for (const item of items) {
    const ctx = item.samples.length > 0 ? item.samples.join(' ／ ') : '（無前後文範例）';
    lines.push(`#${item.num}: ${ctx}`);
  }
  return lines.join('\n');
}

function parsePuaOcrResponse(
  rawText: string,
  items: readonly PuaOcrItemInput[]
): Record<string, PuaOcrSuggestion> {
  let clean = rawText.trim();
  if (clean.startsWith('```')) {
    clean = clean.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(clean);
  } catch {
    throw new HttpError(502, 'UPSTREAM_ERROR', 'Gemini 視覺辨識回傳非合法 JSON。');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(502, 'UPSTREAM_ERROR', 'Gemini 視覺辨識回傳格式無效。');
  }
  const obj = parsed as Record<string, unknown>;
  const results: Record<string, PuaOcrSuggestion> = {};
  for (const item of items) {
    const key = String(item.num);
    const row = obj[key];
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const rawBest = (row as Record<string, unknown>).best;
    if (typeof rawBest !== 'string') continue;
    const best = rawBest.trim();
    if (!best) continue;
    const rawAlts = (row as Record<string, unknown>).alts;
    const alts: string[] = [];
    if (Array.isArray(rawAlts)) {
      for (const a of rawAlts) {
        if (typeof a !== 'string') continue;
        const val = a.trim();
        if (val && val !== best && !alts.includes(val)) {
          alts.push(val);
          if (alts.length >= 3) break;
        }
      }
    }
    results[key] = { best, alts };
  }
  if (Object.keys(results).length === 0) {
    throw new HttpError(502, 'UPSTREAM_ERROR', 'Gemini 視覺辨識未回傳任何有效字元結果。');
  }
  return results;
}

class RetryableVisionError extends Error {
  constructor(
    readonly causeError: HttpError
  ) {
    super(causeError.message);
  }
}

async function requestVisionModel(
  model: string,
  apiKey: string,
  input: PuaOcrInput,
  prompt: string,
  fetchFn: typeof fetch
): Promise<Record<string, PuaOcrSuggestion>> {
  const generationConfig: Record<string, unknown> = {
    responseMimeType: 'application/json',
  };
  // 實測 gemini-helium 在 minimal 下可達 15/15 且 0 思考 token；3.6-flash 須保留預設思考避免誤判
  if (model === 'gemini-helium') {
    generationConfig.thinkingConfig = { thinkingLevel: 'minimal' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VISION_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetchFn(`${GENERATE_CONTENT_BASE}/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: prompt },
              {
                inline_data: {
                  mime_type: input.imageMimeType,
                  data: input.imageBase64,
                },
              },
            ],
          },
        ],
        generationConfig,
      }),
      signal: controller.signal,
    });
  } catch (err) {
    // O1：逾時 504、網路錯誤 502；兩者皆可退備援模型（RetryableVisionError）
    throw new RetryableVisionError(upstreamFetchError('Gemini 視覺辨識', err));
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 429) {
    const retryAfterSec = parseRetryAfterSec(res.headers.get('retry-after'));
    throw new RetryableVisionError(
      new HttpError(429, 'RATE_LIMITED', 'AI 視覺辨識額度達目前速率限制，請稍後再試。', retryAfterSec)
    );
  }
  if (!res.ok) {
    const err = upstreamError('Gemini 視覺辨識', res.status, await res.text());
    if (res.status === 503 || res.status === 504) {
      throw new RetryableVisionError(err);
    }
    throw err;
  }

  const data = (await res.json().catch(() => {
    throw new HttpError(502, 'UPSTREAM_ERROR', 'Gemini 視覺辨識回應格式無效。');
  })) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
  };
  const parts = data.candidates?.[0]?.content?.parts ?? [];
  const rawText = parts
    .filter((p) => !p.thought && typeof p.text === 'string')
    .map((p) => p.text)
    .join('');
  return parsePuaOcrResponse(rawText, input.items);
}

/**
 * 辨識去重後的 PUA 造字編號拼圖（圖文並送）。
 * 主力模型遇 429 / 503 / 逾時時自動退回備援模型一次。
 */
export async function recognizePuaGlyphsWithGemini(
  input: PuaOcrInput,
  options: GeminiClientOptions
): Promise<PuaOcrResult> {
  if (!options.apiKey || options.apiKey.trim() === '') {
    throw new HttpError(500, 'CONFIG_MISSING', '尚未設定 GEMINI_API_KEY。');
  }
  if (input.items.length === 0 || input.items.length > MAX_PUA_ITEMS_PER_BATCH) {
    throw new HttpError(400, 'INVALID_INPUT', `items 必須為 1 至 ${MAX_PUA_ITEMS_PER_BATCH} 筆。`);
  }

  const primary = options.visionModel?.trim() || DEFAULT_VISION_MODEL;
  const fallback = options.visionFallbackModel?.trim() || DEFAULT_VISION_FALLBACK_MODEL;
  const fetchFn = options.fetchFn ?? fetch;
  const prompt = buildPuaOcrPrompt(input.items);

  try {
    const results = await requestVisionModel(primary, options.apiKey, input, prompt, fetchFn);
    return { results, modelUsed: primary };
  } catch (err) {
    if (!(err instanceof RetryableVisionError)) {
      throw err;
    }
    if (!fallback || fallback === primary) {
      throw err.causeError;
    }
    try {
      const results = await requestVisionModel(fallback, options.apiKey, input, prompt, fetchFn);
      return { results, modelUsed: fallback };
    } catch (fallbackErr) {
      throw fallbackErr instanceof RetryableVisionError ? fallbackErr.causeError : fallbackErr;
    }
  }
}
