// pdf.ts 解構階段 3（J）：頁首頁尾／頁碼除噪標記。
// 自 parsers/pdf.ts J 區（markHeaderFooterAndPageNumbers）逐字搬移
// （僅加上 export，註解隨程式搬），跨頁統計與除噪門檻等調試知識
// 零改變。isLineMutedColor 原位於 K 區（normalizeCenteredTableRows
// 與 classifyPdfHeadingRole 之間），其唯一使用者即本檔除噪邏輯，
// 隨 J 一併搬入（函式宣告提升，搬移後相對順序不影響行為）。
import { isNavLinkLine, isTocLeaderLine } from '../../core/clean/predicates';
import { getPdfLayoutPolicy } from './layout-policy';
import {
  buildBandSlotKey,
  extractBandHeaderNumber,
  extractBandPageNumberValue,
  isStandalonePageNumber,
  normalizeBandText,
} from './band';
import { median } from './text-join';
import type { PageLine, SequencedLine } from './types';

/**
 * §4.3.5 跨頁重複／交替帶頁碼頁首頁尾、樣式槽位一致性與循序頁碼除噪標記。
 */
export function markHeaderFooterAndPageNumbers(
  lines: SequencedLine[],
  totalPages: number
): void {
  // 以非邊緣行估算主體字級，供判斷頁首／頁尾是否為偏小輔助樣式
  const middleFontSizes = lines
    .filter((l) => l.band === 'middle' && !l.isNoise)
    .map((l) => l.fontSize);
  const middleBodySize = median(middleFontSizes) || median(lines.map((l) => l.fontSize)) || 12;
  const isSmallStyled = (line: PageLine): boolean => line.fontSize <= middleBodySize * 0.85;
  const isSlightlySmallStyled = (line: PageLine): boolean => line.fontSize < middleBodySize * 0.95;
  const isHeaderCandidate = (text: string): boolean =>
    text.length <= 80 && !/[。！？!?]$/.test(text);

  const bandPageStats = new Map<
    string,
    {
      pages: Set<number>;
      maxLen: number;
      hasSentenceEnd: boolean;
      allSmall: boolean;
      allSlightlySmall: boolean;
      allMutedColor: boolean;
    }
  >();
  const bandNumbered: Record<
    'top' | 'bottom',
    { lines: PageLine[]; pages: Set<number>; numbers: Set<string> }
  > = {
    top: { lines: [], pages: new Set(), numbers: new Set() },
    bottom: { lines: [], pages: new Set(), numbers: new Set() },
  };
  const slotEntries = new Map<
    string,
    { lines: PageLine[]; numbered: { page: number; num: number }[]; allSmall: boolean }
  >();

  // 統計每頁中段含 \t 的無點線目錄候選筆數：單頁需 ≥ 2 筆才視作目錄，避免誤殺詩歌頁標題＋曲號
  const tabTocCountByPage = new Map<number, number>();
  for (const line of lines) {
    if (line.band === 'middle' && line.text.includes('\t') && isTocLeaderLine(line.text)) {
      tabTocCountByPage.set(line.pageNumber, (tabTocCountByPage.get(line.pageNumber) ?? 0) + 1);
    }
  }

  for (const line of lines) {
    const extraNoise = getPdfLayoutPolicy(line.category).isExtraNoiseLine;
    const isLineToc =
      isTocLeaderLine(line.text) &&
      (!line.text.includes('\t') ||
        (line.band === 'middle' && (tabTocCountByPage.get(line.pageNumber) ?? 0) >= 2));
    if (
      isStandalonePageNumber(line.text, line.band, line.layout) ||
      isLineToc ||
      isNavLinkLine(line.text) ||
      extraNoise?.(line.text)
    ) {
      line.isNoise = true;
      continue;
    }
    if (line.band === 'top' || line.band === 'bottom') {
      const trimmed = line.text.trim();
      const normalized = normalizeBandText(trimmed);
      if (!normalized) continue;
      const small = isSmallStyled(line);
      const slightlySmall = isSlightlySmallStyled(line);
      const mutedColor = isLineMutedColor(line.color);
      const key = `${line.band}:${normalized}`;
      let stats = bandPageStats.get(key);
      if (!stats) {
        stats = {
          pages: new Set<number>(),
          maxLen: 0,
          hasSentenceEnd: false,
          allSmall: true,
          allSlightlySmall: true,
          allMutedColor: true,
        };
        bandPageStats.set(key, stats);
      }
      stats.pages.add(line.pageNumber);
      stats.maxLen = Math.max(stats.maxLen, trimmed.length);
      if (/[。！？!?]$/.test(trimmed)) stats.hasSentenceEnd = true;
      if (!small) stats.allSmall = false;
      if (!slightlySmall) stats.allSlightlySmall = false;
      if (!mutedColor) stats.allMutedColor = false;

      const headerNum = extractBandHeaderNumber(trimmed);
      if (headerNum !== null) {
        bandNumbered[line.band].lines.push(line);
        bandNumbered[line.band].pages.add(line.pageNumber);
        bandNumbered[line.band].numbers.add(headerNum);
      }

      if (isHeaderCandidate(trimmed)) {
        const sKey = buildBandSlotKey(line);
        let slot = slotEntries.get(sKey);
        if (!slot) {
          slot = { lines: [], numbered: [], allSmall: true };
          slotEntries.set(sKey, slot);
        }
        slot.lines.push(line);
        if (!small) slot.allSmall = false;
        const pageNumVal = extractBandPageNumberValue(line);
        if (pageNumVal !== null) {
          slot.numbered.push({ page: line.pageNumber, num: pageNumVal });
        }
      }
    }
  }

  // 信號 1：固定文字跨頁重複（章節級頁眉須具備輔助樣式：字級偏小或異色淡化，避免誤殺置中大標題如「問答／參讀」）
  const repeatingKeys = new Set<string>();
  for (const [key, stats] of bandPageStats) {
    const ratio = stats.pages.size / Math.max(1, totalPages);
    const isChapterScopedHeader =
      (stats.allSmall || stats.allMutedColor) &&
      totalPages >= 10 &&
      stats.pages.size >= 3 &&
      stats.maxLen <= 80 &&
      !stats.hasSentenceEnd;
    const isSmallRepeatingHeader =
      stats.allSmall &&
      totalPages >= 4 &&
      stats.pages.size >= 2 &&
      stats.maxLen <= 80 &&
      !stats.hasSentenceEnd;
    const isSectionRunningHeader =
      stats.allSlightlySmall &&
      totalPages >= 10 &&
      stats.pages.size >= 5 &&
      stats.maxLen <= 20 &&
      !stats.hasSentenceEnd;
    if (
      (stats.pages.size >= 3 && ratio >= 0.4) ||
      isChapterScopedHeader ||
      isSmallRepeatingHeader ||
      isSectionRunningHeader
    ) {
      repeatingKeys.add(key);
    }
  }

  // 信號 2：循序頁碼規律（同偏小邊緣槽位至少一對跨頁同步遞增：n2 - n1 === p2 - p1）
  const confirmedSlotKeys = new Set<string>();
  for (const [sKey, slot] of slotEntries) {
    if (!slot.allSmall || slot.numbered.length < 2) continue;
    const sorted = [...slot.numbered].sort((a, b) => a.page - b.page);
    for (let i = 1; i < sorted.length; i++) {
      const dp = sorted[i].page - sorted[i - 1].page;
      const dn = sorted[i].num - sorted[i - 1].num;
      if (dp > 0 && dn === dp) {
        confirmedSlotKeys.add(sKey);
        break;
      }
    }
  }

  for (const line of lines) {
    if (line.isNoise) continue;
    if (line.band === 'top' || line.band === 'bottom') {
      const normalized = normalizeBandText(line.text);
      if (repeatingKeys.has(`${line.band}:${normalized}`)) {
        line.isNoise = true;
        if (isSmallStyled(line) && isHeaderCandidate(line.text.trim())) {
          confirmedSlotKeys.add(buildBandSlotKey(line));
        }
      }
    }
  }

  // 信號 3：已確認的偏小邊緣槽位，連帶清除同槽位中僅出現 1 次的頁眉／頁腳（如「目 錄 一」）
  for (const sKey of confirmedSlotKeys) {
    const slot = slotEntries.get(sKey);
    if (!slot || !slot.allSmall) continue;
    for (const line of slot.lines) {
      line.isNoise = true;
    }
  }

  if (totalPages >= 3) {
    for (const band of ['top', 'bottom'] as const) {
      const info = bandNumbered[band];
      if (info.numbers.size >= 3 && info.pages.size / Math.max(1, totalPages) >= 0.3) {
        for (const line of info.lines) {
          line.isNoise = true;
        }
      }
    }
  }
}

function isLineMutedColor(color: string | undefined): boolean {
  if (!color || color.length !== 7 || !color.startsWith('#')) return false;
  const r = parseInt(color.slice(1, 3), 16);
  const g = parseInt(color.slice(3, 5), 16);
  const b = parseInt(color.slice(5, 7), 16);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return false;
  return r * 0.299 + g * 0.587 + b * 0.114 >= 120;
}
