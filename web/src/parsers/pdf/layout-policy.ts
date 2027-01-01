import type { DocCategory } from '@reader/shared';
import { isCopyrightLineNoise } from '../../domain/bible';
import {
  isAcademicMetadataNoise,
  isMusicalNotationNoise,
} from '../../core/clean/predicates';

/**
 * PDF 版面政策（M4 複合化收窄：自 core/rule-registry 逐字搬移）：
 * 各互斥類別的 PDF 排版與行級雜訊政策是 PDF 複合階段內部知識，
 * 唯一消費者為 parsers/pdf/ 模組（noise／restore／assemble／index），
 * 故住複合階段內部（分層 L1），不再經通用規則註冊表對外暴露。
 * 政策數值與 isExtraNoiseLine 謂詞零改變（純搬移，corpus 護航）；
 * 新增類別時至少需在 shared/types.ts 的 DOC_CATEGORIES 與此表補一筆。
 */

export interface PdfLayoutPolicy {
  enableTwoColumnSplit: boolean;
  mergeAcrossNoise: boolean;
  splitOnSectionMarkers: boolean;
  preserveShortLines: boolean;
  /** 逐頁計算字級眾數以判定標題（避免其他頁超大字體稀釋） */
  perPageHeadingScale?: boolean;
  /** 允許標題以全形／半形問號結尾 */
  allowQuestionHeading?: boolean;
  /** 將表格左欄垂直置中短標籤歸回行首並合併右欄折行 */
  fixCenteredTableLabels?: boolean;
  /** 啟用簡報字體樣式感知的段落合併與同頁粗體短行標題提升 */
  styleAwareSlideMerge?: boolean;
  /** 啟用基督徒經文綱目階層識別與附經文獨立分塊 */
  bibleOutlineMode?: boolean;
  isExtraNoiseLine?: (lineText: string) => boolean;
}

/**
 * 各互斥類別的 PDF 排版與行級雜訊政策。
 * 新增類別時至少需在 shared/types.ts 的 DOC_CATEGORIES 與此表補一筆；
 * BLOCK_RULES 僅在該類別有專屬區塊規則時才需新增（無專屬規則可不加）。
 */
export const PDF_LAYOUT_POLICIES: Record<DocCategory, PdfLayoutPolicy> = {
  prose: {
    enableTwoColumnSplit: true,
    mergeAcrossNoise: true,
    splitOnSectionMarkers: false,
    preserveShortLines: false,
  },
  academic: {
    enableTwoColumnSplit: true,
    mergeAcrossNoise: true,
    splitOnSectionMarkers: false,
    preserveShortLines: false,
    isExtraNoiseLine: isAcademicMetadataNoise,
  },
  sheet_music: {
    enableTwoColumnSplit: false,
    mergeAcrossNoise: true,
    splitOnSectionMarkers: true,
    preserveShortLines: true,
    isExtraNoiseLine: isMusicalNotationNoise,
  },
  slides: {
    enableTwoColumnSplit: false,
    mergeAcrossNoise: false,
    splitOnSectionMarkers: false,
    preserveShortLines: false,
    styleAwareSlideMerge: true,
    perPageHeadingScale: true,
    allowQuestionHeading: true,
    fixCenteredTableLabels: true,
  },
  bible_outline: {
    enableTwoColumnSplit: false,
    mergeAcrossNoise: true,
    splitOnSectionMarkers: false,
    preserveShortLines: false,
    bibleOutlineMode: true,
    isExtraNoiseLine: isCopyrightLineNoise,
  },
};

export function getPdfLayoutPolicy(category: DocCategory = 'prose'): PdfLayoutPolicy {
  return PDF_LAYOUT_POLICIES[category];
}
