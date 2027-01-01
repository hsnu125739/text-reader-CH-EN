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
  // test 環境（jsdom/Node）需 legacy build；此分支原在 parsers/pdf.ts
  // 自有 getPdfjs，階段 2 E 合併時移入，行為保留（不設 workerSrc）。
  if (import.meta.env.MODE === 'test') {
    const legacy = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as PdfjsModule;
    return legacy;
  }
  const pdfjs = await import('pdfjs-dist');
  if (!pdfjs.GlobalWorkerOptions.workerSrc) {
    const workerMod = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
    pdfjs.GlobalWorkerOptions.workerSrc = workerMod.default;
  }
  return pdfjs;
}

/**
 * 共用 pdf.js 載入入口（parsers/pdf/ 解析、core/pua 字形渲染共用）。
 * 階段 2 E 行為對齊（原 pdf.ts getPdfjs vs 本檔，逐項核對）：
 * - test legacy 分支：保留，移入 importPdfjs（PUA 於 test 環境
 *   改走 legacy，production 不受影響）。
 * - workerSrc：兩版皆「未設定才設定」，邏輯不變。
 * - promise 快取：原 pdf.ts 失敗後 rejected promise 永久快取；
 *   合併後採 createCachedLoader「失敗清快取可重試」——唯一刻意
 *   行為改變，僅影響載入失敗路徑（由永久失敗改為下次可重試）。
 * - 快取共用：原兩處各自快取，合併後單一共用 promise／模組實例。
 */
export const loadPdfjs: () => Promise<PdfjsModule> = createCachedLoader(importPdfjs);
