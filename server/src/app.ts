import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { QuotaAnomaly } from '@reader/shared';
import {
  CONTRACT_VERSION,
  CONTRACT_VERSION_HEADER,
  IDEMPOTENCY_KEY_HEADER,
  REQUEST_ID_HEADER,
} from '@reader/shared/contract';
import { assertPasscode, verifyPasscode } from './auth.js';
import { HttpError } from './errors.js';
import { TtsIdempotencyStore } from './idempotency.js';
import { logRequest } from './log.js';
import { registerAiRoutes } from './routes/ai.js';
import type { AppDeps, RouteContext } from './routes/context.js';
import { registerFetchRoutes } from './routes/fetch.js';
import { registerTtsRoutes } from './routes/tts.js';

export type { AppDeps } from './routes/context.js';

/**
 * TTS 冪等 store 為 isolate 級共用（O1/D-16）：Worker 入口每請求
 * createApp，若 store 隨 app 建立則去重永遠落空；模組級單例隨
 * isolate 生命週期存活（回收即失效，前端防重送為第一道防線）。
 */
const sharedTtsIdempotency = new TtsIdempotencyStore();

/**
 * App 組裝層（O1 路由拆分後）：CORS、requestId＋結構化 log、契約
 * handshake、通行碼節流、錯誤形狀在此統一；端點實作在
 * routes/{tts,ai,fetch}.ts，經 RouteContext 取用依賴。
 * Pure portable Hono app factory (zero node:* imports)。
 */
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
      allowHeaders: ['Content-Type', 'X-App-Passcode', CONTRACT_VERSION_HEADER, IDEMPOTENCY_KEY_HEADER],
      exposeHeaders: [
        'X-TTS-Chars-Charged',
        'X-TTS-Tier-Remaining',
        'Retry-After',
        CONTRACT_VERSION_HEADER,
        REQUEST_ID_HEADER,
      ],
    })
  );

  /**
   * 結構化 log＋requestId（O1）：每請求產生 requestId、回
   * X-Request-Id header，並輸出單行 JSON log
   * （level/requestId/route/status/durationMs）。錯誤路徑同樣記錄，
   * status 以 HttpError 為準、未預期錯誤記 500。
   */
  app.use('/api/*', async (c, next) => {
    const requestId = crypto.randomUUID();
    const startedAt = performance.now();
    c.header(REQUEST_ID_HEADER, requestId);
    let status: number | undefined;
    try {
      await next();
      status = c.res.status;
    } catch (err) {
      status = err instanceof HttpError ? err.status : 500;
      throw err;
    } finally {
      c.header(REQUEST_ID_HEADER, requestId);
      logRequest({
        requestId,
        route: c.req.path,
        status: status ?? c.res.status,
        durationMs: Math.round(performance.now() - startedAt),
      });
    }
  });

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

  const ctx: RouteContext = {
    deps,
    nowFn,
    noteAiRequest,
    noteAnomaly,
    ttsIdempotency: deps.ttsIdempotencyStore ?? sharedTtsIdempotency,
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
  const authKey = (c: { req: { header(name: string): string | undefined }; env?: unknown }): string => {
    const raw =
      deps.getClientIp?.(c)?.trim() ||
      c.req.header('CF-Connecting-IP')?.trim() ||
      c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ||
      'unknown';
    return raw.slice(0, 64);
  };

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

  registerTtsRoutes(app, ctx);
  registerFetchRoutes(app, ctx);
  registerAiRoutes(app, ctx);

  return app;
}
