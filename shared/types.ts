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

export type DocCategory = 'prose' | 'academic' | 'sheet_music' | 'slides' | 'bible_outline';

export interface DocCategoryMeta {
  id: DocCategory;
  label: string;
  decisionCriteria: string;
}

/** 互斥文件類別單一真相來源：新增類別時僅需於此陣列與 rule-registry.ts 各補一筆 */
export const DOC_CATEGORIES: readonly DocCategoryMeta[] = [
  {
    id: 'prose',
    label: '一般文章',
    decisionCriteria: '一般連續敘事文章、小說、散文、部落格、新聞或書籍（非樂譜、非雙欄學術論文、非簡報投影片、非基督徒經文綱目）。',
  },
  {
    id: 'academic',
    label: '雙欄論文',
    decisionCriteria: '學術論文、期刊文章、技術報告或雙欄／多欄排版研究文件，常含 Abstract、DOI、arXiv、References 或收稿日期。',
  },
  {
    id: 'sheet_music',
    label: '歌譜／歌詞',
    decisionCriteria: '歌譜、樂譜、詩歌本或歌詞文件，常含調號（如 G 大調 3/4）、和弦記號（G/D/Em/Am/C/Bm/G7）、簡譜或分段標記（一）（副）(二)(三)。',
  },
  {
    id: 'slides',
    label: '簡報講義',
    decisionCriteria: '簡報投影片（PowerPoint／Keynote 轉檔），每頁僅少數短行、要點、大字標題或圖文投影片（非多頁長篇階層基督徒經文綱目）。',
  },
  {
    id: 'bible_outline',
    label: '經文綱目',
    decisionCriteria: '基督徒聚會、特會或全時間訓練信息之經文綱目（含聽抄混合綱目），須具備階層標記（大點壹、貳、參、叁、肆；中點一、二、三；小點 1、2、3；次小點 a、b、c）或「讀經：」與大量聖經章節引用／縮排附經文（如帖前 2:1、約 6:57、林後 1:9）。若僅為無階層標記的短標語、詩詞或純敘事講稿，應歸為 prose。',
  },
];

export const DOC_CATEGORY_LABELS: Record<DocCategory, string> = DOC_CATEGORIES.reduce(
  (acc, item) => {
    acc[item.id] = item.label;
    return acc;
  },
  {} as Record<DocCategory, string>
);

export type VoiceTier = 'wavenet' | 'neural2' | 'chirp3_hd';

export type TtsLanguageCode = 'cmn-TW' | 'cmn-CN' | 'en-US';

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
  /** 互斥文件類別（舊資料缺省時視為 'prose'） */
  category?: DocCategory;
  /** 開啟「每一頁獨立判定類別」時，各頁碼對應的互斥類別 */
  pageCategories?: Record<number, DocCategory>;
  /** PDF 中無內嵌文字層而略過的純圖片頁碼清單 */
  skippedImagePages?: number[];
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
  /** 統合 AI 智慧整理開關（Gemini Decision 2 自動類別判定 + 手動區塊分類；關閉後僅套用通用規則） */
  aiAssistEnabled: boolean;
  /** 匯入 PDF 時針對每一頁獨立判定互斥類別（適用於多類別合併的複雜文件） */
  perPageClassify: boolean;
  /** 經文綱目專用：閱讀／朗讀時略過引用經文出處串（畫面保留原文；縮排附經文與行首經節照唸） */
  skipBibleCitations: boolean;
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
  category?: DocCategory;
  pageCategories?: Record<number, DocCategory>;
  skippedImagePages?: number[];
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
  aiAssistEnabled: true,
  perPageClassify: false,
  skipBibleCitations: false,
  playbackRate: 1.0,
  prefetchCount: 2,
  cacheLimitBytes: 209_715_200,
};
