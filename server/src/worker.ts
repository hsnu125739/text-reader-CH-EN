import type { Hono } from 'hono';
import { CONTRACT_VERSION, CONTRACT_VERSION_HEADER, REQUEST_ID_HEADER } from '@reader/shared/contract';
import { createApp } from './app.js';
import { D1QuotaStore, type D1DatabaseLike } from './d1-quota-store.js';
import { GcpTtsClient, parseServiceAccountKey } from './gcp-tts.js';
import { parseQuotaLimitsFromEnv } from './quota-store.js';

export interface WorkerEnv {
  DB: D1DatabaseLike;
  APP_PASSCODE?: string;
  ALLOWED_ORIGIN?: string;
  GCP_SA_KEY_JSON?: string;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  GEMINI_VISION_MODEL?: string;
  GEMINI_VISION_FALLBACK_MODEL?: string;
  TTS_LIMIT_WAVENET?: string;
  TTS_LIMIT_NEURAL2?: string;
  TTS_LIMIT_CHIRP3_HD?: string;
}

// Reuse GcpTtsClient and Hono app per isolate when bindings & config are unchanged.
let cachedKeyRaw: string | undefined;
let cachedTtsClient: GcpTtsClient | undefined;
let cachedAppDb: D1DatabaseLike | undefined;
let cachedAppKey: string | undefined;
let cachedApp: Hono | undefined;

function getTtsClient(rawKey: string | undefined): GcpTtsClient {
  const normalized = rawKey?.trim() || undefined;
  if (!cachedTtsClient || cachedKeyRaw !== normalized) {
    cachedKeyRaw = normalized;
    cachedTtsClient = new GcpTtsClient(parseServiceAccountKey(normalized));
  }
  return cachedTtsClient;
}

function getApp(env: WorkerEnv): Hono {
  const configKey = JSON.stringify([
    env.APP_PASSCODE ?? '',
    env.ALLOWED_ORIGIN ?? '',
    env.GCP_SA_KEY_JSON?.trim() ?? '',
    env.GEMINI_API_KEY?.trim() ?? '',
    env.GEMINI_MODEL?.trim() ?? '',
    env.GEMINI_VISION_MODEL?.trim() ?? '',
    env.GEMINI_VISION_FALLBACK_MODEL?.trim() ?? '',
    env.TTS_LIMIT_WAVENET ?? '',
    env.TTS_LIMIT_NEURAL2 ?? '',
    env.TTS_LIMIT_CHIRP3_HD ?? '',
  ]);
  if (cachedApp && cachedAppDb === env.DB && cachedAppKey === configKey) {
    return cachedApp;
  }
  const quotaStore = new D1QuotaStore(env.DB, parseQuotaLimitsFromEnv(env));
  const app = createApp({
    passcode: env.APP_PASSCODE,
    allowedOrigin: env.ALLOWED_ORIGIN || 'http://localhost:5173',
    quotaStore,
    ttsClient: getTtsClient(env.GCP_SA_KEY_JSON),
    geminiApiKey: env.GEMINI_API_KEY?.trim() || undefined,
    geminiModel: env.GEMINI_MODEL?.trim() || undefined,
    geminiVisionModel: env.GEMINI_VISION_MODEL?.trim() || undefined,
    geminiVisionFallbackModel: env.GEMINI_VISION_FALLBACK_MODEL?.trim() || undefined,
  });
  cachedAppDb = env.DB;
  cachedAppKey = configKey;
  cachedApp = app;
  return app;
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    try {
      return await getApp(env).fetch(request);
    } catch (err) {
      const requestId = crypto.randomUUID();
      console.error('[worker.init]', requestId, err instanceof Error ? err.message : String(err));
      const allowedOrigin = (env.ALLOWED_ORIGIN || 'http://localhost:5173').split(',')[0]?.trim();
      return new Response(
        JSON.stringify({
          error: {
            code: 'CONFIG_MISSING',
            message: '伺服器環境設定不完整，請檢查通行碼與配額環境變數。',
          },
        }),
        {
          status: 500,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            [REQUEST_ID_HEADER]: requestId,
            [CONTRACT_VERSION_HEADER]: String(CONTRACT_VERSION),
            ...(allowedOrigin ? { 'Access-Control-Allow-Origin': allowedOrigin } : {}),
          },
        }
      );
    }
  },
};
