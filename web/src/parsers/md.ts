import type { BlockRole, TextBlock } from '@reader/shared';
import { isDecorativeSeparator } from '../core/clean/predicates';
import type { WebParseResult } from '../core/structure/hierarchy';
import type { BlockLayoutHint } from '../core/structure/numbering';
import { MAX_TEXT_CHARS, stripFileExtension } from './txt';
import { PipelineError } from '../domain/errors';

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING_RE = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const BLOCKQUOTE_RE = /^ {0,3}>\s?(.*)$/;
const HR_RE = /^ {0,3}(?:[-*_]\s*){3,}$/;
const LINK_DEF_RE = /^ {0,3}\[[^\]]+\]:\s+\S+/;
const LIST_PREFIX_RE = /^( *)((?:[-*+]|\d+[.)])\s+)/;

/**
 * 清理 Markdown 行內語法：移除圖片標記、保留連結文字並移除 URL、去除強調與行內程式碼反引號。
 */
function stripMarkdownInline(text: string): string {
  return text
    // 圖片標記 ![alt](url "title") 或 ![alt][ref]
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/!\[[^\]]*\]\[[^\]]*\]/g, '')
    // 連結 [label](url) 或 [label][ref] → 保留 label
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    // 尖括號自動連結 <https://...>
    .replace(/<https?:\/\/[^>]+>/gi, '')
    // 行內程式碼
    .replace(/`([^`]+)`/g, '$1')
    // 粗體、斜體、刪除線
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/~~(.*?)~~/g, '$1')
    // 簡易 HTML 標籤
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/**
 * 解析 Markdown 文件：
 * - `# / ## / ###` → `h1 / h2 / h3`
 * - `>` → `quote`
 * - 移除圖片標記與連結網址（保留文字）
 * - 跳過純程式碼區塊（``` / ~~~）
 */
export function parseMarkdown(
  rawText: string,
  fileNameOrTitle?: string,
  sourceRef?: string
): WebParseResult {
  const normalized = rawText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

  if (normalized.length > MAX_TEXT_CHARS) {
    throw new PipelineError(
      'INPUT_TOO_LARGE',
      'acquire',
      `檔案長度超過 ${MAX_TEXT_CHARS.toLocaleString()} 字元上限，建議拆分為多個較小的檔案再分別匯入。`
    );
  }

  const lines = normalized.split('\n');
  const rawBlocks: TextBlock[] = [];
  const layoutHints: (BlockLayoutHint | undefined)[] = [];
  let seq = 0;

  const pushBlock = (text: string, role: BlockRole, hint?: BlockLayoutHint) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    seq++;
    rawBlocks.push({
      id: `b-${String(seq).padStart(3, '0')}`,
      order: seq - 1,
      role,
      ruleRole: role,
      ...(hint?.explicitHeadingLevel !== undefined
        ? { level: hint.explicitHeadingLevel, ruleLevel: hint.explicitHeadingLevel }
        : {}),
      text: trimmed,
      skipped: role === 'noise',
    });
    layoutHints.push(hint);
  };

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let paraBuffer: string[] = [];
  let quoteBuffer: string[] = [];

  const flushPara = () => {
    if (paraBuffer.length === 0) return;
    const cleaned = stripMarkdownInline(paraBuffer.join(' '));
    if (cleaned) pushBlock(cleaned, 'body');
    paraBuffer = [];
  };

  const flushQuote = () => {
    if (quoteBuffer.length === 0) return;
    const cleaned = stripMarkdownInline(quoteBuffer.join(' '));
    if (cleaned) pushBlock(cleaned, 'quote');
    quoteBuffer = [];
  };

  for (const line of lines) {
    const fenceMatch = line.match(FENCE_RE);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        flushPara();
        flushQuote();
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
      }
      continue;
    }

    if (inFence) continue;

    if (!line.trim()) {
      flushPara();
      flushQuote();
      continue;
    }

    if (LINK_DEF_RE.test(line)) {
      continue;
    }

    if (HR_RE.test(line) || isDecorativeSeparator(line)) {
      flushPara();
      flushQuote();
      pushBlock(line.trim(), 'noise');
      continue;
    }

    const headingMatch = line.match(HEADING_RE);
    if (headingMatch) {
      flushPara();
      flushQuote();
      const level = headingMatch[1].length;
      const cleaned = stripMarkdownInline(headingMatch[2]);
      if (cleaned) pushBlock(cleaned, 'heading', { explicitHeadingLevel: level });
      continue;
    }

    const quoteMatch = line.match(BLOCKQUOTE_RE);
    if (quoteMatch) {
      flushPara();
      const content = quoteMatch[1].trim();
      if (content) quoteBuffer.push(content);
      continue;
    }

    flushQuote();

    // 清單項目各自成段並保留縮排層級與前綴作為結構資訊
    const listMatch = line.match(LIST_PREFIX_RE);
    if (listMatch) {
      flushPara();
      const indentSpaces = listMatch[1].length;
      const marker = listMatch[2].trim();
      const isBullet = /^[-*+]$/.test(marker);
      const ilvl = Math.floor(indentSpaces / 2);
      const itemBody = stripMarkdownInline(line.slice(listMatch[0].length));
      if (itemBody) {
        pushBlock(`${marker} ${itemBody}`, 'numbered', {
          indentSlot: ilvl,
          nativeList: {
            numId: isBullet ? 'md-ul' : 'md-ol',
            ilvl,
            numFmt: isBullet ? 'bullet' : 'decimal',
            lvlText: isBullet ? marker : '%1.',
            bulletChar: isBullet ? marker : undefined,
            isMultiLevel: true,
          },
        });
      }
      continue;
    }

    paraBuffer.push(line.trim());
  }

  flushPara();
  flushQuote();

  const firstH1 = rawBlocks.find(
    (b) => !b.skipped && (b.role === 'heading' || b.role === 'numbered') && b.level === 1
  ) ?? rawBlocks.find((b) => !b.skipped && b.role === 'heading');
  const defaultTitle = fileNameOrTitle
    ? stripFileExtension(fileNameOrTitle)
    : firstH1?.text.slice(0, 60) || '未命名 Markdown';

  return {
    title: firstH1 ? firstH1.text.slice(0, 60) : defaultTitle,
    sourceFormat: 'md',
    sourceRef,
    detectedLayout: 'horizontal',
    blocks: rawBlocks,
    layoutHints,
  };
}
