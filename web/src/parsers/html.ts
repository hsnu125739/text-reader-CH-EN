import type { BlockRole, TextBlock } from '@reader/shared';
import { isDecorativeSeparator } from '../core/clean/predicates';
import { cleanTextForSpeech } from '../core/speech/speech-text';
import type { WebParseResult } from '../core/structure/hierarchy';
import type { BlockLayoutHint, NativeListInfo } from '../core/structure/numbering';
import { extractUrlTemplateSignature } from '../core/templates';
import { PipelineError } from '../domain/errors';
import {
  evaluateLabelRows,
  labelBlockRole,
  matchStandaloneLabel,
} from '../domain/label-patterns';

const SKIP_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'SVG',
  'IFRAME',
  'NAV',
  'FOOTER',
  'ASIDE',
  'FORM',
  'BUTTON',
  'TEMPLATE',
]);

const HEADING_LEVEL_BY_TAG: Record<string, number> = {
  H1: 1,
  H2: 2,
  H3: 3,
  H4: 4,
  H5: 5,
  H6: 6,
};

const BLOCK_CONTAINERS = new Set([
  'ARTICLE',
  'SECTION',
  'MAIN',
  'DIV',
  'HEADER',
  'UL',
  'OL',
  'DL',
  'TABLE',
  'THEAD',
  'TBODY',
  'TFOOT',
  'TR',
  'TD',
  'TH',
  'FIGURE',
  'BODY',
]);

const LEAF_BLOCK_TAGS = new Set([
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'P',
  'BLOCKQUOTE',
  'LI',
  'DT',
  'DD',
  'FIGCAPTION',
  'PRE',
]);

const FOOTNOTE_ID_RE = /^(?:fn|footnote)/i;

function isFootnoteContainer(el: Element): boolean {
  const tag = el.tagName.toUpperCase();
  if (tag !== 'SECTION' && tag !== 'OL' && tag !== 'DIV') return false;
  return el.classList.contains('footnotes') || el.classList.contains('reflist');
}

function isFootnoteItem(el: Element): boolean {
  const role = el.getAttribute('role')?.toLowerCase();
  if (role === 'doc-footnote' || role === 'doc-endnote') return true;
  return el.tagName.toUpperCase() === 'LI' && FOOTNOTE_ID_RE.test(el.id);
}

function isTocContainer(el: Element): boolean {
  const tag = el.tagName.toUpperCase();
  const role = el.getAttribute('role')?.toLowerCase();
  if (tag === 'NAV' && role === 'doc-toc') return true;
  return el.id.toLowerCase() === 'toc' || el.classList.contains('toc');
}

function isSidenoteAside(el: Element): boolean {
  if (el.tagName.toUpperCase() !== 'ASIDE') return false;
  if (el.querySelector('nav, form')) return false;
  const text = normalizeWhitespace(el.textContent ?? '');
  return text.length > 0 && text.length <= 200;
}

function getDirectTableRows(table: Element): { row: Element; inHead: boolean }[] {
  const out: { row: Element; inHead: boolean }[] = [];
  for (const child of Array.from(table.children)) {
    const tag = child.tagName.toUpperCase();
    if (tag === 'TR') {
      out.push({ row: child, inHead: false });
    } else if (tag === 'THEAD' || tag === 'TBODY' || tag === 'TFOOT') {
      const inHead = tag === 'THEAD';
      for (const sub of Array.from(child.children)) {
        if (sub.tagName.toUpperCase() === 'TR') {
          out.push({ row: sub, inHead });
        }
      }
    }
  }
  return out;
}

function getRowCells(row: Element): { text: string; isHeader: boolean }[] {
  const cells: { text: string; isHeader: boolean }[] = [];
  for (const child of Array.from(row.children)) {
    const tag = child.tagName.toUpperCase();
    if (tag === 'TD' || tag === 'TH') {
      cells.push({
        text: normalizeWhitespace(child.textContent ?? ''),
        isHeader: tag === 'TH',
      });
    }
  }
  return cells;
}

const CJK_OR_PUNCT_CLASS =
  '[\\u3400-\\u4DBF\\u4E00-\\u9FFF\\uF900-\\uFAFF，。！？；：、（）「」『』《》【】—…﹔]';
const CJK_LINEBREAK_RE = new RegExp(
  `(${CJK_OR_PUNCT_CLASS})[ \\t]*\\r?\\n[ \\t]*(${CJK_OR_PUNCT_CLASS})`,
  'g'
);
const SKIP_CONTAINER_ID_RE = /^(?:pg-header|pg-footer|newsletter|comments?)$/i;
const TRAILING_SECTION_NOISE_RE =
  /^(?:Also\s+in\s+.+|Next\s+article|Previous\s+article|Related\s+(?:articles?|stories?|posts?)|Comment\s+on\s+this\s+article|延伸閱讀|相關報導|相關文章|下一篇|上一篇)$/i;

function normalizeWhitespace(text: string): string {
  let collapsed = text.replace(/\u00A0/g, ' ');
  while (true) {
    const next = collapsed.replace(CJK_LINEBREAK_RE, '$1$2');
    if (next === collapsed) break;
    collapsed = next;
  }
  return collapsed.replace(/\s+/g, ' ').trim();
}

function hasBlockElementChild(el: Element): boolean {
  for (const child of Array.from(el.children)) {
    const tag = child.tagName.toUpperCase();
    if (LEAF_BLOCK_TAGS.has(tag) || BLOCK_CONTAINERS.has(tag) || isFootnoteItem(child)) {
      return true;
    }
  }
  return false;
}

/**
 * 從 DOM 根元素抽取語意 TextBlock[] 與暫態 BlockLayoutHint[]（供 html、gdoc、docx、epub 共用）。
 */
export function extractBlocksWithHintsFromElement(
  root: Element,
  pageNumber?: number
): { blocks: TextBlock[]; layoutHints: (BlockLayoutHint | undefined)[] } {
  const blocks: TextBlock[] = [];
  const layoutHints: (BlockLayoutHint | undefined)[] = [];
  let seq = 0;
  let listCounter = 0;
  const listStack: { numId: string; isOrdered: boolean; ilvl: number }[] = [];

  const pushBlock = (
    rawText: string,
    role: BlockRole,
    preserveWhitespace = false,
    hint?: BlockLayoutHint
  ) => {
    const text = preserveWhitespace
      ? rawText.replace(/\r\n/g, '\n').trim()
      : normalizeWhitespace(rawText);
    if (!text) return;
    seq++;
    blocks.push({
      id: `b-${String(seq).padStart(3, '0')}`,
      order: seq - 1,
      role,
      ruleRole: role,
      ...(hint?.explicitHeadingLevel !== undefined
        ? { level: hint.explicitHeadingLevel, ruleLevel: hint.explicitHeadingLevel }
        : {}),
      text,
      ...(pageNumber !== undefined ? { pageNumber } : {}),
      skipped:
        role === 'noise' ||
        role === 'code' ||
        role === 'footnote' ||
        role === 'toc' ||
        role === 'meta',
    });
    layoutHints.push(hint);
  };

  const emitTable = (table: Element) => {
    const rows = getDirectTableRows(table);
    if (rows.length === 0) return;

    let headers: string[] = [];
    let dataStartIndex = 0;
    const firstCells = getRowCells(rows[0].row);
    if (firstCells.length > 0 && (rows[0].inHead || firstCells.some((c) => c.isHeader))) {
      headers = firstCells.map((c) => c.text);
      dataStartIndex = 1;
    }

    const hasHeaders = headers.some((h) => h.length > 0);

    // 標號歸位（2027-01-02）：無表頭 2 欄表、左格為獨立標號
    // （節號／綱目／註號／題號）且通過認定閘門（同 kind ≥2＋
    // 右側正文比例 ≥60%，擋時刻表／規格表）時，標號掛回右格
    // 內容開頭、逐列獨立成塊（verse→verse，其餘→body），
    // 不再以「標號；內容」table 形狀朗讀。html/gdoc/docx/epub
    // 共用本函數，一處修四格式。
    if (!hasHeaders) {
      const rowCells = rows.map(({ row }) => getRowCells(row));
      const labelRows = rowCells
        .slice(dataStartIndex)
        .filter((cells) => cells.length === 2)
        .map((cells) => ({
          label: matchStandaloneLabel(cells[0].text),
          content: cells[1].text,
        }))
        .filter(
          (r): r is { label: NonNullable<typeof r.label>; content: string } =>
            r.label !== null && r.content.length > 0
        );
      const passedKinds = evaluateLabelRows(labelRows);
      if (passedKinds.size > 0) {
        for (let i = dataStartIndex; i < rows.length; i++) {
          const cells = rowCells[i];
          if (cells.length === 0) continue;
          const label =
            cells.length === 2 ? matchStandaloneLabel(cells[0].text) : null;
          if (label && passedKinds.has(label.kind) && cells[1].text) {
            pushBlock(`${label.text} ${cells[1].text}`, labelBlockRole(label.kind));
          } else {
            const parts = cells.map((c) => c.text).filter(Boolean);
            if (parts.length > 0) pushBlock(parts.join('；'), 'table');
          }
        }
        return;
      }
    }

    for (let i = dataStartIndex; i < rows.length; i++) {
      const cells = getRowCells(rows[i].row);
      if (cells.length === 0) continue;
      const parts: string[] = [];
      if (hasHeaders) {
        for (let c = 0; c < cells.length; c++) {
          const val = cells[c].text;
          if (!val) continue;
          const header = headers[c] ?? '';
          parts.push(header ? `${header}：${val}` : val);
        }
      } else {
        for (const cell of cells) {
          if (cell.text) parts.push(cell.text);
        }
      }
      if (parts.length > 0) {
        pushBlock(parts.join('；'), 'table');
      }
    }
  };

  const isBlockOrSkipNode = (node: Node): node is Element => {
    if (node.nodeType !== 1) return false;
    const tag = (node as Element).tagName.toUpperCase();
    return LEAF_BLOCK_TAGS.has(tag) || BLOCK_CONTAINERS.has(tag) || SKIP_TAGS.has(tag);
  };

  const walkMixedChildren = (el: Element) => {
    let inlineBuf = '';
    const flushInline = () => {
      if (inlineBuf.trim()) {
        pushBlock(inlineBuf, 'body');
      }
      inlineBuf = '';
    };
    for (const node of Array.from(el.childNodes)) {
      if (isBlockOrSkipNode(node)) {
        flushInline();
        walk(node);
      } else {
        inlineBuf += node.textContent ?? '';
      }
    }
    flushInline();
  };

  const walk = (el: Element) => {
    const tag = el.tagName.toUpperCase();
    // 註腳與目錄須先於 SKIP_TAGS 判定，否則 <aside role="doc-footnote"> / <nav role="doc-toc"> 會被略過
    if (isFootnoteItem(el)) {
      pushBlock(el.textContent ?? '', 'footnote');
      return;
    }
    if (isTocContainer(el)) {
      const items = el.querySelectorAll('li');
      if (items.length > 0) {
        for (const item of Array.from(items)) {
          pushBlock(item.textContent ?? '', 'toc');
        }
        return;
      }
      pushBlock(el.textContent ?? '', 'toc');
      return;
    }
    if (isSidenoteAside(el)) {
      pushBlock(el.textContent ?? '', 'sidenote');
      return;
    }
    if (isFootnoteContainer(el)) {
      const items = el.querySelectorAll('li');
      if (items.length > 0) {
        for (const item of Array.from(items)) {
          pushBlock(item.textContent ?? '', 'footnote');
        }
        return;
      }
      const paras = el.querySelectorAll('p');
      if (paras.length > 0) {
        for (const p of Array.from(paras)) {
          pushBlock(p.textContent ?? '', 'footnote');
        }
        return;
      }
      pushBlock(el.textContent ?? '', 'footnote');
      return;
    }

    if (SKIP_TAGS.has(tag)) return;
    if (
      SKIP_CONTAINER_ID_RE.test(el.id) ||
      el.classList.contains('pg-boilerplate')
    ) {
      return;
    }

    if (tag === 'PRE') {
      pushBlock(el.textContent ?? '', 'code', true);
      return;
    }

    if (tag === 'TABLE') {
      emitTable(el);
      return;
    }

    if (tag in HEADING_LEVEL_BY_TAG) {
      pushBlock(el.textContent ?? '', 'heading', false, {
        explicitHeadingLevel: HEADING_LEVEL_BY_TAG[tag],
      });
      return;
    }

    if (tag === 'BLOCKQUOTE') {
      pushBlock(el.textContent ?? '', 'quote');
      return;
    }

    if (tag === 'FIGCAPTION') {
      pushBlock(el.textContent ?? '', 'caption');
      return;
    }

    if (tag === 'P' || tag === 'DT' || tag === 'DD') {
      pushBlock(el.textContent ?? '', 'body');
      return;
    }

    if (tag === 'OL' || tag === 'UL') {
      const isOrdered = tag === 'OL';
      const parent = listStack[listStack.length - 1];
      const numId = parent ? parent.numId : `html-list-${++listCounter}`;
      const ilvl = parent ? parent.ilvl + 1 : 0;
      listStack.push({ numId, isOrdered, ilvl });
      walkMixedChildren(el);
      listStack.pop();
      return;
    }

    if (tag === 'LI') {
      const activeList = listStack[listStack.length - 1];
      const nativeList: NativeListInfo | undefined = activeList
        ? {
            numId: activeList.numId,
            ilvl: activeList.ilvl,
            numFmt: activeList.isOrdered ? 'decimal' : 'bullet',
            lvlText: activeList.isOrdered ? `%${activeList.ilvl + 1}.` : '•',
            bulletChar: activeList.isOrdered ? undefined : '•',
            isMultiLevel: true,
          }
        : undefined;
      if (hasBlockElementChild(el)) {
        walkMixedChildren(el);
      } else {
        pushBlock(
          el.textContent ?? '',
          nativeList ? 'numbered' : 'body',
          false,
          nativeList ? { nativeList, indentSlot: nativeList.ilvl } : undefined
        );
      }
      return;
    }

    if (hasBlockElementChild(el)) {
      walkMixedChildren(el);
      return;
    }

    // 沒有子區塊元素的容器（如 <div>純文字</div> 或 <td>文字</td>）
    if (BLOCK_CONTAINERS.has(tag)) {
      pushBlock(el.textContent ?? '', 'body');
    }
  };

  walk(root);
  return { blocks, layoutHints };
}

function cleanGdocTitle(rawTitle: string, sourceRef: string): string {
  const cleaned = rawTitle
    .replace(/\s*-\s*Google\s*(?:文件|Docs)\s*$/i, '')
    .trim();
  return cleaned || sourceRef;
}

function countEffectiveChars(blocks: TextBlock[]): number {
  return blocks
    .filter((b) => !b.skipped && !isDecorativeSeparator(b.text))
    .reduce((acc, b) => acc + cleanTextForSpeech(b.text).replace(/\s+/g, '').length, 0);
}

/**
 * 解析由後端抓回的公開網頁或 Google Docs HTML：
 * - `gdoc`：直接依語意標籤提取，避免 Readability 誤刪短文件
 * - `url`：以 @mozilla/readability 抽正文並去噪；抽得有效文字 < 120 字元時提示 SPA/動態載入錯誤
 */
export async function parseHtmlString(
  html: string,
  sourceFormat: 'url' | 'gdoc',
  sourceRef: string
): Promise<WebParseResult> {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');

  if (sourceFormat === 'gdoc') {
    const root = doc.body ?? doc.documentElement;
    const { blocks, layoutHints } = extractBlocksWithHintsFromElement(root);
    const effectiveChars = countEffectiveChars(blocks);

    if (effectiveChars === 0) {
      throw new PipelineError(
        'EMPTY_CONTENT',
        'extract',
        'Google 文件內容為空或無法讀取，請確認分享權限已設為「知道連結的任何人可檢視」。'
      );
    }

    const firstHeading =
      blocks.find((b) => (b.role === 'heading' || b.role === 'numbered') && b.level === 1 && !b.skipped) ??
      blocks.find((b) => b.role === 'heading' && !b.skipped);
    const title = cleanGdocTitle(doc.title || firstHeading?.text || '', sourceRef);

    return {
      title,
      sourceFormat: 'gdoc',
      sourceRef,
      detectedLayout: 'horizontal',
      blocks,
      layoutHints,
    };
  }

  // 一般公開網頁：插入 <base> 協助 Readability 處理相對網址
  if (sourceRef && /^https?:\/\//i.test(sourceRef) && !doc.querySelector('base')) {
    const base = doc.createElement('base');
    base.setAttribute('href', sourceRef);
    doc.head?.appendChild(base);
  }

  // Readability 僅在一般網頁匯入時動態載入，避免進主 bundle；gdoc 路徑不載入。
  const { Readability } = await import('@mozilla/readability');
  const reader = new Readability(doc);
  const article = reader.parse();

  if (!article || !article.content) {
    throw new PipelineError(
      'EXTRACT_FAILED',
      'extract',
      '此網頁需登入或動態載入，建議手動複製內文貼上。'
    );
  }

  const contentDoc = parser.parseFromString(article.content, 'text/html');
  const extractedRes = extractBlocksWithHintsFromElement(contentDoc.body);
  let extracted = extractedRes.blocks;
  let layoutHints = extractedRes.layoutHints;

  const byline = article.byline ? normalizeWhitespace(article.byline) : '';
  if (byline) {
    const pubDate = article.publishedTime?.match(/^(\d{4}-\d{2}-\d{2})/)?.[1];
    const metaText = pubDate ? `作者：${byline}（${pubDate}）` : `作者：${byline}`;
    const insertAt = extracted[0]?.role === 'heading' && extracted[0]?.level === 1 ? 1 : 0;
    const metaBlock: TextBlock = {
      id: '',
      order: 0,
      role: 'meta',
      ruleRole: 'meta',
      text: metaText,
      skipped: true,
    };
    extracted = [
      ...extracted.slice(0, insertAt),
      metaBlock,
      ...extracted.slice(insertAt),
    ].map((b, idx) => ({
      ...b,
      id: `b-${String(idx + 1).padStart(3, '0')}`,
      order: idx,
    }));
    layoutHints = [
      ...layoutHints.slice(0, insertAt),
      undefined,
      ...layoutHints.slice(insertAt),
    ];
  }

  // Readability 的 article.title 有時不在 article.content 內，若正文首段非標題則保留清楚開頭
  const titleText = normalizeWhitespace(article.title || doc.title || '') || sourceRef;
  // 標記文章尾端「延伸閱讀／下一篇／留言區」等相關區塊為雜訊
  const tailStart = Math.max(0, extracted.length - 8);
  for (let i = tailStart; i < extracted.length; i++) {
    const b = extracted[i];
    if (
      (b.role === 'heading' || b.role === 'numbered') &&
      (b.level === undefined || b.level >= 2) &&
      TRAILING_SECTION_NOISE_RE.test(b.text.trim())
    ) {
      for (let j = i; j < extracted.length; j++) {
        extracted[j] = {
          ...extracted[j],
          role: 'noise',
          ruleRole: 'noise',
          skipped: true,
        };
      }
      break;
    }
  }
  const effectiveChars = countEffectiveChars(extracted);

  if (effectiveChars < 120) {
    throw new PipelineError(
      'EXTRACT_FAILED',
      'extract',
      '此網頁需登入或動態載入，未能擷取足夠正文內容，建議手動複製內文貼上。'
    );
  }

  const fingerprintSignature = extractUrlTemplateSignature(sourceRef);

  return {
    title: titleText,
    sourceFormat: 'url',
    sourceRef,
    detectedLayout: 'horizontal',
    ...(fingerprintSignature ? { fingerprintSignature } : {}),
    blocks: extracted,
    layoutHints,
  };
}
