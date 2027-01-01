import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { QuotaAnomaly } from '@reader/shared';
import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  resolveVoiceTier,
} from '@reader/shared/contract';
import { assertPasscode, verifyPasscode } from './auth.js';
import { HttpError } from './errors.js';
import { fetchPublicUrl, type HostResolver } from './fetch-url.js';
import { GcpTtsClient, sanitizeSsmlForTier } from './gcp-tts.js';
import {
  classifyBlocksWithGemini,
  classifyDocumentCategoryWithGemini,
  classifyHierarchyWithGemini,
  classifyMergePairsWithGemini,
  classifyPagesWithGemini,
  isValidHierarchyKind,
  MAX_BLOCKS_PER_BATCH,
  MAX_CLASSIFY_TEXT_CHARS,
  MAX_PAGE_SAMPLE_CHARS,
  MAX_PAGES_PER_BATCH,
  MAX_PUA_ITEMS_PER_BATCH,
  MAX_PUA_SAMPLE_CHARS,
  MAX_PUA_SAMPLES_PER_ITEM,
  recognizePuaGlyphsWithGemini,
  type AiClassifyPageInput,
  type AiCleanBlockInput,
  type AiHierarchyItemInput,
  type AiMergePairInput,
  type PuaOcrItemInput,
} from './gemini.js';
import { VOICE_TIERS, type QuotaStore } from './quota-store.js';

export interface AppDeps {
  passcode: string | undefined;
  allowedOrigin?: string;
  quotaStore: QuotaStore;
  ttsClient: GcpTtsClient;
  geminiApiKey?: string;
  geminiModel?: string;
  geminiVisionModel?: string;
  geminiVisionFallbackModel?: string;
  fetchFn?: typeof fetch;
  resolveHostname?: HostResolver;
  now?: () => Date;
}

const MAX_TTS_BYTES = 5000;
const encoder = new TextEncoder();
const validTiers = new Set<string>(VOICE_TIERS);

const DEFAULT_MAX_JSON_BYTES = 64 * 1024;
const IMAGE_MAX_JSON_BYTES = 512 * 1024;
const MAX_AI_TEXT_FIELD_CHARS = 500;
const MAX_AI_META_FIELD_CHARS = 128;

/**
 * JSON body 串流上限（S9）：逐 chunk 讀取、超過上限立即中斷，
 * 不在 Content-Length 缺失時先全讀入記憶體才驗大小。
 */
async function readBodyWithLimit(req: Request, maxBytes: number): Promise<string> {
  const cl = Number(req.headers.get('content-length'));
  if (Number.isFinite(cl) && cl > maxBytes) {
    throw new HttpError(400, 'INVALID_INPUT', '請求內容超過大小上限。');
  }
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new HttpError(400, 'INVALID_INPUT', '請求內容超過大小上限。');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function parseJsonObject(
  req: Request,
  maxBytes = DEFAULT_MAX_JSON_BYTES
): Promise<Record<string, unknown>> {
  const raw = await readBodyWithLimit(req, maxBytes);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'INVALID_INPUT', '請求內容必須為合法 JSON。');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'INVALID_INPUT', '請求內容必須為 JSON 物件。');
  }
  return body as Record<string, unknown>;
}

/** Pure portable Hono app factory (zero node:* imports). */
export function createApp(deps: AppDeps): Hono {
  const expectedPasscode = assertPasscode(deps.passcode);
  const nowFn = deps.now ?? (() => new Date());
  const origins = deps.allowedOrigin
    ? deps.allowedOrigin.split(',').map((o) => o.trim()).filter(Boolean)
    : ['http://localhost:5173'];

  const app = new Hono();

  app.use(
    '/api/*',
    cors({
      origin: origins.length === 1 ? origins[0] : origins,
      allowMethods: ['GET', 'POST', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'X-App-Passcode', CONTRACT_VERSION_HEADER],
      exposeHeaders: ['X-TTS-Chars-Charged', 'X-TTS-Tier-Remaining', 'Retry-After', CONTRACT_VERSION_HEADER],
    })
  );

  /** AI 計數 best-effort（S9/D-01）：只統計不硬鎖，計數失敗不使已成功回應變 500 */
  const noteAiRequest = async (): Promise<void> => {
    try {
      await deps.quotaStore.incrementAiRequests(nowFn());
    } catch (err) {
      console.error('[ai.count]', err instanceof Error ? err.message : String(err));
    }
  };

  /** 配額異常記錄 best-effort：記錄失敗只進 log，不影響主回應 */
  const noteAnomaly = async (anomaly: QuotaAnomaly): Promise<void> => {
    console.error('[quota.anomaly]', JSON.stringify(anomaly));
    try {
      await deps.quotaStore.recordAnomaly(anomaly);
    } catch (err) {
      console.error('[quota.anomaly.record]', err instanceof Error ? err.message : String(err));
    }
  };

  // 契約版本 handshake（S9）：所有 /api/* 回應帶版本 header；不符僅由 client 提示，不硬擋
  app.use('/api/*', async (c, next) => {
    await next();
    c.header(CONTRACT_VERSION_HEADER, String(CONTRACT_VERSION));
  });

  app.notFound((c) =>
    c.json({ error: { code: 'NOT_FOUND', message: '找不到此端點。' } }, 404)
  );

  app.onError((err, c) => {
    if (err instanceof HttpError) {
      if (err.retryAfterSec !== undefined) {
        c.header('Retry-After', String(err.retryAfterSec));
      }
      return c.json({ error: { code: err.code, message: err.message } }, err.status);
    }
    console.error('[app.onError]', err instanceof Error ? err.message : String(err));
    return c.json(
      { error: { code: 'UPSTREAM_ERROR', message: '伺服器處理請求時發生未預期錯誤。' } },
      500
    );
  });

  app.get('/api/health', (c) => c.json({ ok: true, contractVersion: CONTRACT_VERSION }));

  /**
   * 通行碼失敗節流（S9）：以來源 IP 為鍵（Worker 的 CF-Connecting-IP 為準；
   * 本機/反向代理退回 X-Forwarded-For 首段，無則共用 unknown 桶）。
   * 鎖定期間直接 429 且不延長窗口；成功清除計數。
   * 節流 store 故障時 fail-open 只進 log（通行碼本身仍把關，見部署手冊）。
   */
  const authKey = (c: { req: { header(name: string): string | undefined } }): string =>
    c.req.header('CF-Connecting-IP')?.trim() ||
    c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
    'unknown';

  app.use('/api/*', async (c, next) => {
    if (c.req.path === '/api/health') return next();
    const key = authKey(c);
    let priorFailures = 0;
    try {
      const throttle = await deps.quotaStore.getAuthThrottle(key, nowFn());
      priorFailures = throttle.failures;
      if (throttle.locked) {
        throw new HttpError(
          429,
          'RATE_LIMITED',
          '通行碼失敗次數過多，請稍後再試。',
          throttle.retryAfterSec
        );
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
      console.error('[auth.throttle]', err instanceof Error ? err.message : String(err));
    }
    const provided = c.req.header('X-App-Passcode');
    if (!verifyPasscode(expectedPasscode, provided)) {
      try {
        await deps.quotaStore.recordAuthFailure(key, nowFn());
      } catch (err) {
        console.error('[auth.record]', err instanceof Error ? err.message : String(err));
      }
      throw new HttpError(401, 'UNAUTHORIZED', '通行碼錯誤或未提供。');
    }
    try {
      if (priorFailures > 0) await deps.quotaStore.clearAuthFailures(key);
    } catch (err) {
      console.error('[auth.clear]', err instanceof Error ? err.message : String(err));
    }
    return next();
  });

  app.post('/api/auth/verify', (c) => c.json({ ok: true, contractVersion: CONTRACT_VERSION }));

  app.get('/api/quota', async (c) => {
    const status = await deps.quotaStore.getStatus(nowFn());
    return c.json(status);
  });

  app.get('/api/voices', async (c) => {
    const result = await deps.ttsClient.listVoices();
    return c.json(result);
  });

  app.post('/api/fetch-url', async (c) => {
    const body = await parseJsonObject(c.req.raw);
    if (typeof body.url !== 'string' || body.url.trim().length === 0) {
      throw new HttpError(400, 'INVALID_INPUT', '請提供有效的 url 欄位。');
    }
    const result = await fetchPublicUrl(body.url.trim(), {
      fetchFn: deps.fetchFn,
      resolveHostname: deps.resolveHostname,
    });
    return c.json(result);
  });

  app.post('/api/tts', async (c) => {
    const body = await parseJsonObject(c.req.raw);
    const { inputType, content, voiceName, languageCode, tier } = body;

    if (inputType !== 'ssml' && inputType !== 'text') {
      throw new HttpError(400, 'INVALID_INPUT', 'inputType 必須為 ssml 或 text。');
    }
    if (typeof content !== 'string' || content.trim().length === 0) {
      throw new HttpError(400, 'INVALID_INPUT', 'content 不可為空。');
    }
    if (typeof voiceName !== 'string' || voiceName.trim().length === 0) {
      throw new HttpError(400, 'INVALID_INPUT', 'voiceName 不可為空。');
    }
    if (typeof languageCode !== 'string' || languageCode.trim().length === 0) {
      throw new HttpError(400, 'INVALID_INPUT', 'languageCode 不可為空。');
    }
    if (typeof tier !== 'string' || !validTiers.has(tier)) {
      throw new HttpError(400, 'INVALID_INPUT', 'tier 必須為 wavenet、neural2 或 chirp3_hd。');
    }

    // TTS tier 後端權威核對（S9）：聲線→tier 由後端判定，前端宣告僅為提示；
    // 不符或無法判定（未納入配額等級的聲線）一律拒絕、零扣額零上游。
    const authoritativeTier = resolveVoiceTier(voiceName.trim());
    if (authoritativeTier === null) {
      throw new HttpError(
        400,
        'TIER_MISMATCH',
        '此聲線未納入配額等級，請改選聲線清單中的聲線。'
      );
    }
    if (authoritativeTier !== tier) {
      throw new HttpError(
        400,
        'TIER_MISMATCH',
        `聲線等級與宣告不符（聲線為 ${authoritativeTier}），請重新選擇聲線後再試。`
      );
    }
    const voiceTier = authoritativeTier;
    const effectiveContent = inputType === 'ssml' ? sanitizeSsmlForTier(content, voiceTier) : content;
    if (encoder.encode(effectiveContent).byteLength > MAX_TTS_BYTES) {
      throw new HttpError(400, 'INVALID_INPUT', `單次 TTS 內容不可超過 ${MAX_TTS_BYTES} bytes。`);
    }

    if (!deps.ttsClient.isConfigured()) {
      throw new HttpError(
        500,
        'CONFIG_MISSING',
        '尚未設定 GCP Cloud TTS 憑證（GCP_SA_KEY_PATH / GCP_SA_KEY_JSON）。'
      );
    }

    const charCount = [...effectiveContent].length;
    const reservation = await deps.quotaStore.consumeOrReject(voiceTier, charCount, nowFn());
    if (!reservation.ok) {
      throw new HttpError(
        429,
        'QUOTA_EXCEEDED',
        `本月 ${voiceTier} 免費額度安全上限已達標，已鎖定合成。`
      );
    }

    let audio: Uint8Array;
    let retryExtraChars: number;
    try {
      const result = await deps.ttsClient.synthesize({
        inputType,
        content: effectiveContent,
        voiceName: voiceName.trim(),
        languageCode: languageCode.trim(),
        tier: voiceTier,
      });
      audio = result.audio;
      retryExtraChars = result.retryExtraChars;
    } catch (err) {
      try {
        await deps.quotaStore.refund(reservation.monthKey, voiceTier, charCount);
      } catch (refundErr) {
        console.error('[tts.refund]', refundErr instanceof Error ? refundErr.message : String(refundErr));
        await noteAnomaly({
          at: nowFn().toISOString(),
          kind: 'refund-failed',
          tier: voiceTier,
          chars: charCount,
          monthKey: reservation.monthKey,
        });
      }
      throw err;
    }

    // 重試 break 標籤補扣（S9）：音訊已合成，補扣不成不扣留音訊，
    // 改記錄異常並於配額查詢呈現；補扣成功則反映於回應 header。
    let chargedChars = charCount;
    let remainingChars = reservation.remainingChars;
    if (retryExtraChars > 0) {
      try {
        const extra = await deps.quotaStore.consumeOrReject(voiceTier, retryExtraChars, nowFn());
        if (extra.ok) {
          chargedChars += retryExtraChars;
          remainingChars = extra.remainingChars;
        } else {
          await noteAnomaly({
            at: nowFn().toISOString(),
            kind: 'retry-extra-unpaid',
            tier: voiceTier,
            chars: retryExtraChars,
            monthKey: reservation.monthKey,
          });
        }
      } catch (err) {
        console.error('[tts.retry-charge]', err instanceof Error ? err.message : String(err));
        await noteAnomaly({
          at: nowFn().toISOString(),
          kind: 'retry-extra-unpaid',
          tier: voiceTier,
          chars: retryExtraChars,
          monthKey: reservation.monthKey,
        });
      }
    }

    return new Response(audio.buffer.slice(audio.byteOffset, audio.byteOffset + audio.byteLength) as ArrayBuffer, {
      status: 200,
      headers: {
        'Content-Type': 'audio/mpeg',
        'X-TTS-Chars-Charged': String(chargedChars),
        'X-TTS-Tier-Remaining': String(remainingChars),
      },
    });
  });

  app.post('/api/ai-clean', async (c) => {
    const body = await parseJsonObject(c.req.raw);
    if (!Array.isArray(body.blocks) || body.blocks.length === 0 || body.blocks.length > MAX_BLOCKS_PER_BATCH) {
      throw new HttpError(400, 'INVALID_INPUT', `blocks 必須為 1 至 ${MAX_BLOCKS_PER_BATCH} 筆的陣列。`);
    }

    const blocks: AiCleanBlockInput[] = body.blocks.map((item) => {
      if (!item || typeof item !== 'object') {
        throw new HttpError(400, 'INVALID_INPUT', 'blocks 元素格式錯誤。');
      }
      const { id, preview, charCount, pageNumber, prevTail } = item as Record<string, unknown>;
      if (typeof id !== 'string' || id.length === 0) {
        throw new HttpError(400, 'INVALID_INPUT', '區塊缺少有效 id。');
      }
      if (typeof preview !== 'string' || preview.length > MAX_AI_TEXT_FIELD_CHARS) {
        throw new HttpError(400, 'INVALID_INPUT', `區塊 ${id} 的 preview 無效或過長。`);
      }
      if (typeof charCount !== 'number' || !Number.isFinite(charCount) || charCount < 0) {
        throw new HttpError(400, 'INVALID_INPUT', `區塊 ${id} 的 charCount 無效。`);
      }
      if (
        pageNumber !== undefined &&
        (typeof pageNumber !== 'number' || !Number.isInteger(pageNumber) || pageNumber < 1)
      ) {
        throw new HttpError(400, 'INVALID_INPUT', `區塊 ${id} 的 pageNumber 無效。`);
      }
      if (
        prevTail !== undefined &&
        (typeof prevTail !== 'string' || prevTail.length > MAX_AI_TEXT_FIELD_CHARS)
      ) {
        throw new HttpError(400, 'INVALID_INPUT', `區塊 ${id} 的 prevTail 無效或過長。`);
      }
      return {
        id,
        preview,
        charCount,
        ...(pageNumber !== undefined ? { pageNumber } : {}),
        ...(prevTail !== undefined ? { prevTail } : {}),
      };
    });

    const decisions = await classifyBlocksWithGemini(blocks, {
      apiKey: deps.geminiApiKey,
      model: deps.geminiModel,
      fetchFn: deps.fetchFn,
    });
    await noteAiRequest();
    return c.json({ decisions });
  });

  app.post('/api/ai-merge-pairs', async (c) => {
    const body = await parseJsonObject(c.req.raw);
    if (
      !Array.isArray(body.pairs) ||
      body.pairs.length === 0 ||
      body.pairs.length > MAX_BLOCKS_PER_BATCH
    ) {
      throw new HttpError(400, 'INVALID_INPUT', `pairs 必須為 1 至 ${MAX_BLOCKS_PER_BATCH} 筆的陣列。`);
    }

    const pairs: AiMergePairInput[] = body.pairs.map((item) => {
      if (!item || typeof item !== 'object') {
        throw new HttpError(400, 'INVALID_INPUT', 'pairs 元素格式錯誤。');
      }
      const { id, prevTail, nextHead, pageNumber } = item as Record<string, unknown>;
      if (typeof id !== 'string' || id.length === 0) {
        throw new HttpError(400, 'INVALID_INPUT', '組別缺少有效 id。');
      }
      if (typeof prevTail !== 'string' || prevTail.length > MAX_AI_TEXT_FIELD_CHARS) {
        throw new HttpError(400, 'INVALID_INPUT', `組別 ${id} 的 prevTail 無效或過長。`);
      }
      if (typeof nextHead !== 'string' || nextHead.length > MAX_AI_TEXT_FIELD_CHARS) {
        throw new HttpError(400, 'INVALID_INPUT', `組別 ${id} 的 nextHead 無效或過長。`);
      }
      if (
        pageNumber !== undefined &&
        (typeof pageNumber !== 'number' || !Number.isInteger(pageNumber) || pageNumber < 1)
      ) {
        throw new HttpError(400, 'INVALID_INPUT', `組別 ${id} 的 pageNumber 無效。`);
      }
      return {
        id,
        prevTail,
        nextHead,
        ...(pageNumber !== undefined ? { pageNumber } : {}),
      };
    });

    const decisions = await classifyMergePairsWithGemini(pairs, {
      apiKey: deps.geminiApiKey,
      model: deps.geminiModel,
      fetchFn: deps.fetchFn,
    });
    await noteAiRequest();
    return c.json({ decisions });
  });

  app.post('/api/ai-hierarchy', async (c) => {
    const body = await parseJsonObject(c.req.raw);
    if (!isValidHierarchyKind(body.kind)) {
      throw new HttpError(400, 'INVALID_INPUT', 'kind 必須為 heading 或 numbered。');
    }
    if (
      !Array.isArray(body.items) ||
      body.items.length === 0 ||
      body.items.length > MAX_BLOCKS_PER_BATCH
    ) {
      throw new HttpError(
        400,
        'INVALID_INPUT',
        `items 必須為 1 至 ${MAX_BLOCKS_PER_BATCH} 筆的陣列。`
      );
    }

    const items: AiHierarchyItemInput[] = body.items.map((item) => {
      if (!item || typeof item !== 'object') {
        throw new HttpError(400, 'INVALID_INPUT', 'items 元素格式錯誤。');
      }
      const { id, text, prefix, pageNumber, styleHint, groupId, groupCount } = item as Record<
        string,
        unknown
      >;
      if (typeof id !== 'string' || id.length === 0) {
        throw new HttpError(400, 'INVALID_INPUT', '項目缺少有效 id。');
      }
      if (typeof text !== 'string' || text.length > MAX_AI_TEXT_FIELD_CHARS) {
        throw new HttpError(400, 'INVALID_INPUT', `項目 ${id} 的 text 無效或過長。`);
      }
      if (
        prefix !== undefined &&
        (typeof prefix !== 'string' || prefix.length > MAX_AI_META_FIELD_CHARS)
      ) {
        throw new HttpError(400, 'INVALID_INPUT', `項目 ${id} 的 prefix 無效或過長。`);
      }
      if (
        pageNumber !== undefined &&
        (typeof pageNumber !== 'number' || !Number.isInteger(pageNumber) || pageNumber < 1)
      ) {
        throw new HttpError(400, 'INVALID_INPUT', `項目 ${id} 的 pageNumber 無效。`);
      }
      if (
        styleHint !== undefined &&
        (typeof styleHint !== 'string' || styleHint.length > MAX_AI_META_FIELD_CHARS)
      ) {
        throw new HttpError(400, 'INVALID_INPUT', `項目 ${id} 的 styleHint 無效或過長。`);
      }
      if (
        groupId !== undefined &&
        (typeof groupId !== 'string' || groupId.length > MAX_AI_META_FIELD_CHARS)
      ) {
        throw new HttpError(400, 'INVALID_INPUT', `項目 ${id} 的 groupId 無效或過長。`);
      }
      if (
        groupCount !== undefined &&
        (typeof groupCount !== 'number' || !Number.isInteger(groupCount) || groupCount < 1)
      ) {
        throw new HttpError(400, 'INVALID_INPUT', `項目 ${id} 的 groupCount 無效。`);
      }
      return {
        id,
        text,
        ...(prefix !== undefined ? { prefix } : {}),
        ...(pageNumber !== undefined ? { pageNumber } : {}),
        ...(styleHint !== undefined ? { styleHint } : {}),
        ...(groupId !== undefined ? { groupId } : {}),
        ...(groupCount !== undefined ? { groupCount } : {}),
      };
    });

    const decisions = await classifyHierarchyWithGemini(body.kind, items, {
      apiKey: deps.geminiApiKey,
      model: deps.geminiModel,
      fetchFn: deps.fetchFn,
    });
    await noteAiRequest();
    return c.json({ decisions });
  });

  app.post('/api/ai-classify', async (c) => {
    const body = await parseJsonObject(c.req.raw, IMAGE_MAX_JSON_BYTES);
    if (typeof body.sampleText !== 'string' || body.sampleText.trim().length === 0) {
      throw new HttpError(400, 'INVALID_INPUT', 'sampleText 必須為非空字串。');
    }
    if (body.sampleText.length > MAX_CLASSIFY_TEXT_CHARS) {
      throw new HttpError(
        400,
        'INVALID_INPUT',
        `sampleText 長度不可超過 ${MAX_CLASSIFY_TEXT_CHARS} 字元。`
      );
    }

    let imageBase64: string | undefined;
    let imageMimeType: 'image/jpeg' | 'image/png' | undefined;
    if (body.imageBase64 !== undefined) {
      if (typeof body.imageBase64 !== 'string' || body.imageBase64.length > 300_000) {
        throw new HttpError(400, 'INVALID_INPUT', 'imageBase64 格式無效或超過大小上限。');
      }
      if (body.imageMimeType !== 'image/jpeg' && body.imageMimeType !== 'image/png') {
        throw new HttpError(400, 'INVALID_INPUT', 'imageMimeType 必須為 image/jpeg 或 image/png。');
      }
      imageBase64 = body.imageBase64;
      imageMimeType = body.imageMimeType;
    }

    const result = await classifyDocumentCategoryWithGemini(
      { sampleText: body.sampleText, imageBase64, imageMimeType },
      {
        apiKey: deps.geminiApiKey,
        model: deps.geminiModel,
        fetchFn: deps.fetchFn,
      }
    );
    await noteAiRequest();
    return c.json(result);
  });

  app.post('/api/ai-classify-pages', async (c) => {
    const body = await parseJsonObject(c.req.raw);
    if (!Array.isArray(body.pages) || body.pages.length === 0 || body.pages.length > MAX_PAGES_PER_BATCH) {
      throw new HttpError(400, 'INVALID_INPUT', `pages 必須為 1 至 ${MAX_PAGES_PER_BATCH} 筆的陣列。`);
    }

    const pages: AiClassifyPageInput[] = body.pages.map((item) => {
      if (!item || typeof item !== 'object') {
        throw new HttpError(400, 'INVALID_INPUT', 'pages 元素格式錯誤。');
      }
      const { pageNumber, sampleText } = item as Record<string, unknown>;
      if (typeof pageNumber !== 'number' || !Number.isInteger(pageNumber) || pageNumber < 1) {
        throw new HttpError(400, 'INVALID_INPUT', 'pageNumber 必須為正整數。');
      }
      if (
        typeof sampleText !== 'string' ||
        sampleText.trim().length === 0 ||
        sampleText.length > MAX_PAGE_SAMPLE_CHARS
      ) {
        throw new HttpError(
          400,
          'INVALID_INPUT',
          `第 ${pageNumber} 頁的 sampleText 必須為非空字串且不超過 ${MAX_PAGE_SAMPLE_CHARS} 字元。`
        );
      }
      return { pageNumber, sampleText };
    });

    const results = await classifyPagesWithGemini(pages, {
      apiKey: deps.geminiApiKey,
      model: deps.geminiModel,
      fetchFn: deps.fetchFn,
    });
    await noteAiRequest();
    return c.json({ pages: results });
  });

  app.post('/api/ai-ocr-glyphs', async (c) => {
    const body = await parseJsonObject(c.req.raw, IMAGE_MAX_JSON_BYTES);
    if (typeof body.imageBase64 !== 'string' || body.imageBase64.length === 0 || body.imageBase64.length > 300_000) {
      throw new HttpError(400, 'INVALID_INPUT', 'imageBase64 格式無效或超過大小上限。');
    }
    if (body.imageMimeType !== 'image/png' && body.imageMimeType !== 'image/jpeg') {
      throw new HttpError(400, 'INVALID_INPUT', 'imageMimeType 必須為 image/png 或 image/jpeg。');
    }
    if (
      !Array.isArray(body.items) ||
      body.items.length === 0 ||
      body.items.length > MAX_PUA_ITEMS_PER_BATCH
    ) {
      throw new HttpError(
        400,
        'INVALID_INPUT',
        `items 必須為 1 至 ${MAX_PUA_ITEMS_PER_BATCH} 筆的陣列。`
      );
    }

    const seenNums = new Set<number>();
    const items: PuaOcrItemInput[] = body.items.map((item) => {
      if (!item || typeof item !== 'object') {
        throw new HttpError(400, 'INVALID_INPUT', 'items 元素格式錯誤。');
      }
      const { num, samples } = item as Record<string, unknown>;
      if (
        typeof num !== 'number' ||
        !Number.isInteger(num) ||
        num < 1 ||
        num > MAX_PUA_ITEMS_PER_BATCH ||
        seenNums.has(num)
      ) {
        throw new HttpError(400, 'INVALID_INPUT', 'item.num 必須為不重複的正整數。');
      }
      seenNums.add(num);
      if (!Array.isArray(samples) || samples.length > MAX_PUA_SAMPLES_PER_ITEM) {
        throw new HttpError(
          400,
          'INVALID_INPUT',
          `#${num} 的 samples 必須為最多 ${MAX_PUA_SAMPLES_PER_ITEM} 筆的陣列。`
        );
      }
      const cleanSamples = samples.map((s) => {
        if (typeof s !== 'string' || s.length > MAX_PUA_SAMPLE_CHARS) {
          throw new HttpError(
            400,
            'INVALID_INPUT',
            `#${num} 的前後文範例無效或超過 ${MAX_PUA_SAMPLE_CHARS} 字元。`
          );
        }
        return s.trim();
      });
      return { num, samples: cleanSamples };
    });

    const result = await recognizePuaGlyphsWithGemini(
      {
        imageBase64: body.imageBase64,
        imageMimeType: body.imageMimeType,
        items,
      },
      {
        apiKey: deps.geminiApiKey,
        visionModel: deps.geminiVisionModel,
        visionFallbackModel: deps.geminiVisionFallbackModel,
        fetchFn: deps.fetchFn,
      }
    );
    await noteAiRequest();
    return c.json(result);
  });

  return app;
}
