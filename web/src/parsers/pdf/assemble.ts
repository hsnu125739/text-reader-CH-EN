// pdf.ts 解構階段 5 第一刀：assembleBlocks 整段純搬移（規劃 §4 階段 5）。
//
// 自 parsers/pdf.ts L 區逐字搬移，僅加上 export，註解隨程式搬；
// 專屬常數（SHORT_LINE_BREAK_RE 等綱目／投影片判定 regex）就近跟隨
// 主要使用者一併搬入，BAD_META_TITLE_RE 為編排層 metadata 判定，
// 留在 pdf/index.ts。分支順序、條件、門檻、regex 零改變；
// 內部分解（逐行分類預判／合併／切分／flush 切子函式）為後續各刀，
// 每刀獨立 commit 並以 corpus＋pdf.test 驗證零差異。
import type {
  BlockAlignment,
  BlockRole,
  DocCategory,
  StyleFingerprint,
  TextBlock,
} from '@reader/shared';
import {
  CHAPTER_HEADING_RE,
  isNavLinkLine,
  isTocHeadingLine,
  isTocLeaderLine,
} from '../../core/clean/predicates';
import {
  BIBLE_BOOK_ABBR_PATTERN,
  BIBLE_VERSE_LINE_RE,
} from '../../domain/bible';
import {
  evaluateLabelRows,
  labelBlockRole,
  matchLeadingLabel,
  type LabelKind,
  type LabelRow,
} from '../../domain/label-patterns';
import {
  getPdfLayoutPolicy,
  type PdfLayoutPolicy,
} from './layout-policy';
import {
  isStyleCompatible,
  mergeStyleFingerprints,
  quantizeFontSize,
} from '../../core/structure/style';
import type { BlockLayoutHint } from '../../core/structure/numbering';
import {
  OUTLINE_MAJOR_RE,
  OUTLINE_MID_RE,
  OUTLINE_SMALL_RE,
  HEADING_DISALLOWED_END_ALLOW_Q_RE,
  HEADING_DISALLOWED_END_RE,
  LIST_ITEM_START_RE,
  SENTENCE_END_RE,
  STRICT_SENTENCE_END_RE,
} from './constants';
import { joinLinesSmart } from './text-join';
import { lineStyleView } from './font-style';
import {
  classifyPdfHeadingRole,
  computeBodyFontSize,
  inferLineAlignment,
  resolveBlockAlignment,
} from './heading';
import type { AssembleInputLine, PageLine } from './types';

const SHORT_LINE_BREAK_RE =
  /(?:[。！？!?.:：]|[（(][^（）()]{1,24}\d[^（）()]{0,8}[）)])(?:[」』”"'）)\]]+)?$/;
const SECTION_MARKER_RE = /^[（(][一二三四五六七八九十副\d]+[）)]/;
const SLIDE_BULLET_START_RE = /^[•▪▫▸►➢➤◆◇●○■□\-–—*]\s+\S/;
const SLIDE_KEY_VALUE_START_RE = /^[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]{1,6}\s*[：:]/;
const SLIDE_VERSE_START_RE = new RegExp(
  `^(?:(?:${BIBLE_BOOK_ABBR_PATTERN})\\s*[一二三四五六七八九十百零\\d]+(?:\\s*[:：]?\\s*\\d+)|[一二三四五六七八九十]+\\s*\\d+\\s+\\S|\\d+:\\d+\\s+\\S)`
);
const ANY_TRAILING_PUNCT_RE = /[，、；：。！？,.!?;:—─━－」』”"'）)\]]$|…$/;
const SLIDE_BOLD_HEADING_MAX_LEN = 25;
const OUTLINE_SUB_RE = /^[a-zａ-ｚ](?:(?:[、，]\s*|[.．](?![A-Za-z0-9.．])\s*|,(?!\d)\s*)|\s+)\S/;
const OUTLINE_WEEKDAY_RE = /^週\s*[一二三四五六日]$/;

// ── 階段 5 第二刀：純判定輔助上移模組層 ──────────────────────────
// 以下投影片對齊判定、DraftBlock 型別與 lineToStyle 原為 assembleBlocks
// 內閉包／內部型別，本身不讀寫主迴圈狀態（僅互相呼叫與讀模組常數），
// 逐字上移（僅去縮排），呼叫端與條件、門檻零改變。狀態（current／
// pendingNoise／seq 等）仍留在主函式。

const isSlideCenteredLine = (line: PageLine): boolean => {
  if (line.pageWidth <= 0) return false;
  const centerX = line.x + line.width / 2;
  return Math.abs(centerX - line.pageWidth / 2) <= line.pageWidth * 0.08;
};

const isSlideShortStandaloneCentered = (line: PageLine): boolean => {
  if (line.pageWidth <= 0) return false;
  const compactLen = line.text.replace(/\s+/g, '').length;
  return compactLen <= 4 && line.width < line.pageWidth * 0.45 && isSlideCenteredLine(line);
};

const isSlideCenteredPair = (prev: PageLine, curr: PageLine): boolean => {
  if (prev.pageWidth <= 0 || curr.pageWidth <= 0) return false;
  if (!isSlideCenteredLine(prev) || !isSlideCenteredLine(curr)) return false;
  const prevCenter = prev.x + prev.width / 2;
  const currCenter = curr.x + curr.width / 2;
  if (Math.abs(prevCenter - currCenter) > Math.max(prev.fontSize, curr.fontSize) * 1.5) {
    return false;
  }
  // 兩行左緣緊貼且寬度明顯不同屬於左對齊而非置中
  if (
    Math.abs(prev.x - curr.x) <= Math.max(prev.fontSize, curr.fontSize) * 0.5 &&
    Math.abs(prev.width - curr.width) > prev.fontSize * 1.5
  ) {
    return false;
  }
  return true;
};

const hasSlideAlignmentShift = (prev: PageLine, curr: PageLine): boolean => {
  if (prev.pageWidth <= 0 || curr.pageWidth <= 0) return false;
  const pw = prev.pageWidth;
  // 左對齊接靠右對齊出處（例如右下角「（以弗所書生命讀經…）」）
  if (
    prev.x < pw * 0.35 &&
    curr.x - prev.x >= prev.fontSize * 3.5 &&
    curr.x + curr.width >= pw * 0.72 &&
    !isSlideCenteredLine(curr) &&
    STRICT_SENTENCE_END_RE.test(prev.text.trimEnd())
  ) {
    return true;
  }
  // 置中行與明確偏左區塊切換（寬度 >= 65% 時需左右留白對稱，避免誤傷 2 字首行縮排滿行接左對齊短行）
  const indentGap = Math.max(prev.fontSize, curr.fontSize) * 1.5;
  const isStrongCentered = (line: PageLine): boolean =>
    isSlideCenteredLine(line) &&
    (line.width < pw * 0.65 ||
      Math.abs(line.x - (pw - (line.x + line.width))) <= line.fontSize * 0.5);
  const prevCentered = isSlideCenteredLine(prev);
  const currCentered = isSlideCenteredLine(curr);
  if (isStrongCentered(prev) && !currCentered && prev.x - curr.x >= indentGap) return true;
  if (isStrongCentered(curr) && !prevCentered && curr.x - prev.x >= indentGap) return true;
  return false;
};

const isSlideExplicitItemStart = (text: string): boolean => {
  const trimmed = text.trim();
  return (
    SLIDE_BULLET_START_RE.test(trimmed) ||
    LIST_ITEM_START_RE.test(trimmed) ||
    OUTLINE_MAJOR_RE.test(trimmed) ||
    SLIDE_KEY_VALUE_START_RE.test(trimmed) ||
    BIBLE_VERSE_LINE_RE.test(trimmed) ||
    SLIDE_VERSE_START_RE.test(trimmed)
  );
};

interface DraftBlock {
  text: string;
  firstLine: PageLine;
  lastLine: PageLine;
  lines: PageLine[];
  role: BlockRole;
  pageNumber: number;
  subPage?: number;
  bodyFontSize: number;
  isCover?: boolean;
  isOutlineItem?: boolean;
  isBoldPromotedHeading?: boolean;
  isContinuingLine?: boolean;
  lastLineWasFirstIndent?: boolean;
  /** 標號段首草稿（標號歸位）：續行併入本塊至次一標號段首 */
  labelKind?: LabelKind;
}

const lineToStyle = (
  ln: PageLine,
  bodyFontSize: number,
  alignment?: BlockAlignment
): StyleFingerprint => ({
  fontSize: quantizeFontSize(ln.fontSize),
  bodyFontSize: quantizeFontSize(bodyFontSize),
  isBold: ln.isBold,
  ...(ln.color ? { color: ln.color } : {}),
  ...(ln.fontFamily ? { fontFamily: ln.fontFamily } : {}),
  ...(alignment ? { alignment } : {}),
  // 直排欄位的縮排為天頭退格（pageHeight - topY），橫排為左側 X 座標
  leftIndent:
    ln.layout === 'vertical' ? Math.max(0, ln.pageHeight - ln.y) : ln.x,
  indentStep: 2,
  ...(ln.gapBeforeRatio !== undefined ? { gapBeforeRatio: ln.gapBeforeRatio } : {}),
  ...(ln.gapAfterRatio !== undefined ? { gapAfterRatio: ln.gapAfterRatio } : {}),
  ...(ln.leadingGapRatio !== undefined ? { leadingGapRatio: ln.leadingGapRatio } : {}),
  weight: ln.weight,
  pageNumber: ln.pageNumber,
});

// ── 階段 5 第三刀：前置統計抽出（純計算，狀態留在主迴圈）──────────
// 原 assembleBlocks 開頭的逐頁／逐類別字級、粗體對比集合、綱目封面頁
// 與 (page, colId) 行長／右緣基準，整段移入 computeAssembleContext；
// 迴圈本體、統計順序與百分位門檻逐字保留，僅以回傳的 AssembleContext
// 取代原閉包變數。isLineFilled／isFirstLineIndent 同步改為吃 ctx／lines
// 的純判定函式，條件零改變。

const pageKey = (l: PageLine): number => l.virtualPage ?? l.pageNumber;

interface AssembleContext {
  pageBodySizes: Map<number, number>;
  categoryBodySizes: Map<DocCategory, number>;
  slidePageHasBoldContrast: Set<number>;
  physicalPageHasBoldContrast: Set<number>;
  firstOutlinePage: number | undefined;
  colRefLen: Map<string, number>;
  colRightEdge: Map<string, number>;
}

function computeAssembleContext(
  lines: AssembleInputLine[],
  pageCategories?: Record<number, DocCategory>
): AssembleContext {
  const pageBodySizes = new Map<number, number>();
  const categoryBodySizes = new Map<DocCategory, number>();
  const byPage = new Map<number, PageLine[]>();
  const byCategory = new Map<DocCategory, PageLine[]>();

  for (const line of lines) {
    if (line.isNoise) continue;
    const pKey = pageKey(line);
    let pArr = byPage.get(pKey);
    if (!pArr) {
      pArr = [];
      byPage.set(pKey, pArr);
    }
    pArr.push(line);

    if (pageCategories) {
      let cArr = byCategory.get(line.category);
      if (!cArr) {
        cArr = [];
        byCategory.set(line.category, cArr);
      }
      cArr.push(line);
    }
  }

  const slidePageHasBoldContrast = new Set<number>();
  const physicalPageHasBoldContrast = new Set<number>();
  for (const [pageNum, pageLines] of byPage) {
    const pagePolicy = getPdfLayoutPolicy(pageLines[0].category);
    if (pagePolicy.perPageHeadingScale) {
      pageBodySizes.set(pageNum, computeBodyFontSize(pageLines));
    }
    if (pagePolicy.styleAwareSlideMerge) {
      const hasBold = pageLines.some((l) => l.isBold);
      const hasRegular = pageLines.some((l) => !l.isBold);
      if (hasBold && hasRegular) {
        slidePageHasBoldContrast.add(pageNum);
      }
    }
  }
  const physBoldState = new Map<number, { bold: boolean; regular: boolean }>();
  for (const line of lines) {
    if (line.isNoise) continue;
    let st = physBoldState.get(line.pageNumber);
    if (!st) {
      st = { bold: false, regular: false };
      physBoldState.set(line.pageNumber, st);
    }
    if (line.isBold) st.bold = true;
    else st.regular = true;
  }
  for (const [pNum, st] of physBoldState) {
    if (st.bold && st.regular) physicalPageHasBoldContrast.add(pNum);
  }
  if (pageCategories) {
    for (const [cat, catLines] of byCategory) {
      categoryBodySizes.set(cat, computeBodyFontSize(catLines));
    }
  }

  const firstOutlineCandidate = lines.find(
    (l) => !l.isNoise && l.category === 'bible_outline'
  )?.pageNumber;
  // 僅當第 1 頁即為綱目（或明確逐頁混排切換至綱目）時視為封面，避免分段解析第 11–20 頁誤判第 11 頁為封面
  const firstOutlinePage =
    firstOutlineCandidate === 1 || pageCategories ? firstOutlineCandidate : undefined;

  // 計算每種 (page, colId) 的行長基準（第 75 百分位）與右緣基準（第 85 百分位）
  const colLengths = new Map<string, number[]>();
  const colRightEdges = new Map<string, number[]>();
  for (const line of lines) {
    if (line.isNoise || line.layout !== 'horizontal') continue;
    const key = `${pageKey(line)}:${line.colId}`;
    let arr = colLengths.get(key);
    if (!arr) {
      arr = [];
      colLengths.set(key, arr);
    }
    arr.push(line.text.length);
    if (line.width > 0) {
      let edges = colRightEdges.get(key);
      if (!edges) {
        edges = [];
        colRightEdges.set(key, edges);
      }
      edges.push(line.x + line.width);
    }
  }

  const colRefLen = new Map<string, number>();
  for (const [key, arr] of colLengths) {
    const sorted = [...arr].sort((a, b) => a - b);
    const p75 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.75))];
    colRefLen.set(key, p75);
  }

  const colRightEdge = new Map<string, number>();
  for (const [key, arr] of colRightEdges) {
    const sorted = [...arr].sort((a, b) => a - b);
    const p85 = sorted[Math.floor((sorted.length - 1) * 0.85)];
    colRightEdge.set(key, p85);
  }

  return {
    pageBodySizes,
    categoryBodySizes,
    slidePageHasBoldContrast,
    physicalPageHasBoldContrast,
    firstOutlinePage,
    colRefLen,
    colRightEdge,
  };
}

const isLineFilled = (ctx: AssembleContext, line: PageLine): boolean => {
  if (line.layout === 'vertical') return true;
  const key = `${pageKey(line)}:${line.colId}`;
  const rightEdge = ctx.colRightEdge.get(key);
  if (rightEdge !== undefined && line.width > 0) {
    return line.x + line.width >= rightEdge - Math.max(line.fontSize * 2.5, 22);
  }
  const refLen = ctx.colRefLen.get(key) ?? 0;
  return refLen === 0 || line.text.length >= refLen * 0.78;
};

const isFirstLineIndent = (lines: AssembleInputLine[], idx: number): boolean => {
  const line = lines[idx];
  if (line.isNoise || line.layout !== 'horizontal') return false;
  // 若與前一行左緣相同，表示仍在同一段落或清單折行中
  for (let j = idx - 1; j >= 0; j--) {
    const prev = lines[j];
    if (prev.isNoise) continue;
    if (pageKey(prev) !== pageKey(line) || prev.colId !== line.colId) break;
    if (Math.abs(prev.x - line.x) <= line.fontSize * 0.5) return false;
    break;
  }
  // 下一行須為同字級非綱目折行且左緣明顯更靠左，才視為中文段首縮排
  for (let j = idx + 1; j < lines.length; j++) {
    const next = lines[j];
    if (next.isNoise) continue;
    if (pageKey(next) !== pageKey(line) || next.colId !== line.colId) return false;
    if (Math.abs(next.fontSize - line.fontSize) > 1.2) return false;
    const nextTrimmed = next.text.trim();
    if (
      OUTLINE_MAJOR_RE.test(nextTrimmed) ||
      OUTLINE_MID_RE.test(nextTrimmed) ||
      OUTLINE_SMALL_RE.test(nextTrimmed) ||
      OUTLINE_SUB_RE.test(nextTrimmed) ||
      BIBLE_VERSE_LINE_RE.test(nextTrimmed)
    ) {
      return false;
    }
    const indentDelta = line.x - next.x;
    return indentDelta >= line.fontSize * 1.1 && indentDelta <= line.fontSize * 3.5;
  }
  return false;
};

// ── 階段 5 第四刀：累積器 flush 的區塊建構抽出（純建構）────────────
// emitNoise／flush 原地建構 TextBlock 與 hint 的邏輯（noise/toc 角色、
// flush 時標題字數上限、章標題升格與同指紋敘事短句抑制、style 合併）
// 整段移入 buildNoiseBlock／buildFlushedBlock，條件與門檻逐字保留。
// 狀態仍留在主函式：seq 由呼叫端以 seq + 1 傳入、建構成功（非空文字）
// 才遞增，與原「空文字不佔序號」一致；current／pendingNoise 的清空與
// blocks／hintsById 的寫入亦留在主函式。原 flush 內兩次
// findNextContentLine(curLineIdx) 為同一純掃描，改由呼叫端傳入一次。

interface BuiltBlock {
  block: TextBlock;
  hint?: BlockLayoutHint;
}

function buildNoiseBlock(
  noiseLine: PageLine,
  seq: number,
  bodySize: number
): BuiltBlock | null {
  const text = noiseLine.text.trim();
  if (!text) return null;
  const role: BlockRole =
    isTocLeaderLine(text) && (noiseLine.band === 'middle' || !text.includes('\t'))
      ? 'toc'
      : 'noise';
  const displayText = role === 'toc' ? text : text.replace(/\t+/g, ' ');
  const id = `b-${String(seq).padStart(3, '0')}`;
  const style = mergeStyleFingerprints([
    lineToStyle(noiseLine, bodySize, inferLineAlignment(noiseLine)),
  ]);
  const block: TextBlock = {
    id,
    order: seq - 1,
    role,
    ruleRole: role,
    text: displayText,
    pageNumber: noiseLine.pageNumber,
    ...(noiseLine.subPage !== undefined ? { subPage: noiseLine.subPage } : {}),
    skipped: true,
    ...(style ? { style } : {}),
  };
  return { block, ...(style ? { hint: { ...style } } : {}) };
}

function buildFlushedBlock(
  current: DraftBlock,
  seq: number,
  blocks: readonly TextBlock[],
  nextLine: PageLine | undefined
): BuiltBlock | null {
  const text = current.text.trim();
  if (!text) return null;
  const currentPolicy = getPdfLayoutPolicy(current.lastLine.category);
  // 若為合併後的多行短標題，再確認一次字數上限（經文綱目模式保留大點／中點／小點層級）
  const baseRole: BlockRole =
    !currentPolicy.bibleOutlineMode &&
    current.role !== 'body' &&
    current.role !== 'noise' &&
    text.length > 60
      ? 'body'
      : current.role;
  // 獨立成塊且符合章標題格式的同字級短行升格為 heading（但抑制與相鄰同指紋正常行距正文相接的敘事短句，如「第四節以『然而神』開頭」）
  const nextLineForFlush = nextLine;
  const matchesSameStyleProse = (nb: PageLine | undefined, gapRatio: number | undefined): boolean => {
    if (!nb || nb.isNoise || nb.pageNumber !== current.pageNumber || nb.layout !== current.firstLine.layout) {
      return false;
    }
    if (gapRatio !== undefined && gapRatio > 2.0) return false;
    const nbText = nb.text.trim();
    if (nbText.length <= 40 && !STRICT_SENTENCE_END_RE.test(nbText)) return false;
    return isStyleCompatible(lineStyleView(current.firstLine), lineStyleView(nb), {
      fontSizeTol: Math.max(0.8, current.bodyFontSize * 0.08),
    });
  };
  const isEmbeddedProseChapterRef =
    current.firstLine.fontSize < current.bodyFontSize * 1.08 &&
    (matchesSameStyleProse(nextLineForFlush, current.lastLine.gapAfterRatio) ||
      (blocks.length > 0 &&
        blocks[blocks.length - 1].pageNumber === current.pageNumber &&
        blocks[blocks.length - 1].role === 'body' &&
        (current.firstLine.gapBeforeRatio ?? Infinity) <= 2.0 &&
        isStyleCompatible(lineStyleView(current.firstLine), blocks[blocks.length - 1].style, {
          fontSizeTol: Math.max(0.8, current.bodyFontSize * 0.08),
        })));
  const finalRole: BlockRole =
    baseRole === 'body' &&
    !currentPolicy.bibleOutlineMode &&
    !isEmbeddedProseChapterRef &&
    text.length <= 60 &&
    !HEADING_DISALLOWED_END_RE.test(text) &&
    CHAPTER_HEADING_RE.test(text)
      ? 'heading'
      : baseRole;
  const id = `b-${String(seq).padStart(3, '0')}`;
  const alignment = resolveBlockAlignment(
    current.firstLine,
    current.lastLine,
    nextLine,
    current.bodyFontSize
  );
  const mergedStyle = mergeStyleFingerprints(
    current.lines.map((ln, idx) =>
      lineToStyle(ln, current.bodyFontSize, idx === 0 ? alignment : undefined)
    )
  );
  const style: StyleFingerprint | undefined = mergedStyle
    ? {
        ...mergedStyle,
        ...(current.isCover ? { explicitHeadingLevel: 1 } : {}),
      }
    : undefined;
  const displayText = finalRole === 'toc' ? text : text.replace(/\t+/g, ' ');
  const block: TextBlock = {
    id,
    order: seq - 1,
    role: finalRole,
    ruleRole: finalRole,
    text: displayText,
    pageNumber: current.pageNumber,
    ...(current.subPage !== undefined ? { subPage: current.subPage } : {}),
    skipped: finalRole === 'noise',
    ...(style ? { style } : {}),
  };
  return {
    block,
    hint: {
      ...(style ?? {}),
      ...(current.isContinuingLine ? { isContinuingLine: true } : {}),
      pageNumber: current.pageNumber,
    },
  };
}

// ── 階段 5 第五刀：綱目逐行分類預判與續接決策抽出（純判斷）────────
// bible_outline 分支的逐行預判（cover／weekday／verse／大中小點／
// 同字級續行）與續接決策（canContinue）整段移出，分支順序、條件、
// 門檻與 regex 逐字保留。inOutlineCover 狀態仍留在主迴圈：以參數傳入
// 目前值、回傳更新後的值（離開封面的判定時機在函式內與原地相同，
// 仍在 isCoverLine 判定之前），主迴圈寫回後才進行累積器操作。

interface OutlineLineClass {
  lineRole: BlockRole;
  isCoverLine: boolean;
  isOutlineItem: boolean;
  isItemStart: boolean;
  isContinuingSameFont: boolean;
  inOutlineCover: boolean;
}

function classifyOutlineLine(
  ctx: AssembleContext,
  line: PageLine,
  current: DraftBlock | null,
  categoryBaseSize: number,
  firstLineIndent: boolean,
  firstOutlinePage: number | undefined,
  inOutlineCover: boolean
): OutlineLineClass {
  const trimmed = line.text.trim();
  // 標號歸位：窄欄歸位後併入行首的裸節號（2:7 …）同屬 verse 段首，
  // 強制切塊＋verse 角色；note/question 行首同為段首（body）
  const leadingLabel = matchLeadingLabel(trimmed);
  const isVerseStart =
    BIBLE_VERSE_LINE_RE.test(trimmed) || leadingLabel?.kind === 'verse';
  const isLabelStart =
    leadingLabel !== null && leadingLabel.kind !== 'outline';
  const isWeekday = OUTLINE_WEEKDAY_RE.test(trimmed);
  const isOutlineSize = !isVerseStart && line.fontSize >= categoryBaseSize * 0.98;
  const isContinuingSameFont: boolean = Boolean(
    current &&
      !line.isParagraphBreak &&
      !firstLineIndent &&
      !OUTLINE_WEEKDAY_RE.test(current.text.trim()) &&
      (line.x > current.lastLine.x - line.fontSize * 0.8 ||
        (current.lastLineWasFirstIndent &&
          current.lastLine.x - line.x <= line.fontSize * 3.5)) &&
      !(!isLineFilled(ctx, current.lastLine) && SHORT_LINE_BREAK_RE.test(current.lastLine.text.trimEnd())) &&
      !SENTENCE_END_RE.test(current.text.trimEnd()) &&
      Math.abs(line.fontSize - current.lastLine.fontSize) <= 1.0
  );
  const isMajorStart: boolean =
    isOutlineSize &&
    OUTLINE_MAJOR_RE.test(trimmed) &&
    (!isContinuingSameFont || !/^[壹貳參叁肆伍陸柒捌玖拾]+[，,]/.test(trimmed));
  const isMidStart: boolean = isOutlineSize && !isContinuingSameFont && OUTLINE_MID_RE.test(trimmed);
  const isSmallStart: boolean = isOutlineSize && !isContinuingSameFont && OUTLINE_SMALL_RE.test(trimmed);
  const isSubStart: boolean = isOutlineSize && !isContinuingSameFont && OUTLINE_SUB_RE.test(trimmed);

  if (
    isVerseStart ||
    isMajorStart ||
    isWeekday ||
    trimmed.length > 40 ||
    STRICT_SENTENCE_END_RE.test(trimmed)
  ) {
    inOutlineCover = false;
  }

  const isCenteredShortCover =
    line.subPage === undefined &&
    line.x >= line.pageWidth * 0.12 &&
    Math.abs(line.x + line.width / 2 - line.pageWidth / 2) <= line.pageWidth * 0.15 &&
    trimmed.length <= 40 &&
    !STRICT_SENTENCE_END_RE.test(trimmed) &&
    !isWeekday;
  const isCoverLine: boolean =
    inOutlineCover &&
    line.pageNumber === firstOutlinePage &&
    (line.fontSize >= categoryBaseSize * 1.15 || isCenteredShortCover);
  const isItemStart =
    isCoverLine ||
    isWeekday ||
    isVerseStart ||
    isLabelStart ||
    isMajorStart ||
    isMidStart ||
    isSmallStart ||
    isSubStart ||
    firstLineIndent;

  let lineRole: BlockRole = 'body';
  if (isCoverLine || isWeekday) lineRole = 'heading';
  else if (isVerseStart) lineRole = 'verse';
  const isOutlineItem: boolean = isMajorStart || isMidStart || isSmallStart || isSubStart;

  return {
    lineRole,
    isCoverLine,
    isOutlineItem,
    isItemStart,
    isContinuingSameFont,
    inOutlineCover,
  };
}

function canContinueOutlineDraft(
  ctx: AssembleContext,
  current: DraftBlock,
  line: PageLine,
  isItemStart: boolean,
  categoryBaseSize: number,
  firstLineIndent: boolean
): boolean {
  const prevLine = current.lastLine;
  const sameFont =
    Math.abs(line.fontSize - prevLine.fontSize) <= Math.max(1.2, categoryBaseSize * 0.12);
  const prevLineFilled = isLineFilled(ctx, prevLine);
  const prevEndedBlock =
    !prevLineFilled && SHORT_LINE_BREAK_RE.test(prevLine.text.trimEnd());
  const isHeadingToBodyBreak =
    (current.role === 'heading' || current.isOutlineItem) &&
    (line.isParagraphBreak || firstLineIndent);
  const withinLimit =
    current.role === 'body' ||
    current.role === 'verse' ||
    current.text.length + line.text.length <= 320;
  const canContinue =
    !isItemStart &&
    !current.isCover &&
    !isHeadingToBodyBreak &&
    sameFont &&
    !prevEndedBlock &&
    !line.isParagraphBreak &&
    withinLimit;

  return canContinue;
}

// ── 階段 5 第六刀：noise 跨越與 heading 分類預判抽出（純判斷）──────
// noise 行是否可跨越接續（歌譜和弦行／頁眉頁腳橋接）與非綱目行角色
// 預判（classifyPdfHeadingRole＋投影片粗體升格）整段移出，條件、
// 門檻與 policy 分支順序逐字保留；pendingNoise／current 狀態仍留在
// 主迴圈。findNextContentLine 同步上移為吃 lines 的純掃描。

const findNextContentLine = (
  lines: AssembleInputLine[],
  fromIdx: number
): PageLine | undefined => {
  for (let k = fromIdx; k < lines.length; k++) {
    if (!lines[k].isNoise) return lines[k];
  }
  return undefined;
};

function canBridgeNoiseLine(
  ctx: AssembleContext,
  policy: PdfLayoutPolicy,
  line: PageLine,
  current: DraftBlock | null
): boolean {
  const isHardBoundaryNoise = isNavLinkLine(line.text) || isTocLeaderLine(line.text);
  // 歌譜的和弦行位於頁中（middle band），需跨和弦接回斷行歌詞；其他類別僅跨頁眉／頁腳／頁碼
  const isBridgeableNoiseBand =
    policy.splitOnSectionMarkers || line.band === 'top' || line.band === 'bottom';
  // 原為 if 條件（含 current && 短路），回傳 boolean 需 Boolean 包裹，真值判定不變
  return Boolean(
    !isHardBoundaryNoise &&
    isBridgeableNoiseBand &&
    policy.mergeAcrossNoise &&
    current &&
    current.lastLine.category === line.category &&
    (current.role === 'body' || (policy.bibleOutlineMode && !current.isCover)) &&
    (isLineFilled(ctx, current.lastLine) ||
      (policy.splitOnSectionMarkers && !STRICT_SENTENCE_END_RE.test(current.text.trimEnd()))));
}

function classifyAssembleLineRole(
  ctx: AssembleContext,
  policy: PdfLayoutPolicy,
  lines: AssembleInputLine[],
  lineIdx: number,
  line: PageLine,
  effectiveBodySize: number
): { lineRole: BlockRole; isBoldPromotedHeading: boolean } {
  let prevNonNoise: PageLine | undefined;
  for (let k = lineIdx - 1; k >= 0; k--) {
    if (!lines[k].isNoise) {
      prevNonNoise = lines[k];
      break;
    }
  }
  const nextNonNoise = findNextContentLine(lines, lineIdx + 1);
  let lineRole = classifyPdfHeadingRole(
    line,
    effectiveBodySize,
    Boolean(policy.allowQuestionHeading),
    prevNonNoise,
    nextNonNoise,
    ctx.physicalPageHasBoldContrast.has(line.pageNumber)
  );
  let isBoldPromotedHeading = false;
  if (
    policy.styleAwareSlideMerge &&
    lineRole === 'body' &&
    line.isBold &&
    ctx.slidePageHasBoldContrast.has(pageKey(line))
  ) {
    const trimmedLine = line.text.trim();
    if (
      trimmedLine.length > 0 &&
      trimmedLine.length <= SLIDE_BOLD_HEADING_MAX_LEN &&
      !HEADING_DISALLOWED_END_ALLOW_Q_RE.test(trimmedLine)
    ) {
      lineRole = 'heading';
      isBoldPromotedHeading = true;
    }
  }

  return { lineRole, isBoldPromotedHeading };
}

// ── 階段 5 第七刀：合併／切分決策抽出（純判斷，policy 分支）────────
// 標題類合併決策（同角色／同字體／長度上限／投影片阻擋）與正文合併
// 決策（styleAwareSlideMerge 投影片分支與一般滿行折行分支）整段移出，
// 分支順序、條件、門檻逐字保留。共用預判（sameFontStyle／sameFlow／
// isTocOrChapterBoundary／alignmentShift／hadPendingNoise）仍在主迴圈
// 計算後傳入；累積器寫入（join／flush／新 DraftBlock）留在主迴圈。

function decideHeadingMerge(
  policy: PdfLayoutPolicy,
  current: DraftBlock,
  line: PageLine,
  lineRole: BlockRole,
  isBoldPromotedHeading: boolean,
  isSectionStart: boolean,
  isTocOrChapterBoundary: boolean,
  hadPendingNoise: boolean,
  alignmentShift: boolean,
  sameFontStyle: boolean
): boolean {
  const prevLine = current.lastLine;
  const headingMaxLen =
    current.isBoldPromotedHeading || isBoldPromotedHeading ? SLIDE_BOLD_HEADING_MAX_LEN : 60;
  const blockedSlideHeadingMerge =
    Boolean(policy.styleAwareSlideMerge) &&
    (isSlideExplicitItemStart(line.text) ||
      isSlideShortStandaloneCentered(prevLine) ||
      isSlideShortStandaloneCentered(line));
  return (
    !isSectionStart &&
    !isTocOrChapterBoundary &&
    !hadPendingNoise &&
    !alignmentShift &&
    !blockedSlideHeadingMerge &&
    current.role === lineRole &&
    sameFontStyle &&
    (current.role !== 'heading' ||
      (Math.abs(line.fontSize - prevLine.fontSize) <= 0.6 &&
        !LIST_ITEM_START_RE.test(line.text.trim()))) &&
    !line.isParagraphBreak &&
    pageKey(line) === pageKey(prevLine) &&
    current.text.length + line.text.length <= headingMaxLen
  );
}

function decideBodyMerge(
  ctx: AssembleContext,
  policy: PdfLayoutPolicy,
  current: DraftBlock,
  line: PageLine,
  firstLineIndent: boolean,
  isTocOrChapterBoundary: boolean,
  hadPendingNoise: boolean,
  alignmentShift: boolean,
  sameFlow: boolean,
  sameFontStyle: boolean
): { shouldMerge: boolean; joinWithSpace: boolean } {
  const prevLine = current.lastLine;
  // 正文智慧斷行合併（滿行折行即使行尾遇句號／分號／冒號仍續接；短行結尾或段首縮排才換段）
  const isHyphenWrap =
    /[A-Za-z]-$/.test(prevLine.text.trimEnd()) && /^[a-z]/.test(line.text.trimStart());
  const prevLineFilled = isLineFilled(ctx, prevLine);
  const prevEndedSentence = STRICT_SENTENCE_END_RE.test(prevLine.text.trimEnd());

  const isListStart =
    LIST_ITEM_START_RE.test(line.text.trim()) || isTocOrChapterBoundary;
  const canBridgeNoise =
    policy.mergeAcrossNoise &&
    hadPendingNoise &&
    (policy.splitOnSectionMarkers
      ? !prevEndedSentence
      : !line.isParagraphBreak && (isHyphenWrap || prevLineFilled));

  let shouldMerge = false;
  let joinWithSpace = false;

  if (policy.styleAwareSlideMerge) {
    const sameSlidePage = pageKey(line) === pageKey(prevLine);
    const centeredPair = sameSlidePage && isSlideCenteredPair(prevLine, line);
    const isLeftParagraphIndent = !centeredPair && firstLineIndent;
    const blocked =
      !sameSlidePage ||
      hadPendingNoise ||
      line.isParagraphBreak ||
      isLeftParagraphIndent ||
      isSlideExplicitItemStart(line.text) ||
      isSlideShortStandaloneCentered(prevLine) ||
      isSlideShortStandaloneCentered(line) ||
      alignmentShift;

    if (!blocked && sameFlow && sameFontStyle) {
      if (centeredPair) {
        shouldMerge = !prevEndedSentence;
        if (
          shouldMerge &&
          prevLine.width < prevLine.pageWidth * 0.72 &&
          !ANY_TRAILING_PUNCT_RE.test(prevLine.text.trimEnd())
        ) {
          joinWithSpace = true;
        }
      } else {
        // 左對齊與懸掛縮排續行：未以句末強標點結尾，或已近滿行折行
        shouldMerge = isHyphenWrap || !prevEndedSentence || prevLineFilled;
      }
    }
  } else {
    const crossPageSentenceEnd =
      pageKey(line) !== pageKey(prevLine) && prevEndedSentence;
    shouldMerge =
      !isListStart &&
      !firstLineIndent &&
      !alignmentShift &&
      !crossPageSentenceEnd &&
      sameFlow &&
      sameFontStyle &&
      (hadPendingNoise
        ? canBridgeNoise
        : !policy.preserveShortLines &&
          !line.isParagraphBreak &&
          (isHyphenWrap || prevLineFilled));
  }

  return { shouldMerge, joinWithSpace };
}

/**
 * §4.3.6 智慧斷行合併、英文行尾連字號修復與標題區塊輸出。
 */
export function assembleBlocks(
  lines: AssembleInputLine[],
  bodySize: number,
  fallbackCategory: DocCategory,
  pageCategories?: Record<number, DocCategory>
): { blocks: TextBlock[]; hintsById: Map<string, BlockLayoutHint> } {
  const ctx = computeAssembleContext(lines, pageCategories);
  const { pageBodySizes, categoryBodySizes, firstOutlinePage } = ctx;

  // 標號歸位認定（組裝層）：行首標號行（verse/note/question）同 kind
  // ≥2＋右側正文比例閘門通過者，段首強制切塊、續行併入同塊；
  // sheet_music 政策關閉者不認定。outline 交編號結構，不在此切。
  const passedLabelKinds = ((): Set<LabelKind> => {
    const rows: LabelRow[] = [];
    let currentRow: { label: NonNullable<ReturnType<typeof matchLeadingLabel>>; content: string } | null =
      null;
    for (const l of lines) {
      if (l.isNoise) continue;
      const leading = getPdfLayoutPolicy(l.category).fixCenteredTableLabels
        ? matchLeadingLabel(l.text)
        : null;
      if (leading && leading.kind !== 'outline') {
        currentRow = { label: leading, content: leading.rest };
        rows.push(currentRow);
      } else if (currentRow) {
        currentRow.content += l.text;
      }
    }
    return evaluateLabelRows(rows);
  })();
  const labelStartKind = (l: PageLine): LabelKind | undefined => {
    if (!getPdfLayoutPolicy(l.category).fixCenteredTableLabels) return undefined;
    const leading = matchLeadingLabel(l.text);
    return leading && leading.kind !== 'outline' && passedLabelKinds.has(leading.kind)
      ? leading.kind
      : undefined;
  };

  const blocks: TextBlock[] = [];
  const hintsById = new Map<string, BlockLayoutHint>();
  let seq = 0;

  let current: DraftBlock | null = null;
  let pendingNoise: PageLine[] = [];
  let inOutlineCover = false;
  let outlineCoverInitialized = false;

  const emitNoise = (noiseLine: PageLine) => {
    const built = buildNoiseBlock(noiseLine, seq + 1, bodySize);
    if (!built) return;
    seq++;
    blocks.push(built.block);
    if (built.hint) hintsById.set(built.block.id, built.hint);
  };

  const emitPendingNoise = () => {
    if (pendingNoise.length > 0) {
      for (const n of pendingNoise) emitNoise(n);
      pendingNoise = [];
    }
  };

  let curLineIdx = 0;
  const flush = () => {
    if (current) {
      const built = buildFlushedBlock(
        current,
        seq + 1,
        blocks,
        findNextContentLine(lines, curLineIdx)
      );
      if (built) {
        seq++;
        blocks.push(built.block);
        if (built.hint) hintsById.set(built.block.id, built.hint);
      }
      current = null;
    }
    emitPendingNoise();
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    curLineIdx = lineIdx;
    const line = lines[lineIdx];
    const policy = getPdfLayoutPolicy(line.category);

    if (line.isNoise) {
      if (canBridgeNoiseLine(ctx, policy, line, current)) {
        pendingNoise.push(line);
      } else {
        flush();
        emitNoise(line);
      }
      continue;
    }

    const categoryBaseSize: number = categoryBodySizes.get(line.category) ?? bodySize;

    // 禁止跨類別合併區塊，確保各頁專屬規則完全獨立
    if (current && current.lastLine.category !== line.category) {
      flush();
    }

    const firstLineIndent = isFirstLineIndent(lines, lineIdx);

    if (policy.bibleOutlineMode) {
      if (!outlineCoverInitialized) {
        inOutlineCover = line.pageNumber === firstOutlinePage;
        outlineCoverInitialized = true;
      }
      const outline = classifyOutlineLine(
        ctx,
        line,
        current,
        categoryBaseSize,
        firstLineIndent,
        firstOutlinePage,
        inOutlineCover
      );
      inOutlineCover = outline.inOutlineCover;
      const { lineRole, isCoverLine, isOutlineItem, isContinuingSameFont } = outline;

      if (!current) {
        current = {
          text: line.text,
          firstLine: line,
          lastLine: line,
          lines: [line],
          role: lineRole,
          pageNumber: line.pageNumber,
          ...(line.subPage !== undefined ? { subPage: line.subPage } : {}),
          bodyFontSize: categoryBaseSize,
          isCover: isCoverLine,
          isOutlineItem,
          isContinuingLine: isContinuingSameFont,
          lastLineWasFirstIndent: firstLineIndent,
        };
        continue;
      }

      if (
        canContinueOutlineDraft(
          ctx,
          current,
          line,
          outline.isItemStart,
          categoryBaseSize,
          firstLineIndent
        )
      ) {
        emitPendingNoise();
        current.text = joinLinesSmart(current.text, line.text);
        current.lastLine = line;
        current.lines.push(line);
        current.lastLineWasFirstIndent = false;
      } else {
        flush();
        current = {
          text: line.text,
          firstLine: line,
          lastLine: line,
          lines: [line],
          role: lineRole,
          pageNumber: line.pageNumber,
          ...(line.subPage !== undefined ? { subPage: line.subPage } : {}),
          bodyFontSize: categoryBaseSize,
          isCover: isCoverLine,
          isOutlineItem,
          isContinuingLine: isContinuingSameFont,
          lastLineWasFirstIndent: firstLineIndent,
        };
      }
      continue;
    }

    const effectiveBodySize =
      policy.perPageHeadingScale
        ? (pageBodySizes.get(pageKey(line)) ?? categoryBaseSize)
        : categoryBaseSize;
    const classified = classifyAssembleLineRole(
      ctx,
      policy,
      lines,
      lineIdx,
      line,
      effectiveBodySize
    );
    const isBoldPromotedHeading = classified.isBoldPromotedHeading;
    const startKind = labelStartKind(line);
    const lineRole = startKind ? labelBlockRole(startKind) : classified.lineRole;
    if (!current) {
      current = {
        text: line.text,
        firstLine: line,
        lastLine: line,
        lines: [line],
        role: lineRole,
        pageNumber: line.pageNumber,
        ...(line.subPage !== undefined ? { subPage: line.subPage } : {}),
        bodyFontSize: effectiveBodySize,
        isBoldPromotedHeading,
        ...(startKind ? { labelKind: startKind } : {}),
      };
      continue;
    }

    const prevLine = current.lastLine;
    const isSectionStart =
      policy.splitOnSectionMarkers && SECTION_MARKER_RE.test(line.text.trim());
    const hadPendingNoise = pendingNoise.length > 0;
    const sameFontStyle = isStyleCompatible(lineStyleView(prevLine), lineStyleView(line), {
      fontSizeTol: Math.max(1.5, categoryBaseSize * 0.12),
    });
    const sameFlow =
      line.layout === prevLine.layout &&
      (line.layout === 'vertical'
        ? line.band === 'middle' && prevLine.band === 'middle'
        : true) &&
      (pageKey(line) === pageKey(prevLine) ? line.colId === prevLine.colId : true);

    // 標題、目錄標題、章節條目、段首標記與正文不合併（允許同字級章標題自身折行續接）
    const isTocOrChapterBoundary =
      isTocHeadingLine(current.text) ||
      isTocHeadingLine(line.text) ||
      CHAPTER_HEADING_RE.test(line.text.trim()) ||
      (CHAPTER_HEADING_RE.test(current.text.trim()) &&
        (current.role !== 'heading' || lineRole !== 'heading'));
    const alignmentShift = hasSlideAlignmentShift(prevLine, line);

    // 標號段首強制切塊：不與前塊黏連（不掛前塊尾端）；標號草稿的
    // 續行（折行）併入同塊，至次一標號段首或段落邊界為止
    if (startKind) {
      flush();
      current = {
        text: line.text,
        firstLine: line,
        lastLine: line,
        lines: [line],
        role: lineRole,
        pageNumber: line.pageNumber,
        ...(line.subPage !== undefined ? { subPage: line.subPage } : {}),
        bodyFontSize: effectiveBodySize,
        labelKind: startKind,
      };
      continue;
    }
    if (current.labelKind && lineRole === 'body' && !isSectionStart) {
      // firstLineIndent 以標號行左緣為基準會誤判續行縮排，標號
      // 草稿續行不計此項，改由滿行／段落邊界判定
      const { shouldMerge, joinWithSpace } = decideBodyMerge(
        ctx,
        policy,
        current,
        line,
        false,
        isTocOrChapterBoundary,
        hadPendingNoise,
        alignmentShift,
        sameFlow,
        sameFontStyle
      );
      if (shouldMerge) {
        emitPendingNoise();
        current.text = joinWithSpace
          ? `${current.text.trimEnd()} ${line.text.trimStart()}`
          : joinLinesSmart(current.text, line.text);
        current.lastLine = line;
        current.lines.push(line);
        if (line.subPage !== undefined && line.pageNumber === current.pageNumber) {
          current.subPage = line.subPage;
        }
      } else {
        flush();
        current = {
          text: line.text,
          firstLine: line,
          lastLine: line,
          lines: [line],
          role: lineRole,
          pageNumber: line.pageNumber,
          ...(line.subPage !== undefined ? { subPage: line.subPage } : {}),
          bodyFontSize: effectiveBodySize,
        };
      }
      continue;
    }

    if (current.role !== 'body' || lineRole !== 'body' || isSectionStart) {
      if (
        decideHeadingMerge(
          policy,
          current,
          line,
          lineRole,
          isBoldPromotedHeading,
          isSectionStart,
          isTocOrChapterBoundary,
          hadPendingNoise,
          alignmentShift,
          sameFontStyle
        )
      ) {
        current.text = joinLinesSmart(current.text, line.text);
        current.lastLine = line;
        current.lines.push(line);
      } else {
        flush();
        current = {
          text: line.text,
          firstLine: line,
          lastLine: line,
          lines: [line],
          role: lineRole,
          pageNumber: line.pageNumber,
          ...(line.subPage !== undefined ? { subPage: line.subPage } : {}),
          bodyFontSize: effectiveBodySize,
          isBoldPromotedHeading,
        };
      }
      continue;
    }

    const { shouldMerge, joinWithSpace } = decideBodyMerge(
      ctx,
      policy,
      current,
      line,
      firstLineIndent,
      isTocOrChapterBoundary,
      hadPendingNoise,
      alignmentShift,
      sameFlow,
      sameFontStyle
    );

    if (shouldMerge) {
      emitPendingNoise();
      current.text = joinWithSpace
        ? `${current.text.trimEnd()} ${line.text.trimStart()}`
        : joinLinesSmart(current.text, line.text);
      current.lastLine = line;
      current.lines.push(line);
      if (line.subPage !== undefined && line.pageNumber === current.pageNumber) {
        current.subPage = line.subPage;
      }
    } else {
      flush();
      current = {
        text: line.text,
        firstLine: line,
        lastLine: line,
        lines: [line],
        role: lineRole,
        pageNumber: line.pageNumber,
        ...(line.subPage !== undefined ? { subPage: line.subPage } : {}),
        bodyFontSize: effectiveBodySize,
      };
    }
  }

  curLineIdx = lines.length;
  flush();
  return { blocks, hintsById };
}
