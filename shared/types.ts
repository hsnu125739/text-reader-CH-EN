export type SourceFormat =
  | 'txt'
  | 'md'
  | 'pdf'
  | 'docx'
  | 'epub'
  | 'gdoc'
  | 'url'
  | 'paste';

export type LayoutDirection = 'horizontal' | 'vertical' | 'mixed';

export type BlockRole = 'h1' | 'h2' | 'h3' | 'body' | 'quote' | 'noise';

export type VoiceTier = 'wavenet' | 'neural2' | 'chirp3_hd';

export type SentenceLang = 'zh' | 'en';

export type MixedLangMode = 'auto_per_sentence' | 'document_primary';

export type ThemeMode = 'paper' | 'dark';

export interface TextBlock {
  id: string;
  order: number;
  role: BlockRole;
  /** 規則引擎原始判定的角色，供 AI 整理後一鍵還原 */
  ruleRole: BlockRole;
  text: string;
  /** 來源頁碼（PDF / EPUB 有值） */
  pageNumber?: number;
  /** true 表示朗讀時跳過（noise 預設為 true，使用者可手動切換） */
  skipped: boolean;
}

export interface SentenceItem {
  id: string;
  blockId: string;
  index: number;
  text: string;
  lang: SentenceLang;
  role: BlockRole;
  /** 若為段落最後一句則為 true，供 SSML 加上段落停頓 */
  isBlockEnd: boolean;
  /** 依文字長度估算的朗讀秒數（供剩餘時間顯示） */
  estimatedSeconds: number;
}

export interface DocumentRecord {
  id: string;
  title: string;
  sourceFormat: SourceFormat;
  sourceRef?: string;
  detectedLayout: LayoutDirection;
  primaryLang: SentenceLang;
  blocks: TextBlock[];
  sentences: SentenceItem[];
  /** 上次朗讀到的句子索引（從 0 開始） */
  lastSentenceIndex: number;
  totalEstimatedSeconds: number;
  /** 是否曾套用過 Gemini AI 智慧整理 */
  aiCleaned: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AudioCacheEntry {
  /** sha256(voiceName + '|' + ssmlEnabled + '|' + speakingContent) */
  key: string;
  documentId: string;
  sentenceId: string;
  voiceName: string;
  mimeType: string;
  blob: Blob;
  byteLength: number;
  createdAt: number;
  lastAccessedAt: number;
}

export interface UserSettings {
  theme: ThemeMode;
  fontSizePx: number;
  lineHeight: number;
  defaultTier: VoiceTier;
  zhVoiceName: string;
  enVoiceName: string;
  mixedLangMode: MixedLangMode;
  ssmlEnabled: boolean;
  /** 前端即時播放倍速（0.75 ~ 2.0，不重耗 TTS 額度） */
  playbackRate: number;
  prefetchCount: number;
  cacheLimitBytes: number;
}

export interface TierQuotaUsage {
  tier: VoiceTier;
  usedChars: number;
  /** 硬上限（免費額度的 90%） */
  hardLimitChars: number;
  /** GCP 官方免費額度（僅供顯示對照） */
  freeTierChars: number;
}

export interface QuotaStatus {
  /** 台北時間月份鍵，如 "2026-12" */
  monthKey: string;
  tiers: Record<VoiceTier, TierQuotaUsage>;
  aiRequestsToday: number;
}

export type ApiErrorCode =
  | 'UNAUTHORIZED'
  | 'QUOTA_EXCEEDED'
  | 'RATE_LIMITED'
  | 'INVALID_INPUT'
  | 'URL_BLOCKED'
  | 'URL_FETCH_FAILED'
  | 'UPSTREAM_ERROR'
  | 'CONFIG_MISSING';

export interface ApiError {
  code: ApiErrorCode;
  message: string;
}

export interface ImportProgress {
  stage: 'reading' | 'parsing' | 'analyzing' | 'done';
  message: string;
  current?: number;
  total?: number;
}

export interface ParseResult {
  title: string;
  sourceFormat: SourceFormat;
  sourceRef?: string;
  detectedLayout: LayoutDirection;
  blocks: TextBlock[];
}

export const TIER_FREE_CHARS: Record<VoiceTier, number> = {
  wavenet: 4_000_000,
  neural2: 1_000_000,
  chirp3_hd: 1_000_000,
};

export const TIER_HARD_LIMITS: Record<VoiceTier, number> = {
  wavenet: 3_600_000,
  neural2: 900_000,
  chirp3_hd: 900_000,
};

export const DEFAULT_SETTINGS: UserSettings = {
  theme: 'paper',
  fontSizePx: 18,
  lineHeight: 1.85,
  defaultTier: 'wavenet',
  zhVoiceName: 'cmn-TW-Wavenet-A',
  enVoiceName: 'en-US-Wavenet-D',
  mixedLangMode: 'auto_per_sentence',
  ssmlEnabled: true,
  playbackRate: 1.0,
  prefetchCount: 2,
  cacheLimitBytes: 209_715_200,
};
