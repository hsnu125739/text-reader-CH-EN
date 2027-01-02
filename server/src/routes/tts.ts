import type { Hono } from 'hono';
import { IDEMPOTENCY_KEY_HEADER, resolveVoiceTier } from '@reader/shared/contract';
import { HttpError } from '../errors.js';
import { sanitizeSsmlForTier } from '../gcp-tts.js';
import type { TtsIdempotentResult } from '../idempotency.js';
import { VOICE_TIERS } from '../quota-store.js';
import { parseJsonObject, type RouteContext } from './context.js';

/** TTS 路由（O1 自 app.ts 拆分）：voices 清單＋合成（配額/退款/冪等） */

const MAX_TTS_BYTES = 5000;
const encoder = new TextEncoder();
const validTiers = new Set<string>(VOICE_TIERS);
const MAX_IDEMPOTENCY_KEY_CHARS = 128;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]+$/;
const LANGUAGE_CODE_RE = /^[a-z]{2,3}-[A-Z]{2}$/;

/**
 * 冪等鍵解析（O1/D-16）：未帶/空白視為無冪等（舊 client 行為不變）；
 * 格式不合（過長/非法字元）直接 400，避免任意字串塞爆去重表。
 */
function parseIdempotencyKey(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const key = raw.trim();
  if (key.length > MAX_IDEMPOTENCY_KEY_CHARS || !IDEMPOTENCY_KEY_RE.test(key)) {
    throw new HttpError(400, 'INVALID_INPUT', 'X-Idempotency-Key 格式無效。');
  }
  return key;
}

export function registerTtsRoutes(app: Hono, ctx: RouteContext): void {
  app.get('/api/voices', async (c) => {
    const result = await ctx.deps.ttsClient.listVoices();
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
    if (typeof languageCode !== 'string' || !LANGUAGE_CODE_RE.test(languageCode.trim())) {
      throw new HttpError(400, 'INVALID_INPUT', 'languageCode 格式無效（例：cmn-TW、en-US）。');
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

    if (!ctx.deps.ttsClient.isConfigured()) {
      throw new HttpError(
        500,
        'CONFIG_MISSING',
        '尚未設定 GCP Cloud TTS 憑證（GCP_SA_KEY_PATH / GCP_SA_KEY_JSON）。'
      );
    }

    // 冪等去重（O1/D-16）：帶 X-Idempotency-Key（音訊快取鍵）時，60 秒
    // 窗口內同鍵共用 in-flight / 重播完成結果，配額只扣一次、上游只打
    // 一次；未帶鍵維持原行為。輸入驗證與 tier 核對在去重外照常執行。
    const idempotencyKey = parseIdempotencyKey(c.req.header(IDEMPOTENCY_KEY_HEADER));
    const execute = async (): Promise<TtsIdempotentResult> => {
      const charCount = [...effectiveContent].length;
      const reservation = await ctx.deps.quotaStore.consumeOrReject(voiceTier, charCount, ctx.nowFn());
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
        const result = await ctx.deps.ttsClient.synthesize({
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
          await ctx.deps.quotaStore.refund(reservation.monthKey, voiceTier, charCount);
        } catch (refundErr) {
          console.error('[tts.refund]', refundErr instanceof Error ? refundErr.message : String(refundErr));
          await ctx.noteAnomaly({
            at: ctx.nowFn().toISOString(),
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
          const extra = await ctx.deps.quotaStore.consumeOrReject(voiceTier, retryExtraChars, ctx.nowFn());
          if (extra.ok) {
            chargedChars += retryExtraChars;
            remainingChars = extra.remainingChars;
          } else {
            await ctx.noteAnomaly({
              at: ctx.nowFn().toISOString(),
              kind: 'retry-extra-unpaid',
              tier: voiceTier,
              chars: retryExtraChars,
              monthKey: reservation.monthKey,
            });
          }
        } catch (err) {
          console.error('[tts.retry-charge]', err instanceof Error ? err.message : String(err));
          await ctx.noteAnomaly({
            at: ctx.nowFn().toISOString(),
            kind: 'retry-extra-unpaid',
            tier: voiceTier,
            chars: retryExtraChars,
            monthKey: reservation.monthKey,
          });
        }
      }
      return { audio, chargedChars, remainingChars };
    };
    const fingerprint = `${inputType}|${voiceName.trim()}|${languageCode.trim()}|${voiceTier}|${effectiveContent}`;
    const { promise } = idempotencyKey
      ? ctx.ttsIdempotency.run(idempotencyKey, execute, fingerprint)
      : { promise: execute() };
    const result = await promise;
    const { audio } = result;
    return new Response(audio.buffer.slice(audio.byteOffset, audio.byteOffset + audio.byteLength) as ArrayBuffer, {
      status: 200,
      headers: {
        'Content-Type': 'audio/mpeg',
        'X-TTS-Chars-Charged': String(result.chargedChars),
        'X-TTS-Tier-Remaining': String(result.remainingChars),
      },
    });
  });
}
