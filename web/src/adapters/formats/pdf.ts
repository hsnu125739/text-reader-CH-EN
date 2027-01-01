import {
  classificationService,
  type ClassifyPolicy,
} from '../../app/classification';
import { softSizeWarning } from '../../app/input-boundary';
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
import {
  capabilitiesOf,
  type ExtractOutcome,
  type FormatAdapter,
  type LocalFileInput,
  type ProbeResult,
  type StagedPlan,
} from './registry';

/**
 * PDF 薄封裝 adapter（S7，架構書 v2 §4.3 方案 A／統合規劃 §4.3，Q-13）：
 * parsers/pdf/ 解析演算法一行不改（唯一觸碰為 Q-03 首段範本閘門一行，
 * 見該檔 matchedTemplate 處註解）；本層只做三件事——
 * 1. 型別轉換：LocalFileInput ⇄ PdfParseOptions、WebParseResult → ExtractOutcome
 *    （specified 來源、degradations 事實在此補齊，編排層補正碼已移除）；
 * 2. callback 綁定：matchTemplate／classify／classifyPages 委派 ClassificationService
 *    （decideHead／decide／decidePages），分類時機（解析前）與樣本
 *    （glyph 原文＋首頁縮圖）由 parsers/pdf/ 既有分類點決定，不變（Q-01）；
 * 3. 邊界契約：軟警告 probe（C-171）、舊錯誤形狀轉 PipelineError、
 *    分類降級事實隨結果回傳供編排層發 notice（Q-04）。
 * 禁止在本層加解析邏輯或「順手修」pdf.ts 內部問題（只記錄，見 S7 回報）。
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
 * pdf.ts 舊錯誤形狀 → PipelineError（封裝層轉換，不改 pdf.ts 內部）：
 * - 掃描版偵測的裸 Error（訊息本身即友善文案）：保留原文，碼 EMPTY_CONTENT；
 * - pdfjs 加密文件 PasswordException：友善訊息，碼 INVALID_FILE；
 * - 其餘第三方例外：通用友善訊息，原始錯誤留 console＋cause（C-171）。
 */
export function toPdfPipelineError(
  err: unknown,
  stage: PipelineStage = 'extract',
): PipelineError {
  if (isPipelineError(err)) return err;
  if (err instanceof Error && err.message.includes('掃描') && err.message.includes('OCR')) {
    return new PipelineError('EMPTY_CONTENT', stage, err.message, { cause: err });
  }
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
    softWarning: softSizeWarning('pdf', buffer.byteLength),
    ...(staged ? { staged } : {}),
  };
}

async function extractPdf(input: LocalFileInput): Promise<ExtractOutcome> {
  const { buffer, fileName, onProgress } = input;
  if (buffer.byteLength === 0) {
    throw new PipelineError('EMPTY_CONTENT', 'extract', 'PDF 檔案內容為空，未建立文件。');
  }

  const degradations: Degradation[] = [];
  // Q-03：範本比對僅首段（非分段或 range 自第 1 頁起）；續載段不傳 matchTemplate，
  // 與 pdf.ts 閘門（rangeStart===1）雙重守護，續載沿用首段類別不重判。
  const isFirstSegment = !input.range || input.range.start <= 1;
  // Q-09：指定類別的決策來自 ClassificationService（decideHead），
  // pdf.ts 內部 categorySource 型別不含 specified，於此轉換補齊。
  const specifiedHead = classificationService.decideHead({
    specifiedCategory: input.category,
  });

  try {
    const { parsePdfFile } = await import('../../parsers/pdf');
    const parsed = await parsePdfFile(buffer, fileName, onProgress, {
      category: input.category,
      pageCategories: input.pageCategories,
      perPageClassify: input.perPageClassify,
      matchTemplate:
        input.matchTemplate && isFirstSegment
          ? (candidate) =>
              classificationService.decideHead({
                fingerprint: candidate,
                matchTemplate: input.matchTemplate,
              })?.template ?? null
          : undefined,
      classify: input.classify
        ? async (sample) => {
            const decision = await classificationService.decide({
              sample,
              classify: input.classify,
              policy: PDF_CLASSIFY_POLICY,
            });
            degradations.push(...decision.degradations);
            if (decision.source !== 'ai') {
              // 分類失敗／無樣本：拋回 pdf.ts 既有降級路徑（prose＋default），
              // degradation 事實已記錄，編排層據此發 Q-04 notice。
              throw new Error('PDF 分類降級（事實見 degradations）');
            }
            return { category: decision.category, confidence: decision.confidence ?? 0 };
          }
        : undefined,
      classifyPages: input.classifyPages
        ? async (pages) => {
            const decision = await classificationService.decidePages({
              pages,
              classifyPages: input.classifyPages!,
            });
            degradations.push(...decision.degradations);
            if (decision.degradations.length > 0) {
              // 逐頁失敗：拋回 pdf.ts 既有降級路徑（清除 pageCategories，
              // 保留整份分類結果），degradation 事實已記錄供 Q-04 notice。
              throw new Error('PDF 逐頁分類降級（事實見 degradations）');
            }
            return { categories: decision.categories, confidences: decision.confidences };
          }
        : undefined,
      pageRange: input.range,
      layoutDirection: input.layoutDirection,
      priorStyleState: input.priorStyleState,
    });

    return {
      ...parsed,
      ...(specifiedHead ? { categorySource: specifiedHead.decision.source } : {}),
      ...(degradations.length > 0 ? { degradations } : {}),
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
