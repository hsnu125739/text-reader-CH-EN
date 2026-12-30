import type { TextBlock } from '@reader/shared';

/** Unicode 私用區（BMP Private Use Area） */
export const PUA_CHAR_RE = /[\uE000-\uF8FF]/;
export const PUA_GLOBAL_RE = /[\uE000-\uF8FF]/g;
export const PUA_RUN_RE = /[\uE000-\uF8FF]+/g;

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
 * 建立送給視覺 AI 的編號上下文範例：
 * - 目標造字清單中每個字元對應唯一 `【#N】`，同一句內若有多個造字亦會逐一標號。
 * - 若鄰近造字已在使用者 `glyphMap` 中對映，直接代入已確認字元以提供乾淨語境。
 */
export function buildNumberedPuaContexts(
  blocks: readonly TextBlock[],
  targetGlyphs: readonly PuaGlyphInfo[],
  glyphMap?: Record<string, string>,
  options?: { contextRadius?: number; maxSamples?: number }
): Array<{ num: number; samples: string[] }> {
  const charToNum = new Map<string, number>();
  targetGlyphs.forEach((g, idx) => charToNum.set(g.char, idx + 1));

  const radius = options?.contextRadius ?? 10;
  const maxSamples = options?.maxSamples ?? 2;
  const samplesByChar = new Map<string, string[]>();
  for (const g of targetGlyphs) samplesByChar.set(g.char, []);

  const annotate = (raw: string): string => {
    let out = '';
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      const cp = ch.codePointAt(0) ?? 0;
      if (cp >= 0xe000 && cp <= 0xf8ff) {
        const num = charToNum.get(ch);
        if (num !== undefined) {
          out += `【#${num}】`;
        } else {
          const mapped = glyphMap?.[ch]?.trim();
          out += mapped || '□';
        }
      } else if (!/\s/.test(ch)) {
        out += ch;
      }
    }
    return out;
  };

  for (const block of blocks) {
    const src = block.rawText ?? block.text;
    if (!PUA_CHAR_RE.test(src)) continue;
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      const num = charToNum.get(ch);
      if (num === undefined) continue;
      const list = samplesByChar.get(ch)!;
      if (list.length >= maxSamples) continue;

      const before = annotate(src.slice(Math.max(0, i - radius), i));
      const after = annotate(src.slice(i + 1, Math.min(src.length, i + radius + 1)));
      const snippet = `${before}【#${num}】${after}`.slice(0, 80);
      if (!list.includes(snippet)) {
        list.push(snippet);
      }
    }
  }

  return targetGlyphs.map((g, idx) => ({
    num: idx + 1,
    samples: samplesByChar.get(g.char) ?? [],
  }));
}

async function renderPageGlyphCanvases(
  buffer: ArrayBuffer,
  glyphs: readonly PuaGlyphInfo[],
  options: { thumbSize: number; renderScale: number; pad: number }
): Promise<Map<string, HTMLCanvasElement>> {
  const result = new Map<string, HTMLCanvasElement>();
  if (typeof document === 'undefined' || glyphs.length === 0) return result;

  const byPage = new Map<number, PuaGlyphInfo[]>();
  for (const g of glyphs) {
    if (!g.firstPage || g.firstPage < 1) continue;
    const list = byPage.get(g.firstPage);
    if (list) list.push(g);
    else byPage.set(g.firstPage, [g]);
  }
  if (byPage.size === 0) return result;

  const { thumbSize, renderScale, pad } = options;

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

        const cropCanvas = document.createElement('canvas');
        cropCanvas.width = thumbSize;
        cropCanvas.height = thumbSize;
        const cropCtx = cropCanvas.getContext('2d');
        if (!cropCtx) continue;
        cropCtx.fillStyle = '#FFFFFF';
        cropCtx.fillRect(0, 0, thumbSize, thumbSize);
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
        result.set(g.char, cropCanvas);
      }
    }
  } finally {
    await pdfDoc.destroy();
  }

  return result;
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
  const canvases = await renderPageGlyphCanvases(buffer, glyphs, {
    thumbSize: options?.thumbSize ?? 48,
    renderScale: options?.renderScale ?? 3,
    pad: 4,
  });
  const result = new Map<string, string>();
  for (const [ch, canvas] of canvases) {
    result.set(ch, canvas.toDataURL('image/png'));
  }
  return result;
}

/**
 * 將最多 20 個待辨識 PUA 造字繪製為帶編號（#1..#N）的 5 欄 PNG 拼圖（供視覺 AI 一次辨識）。
 */
export async function renderPuaContactSheet(
  buffer: ArrayBuffer,
  glyphs: readonly PuaGlyphInfo[]
): Promise<{ base64: string; mimeType: 'image/png' } | null> {
  if (typeof document === 'undefined' || glyphs.length === 0) return null;
  const thumbSize = 96;
  const canvases = await renderPageGlyphCanvases(buffer, glyphs, {
    thumbSize,
    renderScale: 4,
    pad: 6,
  });
  if (canvases.size === 0) return null;

  const cols = Math.min(5, glyphs.length);
  const rows = Math.ceil(glyphs.length / cols);
  const cellW = 116;
  const cellH = 134;
  const outer = 8;

  const sheet = document.createElement('canvas');
  sheet.width = cols * cellW + outer * 2;
  sheet.height = rows * cellH + outer * 2;
  const ctx = sheet.getContext('2d');
  if (!ctx) return null;

  ctx.fillStyle = '#F5F5F5';
  ctx.fillRect(0, 0, sheet.width, sheet.height);
  ctx.font = 'bold 18px ui-sans-serif, system-ui, sans-serif';
  ctx.textBaseline = 'top';

  glyphs.forEach((g, idx) => {
    const r = Math.floor(idx / cols);
    const c = idx % cols;
    const ox = outer + c * cellW;
    const oy = outer + r * cellH;

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(ox + 2, oy + 2, cellW - 4, cellH - 4);
    ctx.strokeStyle = '#B4B4B4';
    ctx.lineWidth = 2;
    ctx.strokeRect(ox + 2, oy + 2, cellW - 4, cellH - 4);

    ctx.fillStyle = '#1E3C78';
    ctx.fillText(`#${idx + 1}`, ox + 10, oy + 7);

    const crop = canvases.get(g.char);
    if (crop) {
      ctx.drawImage(crop, ox + (cellW - thumbSize) / 2, oy + 30);
    }
  });

  const dataUrl = sheet.toDataURL('image/png');
  const base64 = dataUrl.split(',', 2)[1] ?? '';
  if (!base64) return null;
  return { base64, mimeType: 'image/png' };
}
