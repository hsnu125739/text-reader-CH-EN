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
  /**
   * 橫排雙欄空白溝切分（雙欄 A 排除法，2027-01-02 量測後定案）：
   * 除 sheet_music（歌譜寬字距／和弦欄位本質上是多欄記譜，切分會
   * 破壞歌詞行序）外全類別啟用；slides 雙欄投影片、bible_outline
   * 經文／註解並排皆屬真雙欄，誤切風險由 restore 的欄內字距、
   * 行尾逗號、頁碼與窄欄護欄把關，不再以類別一刀切關閉。
   */
  enableTwoColumnSplit: boolean;
  /**
   * 雙欄切分每側最少列數（預設 3）。slides 投影片每側常只有
   * 2 條條列（量測：雙欄投影片每側 2 列為常態），放寬為 2；
   * 其餘類別維持 3，避免短表格／目錄被誤切。
   */
  twoColumnMinRowsPerSide?: number;
  mergeAcrossNoise: boolean;
  splitOnSectionMarkers: boolean;
  preserveShortLines: boolean;
  /** 逐頁計算字級眾數以判定標題（避免其他頁超大字體稀釋） */
  perPageHeadingScale?: boolean;
  /** 允許標題以全形／半形問號結尾 */
  allowQuestionHeading?: boolean;
  /**
   * 標號歸位（排除法，2027-01-02 裁決）：除 sheet_music 外全
   * 類別啟用——restore 窄左欄標號 item（verse/outline/note/
   * question）依 y 重疊併入所屬內容行首、不黏前句尾，且
   * normalizeCenteredTableRows 單筆置中標籤兜底同受此政策管。
   * sheet_music 歌譜編號屬記譜結構，關閉避免破壞歌詞行序。
   * 誤認由 domain/label-patterns 認定閘門（同 kind ≥2＋右側
   * 正文比例）把關，不再以類別一刀切。
   */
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
    fixCenteredTableLabels: true,
  },
  academic: {
    enableTwoColumnSplit: true,
    mergeAcrossNoise: true,
    splitOnSectionMarkers: false,
    preserveShortLines: false,
    fixCenteredTableLabels: true,
    isExtraNoiseLine: isAcademicMetadataNoise,
  },
  sheet_music: {
    enableTwoColumnSplit: false,
    mergeAcrossNoise: true,
    splitOnSectionMarkers: true,
    preserveShortLines: true,
    fixCenteredTableLabels: false,
    isExtraNoiseLine: isMusicalNotationNoise,
  },
  slides: {
    // A 排除法：雙欄投影片（左右條列區）需切分；每側列數放寬為 2
    enableTwoColumnSplit: true,
    twoColumnMinRowsPerSide: 2,
    mergeAcrossNoise: false,
    splitOnSectionMarkers: false,
    preserveShortLines: false,
    styleAwareSlideMerge: true,
    perPageHeadingScale: true,
    allowQuestionHeading: true,
    fixCenteredTableLabels: true,
  },
  bible_outline: {
    // A 排除法：經文／註解並排版面需切分；節號窄欄由 D 歸位＋窄欄護欄防誤切
    enableTwoColumnSplit: true,
    mergeAcrossNoise: true,
    splitOnSectionMarkers: false,
    preserveShortLines: false,
    bibleOutlineMode: true,
    fixCenteredTableLabels: true,
    isExtraNoiseLine: isCopyrightLineNoise,
  },
};

export function getPdfLayoutPolicy(category: DocCategory = 'prose'): PdfLayoutPolicy {
  return PDF_LAYOUT_POLICIES[category];
}
