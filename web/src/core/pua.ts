import type { TextBlock } from '@reader/shared';

/** Unicode 私用區（BMP Private Use Area） */
export const PUA_CHAR_RE = /[\uE000-\uF8FF]/;
export const PUA_GLOBAL_RE = /[\uE000-\uF8FF]/g;

export interface PuaGlyphInfo {
  /** 單一 PUA 字元（如 "\uE5E3"） */
  char: string;
  /** 顯示用碼位（如 "U+E5E3"） */
  codePoint: string;
  /** 全文件出現總次數（以原始文字計算，避免套用對映後計數消失） */
  count: number;
  /** 首次出現的 PDF 頁碼（供字形縮圖渲染定位） */
  firstPage?: number;
  /** 最多 2 筆不重複前後文範例，字元位置以 [□] 標示 */
  samples: string[];
}

export function formatCodePoint(ch: string): string {
  const cp = ch.codePointAt(0) ?? 0;
  return `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
}

/** 移除尚未對映的 PUA 字元，避免雲端 TTS 唸出怪聲或異常 */
export function stripPuaChars(text: string): string {
  if (!PUA_CHAR_RE.test(text)) return text;
  return text.replace(PUA_GLOBAL_RE, '');
}

/**
 * 掃描區塊清單（優先取 rawText）統計去重後的 PUA 造字資訊與前後文範例。
 */
export function collectPuaGlyphs(blocks: readonly TextBlock[]): PuaGlyphInfo[] {
  const map = new Map<string, PuaGlyphInfo>();

  for (const block of blocks) {
    const src = block.rawText ?? block.text;
    if (!PUA_CHAR_RE.test(src)) continue;

    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      const cp = ch.codePointAt(0) ?? 0;
      if (cp < 0xe000 || cp > 0xf8ff) continue;

      let info = map.get(ch);
      if (!info) {
        info = {
          char: ch,
          codePoint: formatCodePoint(ch),
          count: 0,
          ...(block.pageNumber !== undefined ? { firstPage: block.pageNumber } : {}),
          samples: [],
        };
        map.set(ch, info);
      }
      info.count++;
      if (info.firstPage === undefined && block.pageNumber !== undefined) {
        info.firstPage = block.pageNumber;
      }
      if (info.samples.length < 2) {
        const before = src.slice(Math.max(0, i - 6), i).replace(/\s+/g, '');
        const after = src.slice(i + 1, Math.min(src.length, i + 7)).replace(/\s+/g, '');
        const snippet = `${before}【${ch}】${after}`;
        if (!info.samples.includes(snippet)) {
          info.samples.push(snippet);
        }
      }
    }
  }

  return Array.from(map.values()).sort((a, b) => b.count - a.count);
}

/**
 * 以 per-document glyphMap 可逆地替換區塊文字：
 * - 永遠從 `block.rawText ?? block.text` 重新計算，確保修改對映或還原原文皆無損冪等。
 * - 若替換後與原始文字相同，自動清除 `rawText` 避免額外記憶體負擔。
 */
export function applyGlyphMapToBlocks(
  blocks: readonly TextBlock[],
  glyphMap: Record<string, string>
): TextBlock[] {
  const entries = Object.entries(glyphMap).filter(([k, v]) => k.length > 0 && v.length > 0);
  return blocks.map((block) => {
    const src = block.rawText ?? block.text;
    if (entries.length === 0) {
      if (block.rawText === undefined) return block;
      const next: TextBlock = { ...block, text: src };
      delete next.rawText;
      return next;
    }
    if (!PUA_CHAR_RE.test(src)) {
      if (block.rawText === undefined) return block;
      const next: TextBlock = { ...block, text: src };
      delete next.rawText;
      return next;
    }

    let replaced = '';
    let changed = false;
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      const target = glyphMap[ch];
      if (target !== undefined && target.length > 0) {
        replaced += target;
        changed = true;
      } else {
        replaced += ch;
      }
    }

    if (!changed) {
      if (block.rawText === undefined) return block;
      const next: TextBlock = { ...block, text: src };
      delete next.rawText;
      return next;
    }

    if (block.text === replaced && block.rawText === src) return block;
    return { ...block, text: replaced, rawText: src };
  });
}

/**
 * 在瀏覽器端使用 pdf.js 將每個唯一 PUA 字元於首次出現頁面裁切為清晰 PNG 縮圖（data URL）。
 * 依頁碼分批渲染，每個出現頁面僅繪製一次，並在 finally 釋放 pdfDoc。
 */
export async function renderPuaGlyphThumbnails(
  buffer: ArrayBuffer,
  glyphs: readonly PuaGlyphInfo[],
  options?: { thumbSize?: number; renderScale?: number }
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (typeof document === 'undefined' || glyphs.length === 0) return result;

  const byPage = new Map<number, PuaGlyphInfo[]>();
  for (const g of glyphs) {
    if (!g.firstPage || g.firstPage < 1) continue;
    const list = byPage.get(g.firstPage);
    if (list) list.push(g);
    else byPage.set(g.firstPage, [g]);
  }
  if (byPage.size === 0) return result;

  const thumbSize = options?.thumbSize ?? 48;
  const renderScale = options?.renderScale ?? 3;

  const pdfjs = await import('pdfjs-dist');
  const workerMod = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
  if (!pdfjs.GlobalWorkerOptions.workerSrc) {
    pdfjs.GlobalWorkerOptions.workerSrc = workerMod.default;
  }

  const pdfDoc = await pdfjs.getDocument({
    data: new Uint8Array(buffer.slice(0)),
    disableFontFace: false,
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: 0,
  }).promise;

  try {
    for (const [pageNum, targets] of byPage) {
      if (pageNum > pdfDoc.numPages) continue;
      const page = await pdfDoc.getPage(pageNum);
      const textContent = await page.getTextContent();

      const coords = new Map<string, { x: number; y: number; size: number }>();
      for (const raw of textContent.items) {
        if (!('str' in raw) || !raw.str) continue;
        for (const g of targets) {
          if (coords.has(g.char)) continue;
          const idx = raw.str.indexOf(g.char);
          if (idx === -1) continue;
          const [a, b, c, d, tx, ty] = raw.transform;
          const fontSize = Math.hypot(a, b) || Math.hypot(c, d) || Math.abs(raw.height) || 12;
          const charRatio = raw.str.length > 1 ? idx / raw.str.length : 0;
          const charWidth =
            raw.width > 0 ? raw.width / Math.max(1, raw.str.length) : fontSize;
          coords.set(g.char, {
            x: tx + charRatio * (raw.width || 0),
            y: ty,
            size: Math.max(fontSize, charWidth),
          });
        }
        if (coords.size === targets.length) break;
      }

      if (coords.size === 0) continue;

      const viewport = page.getViewport({ scale: renderScale });
      const pageCanvas = document.createElement('canvas');
      pageCanvas.width = Math.ceil(viewport.width);
      pageCanvas.height = Math.ceil(viewport.height);
      const pageCtx = pageCanvas.getContext('2d');
      if (!pageCtx) continue;
      pageCtx.fillStyle = '#FFFFFF';
      pageCtx.fillRect(0, 0, pageCanvas.width, pageCanvas.height);
      await page.render({ canvasContext: pageCtx, viewport }).promise;

      const cropCanvas = document.createElement('canvas');
      cropCanvas.width = thumbSize;
      cropCanvas.height = thumbSize;
      const cropCtx = cropCanvas.getContext('2d');
      if (!cropCtx) continue;

      for (const g of targets) {
        const pt = coords.get(g.char);
        if (!pt) continue;
        // PDF 原點在左下角，轉至 viewport 座標（左上角）；裁切框維持 ~1em 以避免直排緊密排版帶入鄰字筆劃
        const [vx, vy] = viewport.convertToViewportPoint(pt.x, pt.y);
        const emPx = pt.size * renderScale;
        const box = emPx * 0.98;
        const cx = vx + emPx / 2;
        const cy = vy - emPx * 0.27;
        const sx = Math.max(0, cx - box / 2);
        const sy = Math.max(0, cy - box / 2);
        const sw = Math.min(pageCanvas.width - sx, box);
        const sh = Math.min(pageCanvas.height - sy, box);
        if (sw <= 1 || sh <= 1) continue;

        cropCtx.fillStyle = '#FFFFFF';
        cropCtx.fillRect(0, 0, thumbSize, thumbSize);
        const pad = 4;
        cropCtx.drawImage(
          pageCanvas,
          sx,
          sy,
          sw,
          sh,
          pad,
          pad,
          thumbSize - pad * 2,
          thumbSize - pad * 2
        );
        result.set(g.char, cropCanvas.toDataURL('image/png'));
      }
    }
  } finally {
    await pdfDoc.destroy();
  }

  return result;
}
