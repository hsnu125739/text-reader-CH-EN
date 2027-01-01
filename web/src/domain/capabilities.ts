import type { SourceFormat } from '@reader/shared';

/**
 * FormatCapabilities 宣告（S1 凍結、M2 審計接通、M3 移 domain）：
 * 格式差異的唯一住所，編排層只讀宣告、不寫格式名特判（PDF 封裝內部除外）。
 * 純資料＋型別、零相依（僅 shared SourceFormat），故住 domain——
 * domain/ai-decisions、app/orchestrator、app/enrichment 等消費端不再
 * 反向 import adapters；adapter 契約（ProbeResult／FormatAdapter）
 * 留 adapters/formats/registry。數值逐格式複刻現況；輸入上限依
 * D-05（50 萬字硬上限／PDF·EPUB 100MB 軟警告）。
 */

export type AiWindowStrategy =
  | { kind: 'pages'; pages: number }
  | { kind: 'chapter' }
  | { kind: 'blocks'; blocks: number; chars: number };

export type InputLimitPolicy =
  | { kind: 'hard-chars'; maxChars: number }
  | { kind: 'soft-bytes'; warnBytes: number };

/**
 * capabilities 審計（M2，設計 §4.5）：每項皆有消費端，編排分支只讀宣告——
 * unitKind→staged-loader 單位標籤／分段形狀；structuredOutput→
 * orchestrator 複合路徑跳 Classify／Clean／Structure、續載直通（M4）；supportsStagedLoad→
 * probe 分段規劃與續載資格；supportsPerUnitClassify→pipeline 是否傳
 * classifyPages／perPageClassify；supportsTemplate→orchestrator／pipeline
 * 是否傳 matchTemplate；supportsGlyphOcr→enrichment PUA job 資格；
 * classifyTiming→階段鏈路由與 Classify 分支；aiWindow→ai-decisions
 * AI 漸進視窗（刪格式名分支）；inputLimit→input-boundary 執行。
 */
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
  // 路由唯一依據是 classifyTiming（post-extract 走通用鏈
  // Classify／Clean／Structure；pre-extract 走複合階段，M4 接鏈），
  // 不需要逐格式旗標。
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

