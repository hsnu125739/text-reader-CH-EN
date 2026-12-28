import mammoth from 'mammoth';
import type { ParseResult } from '@reader/shared';
import { extractBlocksFromElement } from './html';
import { stripFileExtension } from './txt';

const OLD_DOC_ERROR =
  '不支援舊版 .doc 格式，請先另存為 .docx 後再匯入。';

function isOle2LegacyDoc(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 4) return false;
  const header = new Uint8Array(buffer, 0, 4);
  return (
    header[0] === 0xd0 &&
    header[1] === 0xcf &&
    header[2] === 0x11 &&
    header[3] === 0xe0
  );
}

function promoteBoldParagraphHeadings(body: HTMLElement): void {
  let hasH1 = Boolean(body.querySelector('h1'));
  for (const p of Array.from(body.querySelectorAll('p'))) {
    const text = (p.textContent ?? '').trim();
    if (!text || text.length > 40 || /[。！？!?]$/.test(text)) continue;
    if (/^[（(].+[）)]$/.test(text)) continue;
    if (!p.querySelector('strong, b')) continue;

    const clone = p.cloneNode(true) as HTMLElement;
    for (const el of Array.from(clone.querySelectorAll('strong, b'))) {
      el.remove();
    }
    if ((clone.textContent ?? '').trim().length > 0) continue;

    const heading = body.ownerDocument.createElement(hasH1 ? 'h2' : 'h1');
    heading.textContent = text;
    p.replaceWith(heading);
    hasH1 = true;
  }
}

/**
 * 解析 Word `.docx` 檔案（使用 mammoth 轉語意 HTML 保留 h1-h3 / blockquote / p，
 * 並將全粗體短段升格為 h1/h2）。
 * 若為舊版 `.doc` 立即回傳友善提示。
 */
export async function parseDocxFile(
  buffer: ArrayBuffer,
  fileName: string
): Promise<ParseResult> {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.doc') || isOle2LegacyDoc(buffer)) {
    throw new Error(OLD_DOC_ERROR);
  }

  // 瀏覽器版 mammoth 接受 { arrayBuffer }，Node/Vitest 版 mammoth 接受 { buffer }
  const g = globalThis as {
    Buffer?: { from(ab: ArrayBuffer): unknown };
    process?: { versions?: { node?: string } };
  };
  const input =
    typeof g.process?.versions?.node === 'string' && g.Buffer
      ? ({ buffer: g.Buffer.from(buffer) } as Parameters<typeof mammoth.convertToHtml>[0])
      : { arrayBuffer: buffer };

  const result = await mammoth.convertToHtml(input, {
    styleMap: [
      "p[style-name='Quote'] => blockquote:fresh",
      "p[style-name='Intense Quote'] => blockquote:fresh",
      "p[style-name='Block Text'] => blockquote:fresh",
      "p[style-name='引文'] => blockquote:fresh",
      "p[style-name='強調引文'] => blockquote:fresh",
    ],
  });
  const doc = new DOMParser().parseFromString(result.value, 'text/html');
  promoteBoldParagraphHeadings(doc.body);
  const blocks = extractBlocksFromElement(doc.body);

  if (blocks.length === 0) {
    throw new Error('此 .docx 檔案未包含可讀取的文字內容。');
  }

  const firstH1 = blocks.find((b) => !b.skipped && b.role === 'h1');
  return {
    title: firstH1?.text.slice(0, 60) || stripFileExtension(fileName),
    sourceFormat: 'docx',
    sourceRef: fileName,
    detectedLayout: 'horizontal',
    blocks,
  };
}
