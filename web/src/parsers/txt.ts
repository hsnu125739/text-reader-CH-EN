import type { BlockRole, TextBlock } from '@reader/shared';
import {
  isDecorativeSeparator,
  parseSimpleHeading,
} from '../core/clean/predicates';
import type { WebParseResult } from '../core/structure/hierarchy';
import { computeIndentSlot, type BlockLayoutHint } from '../core/structure/numbering';
import { PipelineError } from '../domain/errors';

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
    (b) => !b.skipped && (b.role === 'heading' || b.role === 'numbered')
  );
  if (heading) return heading.text.slice(0, 60);
  const firstBody = blocks.find((b) => !b.skipped && b.role !== 'noise');
  if (firstBody) {
    return firstBody.text.slice(0, 30) + (firstBody.text.length > 30 ? '…' : '');
  }
  return '未命名文件';
}

/**
 * 解析純文字（txt 檔案或直接貼上文字），依空行分段並偵測簡易標題行與縮排槽位。
 */
export function parsePlainText(
  rawText: string,
  title: string | undefined,
  sourceFormat: 'txt' | 'paste',
  sourceRef?: string
): WebParseResult {
  const normalized = rawText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

  if (normalized.length > MAX_TEXT_CHARS) {
    throw new PipelineError(
      'INPUT_TOO_LARGE',
      'acquire',
      `文字長度為 ${normalized.length.toLocaleString()} 字元，超過 ${MAX_TEXT_CHARS.toLocaleString()} 字元上限，建議拆分為多個較小的檔案再分別匯入。`
    );
  }

  const rawParagraphs = normalized.split(/\n[ \t]*\n+/);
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
      ...(hint?.explicitHeadingLevel !== undefined ? { level: hint.explicitHeadingLevel, ruleLevel: hint.explicitHeadingLevel } : {}),
      text: trimmed,
      skipped: role === 'noise',
    });
    layoutHints.push(hint);
  };

  for (const para of rawParagraphs) {
    const rawLines = para.split('\n').filter((l) => l.trim().length > 0);
    if (rawLines.length === 0) continue;

    if (rawLines.length === 1) {
      const rawLine = rawLines[0];
      const line = rawLine.trim();
      const { indentSlot } = computeIndentSlot(rawLine);
      if (isDecorativeSeparator(line)) {
        pushBlock(line, 'noise');
      } else {
        const heading = parseSimpleHeading(line);
        pushBlock(heading.text, heading.role, {
          indentSlot,
          ...(heading.level !== undefined ? { explicitHeadingLevel: heading.level } : {}),
        });
      }
      continue;
    }

    let buffer: string[] = [];
    let bufferIndent = 0;
    const flushBuffer = () => {
      if (buffer.length === 0) return;
      pushBlock(joinWrappedLines(buffer), 'body', { indentSlot: bufferIndent });
      buffer = [];
      bufferIndent = 0;
    };

    for (const rawLine of rawLines) {
      const line = rawLine.trim();
      const { indentSlot } = computeIndentSlot(rawLine);
      if (isDecorativeSeparator(line)) {
        flushBuffer();
        pushBlock(line, 'noise');
        continue;
      }
      const heading = parseSimpleHeading(line);
      if (heading.role !== 'body') {
        flushBuffer();
        pushBlock(heading.text, heading.role, {
          indentSlot,
          ...(heading.level !== undefined ? { explicitHeadingLevel: heading.level } : {}),
        });
        continue;
      }
      if (buffer.length === 0) bufferIndent = indentSlot;
      buffer.push(line);
    }
    flushBuffer();
  }

  return {
    title: inferTitle(rawBlocks, title),
    sourceFormat,
    sourceRef,
    detectedLayout: 'horizontal',
    blocks: rawBlocks,
    layoutHints,
  };
}

/**
 * 解析本機 .txt 檔案（自動支援 UTF-8 與 Big5）。
 */
export function parseTxtFile(buffer: ArrayBuffer, fileName: string): WebParseResult {
  const text = decodeTextBuffer(buffer);
  return parsePlainText(text, stripFileExtension(fileName), 'txt', fileName);
}
