import type { ImportProgress, SourceFormat } from '@reader/shared';
import {
  assertBlocksNonEmpty,
  assertExtractedWithinLimit,
  assertHardCharLimit,
  assertNonEmptyText,
  softSizeWarning,
} from '../../app/input-boundary';
import type { PipelineNotice } from '../../app/notices';
import type { WebParseResult } from '../../core/structure/hierarchy';
import { PipelineError, wrapUnknownPipelineError } from '../../domain/errors';
import { capabilitiesOf, type FormatCapabilities } from './registry';

/**
 * 非 PDF format adapters（S3，架構書 v2 §4.2／統合規劃 §4.2）：
 * txt/md/html(url·gdoc)/docx/epub（＋paste）統一 probe/extract/capabilities 契約，
 * 編排層（core/pipeline）只讀宣告走新編排，不再寫格式分派 switch。
 * 分類時機 post-extract、樣本來源不變（Q-01）；輸入邊界 C-171 於 probe/extract 執行；
 * 第三方例外於 adapter 邊界包裝為 PipelineError（友善訊息＋原始錯誤 console）。
 * PDF 不在此列（S7 封裝，pdf.ts 一行不碰）；其軟警告由編排層呼叫 softSizeWarning。
 */

export interface ProbeResult {
  format: SourceFormat;
  byteLength?: number;
  charCount?: number;
  /** PDF/EPUB 100MB 軟警告（非阻斷，D-05） */
  softWarning: PipelineNotice | null;
  /** epub probe 副產物：各章字數（供分段規劃，行為同舊 getEpubChapterCharCounts） */
  epubChapterCharCounts?: number[];
}

export interface FormatAdapter<Input> {
  readonly format: SourceFormat;
  readonly capabilities: FormatCapabilities;
  probe(input: Input): Promise<ProbeResult>;
  extract(input: Input): Promise<WebParseResult>;
}

function adapter<Input>(
  format: SourceFormat,
  probe: (input: Input) => Promise<ProbeResult>,
  extract: (input: Input) => Promise<WebParseResult>,
): FormatAdapter<Input> {
  return { format, capabilities: capabilitiesOf(format), probe, extract };
}

/** extract 後統一邊界：空內容報錯不建文件＋硬上限（soft 格式跳過硬上限） */
function assertExtractBoundary(
  format: SourceFormat,
  parsed: WebParseResult,
  formatLabel: string,
  opts?: { allowEmptySegment?: boolean },
): WebParseResult {
  if (!opts?.allowEmptySegment) {
    const hasReadable = parsed.blocks.some((b) => !b.skipped && b.text.trim().length > 0);
    if (!hasReadable) {
      throw new PipelineError(
        'EMPTY_CONTENT',
        'extract',
        `${formatLabel}未包含可讀取的文字內容，未建立文件。`,
      );
    }
    assertBlocksNonEmpty(parsed.blocks, formatLabel);
  }
  assertExtractedWithinLimit(format, parsed.blocks);
  return parsed;
}


/** txt/md 共用 probe：解碼後空內容＋50 萬字硬上限（C-171） */
async function textFileProbe(
  format: SourceFormat,
  buffer: ArrayBuffer,
  label: string,
): Promise<ProbeResult> {
  const { decodeTextBuffer } = await import('../../parsers/txt');
  const text = decodeTextBuffer(buffer);
  assertNonEmptyText(text, label);
  assertHardCharLimit(text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').length, label);
  return { format, byteLength: buffer.byteLength, charCount: text.length, softWarning: null };
}

// ── txt ──────────────────────────────────────────────────────────────────────
export interface TxtInput { buffer: ArrayBuffer; fileName: string }
export const txtAdapter = adapter<TxtInput>(
  'txt',
  ({ buffer }) => textFileProbe('txt', buffer, 'TXT 檔案'),
  async ({ buffer, fileName }) => {
    const { parseTxtFile } = await import('../../parsers/txt');
    return assertExtractBoundary('txt', parseTxtFile(buffer, fileName), 'TXT 檔案');
  },
);

// ── md ───────────────────────────────────────────────────────────────────────
export interface MdInput { buffer: ArrayBuffer; fileName: string }
export const mdAdapter = adapter<MdInput>(
  'md',
  ({ buffer }) => textFileProbe('md', buffer, 'Markdown 檔案'),
  async ({ buffer, fileName }) => {
    const [{ decodeTextBuffer }, { parseMarkdown }] = await Promise.all([
      import('../../parsers/txt'),
      import('../../parsers/md'),
    ]);
    return assertExtractBoundary(
      'md',
      parseMarkdown(decodeTextBuffer(buffer), fileName, fileName),
      'Markdown 檔案',
    );
  },
);

// ── paste ────────────────────────────────────────────────────────────────────
export interface PasteInput { text: string; title?: string }
export const pasteAdapter = adapter<PasteInput>(
  'paste',
  async ({ text }) => {
    assertNonEmptyText(text, '貼上文字');
    assertHardCharLimit(text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').length, '貼上文字');
    return { format: 'paste', charCount: text.length, softWarning: null };
  },
  async ({ text, title }) => {
    const { parsePlainText } = await import('../../parsers/txt');
    return assertExtractBoundary('paste', parsePlainText(text, title, 'paste'), '貼上文字');
  },
);

// ── docx ─────────────────────────────────────────────────────────────────────
export interface DocxInput { buffer: ArrayBuffer; fileName: string }
export const docxAdapter = adapter<DocxInput>(
  'docx',
  async ({ buffer }) => {
    if (buffer.byteLength === 0) {
      throw new PipelineError('EMPTY_CONTENT', 'probe', 'DOCX 檔案內容為空，未建立文件。');
    }
    return { format: 'docx', byteLength: buffer.byteLength, softWarning: null };
  },
  async ({ buffer, fileName }) => {
    try {
      const { parseDocxFile } = await import('../../parsers/docx');
      const parsed = await parseDocxFile(buffer, fileName);
      return assertExtractBoundary('docx', parsed, 'DOCX 檔案');
    } catch (err) {
      throw wrapUnknownPipelineError(err, {
        code: 'EXTRACT_FAILED',
        stage: 'extract',
        userMessage: '無法讀取此 .docx 檔案，檔案可能已損毀或格式不正確，請確認後再試。',
      });
    }
  },
);

// ── epub ─────────────────────────────────────────────────────────────────────
export interface EpubInput {
  buffer: ArrayBuffer;
  fileName: string;
  onProgress?: (p: ImportProgress) => void;
  chapterRange?: { start: number; end: number };
  /** probe 是否估算各章字數（分段規劃；關閉時不讀 spine，行為同舊 stagedLoading=false） */
  probeChapterCounts?: boolean;
}
export const epubAdapter = adapter<EpubInput>(
  'epub',
  async ({ buffer, probeChapterCounts }) => {
    if (buffer.byteLength === 0) {
      throw new PipelineError('EMPTY_CONTENT', 'probe', 'EPUB 檔案內容為空，未建立文件。');
    }
    let epubChapterCharCounts: number[] | undefined;
    if (probeChapterCounts) {
      const { getEpubChapterCharCounts } = await import('../../parsers/epub');
      epubChapterCharCounts = await getEpubChapterCharCounts(buffer);
    }
    return {
      format: 'epub',
      byteLength: buffer.byteLength,
      softWarning: softSizeWarning('epub', buffer.byteLength),
      ...(epubChapterCharCounts ? { epubChapterCharCounts } : {}),
    };
  },
  async ({ buffer, fileName, onProgress, chapterRange }) => {
    try {
      const { parseEpubFile } = await import('../../parsers/epub');
      const parsed = await parseEpubFile(
        buffer,
        fileName,
        onProgress,
        chapterRange ? { chapterRange } : undefined,
      );
      // 分段首段可為空（舊行為：ranged 不查 hasReadable，續載補齊）
      return assertExtractBoundary('epub', parsed, 'EPUB 檔案', {
        allowEmptySegment: Boolean(chapterRange),
      });
    } catch (err) {
      throw wrapUnknownPipelineError(err, {
        code: 'EXTRACT_FAILED',
        stage: 'extract',
        userMessage: '無法讀取此 EPUB 檔案，檔案可能已損毀或格式不正確，請確認後再試。',
      });
    }
  },
);

// ── html（url / gdoc） ───────────────────────────────────────────────────────
export interface HtmlInput {
  html: string;
  sourceFormat: 'url' | 'gdoc';
  sourceRef: string;
}
export function htmlAdapter(sourceFormat: 'url' | 'gdoc'): FormatAdapter<HtmlInput> {
  return adapter<HtmlInput>(
    sourceFormat,
    async ({ html }) => {
      assertNonEmptyText(html, sourceFormat === 'gdoc' ? 'Google 文件' : '網頁');
      return { format: sourceFormat, charCount: html.length, softWarning: null };
    },
    async ({ html, sourceRef }) => {
      try {
        const { parseHtmlString } = await import('../../parsers/html');
        const parsed = await parseHtmlString(html, sourceFormat, sourceRef);
        return assertExtractBoundary(
          sourceFormat,
          parsed,
          sourceFormat === 'gdoc' ? 'Google 文件' : '網頁',
        );
      } catch (err) {
        throw wrapUnknownPipelineError(err, {
          code: 'EXTRACT_FAILED',
          stage: 'extract',
          userMessage: '無法擷取此網頁內容，建議手動複製內文貼上。',
        });
      }
    },
  );
}

/** 本機檔案非 PDF adapter 對照（編排分派唯一入口，取代舊 switch） */
export const LOCAL_FILE_ADAPTERS = {
  txt: txtAdapter,
  md: mdAdapter,
  docx: docxAdapter,
  epub: epubAdapter,
} as const;

export type LocalNonPdfFormat = keyof typeof LOCAL_FILE_ADAPTERS;
