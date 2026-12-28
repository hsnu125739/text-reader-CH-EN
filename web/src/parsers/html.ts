import { Readability } from '@mozilla/readability';
import type { BlockRole, ParseResult, TextBlock } from '@reader/shared';
import { cleanTextForSpeech, isDecorativeSeparator } from '../core/cleaner';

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
  'PRE',
]);

const HEADING_ROLE: Record<string, BlockRole> = {
  H1: 'h1',
  H2: 'h2',
  H3: 'h3',
  H4: 'h3',
  H5: 'h3',
  H6: 'h3',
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
]);

function normalizeWhitespace(text: string): string {
  return text.replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
}

function hasBlockElementChild(el: Element): boolean {
  for (const child of Array.from(el.children)) {
    const tag = child.tagName.toUpperCase();
    if (LEAF_BLOCK_TAGS.has(tag) || BLOCK_CONTAINERS.has(tag)) {
      return true;
    }
  }
  return false;
}

/**
 * 從 DOM 根元素抽取語意 TextBlock[]（供 html、gdoc、docx、epub 共用）。
 * 保留 h1-h3、blockquote（quote）、p/li（body），並跳過 nav/footer/aside/script/style/pre。
 */
export function extractBlocksFromElement(
  root: Element,
  pageNumber?: number
): TextBlock[] {
  const blocks: TextBlock[] = [];
  let seq = 0;

  const pushBlock = (rawText: string, role: BlockRole) => {
    const text = normalizeWhitespace(rawText);
    if (!text) return;
    seq++;
    blocks.push({
      id: `b-${String(seq).padStart(3, '0')}`,
      order: seq - 1,
      role,
      ruleRole: role,
      text,
      ...(pageNumber !== undefined ? { pageNumber } : {}),
      skipped: role === 'noise',
    });
  };

  const walk = (el: Element) => {
    const tag = el.tagName.toUpperCase();
    if (SKIP_TAGS.has(tag)) return;

    if (tag in HEADING_ROLE) {
      pushBlock(el.textContent ?? '', HEADING_ROLE[tag]);
      return;
    }

    if (tag === 'BLOCKQUOTE') {
      pushBlock(el.textContent ?? '', 'quote');
      return;
    }

    if (tag === 'P' || tag === 'FIGCAPTION' || tag === 'DT' || tag === 'DD') {
      pushBlock(el.textContent ?? '', 'body');
      return;
    }

    if (tag === 'LI') {
      if (hasBlockElementChild(el)) {
        for (const child of Array.from(el.children)) {
          walk(child);
        }
      } else {
        pushBlock(el.textContent ?? '', 'body');
      }
      return;
    }

    if (hasBlockElementChild(el)) {
      for (const child of Array.from(el.children)) {
        walk(child);
      }
      return;
    }

    // 沒有子區塊元素的容器（如 <div>純文字</div> 或 <td>文字</td>）
    if (BLOCK_CONTAINERS.has(tag)) {
      pushBlock(el.textContent ?? '', 'body');
    }
  };

  walk(root);
  return blocks;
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
export function parseHtmlString(
  html: string,
  sourceFormat: 'url' | 'gdoc',
  sourceRef: string
): ParseResult {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');

  if (sourceFormat === 'gdoc') {
    const root = doc.body ?? doc.documentElement;
    const blocks = extractBlocksFromElement(root);
    const effectiveChars = countEffectiveChars(blocks);

    if (effectiveChars === 0) {
      throw new Error(
        'Google 文件內容為空或無法讀取，請確認分享權限已設為「知道連結的任何人可檢視」。'
      );
    }

    const firstH1 = blocks.find((b) => b.role === 'h1' && !b.skipped);
    const title = cleanGdocTitle(doc.title || firstH1?.text || '', sourceRef);

    return {
      title,
      sourceFormat: 'gdoc',
      sourceRef,
      detectedLayout: 'horizontal',
      blocks,
    };
  }

  // 一般公開網頁：插入 <base> 協助 Readability 處理相對網址
  if (sourceRef && /^https?:\/\//i.test(sourceRef) && !doc.querySelector('base')) {
    const base = doc.createElement('base');
    base.setAttribute('href', sourceRef);
    doc.head?.appendChild(base);
  }

  const reader = new Readability(doc);
  const article = reader.parse();

  if (!article || !article.content) {
    throw new Error(
      '此網頁需登入或動態載入，建議手動複製內文貼上。'
    );
  }

  const contentDoc = parser.parseFromString(article.content, 'text/html');
  const extracted = extractBlocksFromElement(contentDoc.body);

  // Readability 的 article.title 有時不在 article.content 內，若正文首段非標題則保留清楚開頭
  const titleText = normalizeWhitespace(article.title || doc.title || '') || sourceRef;
  const effectiveChars = countEffectiveChars(extracted);

  if (effectiveChars < 120) {
    throw new Error(
      '此網頁需登入或動態載入，未能擷取足夠正文內容，建議手動複製內文貼上。'
    );
  }

  return {
    title: titleText,
    sourceFormat: 'url',
    sourceRef,
    detectedLayout: 'horizontal',
    blocks: extracted,
  };
}
