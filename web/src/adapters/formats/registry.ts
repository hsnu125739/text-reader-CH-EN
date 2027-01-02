import type {
  DocCategory,
  DocStyleState,
  FingerprintSignature,
  ImportProgress,
  SourceFormat,
  TemplateFingerprintRecord,
} from '@reader/shared';
import type { WebParseResult } from '../../core/structure/hierarchy';
import type { FormatCapabilities } from '../../domain/capabilities';
import type { Degradation } from '../../domain/types';

/**
 * FormatAdapter 契約 registry（S3 非 PDF／S7 PDF 共用形狀）：
 * ProbeResult／FormatAdapter／LocalFileInput 住此處，registry 本體
 * 無格式特判；capabilities 宣告（格式差異唯一住所）已於 M3 移
 * domain/capabilities，消費端直 import domain、不經 adapters 轉手。
 */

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
export interface UnitRange {
  start: number;
  end: number;
}

export interface StagedPlan {
  totalUnits: number;
  ranges: UnitRange[];
  /** 首段解析前的進度文案（adapter 依格式組裝，編排層原樣轉發） */
  message: string;
}

export interface ProbeResult {
  format: SourceFormat;
  byteLength?: number;
  charCount?: number;
  /**
   * Probe 降級事實（M2 改 degradations 形狀，與其他階段一致）：
   * PDF/EPUB 100MB 軟警告（非阻斷，D-05）以 stage='probe'／
   * code='SOFT_SIZE_WARNING' 承載，編排層經 StageOutcome 統一轉 notice。
   */
  degradations: Degradation[];
  /** 長文件分段規劃；無分段（短文件／停用分段）時缺省 */
  staged?: StagedPlan;
}

/**
 * Extract 參數（M2 定型、M4 複合化擴充，設計 §三／§4.4）：
 * range 為分段區間（EPUB 章序／PDF 頁碼，1-based 含端點），
 * 主流程迴圈／首段規劃以此傳入。post-extract 格式只用 range
 * （類別決策在 Classify 階段）；pre-extract 複合階段（PDF）的
 * 分類政策參數亦經此明示傳入——category／pageCategories／
 * perPageClassify 為政策，classify／classifyPages／matchTemplate
 * 為分類服務窄介面（§2.4：callback 只允許在複合階段內部，
 * 對主流程是明示相依性參數、不是偷渡），layoutDirection／
 * priorStyleState 為分段續載狀態。編排層依 capabilities 閘門
 * 決定傳哪些參數（supportsPerUnitClassify／supportsTemplate／
 * classifyTiming），adapter 只取自己宣告支援的欄位。
 */
export interface ExtractParams {
  range?: UnitRange;
  /** 直接指定互斥類別（複合階段內部跳過 AI 分類） */
  category?: DocCategory;
  /** 直接指定各頁互斥類別（僅 supportsPerUnitClassify） */
  pageCategories?: Record<number, DocCategory>;
  /** 強制每一頁獨立判定類別（僅 supportsPerUnitClassify） */
  perPageClassify?: boolean;
  /** 比對已確認之本機範本指紋（僅 supportsTemplate＋首段，Q-03） */
  matchTemplate?: LocalFileInput['matchTemplate'];
  /** 整份 AI 分類（僅 pre-extract 複合階段於內部分類點呼叫，Q-01） */
  classify?: LocalFileInput['classify'];
  /** 逐頁 AI 分類（僅 supportsPerUnitClassify） */
  classifyPages?: LocalFileInput['classifyPages'];
  /** 強制直／橫排方向（分段續載沿用首段判定，僅 PDF） */
  layoutDirection?: LocalFileInput['layoutDirection'];
  /** 前段樣式接續狀態（分段續載，僅 PDF） */
  priorStyleState?: LocalFileInput['priorStyleState'];
  /**
   * F2 簡轉繁強制轉換（分段續載沿用首段簡體判定，不逐段重判；
   * 首段／整份匯入缺省，依區塊文字比例偵測）
   */
  forceSimplifiedConversion?: boolean;
}

/** extract 結果：解析產出＋降級事實（Q-04，編排層統一轉 notice） */
export type ExtractOutcome = WebParseResult & { degradations?: Degradation[] };

export interface FormatAdapter<Input> {
  readonly format: SourceFormat;
  readonly capabilities: FormatCapabilities;
  probe(input: Input): Promise<ProbeResult>;
  extract(input: Input, params?: ExtractParams): Promise<ExtractOutcome>;
}

/**
 * 本機檔案 adapter 統一輸入（編排層不依格式組裝不同形狀）：
 * buffer／fileName／onProgress／probeStaged 為來源本體；range 與
 * 分類政策欄位自 M4 起以 ExtractParams 為正式邊界（主流程經參數
 * 傳入），此處同名欄位保留為直接呼叫 adapter 者（續載／測試）的
 * 輸入形狀，extract 內 params 優先、input 兜底，行為一致。
 */
export interface LocalFileInput {
  buffer: ArrayBuffer;
  fileName: string;
  onProgress?: (p: ImportProgress) => void;
  /** probe 是否估算總單位數並規劃分段（關閉時不預讀，行為同舊 stagedLoading=false） */
  probeStaged?: boolean;
  range?: UnitRange;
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
  /** F2 簡轉繁強制轉換（分段續載；見 ExtractParams） */
  forceSimplifiedConversion?: boolean;
}
