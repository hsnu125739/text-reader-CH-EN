/**
 * 前端設定型別住所（S1 型別回家）：定義仍在 @reader/shared 以維持既有 import 相容，
 * web 端新程式碼一律自此模組 import；S2 新 schema 時定義正式遷入。
 */
export {
  CURRENT_SETTINGS_VERSION,
  DEFAULT_SETTINGS,
  type MixedLangMode,
  type ThemeMode,
  type UserSettings,
} from '@reader/shared';
