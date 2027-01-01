// pdf.ts 解構階段 2（M）：分類樣本、範本指紋、首頁縮圖。
// 自 parsers/pdf.ts M 區逐字搬移（僅加上 export，註解隨程式搬），
// 分類樣本與指紋演算法零改變（範本比對穩定性契約面，階段 0 T4
// 指紋快照護航）。PdfDocumentSample 隨樣本職責搬入本檔，
// pdf/index.ts 以 re-export 維持對外契約不變；PdfParseOptions
// 為編排契約，住在 pdf/index.ts（階段 6 隨編排搬入）。
// OUTLINE_MAJOR/MID/SMALL_RE 為跨模組共用（assemble 與本檔指紋
// marker 判定），置於 ./constants。
import type { FingerprintSignature } from '@reader/shared';
import type * as PdfjsType from 'pdfjs-dist';
import { collapseCjkSpaces } from '../../core/clean/predicates';
import { BIBLE_VERSE_LINE_RE } from '../../domain/bible';
import type { PdfTemplateSignature } from '../../core/templates';
import { stripFileExtension } from '../txt';
import { normalizeBandText } from './band';
import { OUTLINE_MAJOR_RE, OUTLINE_MID_RE, OUTLINE_SMALL_RE } from './constants';
import { detectPageLayout } from './layout';
import { median } from './text-join';
import type { PageData } from './types';

export interface PdfDocumentSample {
  sampleText: string;
  imageBase64?: string;
  imageMimeType?: 'image/jpeg';
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export function extractPdfFingerprintSignature(
  nonEmptyPages: readonly PageData[],
  producer: string | undefined,
  fileName: string
): FingerprintSignature {
  const pageWidth = round1(median(nonEmptyPages.map((p) => p.width)));
  const pageHeight = round1(median(nonEmptyPages.map((p) => p.height)));

  const fontBuckets = new Map<number, number>();
  const leftMargins: number[] = [];
  const headerFooterSet = new Set<string>();
  const markerSet = new Set<string>();

  for (const page of nonEmptyPages) {
    const isVertical = detectPageLayout(page) === 'vertical';
    const pageBodySize = median(page.items.map((it) => it.fontSize)) || 12;
    const midXs: number[] = [];
    const topParts: string[] = [];
    const bottomParts: string[] = [];
    const rowBuckets = new Map<number, string[]>();

    for (const it of page.items) {
      const weight = it.str.replace(/\s+/g, '').length || 1;
      const sz = Math.round(it.fontSize * 2) / 2;
      fontBuckets.set(sz, (fontBuckets.get(sz) ?? 0) + weight);

      if (isVertical) {
        const relX = page.width > 0 ? it.x / page.width : 0.5;
        const isSmallEdge = it.fontSize <= pageBodySize * 0.85;
        if (isSmallEdge && relX >= 0.82) {
          topParts.push(it.str);
        } else if (isSmallEdge && relX <= 0.18) {
          bottomParts.push(it.str);
        } else {
          midXs.push(it.x);
        }
      } else {
        const relY = page.height > 0 ? it.y / page.height : 0.5;
        if (relY >= 0.9) {
          topParts.push(it.str);
        } else if (relY <= 0.1) {
          bottomParts.push(it.str);
        } else {
          midXs.push(it.x);
        }
      }

      const rowKey = Math.round(it.y / Math.max(4, it.fontSize * 0.6));
      const row = rowBuckets.get(rowKey);
      if (row) row.push(it.str);
      else rowBuckets.set(rowKey, [it.str]);
    }

    if (midXs.length > 0) {
      midXs.sort((a, b) => a - b);
      leftMargins.push(midXs[Math.floor(midXs.length * 0.1)]);
    }

    const topNorm = normalizeBandText(collapseCjkSpaces(topParts.join(' ').trim()));
    if (topNorm && headerFooterSet.size < 12) headerFooterSet.add(`top:${topNorm}`);
    const bottomNorm = normalizeBandText(collapseCjkSpaces(bottomParts.join(' ').trim()));
    if (bottomNorm && headerFooterSet.size < 12) headerFooterSet.add(`bottom:${bottomNorm}`);

    for (const parts of rowBuckets.values()) {
      const line = collapseCjkSpaces(parts.join(' ').trim());
      if (!line) continue;
      if (OUTLINE_MAJOR_RE.test(line)) markerSet.add('major');
      if (OUTLINE_MID_RE.test(line)) markerSet.add('mid');
      if (OUTLINE_SMALL_RE.test(line)) markerSet.add('small');
      if (BIBLE_VERSE_LINE_RE.test(line)) markerSet.add('verse');
    }
  }

  let bodyFontSize = 12;
  let bestWeight = -1;
  for (const [sz, w] of fontBuckets) {
    if (w > bestWeight) {
      bestWeight = w;
      bodyFontSize = sz;
    }
  }

  const signature: PdfTemplateSignature = {
    pageWidth,
    pageHeight,
    bodyFontSize,
    leftMargin: round1(median(leftMargins)),
    headerFooterTokens: Array.from(headerFooterSet).sort(),
    ...(producer ? { producer } : {}),
    outlineMarkers: Array.from(markerSet).sort(),
  };

  return {
    sourceKind: 'pdf',
    name: stripFileExtension(fileName),
    signature,
  };
}

export function sampleTextFromPage(page: PageData, maxChars?: number): string {
  const joined = collapseCjkSpaces(
    page.items.map((it) => it.str).join(' ').replace(/\s{2,}/g, ' ').trim()
  );
  return maxChars !== undefined ? joined.slice(0, maxChars) : joined;
}

export function buildDocumentClassifySample(pages: PageData[], maxTotalChars = 1500): string {
  const picked = pages.slice(0, 3);
  if (picked.length === 0) return '';
  const parts: string[] = [];
  let remaining = maxTotalChars;
  for (let i = 0; i < picked.length && remaining > 0; i++) {
    const cap = i === 0 && picked.length >= 2 ? Math.min(750, remaining) : remaining;
    const text = sampleTextFromPage(picked[i], cap);
    if (!text) continue;
    parts.push(text);
    remaining -= text.length + 1;
  }
  return parts.join('\n').slice(0, maxTotalChars);
}

export async function renderFirstPageThumbnail(
  pdfDoc: PdfjsType.PDFDocumentProxy
): Promise<{ imageBase64: string; imageMimeType: 'image/jpeg' } | null> {
  if (
    pdfDoc.numPages < 1 ||
    typeof document === 'undefined' ||
    import.meta.env.MODE === 'test'
  ) {
    return null;
  }
  try {
    const page = await pdfDoc.getPage(1);
    const rawViewport = page.getViewport({ scale: 1 });
    const scale = Math.min(1, 480 / Math.max(1, rawViewport.width));
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    await page.render({ canvasContext: ctx, viewport }).promise;
    const dataUrl = canvas.toDataURL('image/jpeg', 0.65);
    const b64 = dataUrl.split(',')[1];
    if (b64 && b64.length <= 200_000) {
      return { imageBase64: b64, imageMimeType: 'image/jpeg' };
    }
  } catch {
    // 無 canvas 或渲染失敗時自動降級為純文字分類
  }
  return null;
}
