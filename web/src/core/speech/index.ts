/**
 * Speech 門面（A2 收窄：原 barrel 59 符號 → 20）。
 * 對外只有朗讀政策／呈現面：選項註冊表查詢、角色政策、標題導航、
 * 朗讀稿預覽（不含 SSML 節點）、內建發音詞典與額度層級查詢。
 * 合成內部（prepare／SSML 建構／標註掃描／正規化／詞典掃描）不出
 * 門面，僅 core/player（合成）與 core/sentences（Finalize 標註）
 * 得直引內部模組，其餘外部直引以 eslint 封鎖（測試除外）。
 * 播放控制另經 core/player 門面（play/pause/seek/狀態訂閱）。
 */
export { BUILTIN_LEXICON } from './lexicon';
export {
  getApplicableReadingOptions,
  getDefaultReadingOptionValue,
  getDisplayHeadingLevel,
  getDocOptionContext,
  getReadingOption,
  getSettingsReadingOptions,
  isBlockIncludedByPolicy,
  isNavigableHeading,
  isPolicyOverridableSkippedRole,
  resolveActiveVoiceTier,
  resolveRolePolicy,
  type ReadingOption,
  type ReadingOptionId,
  type RolePolicyAction,
} from './options';
export {
  renderDocumentScript,
  SPAN_TYPE_LABELS,
  type DocumentScript,
  type SpanEdit,
  type SpokenSentence,
} from './script';
