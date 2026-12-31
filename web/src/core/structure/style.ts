import type { BlockAlignment, StyleFingerprint } from '@reader/shared';

export type { BlockAlignment, StyleFingerprint };

export function quantizeFontSize(v: number | undefined): number {
  return v === undefined ? 0 : Math.round(v * 2) / 2;
}

export function normalizeHexColor(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase();
  if (!s || s === 'auto') return undefined;
  return s;
}

function quantize02(v: number | undefined): number {
  return v === undefined ? 0 : Math.round(v / 0.2);
}

/** 置中優先（0）、左／齊行（1）、靠右（2） */
export function alignmentRank(a: BlockAlignment | undefined): number {
  return a === 'center' ? 0 : a === 'right' ? 2 : 1;
}

/** 置中行縮排不具層級語意；非置中行依來源步長（PDF 2pt、DOCX/預設 0.2pt）量化 */
export function effectiveIndent(fp: StyleFingerprint | undefined): number | undefined {
  if (!fp || fp.alignment === 'center' || fp.leftIndent === undefined) return undefined;
  const step = fp.indentStep && fp.indentStep > 0 ? fp.indentStep : 0.2;
  return Math.round(fp.leftIndent / step);
}

/** 從權重表選出權重最高之眾數鍵 */
export function pickModeKey<K>(weights: ReadonlyMap<K, number>): K | undefined {
  let best: K | undefined;
  let bestW = -1;
  for (const [k, w] of weights) {
    if (w > bestW) {
      bestW = w;
      best = k;
    }
  }
  return best;
}

function pickWeightedModeNumber(
  entries: readonly { val?: number; weight: number }[],
  step: number
): number | undefined {
  const buckets = new Map<number, number>();
  for (const e of entries) {
    if (e.val === undefined || !Number.isFinite(e.val)) continue;
    const key = Math.round(e.val / step) * step;
    buckets.set(key, (buckets.get(key) ?? 0) + e.weight);
  }
  return pickModeKey(buckets);
}

function pickWeightedModeString(
  entries: readonly { val?: string; weight: number }[]
): string | undefined {
  const buckets = new Map<string, number>();
  for (const e of entries) {
    if (!e.val) continue;
    buckets.set(e.val, (buckets.get(e.val) ?? 0) + e.weight);
  }
  return pickModeKey(buckets);
}

/**
 * 將一組句／行指紋（或兩段待合併的段落指紋）依有效字元權重整併為單一段落指紋。
 * - 字級／粗細／斜體／底線／顏色／字體：加權眾數／多數決
 * - 對齊／縮排／序號／原生屬性：取首個有效成員
 * - 前距取首成員、後距取末成員
 */
export function mergeStyleFingerprints(
  items: readonly (StyleFingerprint | undefined)[]
): StyleFingerprint | undefined {
  const valid = items.filter((x): x is StyleFingerprint => Boolean(x));
  if (valid.length === 0) return undefined;

  const first = valid[0];
  const last = valid[valid.length - 1];
  const weights = valid.map((it) => (it.weight && it.weight > 0 ? it.weight : 1));
  const totalWeight = weights.reduce((s, w) => s + w, 0);

  const fontSize = pickWeightedModeNumber(
    valid.map((it, i) => ({ val: it.fontSize, weight: weights[i] })),
    0.5
  );
  const bodyFontSize =
    first.bodyFontSize ?? valid.find((it) => it.bodyFontSize !== undefined)?.bodyFontSize;

  let boldW = 0;
  let boldKnown = false;
  let italicW = 0;
  let italicKnown = false;
  let underlineW = 0;
  let underlineKnown = false;
  const knownBoolW = { bold: 0, italic: 0, underline: 0 };
  for (let i = 0; i < valid.length; i++) {
    const it = valid[i];
    const w = weights[i];
    if (it.isBold !== undefined) {
      boldKnown = true;
      knownBoolW.bold += w;
      if (it.isBold) boldW += w;
    }
    if (it.isItalic !== undefined) {
      italicKnown = true;
      knownBoolW.italic += w;
      if (it.isItalic) italicW += w;
    }
    if (it.underline !== undefined) {
      underlineKnown = true;
      knownBoolW.underline += w;
      if (it.underline) underlineW += w;
    }
  }

  const color = pickWeightedModeString(
    valid.map((it, i) => ({ val: normalizeHexColor(it.color), weight: weights[i] }))
  );
  const fontFamily = pickWeightedModeString(
    valid.map((it, i) => ({ val: it.fontFamily, weight: weights[i] }))
  );
  const fontEastAsia = pickWeightedModeString(
    valid.map((it, i) => ({ val: it.fontEastAsia, weight: weights[i] }))
  );
  const fontAscii = pickWeightedModeString(
    valid.map((it, i) => ({ val: it.fontAscii, weight: weights[i] }))
  );

  return {
    ...(fontSize !== undefined ? { fontSize } : {}),
    ...(bodyFontSize !== undefined ? { bodyFontSize: quantizeFontSize(bodyFontSize) } : {}),
    ...(boldKnown ? { isBold: boldW >= knownBoolW.bold * 0.5 } : {}),
    ...(italicKnown ? { isItalic: italicW >= knownBoolW.italic * 0.5 } : {}),
    ...(underlineKnown ? { underline: underlineW >= knownBoolW.underline * 0.5 } : {}),
    ...(color ? { color } : {}),
    ...(fontFamily ? { fontFamily } : {}),
    ...(fontEastAsia ? { fontEastAsia } : {}),
    ...(fontAscii ? { fontAscii } : {}),
    ...(first.styleId ? { styleId: first.styleId } : {}),
    ...(first.alignment ? { alignment: first.alignment } : {}),
    ...(first.leftIndent !== undefined ? { leftIndent: Math.round(first.leftIndent * 10) / 10 } : {}),
    ...(first.rightIndent !== undefined ? { rightIndent: Math.round(first.rightIndent * 10) / 10 } : {}),
    ...(first.firstLineOffset !== undefined
      ? { firstLineOffset: Math.round(first.firstLineOffset * 10) / 10 }
      : {}),
    ...(first.indentStep !== undefined ? { indentStep: first.indentStep } : {}),
    ...(first.gapBeforeRatio !== undefined
      ? { gapBeforeRatio: Math.round(first.gapBeforeRatio * 100) / 100 }
      : {}),
    ...(last.gapAfterRatio !== undefined
      ? { gapAfterRatio: Math.round(last.gapAfterRatio * 100) / 100 }
      : {}),
    ...(first.keepNext ? { keepNext: true } : {}),
    ...(first.outlineLvl !== undefined ? { outlineLvl: first.outlineLvl } : {}),
    ...(first.explicitHeadingLevel !== undefined
      ? { explicitHeadingLevel: first.explicitHeadingLevel }
      : {}),
    ...(first.leadingGapRatio !== undefined
      ? { leadingGapRatio: Math.round(first.leadingGapRatio * 100) / 100 }
      : {}),
    ...(first.numberingSig ? { numberingSig: first.numberingSig } : {}),
    weight: Math.round(totalWeight),
    ...(first.pageNumber !== undefined ? { pageNumber: first.pageNumber } : {}),
  };
}

/** 移除暫態欄位與 undefined，產生適合寫入 IndexedDB 的精簡段落指紋 */
export function toPersistedStyle(
  hint: StyleFingerprint | undefined
): StyleFingerprint | undefined {
  if (!hint) return undefined;
  return mergeStyleFingerprints([hint]);
}

/** 依用途產出一致的樣式鍵（heading／numbered／merge），置中時忽略縮排 */
export function computeStyleKey(
  fp: StyleFingerprint | undefined,
  purpose: 'heading' | 'numbered' | 'merge'
): string {
  const fs = quantizeFontSize(fp?.fontSize);
  const align = alignmentRank(fp?.alignment);
  const bold = fp?.isBold ? 0 : 1;
  const font = fp?.fontFamily ?? fp?.fontEastAsia ?? '';
  const color = normalizeHexColor(fp?.color) ?? '';
  if (purpose === 'merge') {
    return `${fs}|${bold}|${font}|${color}`;
  }
  const indent = effectiveIndent(fp) ?? 'c';
  if (purpose === 'heading') {
    return `${fs}|${align}|${bold}|${font}|${color}|${indent}`;
  }
  return `${fp?.numberingSig ?? ''}|${fs}|${bold}|${font}|${color}|${align}|${indent}|${fp?.styleId ?? ''}|${fp?.outlineLvl ?? -1}`;
}

export interface StyleCompatOptions {
  fontSizeTol?: number;
  checkAlignment?: boolean;
  checkIndent?: boolean;
  checkColor?: boolean;
  checkBold?: boolean;
  checkFont?: boolean;
  /** 編號分群嚴格比對模式（含 styleId、雙字系通配、斜體、底線、右縮排、首行偏移、keepNext、outlineLvl、序號簽章） */
  strictGrouping?: boolean;
}

/** 統一的樣式相容比對（預設為容差比對，strictGrouping=true 供編號群組精確分群） */
export function isStyleCompatible(
  a: StyleFingerprint | undefined,
  b: StyleFingerprint | undefined,
  opts: StyleCompatOptions = {}
): boolean {
  if (!a || !b) return false;
  if (opts.strictGrouping) {
    const eaA = a.fontEastAsia ?? (a.fontFamily || undefined);
    const eaB = b.fontEastAsia ?? (b.fontFamily || undefined);
    const asA = a.fontAscii ?? (a.fontFamily || undefined);
    const asB = b.fontAscii ?? (b.fontFamily || undefined);
    if (eaA !== undefined && eaB !== undefined && eaA !== eaB) return false;
    if (asA !== undefined && asB !== undefined && asA !== asB) return false;
    return (
      (a.styleId ?? '') === (b.styleId ?? '') &&
      quantizeFontSize(a.fontSize) === quantizeFontSize(b.fontSize) &&
      Boolean(a.isBold) === Boolean(b.isBold) &&
      Boolean(a.isItalic) === Boolean(b.isItalic) &&
      Boolean(a.underline) === Boolean(b.underline) &&
      normalizeHexColor(a.color) === normalizeHexColor(b.color) &&
      a.alignment === b.alignment &&
      effectiveIndent(a) === effectiveIndent(b) &&
      quantize02(a.rightIndent) === quantize02(b.rightIndent) &&
      quantize02(a.firstLineOffset) === quantize02(b.firstLineOffset) &&
      Boolean(a.keepNext) === Boolean(b.keepNext) &&
      (a.outlineLvl ?? -1) === (b.outlineLvl ?? -1) &&
      (a.numberingSig ?? '') === (b.numberingSig ?? '')
    );
  }
  if (a.fontSize !== undefined && b.fontSize !== undefined) {
    const tol = opts.fontSizeTol ?? Math.max(0.6, Math.min(a.fontSize, b.fontSize) * 0.08);
    if (Math.abs(a.fontSize - b.fontSize) > tol) return false;
  }
  if (opts.checkBold !== false && a.isBold !== undefined && b.isBold !== undefined && a.isBold !== b.isBold) {
    return false;
  }
  if (opts.checkFont !== false) {
    const fa = a.fontFamily ?? a.fontEastAsia;
    const fb = b.fontFamily ?? b.fontEastAsia;
    if (fa && fb && fa !== fb) return false;
  }
  if (opts.checkColor !== false) {
    const ca = normalizeHexColor(a.color);
    const cb = normalizeHexColor(b.color);
    if (ca && cb && ca !== cb) return false;
  }
  if (opts.checkAlignment && a.alignment && b.alignment && a.alignment !== b.alignment) {
    return false;
  }
  if (opts.checkIndent && a.alignment !== 'center' && b.alignment !== 'center') {
    const ia = effectiveIndent(a);
    const ib = effectiveIndent(b);
    if (ia !== undefined && ib !== undefined && ia !== ib) return false;
  }
  return true;
}
