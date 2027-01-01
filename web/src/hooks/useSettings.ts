/**
 * 設定狀態 hook（S4 自 App 抽出）。
 * 設定只補缺省的遷移紀律在 db 層（fillSettingsDefaults）；此 hook 只持有
 * 狀態＋ref 鏡像＋落盤，並提供「哪些變更需要重建目前文件句子」的純判斷。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { settingsStore } from '../adapters/db';
import { resolveRolePolicy } from '../core/speech';
import { DEFAULT_SETTINGS, type UserSettings } from '../types/settings';

export interface SettingsChangeKind {
  mixedChanged: boolean;
  rolePolicyChanged: boolean;
  repeatChorusChanged: boolean;
  /** 任一為真時目前文件需以新設定重建句子（與移出前判斷相同） */
  needsDocumentRebuild: boolean;
}

export function classifySettingsChange(
  prev: UserSettings,
  next: UserSettings,
): SettingsChangeKind {
  const mixedChanged = next.mixedLangMode !== prev.mixedLangMode;
  const rolePolicyChanged =
    next.readingOptions !== prev.readingOptions &&
    JSON.stringify(resolveRolePolicy(prev)) !== JSON.stringify(resolveRolePolicy(next));
  const repeatChorusChanged =
    Boolean(prev.readingOptions['sheet.repeatChorus']) !==
    Boolean(next.readingOptions['sheet.repeatChorus']);
  return {
    mixedChanged,
    rolePolicyChanged,
    repeatChorusChanged,
    needsDocumentRebuild: mixedChanged || rolePolicyChanged || repeatChorusChanged,
  };
}

export function useSettings(persist: (settings: UserSettings) => Promise<unknown> = settingsStore.save) {
  const [settings, setSettingsState] = useState<UserSettings>(DEFAULT_SETTINGS);
  const settingsRef = useRef(settings);
  // ref 紀律（S5）：render 期不寫 ref；變更入口同步寫入、effect 兜底同步
  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  /** 初始化載入（不落盤） */
  const hydrateSettings = useCallback((loaded: UserSettings) => {
    settingsRef.current = loaded;
    setSettingsState(loaded);
  }, []);

  /** 使用者變更：更新狀態並落盤；回傳變更分類供呼叫端決定是否重建文件。 */
  const changeSettings = useCallback(
    (next: UserSettings): SettingsChangeKind => {
      const kind = classifySettingsChange(settingsRef.current, next);
      settingsRef.current = next;
      setSettingsState(next);
      void persist(next);
      return kind;
    },
    [persist],
  );

  /** 函數式更新（聲線 reconcile 等）：有變化才落盤。 */
  const updateSettings = useCallback(
    (updater: (prev: UserSettings) => UserSettings) => {
      setSettingsState((prev) => {
        const next = updater(prev);
        if (next !== prev) {
          settingsRef.current = next;
          void persist(next);
        }
        return next;
      });
    },
    [persist],
  );

  return { settings, settingsRef, hydrateSettings, changeSettings, updateSettings };
}
