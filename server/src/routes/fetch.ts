import type { Hono } from 'hono';
import { HttpError } from '../errors.js';
import { fetchPublicUrl } from '../fetch-url.js';
import { parseJsonObject, type RouteContext } from './context.js';

/** fetch-url 路由（O1 自 app.ts 拆分）：SSRF 防護在 fetch-url.ts 單一實作 */
export function registerFetchRoutes(app: Hono, ctx: RouteContext): void {
  app.post('/api/fetch-url', async (c) => {
    const body = await parseJsonObject(c.req.raw);
    if (typeof body.url !== 'string' || body.url.trim().length === 0) {
      throw new HttpError(400, 'INVALID_INPUT', '請提供有效的 url 欄位。');
    }
    const result = await fetchPublicUrl(body.url.trim(), {
      fetchFn: ctx.deps.fetchFn,
      resolveHostname: ctx.deps.resolveHostname,
    });
    return c.json(result);
  });
}
