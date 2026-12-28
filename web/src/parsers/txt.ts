import type { BlockRole, ParseResult, TextBlock } from '@reader/shared';
import {
  applyRuleCleaner,
  isDecorativeSeparator,
  parseSimpleHeading,
} from '../core/cleaner';

export const MAX_TEXT_CHARS = 500_000;

export function stripFileExtension(fileName: string): string {
  return fileName.replace(/\.[^.]+$/, '').trim() || '未命名文件';
}

/**
 * 將二進位緩衝區解碼為文字：優先以 UTF-8 strict 解碼，失敗時自動退回 Big5。
 */
export function decodeTextBuffer(buffer: ArrayBuffer): string {
  try {
    const utf8 = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    return utf8.replace(/^\uFEFF/, '');
  } catch {
    const big5 = new TextDecoder('big5').decode(buffer);
    return big5.replace(/^\uFEFF/, '');
  }
}

function isCjkChar(ch: string): boolean {
  return /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/.test(ch);
}

function joinWrappedLines(lines: string[]): string {
  let result = '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (!result) {
      result = line;
      continue;
    }
    const lastChar = result[result.length - 1];
    const firstChar = line[0];
    if (isCjkChar(lastChar) && isCjkChar(firstChar)) {
      result += line;
    } else {
      result += ` ${line}`;
    }
  }
  return result;
}

function inferTitle(blocks: TextBlock[], fallback?: string): string {
  if (fallback && fallback.trim()) return fallback.trim();
  const heading = blocks.find(
    (b) => !b.skipped && (b.role === 'h1' || b.role === 'h2' || b.role === 'h3')
  );
  if (heading) return heading.text.slice(0, 60);
  const firstBody = blocks.find((b) => !b.skipped && b.role !== 'noise');
  if (firstBody) {
    return firstBody.text.slice(0, 30) + (firstBody.text.length > 30 ? '…' : '');
  }
  return '未命名文件';
}

/**
 * 解析純文字（txt 檔案或直接貼上文字），依空行分段並偵測簡易標題行。
 */
export function parsePlainText(
  rawText: string,
  title: string | undefined,
  sourceFormat: 'txt' | 'paste',
  sourceRef?: string
): ParseResult {
  const normalized = rawText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

  if (normalized.length > MAX_TEXT_CHARS) {
    throw new Error(
      `文字長度為 ${normalized.length.toLocaleString()} 字元，超過 ${MAX_TEXT_CHARS.toLocaleString()} 字元上限，建議拆分為多個較小的檔案再分別匯入。`
    );
  }

  const rawParagraphs = normalized.split(/\n[ \t]*\n+/);
  const rawBlocks: TextBlock[] = [];
  let seq = 0;

  const pushBlock = (text: string, role: BlockRole) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    seq++;
    rawBlocks.push({
      id: `b-${String(seq).padStart(3, '0')}`,
      order: seq - 1,
      role,
      ruleRole: role,
      text: trimmed,
      skipped: role === 'noise',
    });
  };

  for (const para of rawParagraphs) {
    const lines = para
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) continue;

    // 單行直接判斷是否為裝飾分隔線或簡易標題（含 # / ## / ###）
    if (lines.length === 1) {
      const line = lines[0];
      if (isDecorativeSeparator(line)) {
        pushBlock(line, 'noise');
      } else {
        const heading = parseSimpleHeading(line);
        pushBlock(heading.text, heading.role);
      }
      continue;
    }

    // 多行段落中，若包含獨立裝飾線或獨立標題行（例如首行「第一章」或「# 標題」緊接正文），先行拆分
    let buffer: string[] = [];
    const flushBuffer = () => {
      if (buffer.length === 0) return;
      pushBlock(joinWrappedLines(buffer), 'body');
      buffer = [];
    };

    for (const line of lines) {
      if (isDecorativeSeparator(line)) {
        flushBuffer();
        pushBlock(line, 'noise');
        continue;
      }
      const heading = parseSimpleHeading(line);
      if (heading.role !== 'body') {
        flushBuffer();
        pushBlock(heading.text, heading.role);
        continue;
      }
      buffer.push(line);
    }
    flushBuffer();
  }

  const blocks = applyRuleCleaner(rawBlocks);
  return {
    title: inferTitle(blocks, title),
    sourceFormat,
    sourceRef,
    detectedLayout: 'horizontal',
    blocks,
  };
}

/**
 * 解析本機 .txt 檔案（自動支援 UTF-8 與 Big5）。
 */
export function parseTxtFile(buffer: ArrayBuffer, fileName: string): ParseResult {
  const text = decodeTextBuffer(buffer);
  return parsePlainText(text, stripFileExtension(fileName), 'txt', fileName);
}
