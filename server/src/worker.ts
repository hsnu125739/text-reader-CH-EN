import { TIER_HARD_LIMITS } from '@reader/shared';
import { createApp } from './app.js';
import { D1QuotaStore, type D1DatabaseLike } from './d1-quota-store.js';
import { GcpTtsClient, parseServiceAccountKey } from './gcp-tts.js';
import { parseQuotaLimitEnv } from './quota-store.js';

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

// Reuse GcpTtsClient per isolate to retain OAuth token and 24h voices cache.
let cachedKeyRaw: string | undefined;
let cachedTtsClient: GcpTtsClient | undefined;

function getTtsClient(rawKey: string | undefined): GcpTtsClient {
  const normalized = rawKey?.trim() || undefined;
  if (!cachedTtsClient || cachedKeyRaw !== normalized) {
    cachedKeyRaw = normalized;
    cachedTtsClient = new GcpTtsClient(parseServiceAccountKey(normalized));
  }
  return cachedTtsClient;
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const quotaStore = new D1QuotaStore(env.DB, {
      wavenet: parseQuotaLimitEnv(
        env.TTS_LIMIT_WAVENET,
        TIER_HARD_LIMITS.wavenet,
        'TTS_LIMIT_WAVENET'
      ),
      neural2: parseQuotaLimitEnv(
        env.TTS_LIMIT_NEURAL2,
        TIER_HARD_LIMITS.neural2,
        'TTS_LIMIT_NEURAL2'
      ),
      chirp3_hd: parseQuotaLimitEnv(
        env.TTS_LIMIT_CHIRP3_HD,
        TIER_HARD_LIMITS.chirp3_hd,
        'TTS_LIMIT_CHIRP3_HD'
      ),
    });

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

    return app.fetch(request);
  },
};
