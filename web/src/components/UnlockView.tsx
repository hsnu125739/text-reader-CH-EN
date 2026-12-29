import { useState, type FormEvent } from 'react';

interface UnlockViewProps {
  initialError?: string | null;
  onUnlock: (passcode: string) => Promise<void>;
}

export function UnlockView({ initialError = null, onUnlock }: UnlockViewProps) {
  const [passcode, setPasscode] = useState('');
  const [error, setError] = useState<string | null>(initialError);
  const [busy, setBusy] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = passcode.trim();
    if (!trimmed) {
      setError('請輸入通行碼');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onUnlock(trimmed);
    } catch (err) {
      setError(err instanceof Error ? err.message : '通行碼驗證失敗');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="unlock-page">
      <section className="unlock-card" aria-labelledby="unlock-title">
        <div className="unlock-brand">
          <img src={`${import.meta.env.BASE_URL}icon-192.svg`} alt="" width={44} height={44} />
          <h1 id="unlock-title">文字朗讀器</h1>
        </div>
        <p className="unlock-sub">
          請輸入存取通行碼以解鎖書架、網頁匯入與雲端語音合成功能。
        </p>

        {error && (
          <div className="alert alert-error" role="alert">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit}>
          <div className="field">
            <label htmlFor="passcode-input" className="field-label">
              通行碼
            </label>
            <input
              id="passcode-input"
              className="input"
              type="password"
              autoComplete="current-password"
              placeholder="輸入通行碼"
              value={passcode}
              onChange={(e) => setPasscode(e.target.value)}
              autoFocus
            />
          </div>
          <button
            type="submit"
            className="btn btn-primary"
            style={{ width: '100%' }}
            disabled={busy}
          >
            {busy ? '驗證中…' : '解鎖進入'}
          </button>
        </form>
      </section>
    </main>
  );
}
