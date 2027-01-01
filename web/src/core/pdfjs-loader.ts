import type * as PdfjsType from 'pdfjs-dist';

export type PdfjsModule = typeof PdfjsType;

/**
 * 建立具快取的非同步載入器：成功結果快取共用；失敗時清除快取，
 * 讓下一次呼叫可重新嘗試（避免一次網路／chunk 載入失敗後永久卡死）。
 * 抽成 factory 以便單元測試注入假載入函式。
 */
export function createCachedLoader<T>(load: () => Promise<T>): () => Promise<T> {
  let cached: Promise<T> | null = null;
  return () => {
    if (!cached) {
      cached = load().catch((err: unknown) => {
        cached = null;
        throw err;
      });
    }
    return cached;
  };
}

async function importPdfjs(): Promise<PdfjsModule> {
  const pdfjs = await import('pdfjs-dist');
  if (!pdfjs.GlobalWorkerOptions.workerSrc) {
    const workerMod = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
    pdfjs.GlobalWorkerOptions.workerSrc = workerMod.default;
  }
  return pdfjs;
}

/**
 * 共用 pdf.js 載入入口（PUA 字形渲染等使用）。
 * 注意：parsers/pdf.ts 目前仍有自己的載入邏輯，未在此次範圍內合併。
 */
export const loadPdfjs: () => Promise<PdfjsModule> = createCachedLoader(importPdfjs);
