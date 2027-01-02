import type {
  VoiceTier,
} from '@reader/shared';

/**
 * 前端設定型別（S2 正式遷入 web，S1 遺留結案）：設定只存本機 IDB，
 * 不屬前後端契約，故定義住所為 web。settingsVersion 從 1 重起（Q-19）；
 * 未來演進只補缺省、永不覆蓋使用者已選值（見 adapters/db fillSettingsDefaults）。
 */

export type MixedLangMode = 'auto_per_sentence' | 'document_primary';

export type ThemeMode = 'paper' | 'dark';

export interface UserSettings {
  /** 設定資料結構版本號（S2 從 1 重起） */
  settingsVersion?: number;
  theme: ThemeMode;
  fontSizePx: number;
  lineHeight: number;
  defaultTier: VoiceTier;
  zhVoiceName: string;
  enVoiceName: string;
  /** 中文對話第二聲線名稱（空字串表示無第二聲線） */
  zhDialogueVoiceName: string;
  /** 英文對話第二聲線名稱（空字串表示無第二聲線） */
  enDialogueVoiceName: string;
  mixedLangMode: MixedLangMode;
  ssmlEnabled: boolean;
  /** 統合 AI 智慧整理開關（Gemini Decision 2 自動類別判定 + 載入文章自動區塊分類；關閉後僅套用通用規則） */
  aiAssistEnabled: boolean;
  /** 匯入 PDF 時針對每一頁獨立判定互斥類別（適用於多類別合併的複雜文件） */
  perPageClassify: boolean;
  /** @deprecated 改由 readingOptions['bible.skipCitations'] 控制，保留相容既有呼叫端與測試 */
  skipBibleCitations: boolean;
  /** 通用朗讀選項設定表（鍵值對應 core/speech 註冊之 ReadingOption.id） */
  readingOptions: Record<string, boolean | string>;
  /** 匯入時預設於本機 IndexedDB 保存原始檔（供後續切換類別或新版管線完整重跑） */
  saveSourceLocally: boolean;
  /** 匯入時自動建立與套用本機範本指紋（連續兩次無人改判分類後生效） */
  templateFingerprintEnabled: boolean;
  /** 前端即時播放倍速（0.75 ~ 2.0，不重耗 TTS 額度） */
  playbackRate: number;
  prefetchCount: number;
  cacheLimitBytes: number;
}

/** 目前設定結構版本號（S2 三版號從 1 重起，Q-19） */
export const CURRENT_SETTINGS_VERSION = 1;

export const DEFAULT_SETTINGS: UserSettings = {
  settingsVersion: CURRENT_SETTINGS_VERSION,
  theme: 'paper',
  fontSizePx: 18,
  lineHeight: 1.85,
  defaultTier: 'wavenet',
  zhVoiceName: 'cmn-TW-Wavenet-A',
  enVoiceName: 'en-US-Wavenet-D',
  zhDialogueVoiceName: '',
  enDialogueVoiceName: '',
  mixedLangMode: 'auto_per_sentence',
  ssmlEnabled: true,
  aiAssistEnabled: true,
  perPageClassify: false,
  skipBibleCitations: false,
  readingOptions: {
    'reading.preset': 'full',
    'bible.expandRefs': true,
    'prose.dialogueProsody': true,
    'speech.normalize': true,
    'speech.lexicon': true,
    'speech.twLocalization': true,
  },
  saveSourceLocally: true,
  templateFingerprintEnabled: true,
  playbackRate: 1.0,
  prefetchCount: 2,
  cacheLimitBytes: 209_715_200,
};

/**
 * S5 settings 切片傳遞：組件只收到自己需要的欄位子集（架構書 §8.3），
 * 切片物件由 App 以 useMemo 穩定 identity，無關設定變更不觸發重算。
 * 整包替換改為 patch（Partial<UserSettings>）由 App 統一合併。
 */
export type ReaderSettingsSlice = Pick<
  UserSettings,
  | 'readingOptions'
  | 'skipBibleCitations'
  | 'ssmlEnabled'
  | 'zhVoiceName'
  | 'enVoiceName'
  | 'zhDialogueVoiceName'
  | 'enDialogueVoiceName'
  | 'defaultTier'
  | 'aiAssistEnabled'
  | 'saveSourceLocally'
>;

export type LibrarySettingsSlice = Pick<
  UserSettings,
  | 'theme'
  | 'aiAssistEnabled'
  | 'perPageClassify'
  | 'saveSourceLocally'
  | 'templateFingerprintEnabled'
  | 'mixedLangMode'
>;

export type AppearanceSettingsSlice = Pick<
  UserSettings,
  'theme' | 'fontSizePx' | 'lineHeight'
>;

export type VoiceSettingsSlice = Pick<
  UserSettings,
  | 'zhVoiceName'
  | 'enVoiceName'
  | 'zhDialogueVoiceName'
  | 'enDialogueVoiceName'
  | 'mixedLangMode'
>;

export type AiSettingsSlice = Pick<
  UserSettings,
  'aiAssistEnabled' | 'perPageClassify'
>;

/** 設定 patch 入口型別：只傳變更欄位，App 合併後走既有 changeSettings 分類。 */
export type SettingsPatch = Partial<UserSettings>;
export type PatchSettings = (patch: SettingsPatch) => void;

export type AdvancedSettingsSlice = Pick<
  UserSettings,
  | 'ssmlEnabled'
  | 'readingOptions'
  | 'prefetchCount'
  | 'saveSourceLocally'
  | 'templateFingerprintEnabled'
>;
