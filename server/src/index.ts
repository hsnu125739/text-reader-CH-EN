import { existsSync, readFileSync } from 'node:fs';
import { lookup } from 'node:dns/promises';
import { resolve } from 'node:path';
import { serve } from '@hono/node-server';
import { TIER_HARD_LIMITS } from '@reader/shared';
import { createApp } from './app.js';
import { assertPasscode } from './auth.js';
import { FileQuotaStore } from './file-quota-store.js';
import { GcpTtsClient, parseServiceAccountKey } from './gcp-tts.js';
import { parseQuotaLimitEnv } from './quota-store.js';

function loadEnvFile(filePath: string): void {
  if (!existsSync(filePath)) return;
  const content = readFileSync(filePath, 'utf-8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (process.env[key] !== undefined) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

const workspaceRoot = resolve(import.meta.dirname, '../..');
loadEnvFile(resolve(workspaceRoot, '.env'));
loadEnvFile(resolve(process.cwd(), '.env'));

let passcode: string;
try {
  passcode = assertPasscode(process.env.APP_PASSCODE);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}

const rawKeyPath = process.env.GCP_SA_KEY_PATH?.trim();
const gcpKeyRaw =
  process.env.GCP_SA_KEY_JSON?.trim() ||
  (rawKeyPath ? readFileSync(resolve(workspaceRoot, rawKeyPath), 'utf-8') : undefined);

const quotaStore = new FileQuotaStore(
  resolve(process.cwd(), process.env.QUOTA_STORE_PATH?.trim() || './data/quota.json'),
  {
    wavenet: parseQuotaLimitEnv(process.env.TTS_LIMIT_WAVENET, TIER_HARD_LIMITS.wavenet, 'TTS_LIMIT_WAVENET'),
    neural2: parseQuotaLimitEnv(process.env.TTS_LIMIT_NEURAL2, TIER_HARD_LIMITS.neural2, 'TTS_LIMIT_NEURAL2'),
    chirp3_hd: parseQuotaLimitEnv(
      process.env.TTS_LIMIT_CHIRP3_HD,
      TIER_HARD_LIMITS.chirp3_hd,
      'TTS_LIMIT_CHIRP3_HD'
    ),
  }
);

const ttsClient = new GcpTtsClient(parseServiceAccountKey(gcpKeyRaw));

const app = createApp({
  passcode,
  allowedOrigin: process.env.ALLOWED_ORIGIN || 'http://localhost:5173',
  quotaStore,
  ttsClient,
  geminiApiKey: process.env.GEMINI_API_KEY?.trim() || undefined,
  geminiModel: process.env.GEMINI_MODEL?.trim() || undefined,
  geminiVisionModel: process.env.GEMINI_VISION_MODEL?.trim() || undefined,
  geminiVisionFallbackModel: process.env.GEMINI_VISION_FALLBACK_MODEL?.trim() || undefined,
  resolveHostname: async (hostname) => {
    const records = await lookup(hostname, { all: true });
    return records.map((r) => r.address);
  },
  getClientIp: (c) => {
    if (process.env.TRUST_PROXY === 'true') {
      return (
        c.req.header('CF-Connecting-IP')?.trim() ||
        c.req.header('X-Forwarded-For')?.split(',')[0]?.trim()
      );
    }
    const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
    return env?.incoming?.socket?.remoteAddress || 'local';
  },
});

const port = Number(process.env.PORT || 8787);
serve({ fetch: app.fetch, port }, (info) => {
  console.log(`Server listening on http://localhost:${info.port}`);
});
