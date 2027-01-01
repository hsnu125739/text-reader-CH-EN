import type { ApiErrorCode } from '@reader/shared';

export class HttpError extends Error {
  constructor(
    public readonly status: 400 | 401 | 403 | 404 | 429 | 500 | 502,
    public readonly code: ApiErrorCode,
    message: string,
    public readonly retryAfterSec?: number
  ) {
    super(message);
    this.name = 'HttpError';
  }
}
