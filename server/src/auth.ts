const encoder = new TextEncoder();

export function assertPasscode(passcode: string | undefined): string {
  if (!passcode || passcode.trim().length === 0) {
    throw new Error('APP_PASSCODE 未設定或為空白，拒絕啟動後端服務。');
  }
  return passcode;
}

/** Web-standard constant-time byte comparison (no node:crypto dependency). */
export function verifyPasscode(expected: string, provided: string | undefined): boolean {
  if (typeof provided !== 'string') return false;
  const a = encoder.encode(expected);
  const b = encoder.encode(provided);
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}
