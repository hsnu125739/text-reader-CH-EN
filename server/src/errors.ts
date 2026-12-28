import type { ApiErrorCode } from '@reader/shared';

export class HttpError extends Error {
  constructor(
    public readonly status: 400 | 401 | 403 | 429 | 500 | 502,
    public readonly code: ApiErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'HttpError';
  }
}
