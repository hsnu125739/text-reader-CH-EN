export type SourceFormat =
  | 'txt'
  | 'md'
  | 'pdf'
  | 'docx'
  | 'epub'
  | 'gdoc'
  | 'url'
  | 'paste';

/** 目前解析管線版本號（供文件庫偵測舊版文件並提示重新分析） */
export const CURRENT_PIPELINE_VERSION = 6;

export type LayoutDirection = 'horizontal' | 'vertical' | 'mixed';

export type BlockAlignment = 'left' | 'center' | 'right' | 'justify';

/** 統一之樣式指紋（句／行級暫態整併為段落級後持久化於 TextBlock.style） */
export interface StyleFingerprint {
  fontSize?: number;
  bodyFontSize?: number;
  isBold?: boolean;
  isItalic?: boolean;
  underline?: boolean;
  /** 正規化小寫十六進位填色（如 "#cc0000"） */
  color?: string;
  fontFamily?: string;
  fontEastAsia?: string;
  fontAscii?: string;
  styleId?: string;
  alignment?: BlockAlignment;
  /** 左縮排（橫排為 X，直排為天頭退格 pageHeight - topY，單位 pt） */
  leftIndent?: number;
  rightIndent?: number;
  firstLineOffset?: number;
  /** 依來源區分的縮排量化步長（PDF=2pt，DOCX/預設=0.2pt） */
  indentStep?: number;
  /** 相對基準字級的前距比例 */
  gapBeforeRatio?: number;
  /** 相對基準字級的後距比例 */
  gapAfterRatio?: number;
  keepNext?: boolean;
  outlineLvl?: number;
  explicitHeadingLevel?: number;
  leadingGapRatio?: number;
  /** 首行序號輕量簽章 */
  numberingSig?: string;
  /** 有效字元權重（供後續跨頁合併做精確加權眾數整併） */
  weight?: number;
  pageNumber?: number;
}

/** 文件級樣式接續狀態（供分段續載與重開文件延續層級判斷） */
export interface DocStyleState {
  bodyFontSize?: number;
  medianGapRatio?: number;
  headingStyleLevels: Record<string, number>;
  numberedStyleLevels: Record<string, { level: number; sig: string }>;
}

export type BlockRole =
  | 'heading'
  | 'numbered'
  | 'body'
  | 'quote'
  | 'noise'
  | 'code'
  | 'table'
  | 'footnote'
  | 'verse'
  | 'caption'
  | 'sidenote'
  | 'meta'
  | 'toc';

/** 結構化編號中繼資料（僅 role === 'numbered' 具備） */
export interface BlockNumberingMeta {
  sig: string;
  tokenType: string;
  value: number;
  interval: number;
  prefixLen: number;
  rawToken: string;
  isBullet: boolean;
}

export type DocCategory = 'prose' | 'academic' | 'sheet_music' | 'slides' | 'bible_outline';

/**
 * 文件類別來源（Q-09：使用者匯入時主動指定標 'specified'，與系統降級 'default' 區分；
 * 'user' 為匯入後手動改判。specified/user 皆不計入範本學習證據）。
 */
export type CategorySource = 'ai' | 'fingerprint' | 'specified' | 'user' | 'default';

/** 區塊審計旗標（low_confidence 為舊版遺留，偵測時清除） */
export type BlockFlag =
  | 'none_answer'
  | 'ai_rule_disagree'
  | 'outline_sequence_break'
  | 'heading_too_long'
  | 'low_confidence';

/** 文件特徵（可並存，由確定性偵測產生，驅動標註器、特徵規則與朗讀選項） */
export type FeatureId =
  | 'bible_refs'
  | 'footnotes'
  | 'code'
  | 'tables'
  | 'numeric_dense'
  | 'latin_dense'
  | 'dialogue'
  | 'lyrics_like'
  | 'math';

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
  /** 套用造字對映（glyphMap）前的原始文字，供修改或還原原文 */
  rawText?: string;
  /** 來源頁碼（PDF / EPUB 有值） */
  pageNumber?: number;
  /** 虛擬切頁子頁序號（僅於同實體頁切出多個子頁時設置，供跨子頁 AI 合併判斷） */
  subPage?: number;
  /** true 表示朗讀時跳過（noise / code / footnote / toc / meta 預設為 true，使用者可手動切換） */
  skipped: boolean;
  /** 角色最終來源（規則引擎、AI 決策或使用者手動指定） */
  roleSource?: 'rule' | 'ai' | 'user';
  /** AI 角色判定信心度（0~1） */
  roleConfidence?: number;
  /** 標題或編號的階層（1-based，僅 heading / numbered 有值，不限 3 層） */
  level?: number;
  /** 規則引擎原始判定的階層，供 AI 整理後一鍵還原 */
  ruleLevel?: number;
  /** 階層最終來源 */
  levelSource?: 'rule' | 'ai' | 'user';
  /** AI 階層判定信心度（0~1） */
  levelConfidence?: number;
  /** 編號結構中繼資料（僅 numbered 有值） */
  numbering?: BlockNumberingMeta;
  /** 審計旗標（例如 none_answer、ai_rule_disagree） */
  flags?: BlockFlag[];
  /** 是否已經過 AI 區塊角色檢查（供長文分階段續跑與去重，還原規則時清除） */
  aiChecked?: boolean;
  /** 段落級樣式指紋（由句／行指紋整併產生，供跨頁合併、分段續載與重開接續判斷） */
  style?: StyleFingerprint;
  /** 是否已檢查過本區塊與下一個跨頁區塊是否合併（避免重複呼叫 AI） */
  mergeChecked?: boolean;
  /** 區塊穩定錨點（頁碼|正規化前24字|同錨重複序號），供重跑管線轉移使用者覆寫 */
  anchor?: string;
}

export interface BlockOverride {
  anchor: string;
  role?: BlockRole;
  level?: number;
  skipped?: boolean;
  text?: string;
}

export interface UnmatchedOverride {
  anchor: string;
  preview: string;
  text: string;
}

export interface PuaGlyphSuggestion {
  best: string;
  alts: string[];
}

export interface DocumentAnalysis {
  pipelineVersion: number;
  categorySource: CategorySource;
  categoryConfidence?: number;
  templateId?: string;
}

/** 分塊儲存中繼資料（長篇文件拆入 IndexedDB `docChunks` store） */
export interface DocChunkMeta {
  index: number;
  label: string;
  pageStart?: number;
  pageEnd?: number;
  parseStatus: 'pending' | 'parsed';
  blockCount: number;
  sentenceCount: number;
  sentenceStart: number;
}

/** IndexedDB `docChunks` store 單筆紀錄 */
export interface DocChunkRecord {
  key: string;
  documentId: string;
  index: number;
  blocks: TextBlock[];
  sentences: SentenceItem[];
}

export interface SourceBlobRecord {
  id: string;
  documentId: string;
  format: SourceFormat;
  fileName?: string;
  sourceRef?: string;
  mimeType: string;
  data: Blob | string;
  byteLength: number;
  sha256: string;
  createdAt: number;
}

/** PDF 範本幾何簽章（頁尺寸／主體字級／邊距／頁眉頁腳 token／Producer／編號標記） */
export interface PdfTemplateSignature {
  pageWidth: number;
  pageHeight: number;
  bodyFontSize: number;
  leftMargin: number;
  headerFooterTokens: string[];
  producer?: string;
  outlineMarkers: string[];
  [key: string]: unknown;
}

/** URL 範本簽章（hostname＋路徑第一段） */
export interface UrlTemplateSignature {
  hostname: string;
  pathPrefix: string;
  [key: string]: unknown;
}

/** 範本指紋判別聯合：每種來源只帶自己的簽章欄位（Q-02 機制通用、啟用不變） */
export type FingerprintSignature =
  | { sourceKind: 'pdf'; name: string; signature: PdfTemplateSignature }
  | { sourceKind: 'url'; name: string; signature: UrlTemplateSignature };

interface TemplateRecordBase {
  id: string;
  name: string;
  category: DocCategory;
  hitCount: number;
  autoCreated: boolean;
  /** false＝第 1 次觀察候選，true＝連續兩次無人修正自動生效 */
  confirmed: boolean;
  /** 使用者手動改判過分類時標記為 true，避免重複誤套用 */
  lastModifiedByUser?: boolean;
  createdAt: string;
  updatedAt: string;
}

export type TemplateFingerprintRecord =
  | (TemplateRecordBase & { sourceKind: 'pdf'; signature: PdfTemplateSignature })
  | (TemplateRecordBase & { sourceKind: 'url'; signature: UrlTemplateSignature });

export interface LexiconEntry {
  id: string;
  match: string;
  action: 'replace' | 'phoneme' | 'sub';
  value: string;
  scope?: 'all' | DocCategory | FeatureId;
  note?: string;
  source: 'builtin' | 'user';
}

export interface SentenceItem {
  id: string;
  blockId: string;
  index: number;
  text: string;
  lang: SentenceLang;
  role: BlockRole;
  /** 標題或編號的階層（1-based，僅 heading / numbered 有值） */
  level?: number;
  /** 編號結構中繼資料（供朗讀稿前綴展開與速覽排除項目符號） */
  numbering?: BlockNumberingMeta;
  /** 若為段落最後一句則為 true，供 SSML 加上段落停頓 */
  isBlockEnd: boolean;
  /** 若此句之後緊鄰場景分隔線（如 ***），於 SSML 輸出長留白停頓 */
  sceneBreakAfter?: boolean;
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
  /** 文件類別來源 */
  categorySource?: CategorySource;
  /** AI 文件類別信心度（0~1） */
  categoryConfidence?: number;
  /** 開啟「每一頁獨立判定類別」時，各頁碼對應的互斥類別 */
  pageCategories?: Record<number, DocCategory>;
  /** 各頁 AI 類別判定信心度 */
  pageCategoryConfidences?: Record<number, number>;
  /** PDF 中無內嵌文字層而略過的純圖片頁碼清單 */
  skippedImagePages?: number[];
  /** PDF 中含文字層但也含大面積嵌入圖片（面積 ≥ 頁面積 15%，未做 OCR）的頁碼清單 */
  largeImagePages?: number[];
  /** 使用者確認的 PUA 私用區造字對映表（key: 單一 PUA 字元，value: 目標文字） */
  glyphMap?: Record<string, string>;
  /** AI 背景辨識的 PUA 造字預填建議（key: 單一 PUA 字元，未經確認不直接覆寫原文） */
  glyphSuggestions?: Record<string, PuaGlyphSuggestion>;
  /** 使用者按「忽略」時的未對映 PUA 碼位簽章；出現新造字時自動重新提示 */
  puaBannerDismissedKey?: string;
  /** 使用者手動「還原原文」後設為 true，避免重開文章又自動套回 AI 造字 */
  puaAutoPaused?: boolean;
  /** 確定性特徵偵測結果（可並存） */
  features?: FeatureId[];
  /** 關聯之本機原始檔儲存 ID（IndexedDB sources store） */
  sourceId?: string;
  /** 解析管線中繼資料（版本、類別來源、信心度、範本 ID） */
  analysis?: DocumentAnalysis;
  /** 文件級樣式接續狀態（基準字級／行距與已確立之層級樣式鍵表） */
  styleState?: DocStyleState;
  /** 文件版面／來源指紋（供自動學習與比對本機範本） */
  fingerprintSignature?: FingerprintSignature;
  /** 使用者手動覆寫清單（以 anchor 追蹤，重跑解析時自動轉移） */
  overrides?: BlockOverride[];
  /** 重新分析後因區塊邊界變動而未能自動套用的文字編輯清單 */
  unmatchedOverrides?: UnmatchedOverride[];
  /** 上一版分析快照（單層，供一鍵還原） */
  previousSnapshot?: {
    blocks: TextBlock[];
    category?: DocCategory;
    pageCategories?: Record<number, DocCategory>;
    savedAt: string;
  };
  primaryLang: SentenceLang;
  blocks: TextBlock[];
  sentences: SentenceItem[];
  /** 上次朗讀到的句子索引（從 0 開始） */
  lastSentenceIndex: number;
  totalEstimatedSeconds: number;
  /** 輕量書架摘要用總句數（分塊儲存時 blocks/sentences 置空於 documents store） */
  totalSentencesCount?: number;
  /** 分塊儲存中繼清單（長篇文件或分段解析文件有值） */
  chunks?: DocChunkMeta[];
  /** 原始檔 SHA-256（即使關閉保存原始檔仍紀錄供重傳核對） */
  sourceSha256?: string;
  /** 原始檔位元組長度 */
  sourceByteLength?: number;
  /** 原始檔總頁數（PDF）或總章數（EPUB） */
  sourceTotalUnits?: number;
  /** 是否曾套用過 Gemini AI 智慧整理 */
  aiCleaned: boolean;
  /** 是否已在載入文章時自動執行過一次 AI 整理（防呆，避免重複觸發） */
  aiAutoRan?: boolean;
  /** 使用者手動還原規則判斷後設為 true，避免重開文章又自動覆寫 */
  aiAutoPaused?: boolean;
  /** 跨區間重複短區塊快取（key: `category|role|len<=60|text`），避免長文重複消耗 AI token */
  aiPreviewCache?: Record<string, { role: BlockRole | 'none'; confidence?: number }>;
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
  /** 設定資料結構版本號（供一次性預設值遷移使用） */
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
  /** @deprecated 改由 readingOptions['bible.skipCitations'] 控制，保留相容舊設定與測試 */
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
  categorySource?: CategorySource;
  categoryConfidence?: number;
  pageCategories?: Record<number, DocCategory>;
  pageCategoryConfidences?: Record<number, number>;
  skippedImagePages?: number[];
  largeImagePages?: number[];
  fingerprintSignature?: FingerprintSignature;
  templateId?: string;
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

/** 解析 HTTP Retry-After 標頭（支援秒數與 HTTP-date），夾限於 1–120 秒 */
export function parseRetryAfterSec(raw: string | null | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const num = Number(trimmed);
  if (Number.isFinite(num) && num > 0) {
    return Math.min(120, Math.max(1, Math.ceil(num)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diffSec = Math.ceil((dateMs - Date.now()) / 1000);
    if (diffSec > 0) return Math.min(120, diffSec);
  }
  return undefined;
}

/** 目前設定結構版本號 */
export const CURRENT_SETTINGS_VERSION = 3;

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
  },
  saveSourceLocally: true,
  templateFingerprintEnabled: true,
  playbackRate: 1.0,
  prefetchCount: 2,
  cacheLimitBytes: 209_715_200,
};
