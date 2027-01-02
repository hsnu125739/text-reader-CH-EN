// pdf.ts 解構階段 3（H+I）：建行與橫排／直排頁面還原。
// 自 parsers/pdf.ts H 區（buildHorizontalLines，含上標註號過濾
// isSuperscriptFootnoteDigit）與 I 區（restoreHorizontalPage／
// restoreVerticalPage）逐字搬移（僅加上 export，註解隨程式搬），
// 就近常數 BOPOMOFO_OR_EMPHASIS_RE 一併搬入；直排還原順序、建行
// 分組門檻等調試知識零改變。STRICT_SENTENCE_END_RE／
// LEADING_OUTLINE_NUM_RE 為跨模組共用，置於 ./constants。
import type { DocCategory } from '@reader/shared';
import { isTocLeaderLine } from '../../core/clean/predicates';
import { getPdfLayoutPolicy } from './layout-policy';
import {
  evaluateLabelRows,
  matchStandaloneLabel,
  type LabelKind,
  type StandaloneLabel,
} from '../../domain/label-patterns';
import { pickModeKey, quantizeFontSize } from '../../core/structure/style';
import { getBand, isStandalonePageNumber } from './band';
import { LEADING_OUTLINE_NUM_RE, STRICT_SENTENCE_END_RE } from './constants';
import { isDistinctGlyphStyle, pickDominantFontFamily } from './font-style';
import { analyzePatternRects } from './pattern-rects';
import { detectFramedRegions } from './recursive-cut';
import {
  PURE_PAGE_NUM_TOKEN_RE,
  TOC_TAIL_PAGE_NUM_RE,
  computeWideGapMask,
  isTrailingPageNumber,
  joinTokens,
  median,
} from './text-join';
import type { PageData, RawGlyph, RestoredLine } from './types';

const BOPOMOFO_OR_EMPHASIS_RE = /^(?:[\u3105-\u312F\u02CA\u02C7\u02CB\u02D9\s]+|[•·・●○、。]+)$/;

/**
 * 判斷是否為緊貼正文且基準線抬高的上標註號數字（如 `有²話`、`¹生命`、`成為²神的兒女`）。
 * 依相鄰主字而非列平均 Y 判斷，避免跨折行的 `1:12` 等垂直置中標籤誤吸入上標數字。
 */
function isSuperscriptFootnoteDigit(g: RawGlyph, allItems: readonly RawGlyph[], refFontSize: number): boolean {
  if (g.fontSize > refFontSize * 0.72 || !/^\d{1,3}$/.test(g.str.trim())) return false;
  const maxGap = refFontSize * 0.5;
  return allItems.some((anchor) => {
    if (anchor === g || anchor.fontSize < refFontSize * 0.85) return false;
    const leftGap = Math.abs(g.x - (anchor.x + anchor.width));
    const rightGap = Math.abs(anchor.x - (g.x + g.width));
    if (leftGap > maxGap && rightGap > maxGap) return false;
    const dy = g.y - anchor.y;
    return dy >= anchor.fontSize * 0.25 && dy <= anchor.fontSize * 0.85;
  });
}

/**
 * 將一組同欄橫排 glyph 依 Y 座標分行並於行內由左至右組合成文字行。
 */
export function buildHorizontalLines(
  items: RawGlyph[],
  pageNumber: number,
  pageWidth: number,
  pageHeight: number,
  colId: number,
  medianFontSize: number,
  category: DocCategory
): RestoredLine[] {
  if (items.length === 0) return [];
  const filteredItems = items.filter((g) => !isSuperscriptFootnoteDigit(g, items, medianFontSize));
  if (filteredItems.length === 0) return [];
  const yTol = 0.45 * medianFontSize;
  const sorted = [...filteredItems].sort((a, b) => b.y - a.y || a.x - b.x);

  const rawRows: { y: number; items: RawGlyph[] }[] = [];
  for (const item of sorted) {
    let target = rawRows.find((r) => Math.abs(r.y - item.y) <= yTol);
    if (!target) {
      target = { y: item.y, items: [] };
      rawRows.push(target);
    }
    target.items.push(item);
    target.y =
      target.items.reduce((sum, g) => sum + g.y, 0) / target.items.length;
  }

  rawRows.sort((a, b) => b.y - a.y);

  const lines: RestoredLine[] = [];
  const yGaps: number[] = [];

  for (let idx = 0; idx < rawRows.length; idx++) {
    const row = rawRows[idx];
    row.items.sort((a, b) => a.x - b.x);

    // 同 Y 列中若水平間距極大（> 3×字級）且字體樣式明顯不同，拆為獨立行避免異物誤黏
    // 例外：列尾純頁碼 token（中／阿數字，≤ 6 字）保留於同行以便偵測無點線目錄的 \t
    const segments: RawGlyph[][] = [[]];
    for (let rIdx = 0; rIdx < row.items.length; rIdx++) {
      const g = row.items[rIdx];
      const currSeg = segments[segments.length - 1];
      if (currSeg.length > 0) {
        const prev = currSeg[currSeg.length - 1];
        const gap = g.x - (prev.x + prev.width);
        const maxFs = Math.max(prev.fontSize, g.fontSize);
        if (gap > maxFs * 3 && isDistinctGlyphStyle(prev, g)) {
          const tailText = row.items
            .slice(rIdx)
            .map((it) => it.str.replace(/\s+/g, ''))
            .join('');
          const isTrailingPageNum =
            tailText.length > 0 && tailText.length <= 6 && PURE_PAGE_NUM_TOKEN_RE.test(tailText);
          if (!isTrailingPageNum) {
            segments.push([g]);
            continue;
          }
        }
      }
      currSeg.push(g);
    }

    for (const seg of segments) {
      let text = '';
      let charWeightSum = 0;
      let boldChars = 0;
      const fontSizeWeights = new Map<number, number>();
      const colorWeights = new Map<string, number>();
      const cjkFontWeights = new Map<string, number>();
      const allFontWeights = new Map<string, number>();

      const segGaps: number[] = [];
      for (let gIdx = 1; gIdx < seg.length; gIdx++) {
        segGaps.push(seg[gIdx].x - (seg[gIdx - 1].x + seg[gIdx - 1].width));
      }
      const segRefFontSize = median(seg.map((it) => it.fontSize)) || medianFontSize;
      const wideGapMask = computeWideGapMask(segGaps, segRefFontSize);

      let leadingGapRatio: number | undefined;
      for (let gIdx = 0; gIdx < seg.length; gIdx++) {
        const g = seg[gIdx];
        const token = g.str;
        const gap = gIdx > 0 ? segGaps[gIdx - 1] : 0;
        if (leadingGapRatio === undefined && text && LEADING_OUTLINE_NUM_RE.test(text.trim())) {
          leadingGapRatio = Math.max(0, gap / Math.max(1, g.fontSize));
        }
        text = joinTokens(
          text,
          token,
          gap,
          g.fontSize,
          gIdx > 0 && wideGapMask[gIdx - 1] && isTrailingPageNumber(seg, gIdx)
        );

        const compact = token.replace(/\s+/g, '');
        const chars = compact.length || 1;
        charWeightSum += chars;
        const fsBucket = quantizeFontSize(g.fontSize);
        fontSizeWeights.set(fsBucket, (fontSizeWeights.get(fsBucket) ?? 0) + chars);
        if (g.color) colorWeights.set(g.color, (colorWeights.get(g.color) ?? 0) + chars);
        if (g.isBold) boldChars += chars;
        if (g.fontFamily) {
          allFontWeights.set(g.fontFamily, (allFontWeights.get(g.fontFamily) ?? 0) + chars);
          const cjkCount = (compact.match(/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/g) ?? []).length;
          if (cjkCount > 0) {
            cjkFontWeights.set(g.fontFamily, (cjkFontWeights.get(g.fontFamily) ?? 0) + cjkCount);
          }
        }
      }

      const trimmed = text.trim();
      if (!trimmed) continue;

      const minX = seg[0].x;
      const last = seg[seg.length - 1];
      const lineWidth = Math.max(1, last.x + last.width - minX);
      const modeFontSize = pickModeKey(fontSizeWeights) ?? medianFontSize;
      const modeColor = pickModeKey(colorWeights);
      const segY = seg.reduce((sum, g) => sum + g.y, 0) / seg.length;

      if (lines.length > 0) {
        const gap = lines[lines.length - 1].y - segY;
        if (gap > medianFontSize * 0.5) yGaps.push(gap);
      }

      lines.push({
        text: trimmed,
        pageNumber,
        pageWidth,
        pageHeight,
        x: minX,
        y: segY,
        width: lineWidth,
        fontSize: modeFontSize,
        fontFamily: pickDominantFontFamily(cjkFontWeights, allFontWeights),
        isBold: boldChars >= charWeightSum * 0.5,
        ...(modeColor ? { color: modeColor } : {}),
        weight: charWeightSum,
        colId,
        layout: 'horizontal',
        band: getBand(segY, pageHeight),
        category,
        isParagraphBreak: false,
        isNoise: false,
        ...(leadingGapRatio !== undefined ? { leadingGapRatio } : {}),
      });
    }
  }

  const medianGap = median(yGaps) || medianFontSize * 1.4;
  const isSlideMode = Boolean(getPdfLayoutPolicy(category).styleAwareSlideMerge);
  for (let i = 1; i < lines.length; i++) {
    const gap = lines[i - 1].y - lines[i].y;
    if (gap > 0) {
      const denom = Math.max(1, Math.max(lines[i - 1].fontSize, lines[i].fontSize));
      const ratio = gap / denom;
      lines[i].gapBeforeRatio = ratio;
      lines[i - 1].gapAfterRatio = ratio;
    }
    const isAbsSlideBreak =
      isSlideMode && gap > Math.max(lines[i - 1].fontSize, lines[i].fontSize) * 1.8;
    if ((gap > medianGap * 1.25 && gap - medianGap >= 3) || isAbsSlideBreak) {
      lines[i].isParagraphBreak = true;
    }
  }

  return lines;
}

/**
 * 標號窄左欄歸位（雙欄 D 泛化，2027-01-02 裁決）。
 *
 * 量測背景（2027-01-02，Google 文件混合版面）：節號是表格獨立窄欄、
 * 垂直置中於經文儲存格，y 常落在經文行間；建行後節號自成一行，
 * 組裝時被黏到前一句（前一節）尾端。既有 normalizeCenteredTableRows
 * 只處理「節號夾在同一節兩折行之間且前行未句終」的形狀，節號落在
 * 前節末行與本節首行之間時救不回來。
 *
 * 本函數在 item 層、雙欄掃描之前處理：找出窄左欄標號 item
 * （verse/outline/note/question 樣式見 domain/label-patterns；
 * 欄寬上限 4×字級、位於經文主欄左緣之外），同 kind ≥2 且左緣／
 * 中心／右緣任一對齊成簇（容差 1×字級，涵蓋左齊／置中／右齊
 * 窄欄），並通過右側正文比例閘門（≥60% 列達標，擋時刻表／
 * 規格表），依 y 重疊找最近內容行，再向上走回本段首行（受相鄰
 * 標號中點、段落大行距、句終與標題樣式列阻擋——不往上吸附已
 * 句終的前段），把標號 item 的 y 對齊首行——建行時自然併入行首，
 * 朗讀順序為「標號 內容…」，且標號與內容間的空白溝消失，
 * 雙欄掃描不會把標號欄誤切成左欄。強制段首切塊與角色定案由
 * 清理前段 rehomeStandaloneLabelBlocks／組裝層接手。
 *
 * 護欄：裸數字非標號樣式不觸發；單一標號不觸發（交
 * normalizeCenteredTableRows 單筆兜底）；找不到 y 重疊內容行
 * 不觸發。回傳新陣列（僅被歸位的標號 item 為複本），不改動
 * 原始 items。
 */
function mergeLabelColumn(items: RawGlyph[], medianFontSize: number): RawGlyph[] {
  interface Candidate {
    item: RawGlyph;
    label: StandaloneLabel;
  }
  const candidates: Candidate[] = [];
  const candidateItems = new Set<RawGlyph>();
  for (const it of items) {
    if (
      it.width > medianFontSize * 4 ||
      it.fontSize < medianFontSize * 0.7 ||
      it.fontSize > medianFontSize * 1.35
    ) {
      continue;
    }
    const label = matchStandaloneLabel(it.str);
    if (!label) continue;
    candidates.push({ item: it, label });
    candidateItems.add(it);
  }
  if (candidates.length < 2) return items;
  const mainItems = items.filter((it) => !candidateItems.has(it));
  if (mainItems.length === 0) return items;

  // 內容主欄左緣：主文 item x 的眾數簇（容差 1×字級），避開置中標題與折行縮排
  const xClusters: { x: number; count: number }[] = [];
  for (const it of mainItems) {
    const cluster = xClusters.find((c) => Math.abs(c.x - it.x) <= medianFontSize);
    if (cluster) cluster.count++;
    else xClusters.push({ x: it.x, count: 1 });
  }
  const mainLeft = xClusters.reduce((a, b) => (b.count > a.count ? b : a)).x;

  // 內容行（y 分組，容差同建行 0.45×字級），由上至下
  const yTol = 0.45 * medianFontSize;
  const rowGroups: { y: number; items: RawGlyph[] }[] = [];
  for (const it of [...mainItems].sort((a, b) => b.y - a.y || a.x - b.x)) {
    let row = rowGroups.find((r) => Math.abs(r.y - it.y) <= yTol);
    if (!row) {
      row = { y: it.y, items: [] };
      rowGroups.push(row);
    }
    row.items.push(it);
  }
  const rows = rowGroups
    .map((row) => ({
      y: row.y,
      minX: Math.min(...row.items.map((it) => it.x)),
      fontSize: Math.max(...row.items.map((it) => it.fontSize)),
      text: [...row.items].sort((a, b) => a.x - b.x).map((it) => it.str).join(''),
    }))
    .sort((a, b) => b.y - a.y);
  if (rows.length === 0) return items;
  const rowGaps: number[] = [];
  for (let i = 1; i < rows.length; i++) rowGaps.push(rows[i - 1].y - rows[i].y);
  const medianRowGap = median(rowGaps) || medianFontSize * 1.5;

  const replacements = new Map<RawGlyph, RawGlyph>();
  const kinds: LabelKind[] = ['verse', 'outline', 'note', 'question'];
  for (const kind of kinds) {
    // 標號須成欄：整欄在主欄左緣之外，且左緣／中心／右緣任一成簇
    const column = candidates
      .filter(
        (c) =>
          c.label.kind === kind &&
          // 標號欄與主欄間距可小至 ~0.25×字級（量測 Google 文件
          // 經文表）；以「標號左緣明顯左於主欄＋右緣不侵入主欄」
          // 判欄，同行行首標號左緣與主欄對齊，不會誤入
          c.item.x < mainLeft - medianFontSize &&
          c.item.x + c.item.width <= mainLeft - 1
      )
      .sort((a, b) => b.item.y - a.item.y);
    if (column.length < 2) continue;
    const anchors = [
      (it: RawGlyph) => it.x,
      (it: RawGlyph) => it.x + it.width / 2,
      (it: RawGlyph) => it.x + it.width,
    ];
    let aligned: Candidate[] = [];
    for (const anchor of anchors) {
      const sorted = [...column].sort((a, b) => anchor(a.item) - anchor(b.item));
      let best: Candidate[] = [];
      for (const c of sorted) {
        const cluster = sorted.filter(
          (o) => Math.abs(anchor(o.item) - anchor(c.item)) <= medianFontSize
        );
        if (cluster.length > best.length) best = cluster;
      }
      if (best.length > aligned.length) aligned = best;
    }
    if (aligned.length < 2) continue;
    aligned.sort((a, b) => b.item.y - a.item.y);
    // 欄寬上限：整欄跨度過寬者是版面欄而非標號窄欄
    const colSpan =
      Math.max(...aligned.map((c) => c.item.x + c.item.width)) -
      Math.min(...aligned.map((c) => c.item.x));
    if (colSpan > medianFontSize * 5.5) continue;

    // 右側正文比例閘門：以相鄰標號 y 中點切分內容列歸屬
    const labelRows = aligned.map((c, li) => {
      const upper =
        li > 0 ? (aligned[li - 1].item.y + c.item.y) / 2 : Infinity;
      const lower =
        li + 1 < aligned.length
          ? (c.item.y + aligned[li + 1].item.y) / 2
          : -Infinity;
      const content = rows
        .filter((r) => r.y <= upper && r.y > lower)
        .map((r) => r.text)
        .join('');
      return { label: c.label, content };
    });
    if (!evaluateLabelRows(labelRows).has(kind)) continue;

    for (let li = 0; li < aligned.length; li++) {
      const label = aligned[li].item;
      // y 重疊：最近內容行須在一個行距內，否則標號不屬於本頁內容表
      let nearestIdx = -1;
      let nearestDy = Infinity;
      for (let i = 0; i < rows.length; i++) {
        const dy = Math.abs(rows[i].y - label.y);
        if (dy < nearestDy) {
          nearestDy = dy;
          nearestIdx = i;
        }
      }
      if (nearestIdx < 0 || nearestDy > medianRowGap * 1.2) continue;

      // 下探：最近行已句終且標號落在該行下方——該行是前一段末行，
      // 本標號屬次一段，改取次一行作最近行（Antigravity 審查
      // 2027-01-02：誤中前節末行會把標號併入前節）。次一行須在
      // 本標號帶內（不跨次一標號中點）、為主欄行且非標題樣式。
      const lowerBoundY =
        li + 1 < aligned.length ? (label.y + aligned[li + 1].item.y) / 2 : -Infinity;
      if (
        STRICT_SENTENCE_END_RE.test(rows[nearestIdx].text.trimEnd()) &&
        // 最近行上方行未句終：最近行是前一段的末行而非本段首行
        // （本段首行上方是前段末行已句終，或無上方行）
        nearestIdx > 0 &&
        !STRICT_SENTENCE_END_RE.test(rows[nearestIdx - 1].text.trimEnd()) &&
        label.y < rows[nearestIdx].y - yTol &&
        nearestIdx + 1 < rows.length &&
        rows[nearestIdx + 1].y > lowerBoundY &&
        rows[nearestIdx + 1].fontSize <= medianFontSize * 1.18 &&
        Math.abs(rows[nearestIdx + 1].minX - mainLeft) <= medianFontSize
      ) {
        nearestIdx++;
      }

      // 向上走回本段首行：不跨相鄰標號中點、不跨段落大行距、
      // 前行已句終（屬前一段）或為標題樣式列（大字級／左緣外）即停
      const upperBoundY =
        li > 0 ? (aligned[li - 1].item.y + label.y) / 2 : Infinity;
      let headIdx = nearestIdx;
      while (headIdx > 0) {
        const prev = rows[headIdx - 1];
        const curr = rows[headIdx];
        if (prev.y > upperBoundY) break;
        if (prev.y - curr.y > Math.max(medianRowGap * 1.35, medianFontSize * 2)) break;
        if (STRICT_SENTENCE_END_RE.test(prev.text.trimEnd())) break;
        if (prev.fontSize > medianFontSize * 1.18) break;
        if (prev.minX < mainLeft - medianFontSize) break;
        headIdx--;
      }
      // 首行須是主欄行（左緣對齊）；走到的若是折行縮排，退回最近的主欄行
      let targetIdx = headIdx;
      while (
        targetIdx < nearestIdx &&
        Math.abs(rows[targetIdx].minX - mainLeft) > medianFontSize
      ) {
        targetIdx++;
      }
      if (Math.abs(rows[targetIdx].y - label.y) > yTol) {
        replacements.set(label, { ...label, y: rows[targetIdx].y });
      }
    }
  }
  if (replacements.size === 0) return items;
  return items.map((it) => replacements.get(it) ?? it);
}

/**
 * §4.3.4 橫排文字順序還原（隔離 90° 旋轉頁邊浮水印，並偵測垂直空白溝區分單欄／雙欄）。
 */
export function restoreHorizontalPage(
  page: PageData,
  enableTwoColumnSplit: boolean,
  category: DocCategory
): RestoredLine[] {
  const { items: rawItems, pageNumber, height: pageHeight, width: pageWidth } = page;
  if (rawItems.length === 0) return [];

  // 隔離 90° 旋轉文字（如 arXiv 頁邊直向浮水印），避免阻塞雙欄空白溝或黏入橫排正文
  const items = rawItems.filter((it) => !it.isRotatedVertical);
  const rotatedLines: RestoredLine[] = rawItems
    .filter((it) => it.isRotatedVertical)
    .map((it) => ({
      text: it.str.trim(),
      pageNumber,
      pageWidth,
      pageHeight,
      x: it.x,
      y: it.y,
      width: Math.max(it.fontSize, it.width),
      fontSize: it.fontSize,
      fontFamily: it.fontFamily,
      isBold: it.isBold,
      ...(it.color ? { color: it.color } : {}),
      weight: it.str.replace(/\s+/g, '').length || 1,
      colId: 99,
      layout: 'vertical' as const,
      band: 'middle' as const,
      category,
      isParagraphBreak: false,
      isNoise: it.x <= pageWidth * 0.12 || it.x >= pageWidth * 0.88,
    }))
    .filter((l) => l.text.length > 0);

  if (items.length === 0) {
    return rotatedLines;
  }

  const medianFontSize = median(items.map((i) => i.fontSize)) || 12;
  // 標號歸位：窄左欄標號先歸位（政策 fixCenteredTableLabels 排除法，
  // 僅 sheet_music 關），歸位後標號併入內容行首，雙欄掃描不再把
  // 標號欄當左欄
  const policy = getPdfLayoutPolicy(category);
  const splitItems = policy.fixCenteredTableLabels
    ? mergeLabelColumn(items, medianFontSize)
    : items;
  // 修法 C 線框原子把關：本頁／本區內容多數落在線框表格或圖片內時，
  // 不做雙欄溝掃描（表格整表逐列還原、圖片極少文字不干擾切分）；
  // 線框僅佔局部時由 layout 遞迴切分原子化，此處維持既有掃描。
  const totalChars = splitItems.reduce(
    (sum, it) => sum + it.str.replace(/\s+/g, '').length,
    0
  );
  const framedAtomic =
    page.dividers && page.dividers.length >= 4 && totalChars > 0
      ? detectFramedRegions(splitItems, page.dividers, pageWidth, pageHeight, {
          allowFullBleed: true,
        }).some(
          (frame) =>
            (frame.kind === 'table' || frame.kind === 'image') &&
            frame.chars >= totalChars * 0.6
        )
      : false;
  // 圖樣矩形 v3.1：圓角框／填色框等直線偵測看不見的框，區域
  // 內容多數落在圖樣框內時同樣不做雙欄溝掃描——表格／圖片整體
  // 還原（≥60%），文字框以框寬為獨立滿行基準（≥90%，階段 5），
  // 框內窄行不與欄外寬行共用基準逐行切碎。
  const patternAtomic =
    page.patternPaths && page.patternPaths.length > 0 && totalChars > 0
      ? analyzePatternRects(splitItems, page.patternPaths, pageWidth, pageHeight).frames.some(
          (frame) =>
            ((frame.kind === 'dense-table' || frame.kind === 'visual-figure') &&
              frame.chars >= totalChars * 0.6) ||
            (frame.kind === 'frame-text' && frame.chars >= totalChars * 0.9)
        )
      : false;
  if (!enableTwoColumnSplit || framedAtomic || patternAtomic) {
    return [
      ...buildHorizontalLines(splitItems, pageNumber, pageWidth, pageHeight, 0, medianFontSize, category),
      ...rotatedLines,
    ];
  }
  const minX = Math.min(...splitItems.map((i) => i.x));
  const maxX = Math.max(...splitItems.map((i) => i.x + i.width));
  const minY = Math.min(...splitItems.map((i) => i.y));
  const maxY = Math.max(...splitItems.map((i) => i.y));
  const contentWidth = maxX - minX;
  const contentHeight = maxY - minY;
  // 雙欄 B 門檻（2027-01-02 量測依據：Google 文件混合版面欄溝 19pt／
  // 字級 11.76，兩端對齊拉伸後實際淨空餘裕薄；窄欄溝合成案例 1.15×）：
  // 欄溝寬門檻 1.3→1.1×字級，仍高於一般字距與兩端對齊的詞間拉伸，
  // 誤切由下方欄內字距／逗號／頁碼／窄欄護欄把關。
  const minGutterWidth = 1.1 * medianFontSize;

  // 偵測無阻擋跨度達門檻、寬度 >= 1.1 * medianFontSize 的垂直空白溝
  let bestGutter: {
    x: number;
    yLow: number;
    yHigh: number;
    clearance: number;
    score: number;
  } | null = null;

  // item 數下限隨每側最少列數縮放：一般類別 3+3=6，slides 2+2=4
  // （雙欄投影片可能只有標題＋每側 2 條條列共 5 個 item）
  const minSplitItems = (policy.twoColumnMinRowsPerSide ?? 3) * 2;
  if (contentWidth > minGutterWidth * 3 && splitItems.length >= minSplitItems) {
    const halfMin = minGutterWidth / 2;
    // B：掃描範圍中央 25–75%→20–80%，涵蓋 75/25 側欄（欄溝中心約在
    // 內容寬 75–80% 處，舊範圍恰在邊界外）；節號／編號窄欄的欄溝在
    // 20% 以內仍不掃，另有窄欄護欄防禦。
    const scanStart = minX + contentWidth * 0.2;
    const scanEnd = maxX - contentWidth * 0.2;
    // B：無阻擋跨度 min(50%頁高, max(65%內容高, 4字級))
    // → min(35%頁高, max(50%內容高, 4字級))。量測混合版面雙欄跨度
    // 約 55% 頁高、部分表格約 35% 頁高，舊門檻在內容滿版時要求
    // 50% 頁高而漏切；新門檻仍要求跨度達內容高一半（或 35% 頁高
    // 封頂），短表格／目錄不致誤切。
    const requiredHeight = Math.min(pageHeight * 0.35, Math.max(contentHeight * 0.5, medianFontSize * 4));

    for (let gx = scanStart; gx <= scanEnd; gx += 2) {
      // 找出橫跨此候選空白溝的項目（例如跨欄頂標或底標）
      const blockers = splitItems
        .filter((it) => it.x < gx + halfMin && it.x + it.width > gx - halfMin)
        .sort((a, b) => a.y - b.y);

      // 找出未被阻擋的最大垂直區間
      const intervals: [number, number][] = [];
      let cursor = minY - 1;
      for (const b of blockers) {
        const bBottom = b.y - b.fontSize * 0.5;
        const bTop = b.y + b.fontSize;
        if (bBottom > cursor) {
          intervals.push([cursor, bBottom]);
        }
        cursor = Math.max(cursor, bTop);
      }
      if (maxY + 1 > cursor) {
        intervals.push([cursor, maxY + 1]);
      }

      for (const [yLow, yHigh] of intervals) {
        const spanH = yHigh - yLow;
        if (spanH < requiredHeight) continue;

        const inBand = splitItems.filter((it) => it.y >= yLow && it.y <= yHigh);
        const leftItems = inBand.filter((it) => it.x + it.width <= gx);
        const rightItems = inBand.filter((it) => it.x >= gx);

        if (leftItems.length < 2 || rightItems.length < 2) continue;

        const leftEdge = Math.max(...leftItems.map((it) => it.x + it.width));
        const rightEdge = Math.min(...rightItems.map((it) => it.x));
        const clearance = rightEdge - leftEdge;
        // 窄欄護欄（A 排除法配套）：任一側欄寬 < 3×字級者是節號／
        // 綱目編號等標籤欄（量測節號欄約 2×字級、編號欄約 1×），
        // 不是可獨立朗讀的文字欄，不得切分——否則 bible_outline／
        // slides 全類別啟用後，標籤欄會被切成「先唸全部編號」。
        // 真側欄（25% 頁寬）欄寬遠大於此門檻，不受影響。
        const leftColWidth = leftEdge - Math.min(...leftItems.map((it) => it.x));
        const rightColWidth =
          Math.max(...rightItems.map((it) => it.x + it.width)) - rightEdge;
        const minColWidth = medianFontSize * 3;

        if (
          clearance >= minGutterWidth &&
          leftColWidth >= minColWidth &&
          rightColWidth >= minColWidth
        ) {
          // 優先涵蓋最多雙欄項目與最高垂直範圍，其次才比空白溝寬度
          const score =
            (leftItems.length + rightItems.length) * 10000 +
            spanH * 10 +
            clearance;
          if (!bestGutter || score > bestGutter.score) {
            bestGutter = {
              x: (leftEdge + rightEdge) / 2,
              yLow,
              yHigh,
              clearance,
              score,
            };
          }
        }
      }
    }
  }

  if (!bestGutter) {
    return [
      ...buildHorizontalLines(splitItems, pageNumber, pageWidth, pageHeight, 0, medianFontSize, category),
      ...rotatedLines,
    ];
  }

  // 防誤判：寬字距表格／歌譜排版可能產生貫穿空白溝，透過同列欄內字距與中文延續標點驗證
  const { x: gutterX, yLow, yHigh, clearance } = bestGutter;
  const bandItems = splitItems.filter((it) => it.y >= yLow && it.y <= yHigh);
  const leftCol = bandItems.filter((it) => it.x + it.width / 2 < gutterX);
  const rightCol = bandItems.filter((it) => it.x + it.width / 2 >= gutterX);

  const yTol = 0.45 * medianFontSize;
  const intraGaps: number[] = [];
  let totalColRows = 0;
  for (const colItems of [leftCol, rightCol]) {
    const rows: { y: number; items: RawGlyph[] }[] = [];
    for (const item of colItems) {
      let target = rows.find((r) => Math.abs(r.y - item.y) <= yTol);
      if (!target) {
        target = { y: item.y, items: [] };
        rows.push(target);
      }
      target.items.push(item);
    }
    totalColRows += rows.length;
    for (const row of rows) {
      row.items.sort((a, b) => a.x - b.x);
      for (let i = 1; i < row.items.length; i++) {
        const gap = row.items[i].x - (row.items[i - 1].x + row.items[i - 1].width);
        if (gap > 0) intraGaps.push(gap);
      }
    }
  }
  const medianIntraGap = median(intraGaps);
  // 僅當多數列皆存在寬字距（如歌譜／表格）時才擋下雙欄切分，避免誤傷英文雙欄論文偶發的句間／章節號間距
  if (intraGaps.length >= totalColRows * 0.5 && medianIntraGap > clearance * 0.45) {
    return [
      ...buildHorizontalLines(splitItems, pageNumber, pageWidth, pageHeight, 0, medianFontSize, category),
      ...rotatedLines,
    ];
  }

  const leftPreviewRows = buildHorizontalLines(leftCol, pageNumber, pageWidth, pageHeight, 1, medianFontSize, category);
  const rightPreviewRows = buildHorizontalLines(rightCol, pageNumber, pageWidth, pageHeight, 2, medianFontSize, category);
  // B：左右列數各 >= 3，slides 放寬為 2（政策 twoColumnMinRowsPerSide；
  // 量測雙欄投影片每側常只有 2 條條列）
  const minRowsPerSide = policy.twoColumnMinRowsPerSide ?? 3;
  if (leftPreviewRows.length < minRowsPerSide || rightPreviewRows.length < minRowsPerSide) {
    return [
      ...buildHorizontalLines(splitItems, pageNumber, pageWidth, pageHeight, 0, medianFontSize, category),
      ...rotatedLines,
    ];
  }
  const pairedLeftRows = leftPreviewRows.filter((lRow) =>
    rightPreviewRows.some((rRow) => Math.abs(rRow.y - lRow.y) <= yTol)
  );
  const alignedContinuationRows = pairedLeftRows.filter((lRow) =>
    /[，、]$/.test(lRow.text.trimEnd())
  ).length;
  // 右欄若多數為與左欄同列的純頁碼（無點線橫排目錄），不得誤切為雙欄
  const pageNumRightRows = pairedLeftRows.filter((lRow) => {
    const rRow = rightPreviewRows.find((r) => Math.abs(r.y - lRow.y) <= yTol);
    return rRow !== undefined && TOC_TAIL_PAGE_NUM_RE.test(rRow.text.replace(/\s+/g, ''));
  }).length;
  // B：行尾逗號閘門 >= 40%→>= 50% 且配對列 >= 4 才啟用。真雙欄中文
  // 左欄行尾偶以逗號收尾（折行點隨機），配對列少時比例噪聲大，
  // 舊門檻會誤擋真雙欄；單欄被空白溝假切時左半行尾逗號比例接近
  // 全部折行，>= 50% 仍擋得住。頁碼閘門維持不變。
  if (
    pairedLeftRows.length > 0 &&
    ((pairedLeftRows.length >= 4 &&
      alignedContinuationRows / pairedLeftRows.length >= 0.5) ||
      (pairedLeftRows.length >= 2 && pageNumRightRows / pairedLeftRows.length >= 0.7))
  ) {
    return [
      ...buildHorizontalLines(splitItems, pageNumber, pageWidth, pageHeight, 0, medianFontSize, category),
      ...rotatedLines,
    ];
  }

  // 雙欄順序：跨欄頂標優先 → 左欄由上至下 → 右欄由上至下 → 跨欄底標
  // 每個區段賦予遞增的內部 subPage；左右欄正規化 X 與欄寬以修正欄內置中／縮排基準，並保留實體 Y／pageHeight 以維持頁眉頁腳 band 判定
  const topSpan = splitItems.filter((it) => it.y > yHigh);
  const bottomSpan = splitItems.filter((it) => it.y < yLow);

  const normalizeColItems = (colItems: RawGlyph[]): { items: RawGlyph[]; width: number } => {
    const pad = medianFontSize * 0.5;
    const lo = Math.min(...colItems.map((it) => it.x));
    const hi = Math.max(...colItems.map((it) => it.x + it.width));
    const baseX = Math.max(0, lo - pad);
    return {
      items: colItems.map((it) => ({ ...it, x: it.x - baseX })),
      width: Math.max(medianFontSize * 2, hi + pad - baseX),
    };
  };

  let subIdx = 0;
  const tagSubPage = (colLines: RestoredLine[]): RestoredLine[] => {
    if (colLines.length === 0) return colLines;
    const idx = subIdx++;
    for (const l of colLines) l.subPage = idx;
    return colLines;
  };

  const topLines = tagSubPage(
    buildHorizontalLines(topSpan, pageNumber, pageWidth, pageHeight, 0, medianFontSize, category)
  );
  const leftNorm = normalizeColItems(leftCol);
  const leftLines = tagSubPage(
    buildHorizontalLines(leftNorm.items, pageNumber, leftNorm.width, pageHeight, 1, medianFontSize, category)
  );
  const rightNorm = normalizeColItems(rightCol);
  const rightLines = tagSubPage(
    buildHorizontalLines(rightNorm.items, pageNumber, rightNorm.width, pageHeight, 2, medianFontSize, category)
  );
  const bottomLines = tagSubPage(
    buildHorizontalLines(bottomSpan, pageNumber, pageWidth, pageHeight, 3, medianFontSize, category)
  );

  return [...topLines, ...leftLines, ...rightLines, ...bottomLines, ...rotatedLines];
}

/**
 * §4.3.3 直排文字順序還原：
 * 依 X 座標分欄（容差 0.6 * medianFontSize），欄序由右至左（降冪），欄內由上至下（PDF Y 降冪）。
 */
export function restoreVerticalPage(
  page: PageData,
  category: DocCategory,
  isSubPage = false
): RestoredLine[] {
  const { items, pageNumber, width: pageWidth, height: pageHeight } = page;
  if (items.length === 0) return [];

  const medianFontSize = median(items.map((i) => i.fontSize)) || 12;

  // 先抽離頂/底 10% 的獨立頁碼，並過濾細小直排注音／著重號避免重複唸
  // 直排書頁眉／頁腳常位於左右邊緣（fontSize 明顯較小），先算主體字級作為邊緣判斷基準
  const bodySizeEst = median(items.map((i) => i.fontSize)) || medianFontSize;
  const bandItems: RawGlyph[] = [];
  const bodyItems: RawGlyph[] = [];
  for (const item of items) {
    const band = getBand(item.y, pageHeight);
    if ((band === 'top' || band === 'bottom') && isStandalonePageNumber(item.str, band)) {
      bandItems.push(item);
    } else if (
      item.fontSize <= medianFontSize * 0.58 &&
      BOPOMOFO_OR_EMPHASIS_RE.test(item.str)
    ) {
      continue;
    } else {
      bodyItems.push(item);
    }
  }

  const xTol = 0.6 * medianFontSize;
  const sortedByX = [...bodyItems].sort((a, b) => b.x - a.x || b.y - a.y);

  const columns: { centerX: number; items: RawGlyph[] }[] = [];
  for (const item of sortedByX) {
    let target = columns.find((c) => Math.abs(c.centerX - item.x) <= xTol);
    if (!target) {
      target = { centerX: item.x, items: [] };
      columns.push(target);
    }
    target.items.push(item);
    target.centerX =
      target.items.reduce((sum, g) => sum + g.x, 0) / target.items.length;
  }

  // 欄序：由右至左（X 降冪）
  columns.sort((a, b) => b.centerX - a.centerX);

  const colLines: RestoredLine[] = [];
  const colGaps: number[] = [];

  for (const col of columns) {
    // 欄內：由上至下（PDF Y 降冪）
    col.items.sort((a, b) => b.y - a.y);

    let text = '';
    let charWeightSum = 0;
    let boldChars = 0;
    const fontSizeWeights = new Map<number, number>();
    const colorWeights = new Map<string, number>();
    const cjkFontWeights = new Map<string, number>();
    const allFontWeights = new Map<string, number>();

    const colItemGaps: number[] = [];
    for (let gIdx = 1; gIdx < col.items.length; gIdx++) {
      const prev = col.items[gIdx - 1];
      const curr = col.items[gIdx];
      colItemGaps.push(Math.max(0, prev.y - curr.y - curr.fontSize));
    }
    const colRefFontSize = median(col.items.map((it) => it.fontSize)) || medianFontSize;
    const wideGapMask = computeWideGapMask(colItemGaps, colRefFontSize);

    for (let gIdx = 0; gIdx < col.items.length; gIdx++) {
      const g = col.items[gIdx];
      const gap = gIdx > 0 ? colItemGaps[gIdx - 1] : 0;
      text = joinTokens(
        text,
        g.str,
        gap,
        g.fontSize,
        gIdx > 0 && wideGapMask[gIdx - 1] && isTrailingPageNumber(col.items, gIdx)
      );

      const compact = g.str.replace(/\s+/g, '');
      const chars = compact.length || 1;
      charWeightSum += chars;
      const fsBucket = quantizeFontSize(g.fontSize);
      fontSizeWeights.set(fsBucket, (fontSizeWeights.get(fsBucket) ?? 0) + chars);
      if (g.color) colorWeights.set(g.color, (colorWeights.get(g.color) ?? 0) + chars);
      if (g.isBold) boldChars += chars;
      if (g.fontFamily) {
        allFontWeights.set(g.fontFamily, (allFontWeights.get(g.fontFamily) ?? 0) + chars);
        const cjkCount = (compact.match(/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/g) ?? []).length;
        if (cjkCount > 0) {
          cjkFontWeights.set(g.fontFamily, (cjkFontWeights.get(g.fontFamily) ?? 0) + cjkCount);
        }
      }
    }

    const trimmed = text.trim();
    if (!trimmed) continue;

    if (colLines.length > 0) {
      const gap = colLines[colLines.length - 1].x - col.centerX;
      if (gap > 0) colGaps.push(gap);
    }

    const topY = col.items[0].y;
    const bottomY = col.items[col.items.length - 1].y;
    const modeFontSize = pickModeKey(fontSizeWeights) ?? medianFontSize;
    const modeColor = pickModeKey(colorWeights);
    const isSmallMarginCol =
      !isSubPage &&
      pageWidth > 0 &&
      modeFontSize <= bodySizeEst * 0.85 &&
      !(isTocLeaderLine(trimmed) && !trimmed.includes('\t')) &&
      (col.centerX >= pageWidth * 0.82 || col.centerX <= pageWidth * 0.18);
    const colBand: 'top' | 'bottom' | 'middle' = isSmallMarginCol
      ? col.centerX >= pageWidth * 0.82
        ? 'top'
        : 'bottom'
      : 'middle';

    colLines.push({
      text: trimmed,
      pageNumber,
      pageWidth,
      pageHeight,
      x: col.centerX,
      y: topY,
      width: Math.max(modeFontSize, topY - bottomY + modeFontSize),
      fontSize: modeFontSize,
      fontFamily: pickDominantFontFamily(cjkFontWeights, allFontWeights),
      isBold: boldChars >= charWeightSum * 0.5,
      ...(modeColor ? { color: modeColor } : {}),
      weight: charWeightSum,
      colId: 0,
      layout: 'vertical',
      band: colBand,
      category,
      isParagraphBreak: false,
      isNoise: false,
    });
  }

  // 偵測大欄距或相較前欄突然低格（段首縮排，排除連續同樣低格的讀經／引文續欄）插入段落邊界
  const medianGap = median(colGaps) || medianFontSize * 1.5;

  for (let i = 1; i < colLines.length; i++) {
    const prev = colLines[i - 1];
    const curr = colLines[i];
    const gap = prev.x - curr.x;
    if (gap > 0) {
      const ratio = gap / Math.max(1, Math.max(prev.fontSize, curr.fontSize));
      curr.gapBeforeRatio = ratio;
      prev.gapAfterRatio = ratio;
    }
    const prevEndedSentence = STRICT_SENTENCE_END_RE.test(prev.text.trimEnd());
    const isHangingContinuation =
      !prevEndedSentence &&
      Math.abs(curr.fontSize - prev.fontSize) <= 1 &&
      prev.width >= pageHeight * 0.6;
    const isNewlyIndented =
      curr.band === 'middle' &&
      prev.band === 'middle' &&
      prev.y - curr.y >= medianFontSize * 1.2 &&
      !isHangingContinuation;
    if (gap > medianGap * 1.8 || isNewlyIndented || prev.band !== curr.band) {
      curr.isParagraphBreak = true;
    }
  }

  // 附加抽離出來的頂/底頁碼，交給 §4.3.5 標記為 noise
  const noiseLines = buildHorizontalLines(
    bandItems,
    pageNumber,
    pageWidth,
    pageHeight,
    99,
    medianFontSize,
    category
  );

  return [...colLines, ...noiseLines];
}
