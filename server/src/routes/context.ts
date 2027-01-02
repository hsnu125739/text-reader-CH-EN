import type { QuotaAnomaly } from '@reader/shared';
import { HttpError } from '../errors.js';
import type { HostResolver } from '../fetch-url.js';
import type { GcpTtsClient } from '../gcp-tts.js';
import type { TtsIdempotencyStore } from '../idempotency.js';
import type { QuotaStore } from '../quota-store.js';

/**
 * 路由共用脈絡（O1 自 app.ts 拆分）：app.ts 負責組裝（CORS/通行碼/
 * 結構化 log/錯誤形狀），routes/{tts,ai,fetch}.ts 只註冊各自端點，
 * 經 RouteContext 取用依賴，不反向依賴 app.ts。
 */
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
  /** 測試注入用；未提供時用 app.ts 的 isolate 級共用 store（O1/D-16） */
  ttsIdempotencyStore?: TtsIdempotencyStore;
  /** 來源 IP 擷取（本機 Node 讀 socket remoteAddress 防偽造標頭；Worker 預設讀 CF-Connecting-IP） */
  getClientIp?: (c: { req: { header(name: string): string | undefined }; env?: unknown }) => string | undefined;
}

export interface RouteContext {
  deps: AppDeps;
  nowFn: () => Date;
  /** AI 計數 best-effort（S9/D-01）：只統計不硬鎖，計數失敗不使已成功回應變 500 */
  noteAiRequest: () => Promise<void>;
  /** 配額異常記錄 best-effort：記錄失敗只進 log，不影響主回應 */
  noteAnomaly: (anomaly: QuotaAnomaly) => Promise<void>;
  /** TTS 冪等記憶體去重（O1/D-16），isolate 級共用（見 app.ts 單例說明） */
  ttsIdempotency: TtsIdempotencyStore;
}

export const DEFAULT_MAX_JSON_BYTES = 64 * 1024;
export const IMAGE_MAX_JSON_BYTES = 512 * 1024;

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

export async function parseJsonObject(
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
