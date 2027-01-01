/**
 * 儲存錯誤分類（架構書 v2 §9.4）：上層能區分配額滿給清理提示、
 * 交易 abort 可重試、DB 開啟失敗走錯誤畫面、形狀驗證失敗不遠處爆發。
 */
export type StorageErrorCode =
  | 'quota_exceeded'
  | 'transaction_aborted'
  | 'open_failed'
  | 'invalid_shape'
  | 'unknown';

export class StorageError extends Error {
  readonly code: StorageErrorCode;
  readonly cause?: unknown;

  constructor(code: StorageErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
    this.cause = cause;
  }
}

const USER_MESSAGES: Record<StorageErrorCode, string> = {
  quota_exceeded: '本機儲存空間不足，請清理音訊快取或原始檔後再試。',
  transaction_aborted: '儲存交易被中止，資料未寫入，請再試一次。',
  open_failed: '無法開啟本機資料庫（IndexedDB），請確認瀏覽器未封鎖本機儲存。',
  invalid_shape: '本機資料形狀異常，無法安全讀取。',
  unknown: '本機儲存發生未知錯誤。',
};

/** 將任意 IDB 例外分類為 StorageError（已是 StorageError 則原樣回傳） */
export function classifyStorageError(err: unknown): StorageError {
  if (err instanceof StorageError) return err;
  const name =
    err instanceof Error ? err.name : (err as { name?: unknown } | null)?.name;
  let code: StorageErrorCode = 'unknown';
  if (name === 'QuotaExceededError') code = 'quota_exceeded';
  else if (name === 'AbortError') code = 'transaction_aborted';
  else if (name === 'InvalidStateError' || name === 'VersionError' || name === 'SecurityError' || name === 'NotFoundError') {
    code = 'open_failed';
  }
  const detail = err instanceof Error && err.message ? `（${err.message}）` : '';
  return new StorageError(code, `${USER_MESSAGES[code]}${detail}`, err);
}
