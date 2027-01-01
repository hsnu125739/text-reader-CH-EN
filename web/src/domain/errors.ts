/**
 * PipelineError（S3，架構書 v2 §10／P15）：匯入管線統一錯誤契約。
 * 取代非 PDF parser／編排層的裸 Error；message 即友善使用者訊息（C-171），
 * 原始錯誤保留於 cause 並由 wrapUnknownPipelineError 寫入 console，不外洩給 UI。
 * PDF 內部（parsers/pdf/）掃描偵測自 D-P4 起直接拋 PipelineError；
 * pdfjs 等第三方例外於封裝 adapter 邊界轉換（toPdfPipelineError）。
 */

export type PipelineStage =
  | 'acquire'
  | 'probe'
  | 'extract'
  | 'classify'
  | 'clean'
  | 'structure'
  | 'finalize'
  | 'storage'
  | 'segment';

export type PipelineErrorCode =
  | 'EMPTY_CONTENT'
  | 'INPUT_TOO_LARGE'
  | 'UNSUPPORTED_FORMAT'
  | 'LEGACY_DOC'
  | 'INVALID_FILE'
  | 'DRM_PROTECTED'
  | 'EXTRACT_FAILED'
  | 'READ_FAILED'
  | 'SEGMENT_NOT_FOUND'
  | 'SEGMENT_UNSUPPORTED'
  | 'SOURCE_MISMATCH'
  | 'STORAGE_FAILED'
  | 'UNKNOWN';

export class PipelineError extends Error {
  readonly code: PipelineErrorCode;
  readonly stage: PipelineStage;
  readonly retryable: boolean;
  readonly cause?: unknown;

  constructor(
    code: PipelineErrorCode,
    stage: PipelineStage,
    userMessage: string,
    options?: { retryable?: boolean; cause?: unknown },
  ) {
    super(userMessage);
    this.name = 'PipelineError';
    this.code = code;
    this.stage = stage;
    this.retryable = options?.retryable ?? false;
    if (options && 'cause' in options) this.cause = options.cause;
  }

  /** 友善使用者訊息（與 message 相同，明示 UI 只顯示此欄） */
  get userMessage(): string {
    return this.message;
  }
}

export function isPipelineError(err: unknown): err is PipelineError {
  return err instanceof PipelineError;
}

/**
 * 第三方／未知例外於 adapter 邊界包裝：已是 PipelineError 原樣回傳；
 * 其餘原始錯誤保留 console（C-171），UI 只拿到友善訊息。
 */
export function wrapUnknownPipelineError(
  err: unknown,
  fallback: { code: PipelineErrorCode; stage: PipelineStage; userMessage: string; retryable?: boolean },
): PipelineError {
  if (err instanceof PipelineError) return err;
  console.error(`[pipeline:${fallback.stage}] 原始錯誤：`, err);
  return new PipelineError(fallback.code, fallback.stage, fallback.userMessage, {
    retryable: fallback.retryable ?? true,
    cause: err,
  });
}

/** UI 錯誤顯示唯一入口：PipelineError 顯示友善訊息，其餘顯示通用訊息並留 console */
export function friendlyErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof PipelineError) return err.userMessage;
  if (err instanceof Error && err.name === 'StorageError') return err.message;
  console.error('[pipeline] 未包裝錯誤：', err);
  return fallback;
}
