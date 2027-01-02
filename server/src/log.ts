/**
 * 結構化 request log（O1）：每請求一行 JSON，
 * 欄位固定 level/requestId/route/status/durationMs。
 * 不記錄請求內容、通行碼或上游細節（消毒原則）；上游細節仍走
 * errors.ts / 各模組既有 console.error 前綴 log。
 */
export interface RequestLogEntry {
  level: 'info' | 'warn' | 'error';
  requestId: string;
  route: string;
  status: number;
  durationMs: number;
}

export function requestLogLevel(status: number): RequestLogEntry['level'] {
  if (status >= 500) return 'error';
  if (status >= 400) return 'warn';
  return 'info';
}

export function logRequest(entry: Omit<RequestLogEntry, 'level'>): void {
  const line = JSON.stringify({ level: requestLogLevel(entry.status), ...entry });
  if (entry.status >= 500) {
    console.error(line);
  } else {
    console.log(line);
  }
}
