import type { SourceFormat } from '@reader/shared';

/**
 * FormatCapabilities registry（S1 凍結，架構書 v2 §4.2）：
 * 格式差異的唯一住所，編排層只讀宣告、不寫格式名特判（PDF 封裝內部除外）。
 * 數值逐格式複刻現況；輸入上限依 D-05（50 萬字硬上限／PDF·EPUB 100MB 軟警告，
 * 執行落地在 S3，S1 先凍結宣告）。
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
