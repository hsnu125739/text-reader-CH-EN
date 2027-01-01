import type {
  DocCategory,
  DocStyleState,
  FingerprintSignature,
  ImportProgress,
  SourceFormat,
  TemplateFingerprintRecord,
} from '@reader/shared';
import type { PipelineNotice } from '../../app/notices';
import type { WebParseResult } from '../../core/structure/hierarchy';
import type { Degradation } from '../../domain/types';

/**
 * FormatCapabilities registry（S1 凍結，架構書 v2 §4.2）：
 * 格式差異的唯一住所，編排層只讀宣告、不寫格式名特判（PDF 封裝內部除外）。
 * 數值逐格式複刻現況；輸入上限依 D-05（50 萬字硬上限／PDF·EPUB 100MB 軟警告，
 * 執行落地在 S3，S1 先凍結宣告）。
 * S7：adapter 契約（ProbeResult／FormatAdapter／LocalFileInput）亦住此處，
 * 非 PDF 與 PDF adapter 共用同一形狀，registry 本體無格式特判。
 */

export type AiWindowStrategy =
  | { kind: 'pages'; pages: number }
  | { kind: 'chapter' }
  | { kind: 'blocks'; blocks: number; chars: number };

export type InputLimitPolicy =
  | { kind: 'hard-chars'; maxChars: number }
  | { kind: 'soft-bytes'; warnBytes: number };

export interface FormatCapabilities {
  unitKind: 'page' | 'chapter' | null;
  /** parser 產出是否已結構化（pdf = true，其餘 raw 待 Structure 階段） */
  structuredOutput: boolean;
  supportsStagedLoad: boolean;
  /** 目前僅 pdf（Q-20：EPUB 不擴大逐章分類） */
  supportsPerUnitClassify: boolean;
  /** 目前 pdf / url（Q-02：機制通用、啟用不變） */
  supportsTemplate: boolean;
  supportsGlyphOcr: boolean;
  /** pdf = pre-extract，其餘 post-extract（Q-01） */
  classifyTiming: 'pre-extract' | 'post-extract';
  aiWindow: AiWindowStrategy;
  inputLimit: InputLimitPolicy;
}

const HARD_CHARS: InputLimitPolicy = { kind: 'hard-chars', maxChars: 500_000 };
const SOFT_BYTES: InputLimitPolicy = { kind: 'soft-bytes', warnBytes: 100 * 1024 * 1024 };
const BLOCK_WINDOW: AiWindowStrategy = { kind: 'blocks', blocks: 60, chars: 5_000 };

export const FORMAT_CAPABILITIES: Record<SourceFormat, FormatCapabilities> = {
  txt: {
    unitKind: null,
    structuredOutput: false,
    supportsStagedLoad: false,
    supportsPerUnitClassify: false,
    supportsTemplate: false,
    supportsGlyphOcr: false,
    classifyTiming: 'post-extract',
    aiWindow: BLOCK_WINDOW,
    inputLimit: HARD_CHARS,
  },
  md: {
    unitKind: null,
    structuredOutput: false,
    supportsStagedLoad: false,
    supportsPerUnitClassify: false,
    supportsTemplate: false,
    supportsGlyphOcr: false,
    classifyTiming: 'post-extract',
    aiWindow: BLOCK_WINDOW,
    inputLimit: HARD_CHARS,
  },
  paste: {
    unitKind: null,
    structuredOutput: false,
    supportsStagedLoad: false,
    supportsPerUnitClassify: false,
    supportsTemplate: false,
    supportsGlyphOcr: false,
    classifyTiming: 'post-extract',
    aiWindow: BLOCK_WINDOW,
    inputLimit: HARD_CHARS,
  },
  docx: {
    unitKind: null,
    structuredOutput: false,
    supportsStagedLoad: false,
    supportsPerUnitClassify: false,
    supportsTemplate: false,
    supportsGlyphOcr: false,
    classifyTiming: 'post-extract',
    aiWindow: BLOCK_WINDOW,
    inputLimit: HARD_CHARS,
  },
  url: {
    unitKind: null,
    structuredOutput: false,
    supportsStagedLoad: false,
    supportsPerUnitClassify: false,
    supportsTemplate: true,
    supportsGlyphOcr: false,
    classifyTiming: 'post-extract',
    aiWindow: BLOCK_WINDOW,
    inputLimit: HARD_CHARS,
  },
  gdoc: {
    unitKind: null,
    structuredOutput: false,
    supportsStagedLoad: false,
    supportsPerUnitClassify: false,
    supportsTemplate: false,
    supportsGlyphOcr: false,
    classifyTiming: 'post-extract',
    aiWindow: BLOCK_WINDOW,
    inputLimit: HARD_CHARS,
  },
  epub: {
    unitKind: 'chapter',
    structuredOutput: false,
    supportsStagedLoad: true,
    supportsPerUnitClassify: false,
    supportsTemplate: false,
    supportsGlyphOcr: false,
    classifyTiming: 'post-extract',
    aiWindow: { kind: 'chapter' },
    inputLimit: SOFT_BYTES,
  },
  pdf: {
    unitKind: 'page',
    structuredOutput: true,
    supportsStagedLoad: true,
    supportsPerUnitClassify: true,
    supportsTemplate: true,
    supportsGlyphOcr: true,
    classifyTiming: 'pre-extract',
    aiWindow: { kind: 'pages', pages: 20 },
    inputLimit: SOFT_BYTES,
  },
};

export function capabilitiesOf(format: SourceFormat): FormatCapabilities {
  return FORMAT_CAPABILITIES[format];
}

/** 本機檔案副檔名 → 格式（編排分派唯一對照表） */
export const EXTENSION_FORMATS: Record<string, SourceFormat> = {
  txt: 'txt',
  md: 'md',
  markdown: 'md',
  pdf: 'pdf',
  docx: 'docx',
  epub: 'epub',
};

// ── FormatAdapter 契約（S3 非 PDF／S7 PDF 共用） ─────────────────────────────

/** 分段載入規劃（probe 產出）：首段先解析、其餘 pending（PDF 頁／EPUB 章） */
export interface StagedPlan {
  totalUnits: number;
  ranges: Array<{ start: number; end: number }>;
  /** 首段解析前的進度文案（adapter 依格式組裝，編排層原樣轉發） */
  message: string;
}

export interface ProbeResult {
  format: SourceFormat;
  byteLength?: number;
  charCount?: number;
  /** PDF/EPUB 100MB 軟警告（非阻斷，D-05） */
  softWarning: PipelineNotice | null;
  /** 長文件分段規劃；無分段（短文件／停用分段）時缺省 */
  staged?: StagedPlan;
}

/** extract 結果：解析產出＋降級事實（Q-04，編排層統一轉 notice） */
export type ExtractOutcome = WebParseResult & { degradations?: Degradation[] };

export interface FormatAdapter<Input> {
  readonly format: SourceFormat;
  readonly capabilities: FormatCapabilities;
  probe(input: Input): Promise<ProbeResult>;
  extract(input: Input): Promise<ExtractOutcome>;
}

/**
 * 本機檔案 adapter 統一輸入（編排層不依格式組裝不同形狀）：
 * 各 adapter 只取所需欄位——分類 callback 僅 pre-extract 格式（PDF）於
 * extract 內綁定 ClassificationService，post-extract 格式由編排層分類；
 * range 為分段區間（PDF 頁碼／EPUB 章序，皆 1-based 含端點）。
 */
export interface LocalFileInput {
  buffer: ArrayBuffer;
  fileName: string;
  onProgress?: (p: ImportProgress) => void;
  /** probe 是否估算總單位數並規劃分段（關閉時不預讀，行為同舊 stagedLoading=false） */
  probeStaged?: boolean;
  range?: { start: number; end: number };
  /** 直接指定互斥類別（跳過 AI 分類） */
  category?: DocCategory;
  /** 直接指定各頁互斥類別（僅逐頁分類格式） */
  pageCategories?: Record<number, DocCategory>;
  /** 強制每一頁獨立判定類別（僅逐頁分類格式） */
  perPageClassify?: boolean;
  /** 比對已確認之本機範本指紋，命中時跳過 AI 分類呼叫 */
  matchTemplate?: (candidate: FingerprintSignature) => TemplateFingerprintRecord | null;
  /** 整份 AI 分類（樣本來源依格式，時機依 capabilities.classifyTiming） */
  classify?: (sample: {
    sampleText: string;
    imageBase64?: string;
    imageMimeType?: 'image/jpeg';
  }) => Promise<{ category: DocCategory; confidence: number }>;
  /** 逐頁 AI 分類（僅 supportsPerUnitClassify 格式） */
  classifyPages?: (
    pages: { pageNumber: number; sampleText: string }[],
  ) => Promise<{
    categories: Record<number, DocCategory>;
    confidences: Record<number, number>;
  }>;
  /** 強制直／橫排方向（分段續載沿用首段判定，僅 PDF） */
  layoutDirection?: 'horizontal' | 'vertical';
  /** 前段樣式接續狀態（分段續載，僅 PDF） */
  priorStyleState?: DocStyleState;
}
