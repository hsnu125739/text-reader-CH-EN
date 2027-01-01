/**
 * 解鎖/通行碼 hook（S4 自 App 抽出）＋ api client 401 handler 注入。
 * 通行碼儲存維持 localStorage 不過期（D-02）；401 時清通行碼回解鎖門。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  clearStoredPasscode,
  configureApiClient,
  getStoredPasscode,
  verifyPasscode,
} from '../api/client';

export interface UnlockPorts {
  /** 401 或主動鎖定時先停播放等副作用（App 注入） */
  onLockSideEffects?: () => void;
  /** 契約版本不符提示（S9 handshake，App 以 notice 呈現） */
  onContractMismatch?: (serverVersion: number) => void;
  verify?: (passcode: string) => Promise<void>;
}

export function useUnlock(ports: UnlockPorts = {}) {
  const [unlocked, setUnlocked] = useState(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const portsRef = useRef(ports);
  useEffect(() => {
    portsRef.current = ports;
  });

  // 401 handler 注入 api client：通行碼失效時回解鎖門（與移出前行為相同）
  useEffect(
    () =>
      configureApiClient({
        onContractMismatch: (serverVersion) =>
          portsRef.current.onContractMismatch?.(serverVersion),
        onUnauthorized: () => {
          portsRef.current.onLockSideEffects?.();
          clearStoredPasscode();
          setUnlocked(false);
          setUnlockError('通行碼已失效，請重新輸入。');
        },
      }),
    [],
  );

  const handleUnlock = useCallback(async (passcode: string, afterUnlock?: () => Promise<void>) => {
    await (portsRef.current.verify ?? verifyPasscode)(passcode);
    setUnlockError(null);
    setUnlocked(true);
    await afterUnlock?.();
  }, []);

  const handleLock = useCallback(() => {
    portsRef.current.onLockSideEffects?.();
    clearStoredPasscode();
    setUnlockError(null);
    setUnlocked(false);
  }, []);

  return {
    unlocked,
    setUnlocked,
    unlockError,
    setUnlockError,
    handleUnlock,
    handleLock,
    getStoredPasscode,
    clearStoredPasscode,
  };
}
