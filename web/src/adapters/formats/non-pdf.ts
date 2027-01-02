import type { SourceFormat } from '@reader/shared';
import {
  assertBlocksNonEmpty,
  assertExtractedWithinLimit,
  assertHardCharLimit,
  assertNonEmptyText,
  softSizeDegradation,
} from '../../app/input-boundary';
import type { WebParseResult } from '../../core/structure/hierarchy';
import { convertBlocksIfSimplified } from '../../core/script-convert';
import { EPUB_STAGED_CHAR_BUDGET, planEpubRanges } from '../../core/staged-loader';
import { PipelineError, wrapUnknownPipelineError } from '../../domain/errors';
import { capabilitiesOf } from '../../domain/capabilities';
import {
  type ExtractOutcome,
  type ExtractParams,
  type FormatAdapter,
  type LocalFileInput,
  type ProbeResult,
  type StagedPlan,
  type UnitRange,
} from './registry';

export type { ExtractOutcome, ExtractParams, FormatAdapter, LocalFileInput, ProbeResult, StagedPlan, UnitRange };

/**
 * 非 PDF format adapters（S3，架構書 v2 §4.2／統合規劃 §4.2）：
 * txt/md/html(url·gdoc)/docx/epub（＋paste）統一 probe/extract/capabilities 契約，
 * 編排層（app/orchestrator）只讀宣告走新編排，不再寫格式分派 switch。
 * 分類時機 post-extract、樣本來源不變（Q-01）；輸入邊界 C-171 於 probe/extract 執行；
 * 第三方例外於 adapter 邊界包裝為 PipelineError（友善訊息＋原始錯誤 console）。
 * PDF 不在此列（S7 封裝見 ./pdf.ts，parsers/pdf/ 演算法不碰）；
 * 本機檔案 adapter 全集（含 PDF）由 ./index.ts 彙整，編排層只查 registry。
 */

function adapter<Input>(
  format: SourceFormat,
  probe: (input: Input) => Promise<ProbeResult>,
  extract: (input: Input, params?: ExtractParams) => Promise<ExtractOutcome>,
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


/**
 * F2 簡轉繁統一邊界（解析後、上角色前）：非 PDF 格式 extract 產出
 * 區塊後、Clean 角色判定前轉換，簡體關鍵詞（讀經／貳／圖／標題等）
 * 轉繁後由既有繁體規則處理；書名同批轉換。非簡體文件零差異；
 * 字典載入失敗降級保留簡體＋degradation（編排層轉 notice）。
 */
async function withSimplifiedConversion(
  parsed: WebParseResult,
  params?: ExtractParams,
): Promise<ExtractOutcome> {
  const outcome = await convertBlocksIfSimplified(parsed.blocks, {
    force: params?.forceSimplifiedConversion,
  });
  if (!outcome.converted) {
    return outcome.degradations.length > 0
      ? { ...parsed, degradations: outcome.degradations }
      : parsed;
  }
  return {
    ...parsed,
    title: outcome.convertText ? outcome.convertText(parsed.title) : parsed.title,
    blocks: outcome.blocks,
    convertedFromSimplified: true,
  };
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
  return { format, byteLength: buffer.byteLength, charCount: text.length, degradations: [] };
}

// ── txt ──────────────────────────────────────────────────────────────────────
export type TxtInput = LocalFileInput;
export const txtAdapter = adapter<LocalFileInput>(
  'txt',
  ({ buffer }) => textFileProbe('txt', buffer, 'TXT 檔案'),
  async ({ buffer, fileName }, params) => {
    const { parseTxtFile } = await import('../../parsers/txt');
    return withSimplifiedConversion(
      assertExtractBoundary('txt', parseTxtFile(buffer, fileName), 'TXT 檔案'),
      params,
    );
  },
);

// ── md ───────────────────────────────────────────────────────────────────────
export type MdInput = LocalFileInput;
export const mdAdapter = adapter<LocalFileInput>(
  'md',
  ({ buffer }) => textFileProbe('md', buffer, 'Markdown 檔案'),
  async ({ buffer, fileName }, params) => {
    const [{ decodeTextBuffer }, { parseMarkdown }] = await Promise.all([
      import('../../parsers/txt'),
      import('../../parsers/md'),
    ]);
    return withSimplifiedConversion(
      assertExtractBoundary(
        'md',
        parseMarkdown(decodeTextBuffer(buffer), fileName, fileName),
        'Markdown 檔案',
      ),
      params,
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
    return { format: 'paste', charCount: text.length, degradations: [] };
  },
  async ({ text, title }, params) => {
    const { parsePlainText } = await import('../../parsers/txt');
    return withSimplifiedConversion(
      assertExtractBoundary('paste', parsePlainText(text, title, 'paste'), '貼上文字'),
      params,
    );
  },
);

// ── docx ─────────────────────────────────────────────────────────────────────
export type DocxInput = LocalFileInput;
export const docxAdapter = adapter<LocalFileInput>(
  'docx',
  async ({ buffer }) => {
    if (buffer.byteLength === 0) {
      throw new PipelineError('EMPTY_CONTENT', 'probe', 'DOCX 檔案內容為空，未建立文件。');
    }
    return { format: 'docx', byteLength: buffer.byteLength, degradations: [] };
  },
  async ({ buffer, fileName }, params) => {
    try {
      const { parseDocxFile } = await import('../../parsers/docx');
      const parsed = await parseDocxFile(buffer, fileName);
      return await withSimplifiedConversion(
        assertExtractBoundary('docx', parsed, 'DOCX 檔案'),
        params,
      );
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
export type EpubInput = LocalFileInput;
export const epubAdapter = adapter<LocalFileInput>(
  'epub',
  async ({ buffer, probeStaged }) => {
    if (buffer.byteLength === 0) {
      throw new PipelineError('EMPTY_CONTENT', 'probe', 'EPUB 檔案內容為空，未建立文件。');
    }
    let staged: StagedPlan | undefined;
    if (probeStaged) {
      const { getEpubChapterCharCounts } = await import('../../parsers/epub');
      const charCounts = await getEpubChapterCharCounts(buffer);
      const ranges = planEpubRanges(charCounts, EPUB_STAGED_CHAR_BUDGET);
      if (ranges.length > 1) {
        const first = ranges[0];
        staged = {
          totalUnits: charCounts.length,
          ranges,
          message: `長篇 EPUB（共 ${charCounts.length} 章），優先解析第 ${first.start}–${first.end} 章…`,
        };
      }
    }
    return {
      format: 'epub',
      byteLength: buffer.byteLength,
      degradations: [softSizeDegradation('epub', buffer.byteLength)].filter(
        (d): d is NonNullable<typeof d> => d !== null,
      ),
      ...(staged ? { staged } : {}),
    };
  },
  async ({ buffer, fileName, onProgress, range: inputRange }, params) => {
    const chapterRange = params?.range ?? inputRange;
    try {
      const { parseEpubFile } = await import('../../parsers/epub');
      const parsed = await parseEpubFile(
        buffer,
        fileName,
        onProgress,
        chapterRange ? { chapterRange } : undefined,
      );
      // 分段首段可為空（舊行為：ranged 不查 hasReadable，續載補齊）
      return await withSimplifiedConversion(
        assertExtractBoundary('epub', parsed, 'EPUB 檔案', {
          allowEmptySegment: Boolean(chapterRange),
        }),
        params,
      );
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
      return { format: sourceFormat, charCount: html.length, degradations: [] };
    },
    async ({ html, sourceRef }, params) => {
      try {
        const { parseHtmlString } = await import('../../parsers/html');
        const parsed = await parseHtmlString(html, sourceFormat, sourceRef);
        return await withSimplifiedConversion(
          assertExtractBoundary(
            sourceFormat,
            parsed,
            sourceFormat === 'gdoc' ? 'Google 文件' : '網頁',
          ),
          params,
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
