import {
  classificationService,
  type ClassifyPolicy,
} from '../../app/classification';
import { softSizeDegradation } from '../../app/input-boundary';
import {
  PDF_STAGED_CHUNK_PAGES,
  PDF_STAGED_PAGE_THRESHOLD,
  planPdfRanges,
} from '../../core/staged-loader';
import {
  PipelineError,
  isPipelineError,
  wrapUnknownPipelineError,
  type PipelineStage,
} from '../../domain/errors';
import type { Degradation } from '../../domain/types';
import { capabilitiesOf } from '../../domain/capabilities';
import {
  type ExtractOutcome,
  type ExtractParams,
  type FormatAdapter,
  type LocalFileInput,
  type ProbeResult,
  type StagedPlan,
} from './registry';

/**
 * PDF 複合階段邊界（主流程階段契約設計 §4.4，M4 型別化）：
 * 對主流程只有 Probe／Extract 兩個入口；Extract 是複合階段——
 * 內部序列「探測樣本→分類決策（注入的分類服務窄介面）→範本比對→
 * 版面政策→擷取/還原/除噪/標題/組裝（parsers/pdf/ 模組）」封裝於此，
 * 產出已結構化區塊（capabilities.structuredOutput），主流程跳過
 * Classify／Clean／Structure、直入 Finalize。分類 callback 依 §2.4
 * 只出現在複合階段內部：主流程以 ExtractParams 明示注入分類服務
 * 窄介面（classify／classifyPages／matchTemplate），分類時機
 * （解析前，Q-01）與樣本由 parsers/pdf/ 既有分類點決定，零改變。
 * input 含 range／category／續載狀態（layoutDirection／
 * priorStyleState），output 含 degradations（D-P4）。
 *
 * PDF 薄封裝 adapter（S7，架構書 v2 §4.3 方案 A／統合規劃 §4.3，Q-13）：
 * parsers/pdf/ 解析演算法一行不改（唯一觸碰為 Q-03 首段範本閘門一行，
 * 見該檔 matchedTemplate 處註解）；本層只做三件事——
 * 1. 型別轉換：LocalFileInput ⇄ PdfParseOptions、WebParseResult → ExtractOutcome
 *    （D-P4 後 specified 來源與分類降級事實由 parsers/pdf/ 直接產出，
 *    本層僅併入分類服務的同步段／純文字降級事實）；
 * 2. callback 綁定：matchTemplate／classify／classifyPages 委派 ClassificationService
 *    （decideHead／decide／decidePages），分類時機（解析前）與樣本
 *    （glyph 原文＋首頁縮圖）由 parsers/pdf/ 既有分類點決定，不變（Q-01）；
 * 3. 邊界契約：軟警告 probe（C-171）、舊錯誤形狀轉 PipelineError、
 *    分類降級事實隨結果回傳供編排層發 notice（Q-04）。
 * 禁止在本層加解析邏輯；pdf/ 內部問題（D-P4 四項）已於 parsers/pdf/
 * 與分類服務原地修復，本層不重複記錄同一降級事實（避免雙重 notice）。
 */

/**
 * PDF 分類 policy：信心門檻不作拒絕用——低信心在 pdf.ts 內觸發逐頁自適應升級
 * 而非降級 prose，故 threshold 為 null（複刻現況）；長 PDF 首段可比對範本（Q-03）。
 */
const PDF_CLASSIFY_POLICY: ClassifyPolicy = {
  confidenceThreshold: null,
  allowTemplateOnStagedFirstSegment: true,
};

export type PdfInput = LocalFileInput;

/**
 * PDF 錯誤形狀 → PipelineError（封裝層邊界轉換）：
 * - 已是 PipelineError（含 D-P4 後掃描版偵測的 EMPTY_CONTENT）：原樣回傳；
 * - pdfjs 加密文件 PasswordException：友善訊息，碼 INVALID_FILE；
 * - 其餘第三方例外：通用友善訊息，原始錯誤留 console＋cause（C-171）。
 */
export function toPdfPipelineError(
  err: unknown,
  stage: PipelineStage = 'extract',
): PipelineError {
  if (isPipelineError(err)) return err;
  if (err instanceof Error && err.name === 'PasswordException') {
    return new PipelineError(
      'INVALID_FILE',
      stage,
      '此 PDF 已加密或需要密碼，目前無法匯入，請先解除密碼後再試。',
      { cause: err },
    );
  }
  return wrapUnknownPipelineError(err, {
    code: 'EXTRACT_FAILED',
    stage,
    userMessage: '無法讀取此 PDF 檔案，檔案可能已損毀或格式不正確，請確認後再試。',
  });
}

async function probePdf(input: LocalFileInput): Promise<ProbeResult> {
  const { buffer, probeStaged } = input;
  if (buffer.byteLength === 0) {
    throw new PipelineError('EMPTY_CONTENT', 'probe', 'PDF 檔案內容為空，未建立文件。');
  }
  let staged: StagedPlan | undefined;
  if (probeStaged) {
    let pageCount: number;
    try {
      const { getPdfPageCount } = await import('../../parsers/pdf');
      pageCount = await getPdfPageCount(buffer);
    } catch (err) {
      throw toPdfPipelineError(err, 'probe');
    }
    if (pageCount > PDF_STAGED_PAGE_THRESHOLD) {
      staged = {
        totalUnits: pageCount,
        ranges: planPdfRanges(pageCount),
        message: `長篇 PDF（共 ${pageCount} 頁），優先解析前 ${PDF_STAGED_CHUNK_PAGES} 頁…`,
      };
    }
  }
  return {
    format: 'pdf',
    byteLength: buffer.byteLength,
    // C-171 PDF 軟警告：100MB 非阻斷提示（配額檢查於存原始檔前，見 App／staged-loader）
    degradations: [softSizeDegradation('pdf', buffer.byteLength)].filter(
      (d): d is NonNullable<typeof d> => d !== null,
    ),
    ...(staged ? { staged } : {}),
  };
}

async function extractPdf(
  input: LocalFileInput,
  params?: ExtractParams,
): Promise<ExtractOutcome> {
  const { buffer, fileName, onProgress } = input;
  // M4 邊界參數：主流程經 ExtractParams 傳入（params 優先），
  // 直接呼叫 adapter 者（續載／測試）經 input 同名欄位，行為一致。
  const range = params?.range ?? input.range;
  const category = params?.category ?? input.category;
  const pageCategories = params?.pageCategories ?? input.pageCategories;
  const perPageClassify = params?.perPageClassify ?? input.perPageClassify;
  const matchTemplate = params?.matchTemplate ?? input.matchTemplate;
  const classify = params?.classify ?? input.classify;
  const classifyPages = params?.classifyPages ?? input.classifyPages;
  const layoutDirection = params?.layoutDirection ?? input.layoutDirection;
  const priorStyleState = params?.priorStyleState ?? input.priorStyleState;
  const forceSimplifiedConversion =
    params?.forceSimplifiedConversion ?? input.forceSimplifiedConversion;
  if (buffer.byteLength === 0) {
    throw new PipelineError('EMPTY_CONTENT', 'extract', 'PDF 檔案內容為空，未建立文件。');
  }

  const degradations: Degradation[] = [];
  // Q-03：範本比對僅首段（非分段或 range 自第 1 頁起）；續載段不傳 matchTemplate，
  // 與 pdf.ts 閘門（rangeStart===1）雙重守護，續載沿用首段類別不重判。
  const isFirstSegment = !range || range.start <= 1;
  // Q-09／D-P4：指定類別由 parsers/pdf/ 直接標記 categorySource='specified'，
  // 本層不再事後補正。

  try {
    const { parsePdfFile } = await import('../../parsers/pdf');
    const parsed = await parsePdfFile(buffer, fileName, onProgress, {
      category,
      pageCategories,
      perPageClassify,
      matchTemplate:
        matchTemplate && isFirstSegment
          ? (candidate) => {
              // D-P4：範本比對拋錯由分類服務降級（跳過範本走 AI），
              // 降級事實併入 degradations 發非阻斷 notice，不 fatal。
              const head = classificationService.decideHead({
                fingerprint: candidate,
                matchTemplate,
              });
              degradations.push(...head.degradations);
              return head.template ?? null;
            }
          : undefined,
      classify: classify
        ? async (sample) => {
            const decision = await classificationService.decide({
              sample,
              classify,
              policy: PDF_CLASSIFY_POLICY,
            });
            if (decision.source !== 'ai' && decision.source !== 'rule') {
              // 分類失敗／無樣本：拋回 pdf/ 降級路徑（prose＋default），
              // D-P4 後降級事實由 pdf/ 原地記錄（CLASSIFY_FAILED），
              // 本層不重複 push，避免雙重 notice。
              throw new Error('PDF 分類降級（事實由 pdf/ 記錄）');
            }
            // 成功路徑的降級事實（如 D-01 純文字分類）在此併入
            degradations.push(...decision.degradations);
            return {
              category: decision.category,
              confidence: decision.confidence ?? 0,
              source: decision.source,
            };
          }
        : undefined,
      classifyPages: classifyPages
        ? async (pages) => {
            const decision = await classificationService.decidePages({
              pages,
              classifyPages,
            });
            if (decision.degradations.length > 0) {
              // 逐頁失敗：拋回 pdf/ 降級路徑（清除 pageCategories，
              // 保留整份分類結果）；D-P4 後降級事實由 pdf/ 原地記錄
              // （CLASSIFY_PAGES_FAILED），本層不重複 push。
              throw new Error('PDF 逐頁分類降級（事實由 pdf/ 記錄）');
            }
            return { categories: decision.categories, confidences: decision.confidences };
          }
        : undefined,
      pageRange: range,
      layoutDirection,
      priorStyleState,
      forceSimplifiedConversion,
    });

    // 依發生序：本層事實（範本比對／純文字分類）先於 pdf/ 分類失敗事實
    const allDegradations = [...degradations, ...(parsed.degradations ?? [])];
    return {
      ...parsed,
      ...(allDegradations.length > 0 ? { degradations: allDegradations } : {}),
    };
  } catch (err) {
    throw toPdfPipelineError(err, 'extract');
  }
}

export const pdfAdapter: FormatAdapter<LocalFileInput> = {
  format: 'pdf',
  capabilities: capabilitiesOf('pdf'),
  probe: probePdf,
  extract: extractPdf,
};
