// pdf.ts 解構階段 2（F）：頁碼帶（band）判定與帶內頁碼擷取。
// 自 parsers/pdf.ts F 區逐字搬移（僅加上 export），演算法／常數／分支零改變；
// extractBandHeaderNumber 原位於 H 區（restoreHorizontalPage 之前），因
// extractBandPageNumberValue 依賴它、且同屬 band 職責，一併提前搬入，
// 避免 band 反向 import pdf.ts 造成循環。
import { parseChineseNumber } from '../../core/features';
import type { PageLine } from './types';

export function isStandalonePageNumber(
  text: string,
  band: 'top' | 'bottom' | 'middle',
  layout: 'horizontal' | 'vertical' = 'horizontal'
): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/^[-–—·•]\s*\d+\s*[-–—·•]$/.test(t)) return true;
  if (/^\d+\s*\/\s*\d+$/.test(t)) return true;
  if (/^第\s*\d+\s*[頁页]$/.test(t)) return true;
  if (/^(?:Page|P\.?)\s*\d+(?:\s*(?:of|\/)\s*\d+)?$/i.test(t)) return true;
  if (band === 'top' || band === 'bottom') {
    if (/^\d{1,5}$/.test(t)) return true;
    if (layout === 'vertical' && /^[一二三四五六七八九十百零○〇]{1,5}$/.test(t)) return true;
  }
  return false;
}

// eslint-disable-next-line no-irregular-whitespace -- regex 字元類含全形空白 U+3000，逐字搬移不改寫
const BAND_TRAILING_CN_NUM_RE = /[ \t　]+([一二三四五六七八九十百零○〇]{1,5})$/;

export function normalizeBandText(text: string): string {
  return text.trim().replace(/\d+/g, '{N}').replace(BAND_TRAILING_CN_NUM_RE, ' {N}');
}

export function extractBandPageNumberValue(line: PageLine): number | null {
  const trimmed = line.text.trim();
  const arabic = extractBandHeaderNumber(trimmed);
  if (arabic !== null) return Number.parseInt(arabic, 10);
  if (line.layout === 'vertical') {
    const cnMatch = trimmed.match(BAND_TRAILING_CN_NUM_RE);
    if (cnMatch) return parseChineseNumber(cnMatch[1].replace(/○/g, '〇'));
  }
  return null;
}

export function buildBandSlotKey(line: PageLine): string {
  const pos = line.layout === 'vertical' ? Math.round(line.x / 6) : Math.round(line.y / 6);
  const fs = Math.round(line.fontSize * 2) / 2;
  return `${line.band}|${line.layout}|${pos}|${fs}|${line.fontFamily}`;
}

export function getBand(y: number, pageHeight: number): 'top' | 'bottom' | 'middle' {
  if (pageHeight <= 0) return 'middle';
  if (y >= pageHeight * 0.9) return 'top';
  if (y <= pageHeight * 0.1) return 'bottom';
  return 'middle';
}

const BAND_NUMBERED_HEADER_START_RE = /^(\d{1,4})\s+\S/;
const BAND_NUMBERED_HEADER_END_RE = /\S\s+(\d{1,4})$/;

export function extractBandHeaderNumber(text: string): string | null {
  const t = text.trim();
  if (!t || t.length > 90 || /[。！？!?]$/.test(t)) return null;
  const startMatch = t.match(BAND_NUMBERED_HEADER_START_RE);
  if (startMatch) return startMatch[1];
  const endMatch = t.match(BAND_NUMBERED_HEADER_END_RE);
  if (endMatch) return endMatch[1];
  return null;
}
