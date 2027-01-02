// pdf.ts 解構階段 6 收尾：編排（原 parsers/pdf.ts 殘餘 458 行）搬入本檔，
// 過渡檔 parsers/pdf.ts 刪除，parsers/pdf/ 目錄即完整模組（規劃 §2 形狀）。
// 本檔為 pdf/ 內部依賴圖的根：可 import 各子模組，子模組不得 import 本檔
// （eslint import 邊界規則強制，見 eslint.config.mjs）。
// 呼叫者 import 路徑 '../../parsers/pdf' 不變，解析至本 index，
// 封裝層（adapters/formats/pdf.ts）契約零改動。
// 對外契約（與解構前完全相同，不增不減）：
//   PdfDocumentSample / PdfParseOptions（型別）、
//   getPdfPageCount / parsePdfFile（函式）、
//   PdfPageLineSnapshot（階段 0 T3 測試專用型別，一併保留）。
// 內部型別（RawGlyph / PageLine 等）不經本入口公開，
// pdf/ 內模組直接 import './types'。
// 分類／範本／逐頁決策段維持在此編排（Q-13 方案 A 不變，方案 B 另案）。
/// <reference types="vite/client" />
import type {
  CategorySource,
  DocCategory,
  DocStyleState,
  FingerprintSignature,
  ImportProgress,
  LayoutDirection,
  TemplateFingerprintRecord,
} from '@reader/shared';
import { LOW_CONFIDENCE_THRESHOLD } from '../../core/confidence';
import type { Degradation } from '../../domain/types';
import { loadPdfjs } from '../../core/pdfjs-loader';
import { getPdfLayoutPolicy } from './layout-policy';
import { convertBlocksIfSimplified } from '../../core/script-convert';
import { structureBlocks, type WebParseResult } from '../../core/structure/hierarchy';
import { stripFileExtension } from '../txt';
import type { PageLine } from './types';
import { CJK_CHAR_RE } from './constants';
import { median } from './text-join';
import { assembleBlocks } from './assemble';
import {
  applyPdfStructureHints,
  extractPdfOutlineHints,
} from './structure-hints';
import { extractPages } from './extract';
import {
  computeBodyFontSize,
  computeDominantCategory,
  normalizeCenteredTableRows,
} from './heading';
import { markHeaderFooterAndPageNumbers } from './noise';
import {
  buildHorizontalLines,
  restoreHorizontalPage,
  restoreVerticalPage,
} from './restore';
import {
  detectPageLayout,
  reorderSubPagesByContinuity,
  splitPageIntoRegions,
} from './layout';
import {
  buildDocumentClassifySample,
  extractPdfFingerprintSignature,
  renderFirstPageThumbnail,
  sampleTextFromPage,
  type PdfDocumentSample,
} from './sample';
export type { PdfDocumentSample } from './sample';

const BAD_META_TITLE_RE =
  /^(?:<[0-9A-Fa-f\s]+>|(?:Microsoft Word|PowerPoint)\b.*|.*\.(?:docx?|pptx?|rtf|pdf|txt|pub)|.*\s*-\s*Google\s*(?:文件|簡報|試算表|Docs|Slides|Sheets))$/i;

/**
 * 中間層 PageLine 摘要（pdf.ts 解構階段 0 T3 黃金快照專用）：
 * assembleBlocks 之前、除噪與子頁重排之後的最終行序列之唯讀複本欄位。
 */
export interface PdfPageLineSnapshot {
  text: string;
  pageNumber: number;
  virtualPage?: number;
  subPage?: number;
  band: 'top' | 'bottom' | 'middle';
  colId: number;
  layout: 'horizontal' | 'vertical';
  category: DocCategory;
  isNoise: boolean;
  isParagraphBreak: boolean;
  fontSize: number;
  isBold: boolean;
  x: number;
  y: number;
  width: number;
  gapBeforeRatio?: number;
}

export interface PdfParseOptions {
  /** 直接指定互斥類別（跳過 AI 分類） */
  category?: DocCategory;
  /** 直接指定各頁互斥類別（跳過 AI 分類） */
  pageCategories?: Record<number, DocCategory>;
  /** 強制每一頁獨立判定類別（true 時直接呼叫 classifyPages；false 時僅於低信心自動升級） */
  perPageClassify?: boolean;
  /** 比對已確認之本機範本指紋，命中時跳過 AI 分類呼叫 */
  matchTemplate?: (candidate: FingerprintSignature) => TemplateFingerprintRecord | null;
  /** 單次解碼後以全書前 2 頁摘要（及選用首頁縮圖）判定類別 */
  classify?: (
    sample: PdfDocumentSample,
  ) => Promise<{ category: DocCategory; confidence: number; source?: CategorySource }>;
  /** 單次解碼後以每頁文字摘要批次判定各頁類別 */
  classifyPages?: (
    pages: { pageNumber: number; sampleText: string }[]
  ) => Promise<{ categories: Record<number, DocCategory>; confidences: Record<number, number> }>;
  /** 僅解析指定頁碼範圍（1-based 含端點，供長 PDF 分段解析使用） */
  pageRange?: { start: number; end: number };
  /** 強制指定整份文件的直／橫排方向（供長 PDF 分段續載沿用首段判定） */
  layoutDirection?: 'horizontal' | 'vertical';
  /** 前段已確立的文件級樣式接續狀態（供分段續載固定既有層級） */
  priorStyleState?: DocStyleState;
  /** F2 簡轉繁強制轉換（分段續載沿用首段簡體判定，不逐段重判） */
  forceSimplifiedConversion?: boolean;
  /**
   * 測試專用中間層 observer（階段 0 T3）：於 assembleBlocks 前以 PageLine
   * 摘要複本呼叫一次。生產路徑不得傳入；未傳入時行為與既往完全相同。
   */
  onPageLinesForTest?: (lines: readonly PdfPageLineSnapshot[]) => void;
}

/** 快速讀取 PDF 總頁數（不提取文字層，供決定是否啟用分段解析） */
export async function getPdfPageCount(buffer: ArrayBuffer): Promise<number> {
  const pdfjs = await loadPdfjs();
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(buffer.slice(0)),
    disableFontFace: true,
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: 0,
  });
  const pdfDoc = await loadingTask.promise;
  try {
    return pdfDoc.numPages;
  } finally {
    await pdfDoc.destroy();
  }
}

/**
 * 解析本機 PDF 檔案（單次解碼提取文字層，並按需執行單類別或逐頁 AI 分類與對應專屬規則）。
 */
export async function parsePdfFile(
  buffer: ArrayBuffer,
  fileName: string,
  onProgress?: (p: ImportProgress) => void,
  options?: PdfParseOptions
): Promise<WebParseResult> {
  const pdfjs = await loadPdfjs();
  const data = new Uint8Array(buffer.slice(0));

  const loadingTask = pdfjs.getDocument({
    data,
    disableFontFace: true,
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: 0,
  });

  const pdfDoc = await loadingTask.promise;

  try {
    const numPages = pdfDoc.numPages;
    const isRanged = Boolean(options?.pageRange);
    const rangeStart = isRanged ? Math.max(1, options!.pageRange!.start) : 1;
    const rangeEnd = isRanged ? Math.min(numPages, options!.pageRange!.end) : numPages;
    const { pages, structHints, largeImagePageSet, scannedPageCount, puaFonts } =
      await extractPages(
        pdfDoc,
        { start: rangeStart, end: rangeEnd },
        { ops: pdfjs.OPS, isRanged, onProgress }
      );

    const nonEmptyPages = pages.filter((p) => p.items.length > 0);
    const skippedImagePages = pages.filter((p) => p.items.length === 0).map((p) => p.pageNumber);
    const largeImagePages = nonEmptyPages
      .map((p) => p.pageNumber)
      .filter((n) => largeImagePageSet.has(n));

    // 預先讀取 PDF 元資料（兼供範本指紋 Producer 與最終文件標題使用）
    let metaTitle = '';
    let metaProducer: string | undefined;
    try {
      const meta = await pdfDoc.getMetadata();
      const info = meta?.info as { Title?: unknown; Producer?: unknown; Creator?: unknown } | undefined;
      if (typeof info?.Title === 'string') {
        const candidate = info.Title.trim();
        if (candidate && !BAD_META_TITLE_RE.test(candidate)) {
          metaTitle = candidate;
        }
      }
      const rawProducer =
        typeof info?.Producer === 'string' && info.Producer.trim()
          ? info.Producer.trim()
          : typeof info?.Creator === 'string' && info.Creator.trim()
            ? info.Creator.trim()
            : undefined;
      metaProducer = rawProducer;
    } catch {
      // 忽略缺少 metadata 的 PDF
    }

    const fingerprintSignature = extractPdfFingerprintSignature(
      nonEmptyPages,
      metaProducer,
      fileName
    );

    // 單次解碼後直接自已提取的 PageData[] 產出摘要，先比對已確認範本，再按需呼叫 AI 分類
    let category: DocCategory = options?.category ?? 'prose';
    // D-P4：categorySource 型別補 specified，指定類別於 PDF 路徑直接標記一致
    // （不再靠封裝層事後補正）；降級事實隨結果回傳供編排層發 notice（Q-04）。
    let categorySource: CategorySource = options?.category ? 'specified' : 'default';
    const degradations: Degradation[] = [];
    let categoryConfidence: number | undefined;
    let templateId: string | undefined;
    let pageCategories: Record<number, DocCategory> | undefined = options?.pageCategories;
    let pageCategoryConfidences: Record<number, number> | undefined;

    const runPerPageClassify = async () => {
      if (!options?.classifyPages) return;
      onProgress?.({ stage: 'analyzing', message: '正在逐頁辨識文件類別…' });
      const samples = nonEmptyPages
        .map((p) => ({ pageNumber: p.pageNumber, sampleText: sampleTextFromPage(p, 350) }))
        .filter((s) => s.sampleText.length > 0);
      if (samples.length === 0) return;
      try {
        const res = await options.classifyPages(samples);
        pageCategories = res.categories;
        pageCategoryConfidences = res.confidences;
        categorySource = 'ai';
      } catch (err) {
        // D-P4：分類失敗不再靜默 warn——降級事實隨結果回傳，編排層發 notice
        console.warn('PDF 逐頁分類失敗，降級為一般文章規則：', err);
        degradations.push({
          stage: 'classify',
          code: 'CLASSIFY_PAGES_FAILED',
          message: '逐頁分類失敗，已改用整份文件分類規則',
        });
        pageCategories = undefined;
        pageCategoryConfidences = undefined;
      }
    };

    // Q-03（S7 唯一觸碰行）：長 PDF 首段（rangeStart===1）亦可比對範本；續載段不比對
    // D-P4：範本比對拋錯不 fatal——跳過範本走 AI 分類，降級事實發非阻斷 notice
    let matchedTemplate: TemplateFingerprintRecord | null = null;
    if (
      (!isRanged || rangeStart === 1) &&
      !options?.category &&
      !pageCategories &&
      options?.matchTemplate
    ) {
      try {
        matchedTemplate = options.matchTemplate(fingerprintSignature);
      } catch (err) {
        console.warn('PDF 範本比對失敗，跳過範本改走 AI 分類：', err);
        degradations.push({
          stage: 'classify',
          code: 'TEMPLATE_MATCH_FAILED',
          message: '範本比對失敗，已跳過範本比對',
        });
      }
    }

    if (isRanged && options?.category) {
      // 後續分段沿用骨架階段判定之分類，不重複消耗 AI 額度；
      // categorySource 維持 specified（呼叫端直接指定，D-P4 標記一致）
      category = options.category;
    } else if (matchedTemplate) {
      category = matchedTemplate.category;
      categorySource = 'fingerprint';
      templateId = matchedTemplate.id;
    } else if (
      !options?.category &&
      !pageCategories &&
      options?.classifyPages &&
      (!options?.classify || options?.perPageClassify)
    ) {
      await runPerPageClassify();
    } else if (!options?.category && !pageCategories && options?.classify) {
      onProgress?.({ stage: 'analyzing', message: '正在辨識文件類別…' });
      const sampleText = buildDocumentClassifySample(nonEmptyPages, 1500);
      if (sampleText) {
        try {
          const thumb = await renderFirstPageThumbnail(pdfDoc);
          const res = await options.classify({
            sampleText,
            ...(thumb ?? {}),
          });
          category = res.category;
          categoryConfidence = res.confidence;
          categorySource = res.source ?? 'ai';
          // 自適應逐頁升級：低信心且多頁時自動呼叫 classifyPages，高信心維持單次呼叫
          if (
            categorySource === 'ai' &&
            res.confidence < LOW_CONFIDENCE_THRESHOLD &&
            nonEmptyPages.length >= 2 &&
            options?.classifyPages
          ) {
            await runPerPageClassify();
          }
        } catch (err) {
          // D-P4：分類失敗不再靜默 warn——降級事實隨結果回傳，編排層發 notice
          console.warn('PDF 文件分類失敗，降級為一般文章規則：', err);
          degradations.push({
            stage: 'classify',
            code: 'CLASSIFY_FAILED',
            message: 'AI 分類失敗，已降級為一般文章規則',
          });
          category = 'prose';
          categoryConfidence = undefined;
          categorySource = 'default';
        }
      }
    }

    // §4.3.2 ~ §4.3.4 整份文件統一判定方向（依非空頁字數加權多數決），避免短欄頁單頁誤判
    let docLayout: 'horizontal' | 'vertical';
    if (options?.layoutDirection) {
      docLayout = options.layoutDirection;
    } else {
      let verticalWeight = 0;
      let horizontalWeight = 0;
      for (const page of nonEmptyPages) {
        const weight = page.items.reduce(
          (sum, it) => sum + Math.max(0, it.str.replace(/\s+/g, '').length),
          0
        );
        if (detectPageLayout(page) === 'vertical') verticalWeight += weight;
        else horizontalWeight += weight;
      }
      docLayout = verticalWeight > horizontalWeight ? 'vertical' : 'horizontal';
    }

    const allLines: PageLine[] = [];
    let nextVirtualPage = 0;
    for (const page of nonEmptyPages) {
      const pageCat = pageCategories?.[page.pageNumber] ?? category;
      const pagePolicy = getPdfLayoutPolicy(pageCat);
      // 歌譜誤判防線：AI 低信心判 sheet_music 時不以類別一票否決
      // 雙欄切分（量測 Google 文件經文／註解版面誤判歌譜後逐列
      // 交錯）；指定類別或高信心維持排除，記譜啟發式與四護欄把關。
      const enableTwoColumnSplit =
        pagePolicy.enableTwoColumnSplit ||
        (pageCat === 'sheet_music' &&
          categoryConfidence !== undefined &&
          categoryConfidence < LOW_CONFIDENCE_THRESHOLD);
      const split = splitPageIntoRegions(page, docLayout, { enableTwoColumnSplit });
      const medianFs = median(page.items.map((i) => i.fontSize)) || 12;

      if (split.topMarginItems.length > 0) {
        const topLines = buildHorizontalLines(
          split.topMarginItems,
          page.pageNumber,
          page.width,
          page.height,
          98,
          medianFs,
          pageCat
        );
        for (const l of topLines) {
          l.band = 'top';
          l.virtualPage = nextVirtualPage;
        }
        allLines.push(...topLines);
      }

      const isMultiRegion = split.regions.length > 1;
      let pageSubSeq = 0;
      for (const region of split.regions) {
        const restored =
          region.layout === 'vertical'
            ? restoreVerticalPage(region.page, pageCat, isMultiRegion)
            : restoreHorizontalPage(region.page, enableTwoColumnSplit, pageCat);
        const internalSubVp = new Map<number, { vp: number; subPage: number }>();
        const hasInternalSubPages = restored.some((l) => l.subPage !== undefined);
        const baseVp = hasInternalSubPages ? -1 : nextVirtualPage++;
        const baseSubPage = pageSubSeq;
        if (!hasInternalSubPages && isMultiRegion) pageSubSeq++;

        for (const l of restored) {
          if (hasInternalSubPages) {
            if (l.subPage !== undefined) {
              let mapped = internalSubVp.get(l.subPage);
              if (!mapped) {
                mapped = { vp: nextVirtualPage++, subPage: pageSubSeq++ };
                internalSubVp.set(l.subPage, mapped);
              }
              l.virtualPage = mapped.vp;
              l.subPage = mapped.subPage;
            } else {
              // 旋轉邊緣浮水印等未歸屬子頁之行，掛回同頁最新虛擬頁
              l.virtualPage = Math.max(0, nextVirtualPage - 1);
            }
          } else {
            if (isMultiRegion) {
              l.band = 'middle';
              l.subPage = baseSubPage;
            }
            l.virtualPage = baseVp;
          }
        }
        allLines.push(...restored);
      }

      if (split.bottomMarginItems.length > 0) {
        const bottomLines = buildHorizontalLines(
          split.bottomMarginItems,
          page.pageNumber,
          page.width,
          page.height,
          99,
          medianFs,
          pageCat
        );
        for (const l of bottomLines) {
          l.band = 'bottom';
          l.virtualPage = nextVirtualPage - 1;
        }
        allLines.push(...bottomLines);
      }
    }

    const dominantCategory = computeDominantCategory(nonEmptyPages, category, pageCategories);
    const detectedLayout: LayoutDirection = docLayout;

    // §4.3.5 跨頁重複頁首／頁尾與獨立頁碼除噪（分段解析以實際解析頁數計算比例，避免 200 頁分母失真）
    markHeaderFooterAndPageNumbers(allLines, scannedPageCount);

    // 依跨頁延續性調整同實體頁內多子頁順序（將延續前頁未完句且樣式相容之區塊提前相接，不相關區塊延後）
    const continuityLines = reorderSubPagesByContinuity(allLines);

    const normalizedLines = normalizeCenteredTableRows(continuityLines);

    // 階段 0 T3 測試專用 observer：傳摘要複本，observer 無法回寫影響解析
    options?.onPageLinesForTest?.(
      normalizedLines.map((l) => ({
        text: l.text,
        pageNumber: l.pageNumber,
        ...(l.virtualPage !== undefined ? { virtualPage: l.virtualPage } : {}),
        ...(l.subPage !== undefined ? { subPage: l.subPage } : {}),
        band: l.band,
        colId: l.colId,
        layout: l.layout,
        category: l.category,
        isNoise: l.isNoise,
        isParagraphBreak: l.isParagraphBreak,
        fontSize: l.fontSize,
        isBold: l.isBold,
        x: l.x,
        y: l.y,
        width: l.width,
        ...(l.gapBeforeRatio !== undefined ? { gapBeforeRatio: l.gapBeforeRatio } : {}),
      }))
    );

    // §4.3.6 ~ §4.3.7 字級眾數、斷行合併、連字號修復與標題偵測 + 區塊專屬規則 + 跨格式結構分析
    const bodySize = computeBodyFontSize(normalizedLines);
    const { blocks: assembledBlocks, hintsById } = assembleBlocks(
      normalizedLines,
      bodySize,
      dominantCategory,
      pageCategories
    );
    const outlineHints = await extractPdfOutlineHints(pdfDoc);
    const hintedBlocks = applyPdfStructureHints(
      assembledBlocks,
      hintsById,
      outlineHints,
      structHints,
      dominantCategory,
      pageCategories
    );
    // F2 書名候選：首頁最大字體行（封面／目錄頁書名）。量測 155 頁簡體書：
    // metadata 無書名、首頁書名行 20pt（正文 14pt）被目錄區段標 toc 跳過，
    // 舊邏輯退而取第一章名當書名。候選僅於 metadata 缺書名時優先於
    // 第一標題；字級須明顯大於正文且非目錄標題／頁碼／導覽行。
    const firstPageTitleCandidate = (() => {
      let best: { text: string; fontSize: number } | undefined;
      for (const line of normalizedLines) {
        if (line.pageNumber !== rangeStart || line.isNoise) continue;
        const text = line.text.trim();
        if (text.length < 2 || text.length > 60) continue;
        if (line.fontSize < bodySize * 1.25) continue;
        if (/^(?:目\s*[錄录]|table\s+of\s+contents|contents)$/i.test(text)) continue;
        if (!/[\u3400-\u9FFF\uF900-\uFAFFA-Za-z]/.test(text)) continue;
        if (!best || line.fontSize > best.fontSize) {
          best = { text, fontSize: line.fontSize };
        }
      }
      return best?.text;
    })();
    // F2 簡轉繁：區塊組裝＋結構提示套用後、Clean／Structure 角色判定前
    // 轉換（提示以簡體原文比對先行套用；角色規則見繁體關鍵詞）。
    // 原文保留於區塊 sourceText；字典懶載入、失敗降級保留簡體。
    const conversion = await convertBlocksIfSimplified(hintedBlocks, {
      force: options?.forceSimplifiedConversion,
    });
    degradations.push(...conversion.degradations);
    const { blocks, alignedHints } = structureBlocks(
      conversion.blocks,
      hintedBlocks.map((b) => hintsById.get(b.id)),
      dominantCategory,
      pageCategories,
      options?.priorStyleState,
      { onDegradation: (d) => degradations.push(d) }
    );

    const firstH1 = blocks.find(
      (b) => !b.skipped && (b.role === 'heading' || b.role === 'numbered') && b.level === 1
    );
    const firstHeading =
      firstH1 ??
      blocks.find((b) => !b.skipped && (b.role === 'heading' || b.role === 'numbered'));
    const rawTitle =
      dominantCategory === 'slides'
        ? firstHeading?.text.slice(0, 60) || metaTitle || stripFileExtension(fileName)
        : dominantCategory === 'bible_outline' && firstHeading && !CJK_CHAR_RE.test(metaTitle)
          ? firstHeading?.text.slice(0, 60)
          : metaTitle ||
            firstPageTitleCandidate?.slice(0, 60) ||
            firstHeading?.text.slice(0, 60) ||
            stripFileExtension(fileName);
    // F2：簡體文件書名同批轉繁體（metadata／首頁書名行／檔名皆然；
    // 第一標題已為繁體，s2tw 對繁體近冪等，重轉無害）
    const title =
      conversion.converted && conversion.convertText
        ? conversion.convertText(rawTitle)
        : rawTitle;

    return {
      title,
      sourceFormat: 'pdf',
      sourceRef: fileName,
      detectedLayout,
      category: dominantCategory,
      categorySource,
      ...(categoryConfidence !== undefined ? { categoryConfidence } : {}),
      ...(pageCategories ? { pageCategories } : {}),
      ...(pageCategoryConfidences ? { pageCategoryConfidences } : {}),
      ...(skippedImagePages.length > 0 ? { skippedImagePages } : {}),
      ...(largeImagePages.length > 0 ? { largeImagePages } : {}),
      fingerprintSignature,
      ...(templateId ? { templateId } : {}),
      ...(degradations.length > 0 ? { degradations } : {}),
      ...(conversion.converted ? { convertedFromSimplified: true } : {}),
      ...(Object.keys(puaFonts).length > 0 ? { puaFonts } : {}),
      blocks,
      layoutHints: alignedHints,
    };
  } finally {
    await pdfDoc.destroy();
  }
}
