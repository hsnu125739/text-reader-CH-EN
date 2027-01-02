import type { ApiErrorCode } from '@reader/shared';

export class HttpError extends Error {
  constructor(
    public readonly status: 400 | 401 | 403 | 404 | 409 | 429 | 500 | 502 | 504,
    public readonly code: ApiErrorCode,
    message: string,
    public readonly retryAfterSec?: number
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

/**
 * 上游 fetch 例外分類（O1）：AbortSignal.timeout 觸發為 TimeoutError，
 * 手動 AbortController.abort() 為 AbortError，兩者皆屬逾時 → 504；
 * 其餘（DNS/連線重置/TLS 等網路錯誤）→ 502。細節只進 server log，
 * 對外統一 {error:{code,message}} 形狀（S9 消毒原則不變）。
 */
export function isUpstreamTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
}

/**
 * 上游錯誤消毒（S9）：細節只進 server log，對外只回通用訊息＋HTTP 狀態，
 * 不洩漏 Gemini/GCP 回應片段。
 */
export function upstreamError(context: string, status: number, detail: string): HttpError {
  console.error(`[upstream] ${context} HTTP ${status}: ${detail.slice(0, 500)}`);
  return new HttpError(502, 'UPSTREAM_ERROR', `${context}失敗（HTTP ${status}），請稍後再試。`);
}

export function upstreamFetchError(context: string, err: unknown): HttpError {
  const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  if (isUpstreamTimeout(err)) {
    console.error(`[upstream] ${context} timeout: ${detail.slice(0, 500)}`);
    return new HttpError(504, 'UPSTREAM_TIMEOUT', `${context}逾時，請稍後再試。`);
  }
  console.error(`[upstream] ${context} network error: ${detail.slice(0, 500)}`);
  return new HttpError(502, 'UPSTREAM_ERROR', `${context}失敗（網路錯誤），請稍後再試。`);
}
