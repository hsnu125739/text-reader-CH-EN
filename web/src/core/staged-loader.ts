import type {
  SegmentMeta,
  DocumentRecord,
  SourceFormat,
} from '@reader/shared';
import { sourceStore } from '../adapters/db';
import { capabilitiesOf } from '../domain/capabilities';
import { assertStorageQuotaForBytes } from '../app/input-boundary';
import { PipelineError } from '../domain/errors';

// 依真實 20 本中文 PDF 與 6 本中文 EPUB 實測反推（單段目標 <= ~1 MB JSON）：
// - PDF：19/20 本在 100 頁內皆 <= 0.95 MB、桌機 <= 1s；4091 PUA 呼叫由 11 次降為 2 次。
// - EPUB：各書每章差異達 6 倍（123–736 KB/章），改以純文字 150K 字動態切段。
export const PDF_STAGED_PAGE_THRESHOLD = 100;
export const PDF_STAGED_CHUNK_PAGES = 100;
export const EPUB_STAGED_CHAR_BUDGET = 150_000;

const rawBufferCache = new Map<string, ArrayBuffer>();

/** 暫存當次分頁開啟期間的原始檔 ArrayBuffer（關閉分頁後自動釋放） */
export function cacheRawBuffer(documentId: string, buffer: ArrayBuffer): void {
  rawBufferCache.set(documentId, buffer);
}

export function getCachedRawBuffer(documentId: string): ArrayBuffer | undefined {
  return rawBufferCache.get(documentId);
}

export function evictRawBuffer(documentId: string): void {
  rawBufferCache.delete(documentId);
}

export function clearRawBufferCache(): void {
  rawBufferCache.clear();
}

/** 計算字串／ArrayBuffer／Uint8Array 之 SHA-256 十六進位字串（供重傳核對與音訊快取鍵共用） */
export async function computeSha256Hex(data: string | ArrayBuffer | Uint8Array): Promise<string> {
  const view =
    typeof data === 'string'
      ? new TextEncoder().encode(data)
      : data instanceof Uint8Array
        ? data
        : new Uint8Array(data);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 依 EPUB 各章純文字字數與預算動態切分章節區間（1-based 含端點）。
 * - 每段至少包含 1 章（避免單章超預算時卡死）。
 * - 空章（封面／版權／短目錄）會自動併入鄰近區間，不會浪費成獨立分段。
 */
export function planEpubRanges(
  chapterCharCounts: readonly number[],
  charBudget: number = EPUB_STAGED_CHAR_BUDGET
): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let start = 1;
  let accChars = 0;

  for (let i = 0; i < chapterCharCounts.length; i++) {
    const chNum = i + 1;
    const chChars = Math.max(0, chapterCharCounts[i]);
    if (accChars > 0 && accChars + chChars > charBudget) {
      ranges.push({ start, end: chNum - 1 });
      start = chNum;
      accChars = chChars;
    } else {
      accChars += chChars;
    }
  }
  if (chapterCharCounts.length > 0 && start <= chapterCharCounts.length) {
    ranges.push({ start, end: chapterCharCounts.length });
  }
  return ranges;
}

/**
 * PDF 固定頁數分段規劃（每段 PDF_STAGED_CHUNK_PAGES 頁，1-based 含端點）。
 * 供 PDF adapter probe 產出 StagedPlan；與 planEpubRanges 對稱。
 */
export function planPdfRanges(totalPages: number): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  for (let start = 1; start <= totalPages; start += PDF_STAGED_CHUNK_PAGES) {
    ranges.push({ start, end: Math.min(totalPages, start + PDF_STAGED_CHUNK_PAGES - 1) });
  }
  return ranges;
}

/**
 * 依明確的頁碼／章節區間建立分段解析清單（Chunk 0 為已解析，其餘標為 pending）。
 * 單位標籤依 capabilities.unitKind 宣告（編排層不寫格式名分支）。
 */
export function buildSegmentMetasFromRanges(
  format: SourceFormat,
  ranges: ReadonlyArray<{ start: number; end: number }>,
  firstChunkStats: { blockCount: number; sentenceCount: number }
): SegmentMeta[] {
  const unit = capabilitiesOf(format).unitKind === 'chapter' ? '章' : '頁';
  return ranges.map((range, index) => {
    const label =
      range.start === range.end
        ? `第 ${range.start} ${unit}`
        : `第 ${range.start}–${range.end} ${unit}`;
    const isFirst = index === 0;
    return {
      index,
      label,
      pageStart: range.start,
      pageEnd: range.end,
      parseStatus: isFirst ? 'parsed' : 'pending',
      blockCount: isFirst ? firstChunkStats.blockCount : 0,
      sentenceCount: isFirst ? firstChunkStats.sentenceCount : 0,
      sentenceStart: isFirst ? 0 : firstChunkStats.sentenceCount,
    };
  });
}

/**
 * 依總頁數／總章數建立固定尺寸分段解析清單（Chunk 0 為已解析，其餘標為 pending）。
 */
export function buildStagedSegmentMetas(
  format: 'pdf' | 'epub',
  totalUnits: number,
  firstChunkStats: { blockCount: number; sentenceCount: number }
): SegmentMeta[] {
  const ranges =
    capabilitiesOf(format).unitKind === 'chapter'
      ? Array.from({ length: totalUnits }, (_, i) => ({ start: i + 1, end: i + 1 }))
      : planPdfRanges(totalUnits);
  return buildSegmentMetasFromRanges(format, ranges, firstChunkStats);
}

function readBlobArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer();
  }
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new PipelineError('READ_FAILED', 'acquire', '無法讀取檔案內容', { retryable: true }));
    reader.readAsArrayBuffer(blob);
  });
}

/**
 * 解析後續 pending Chunk 前取得原始檔：先查記憶體暫存，沒有再查 IndexedDB `sources`，兩者都沒有回傳 null。
 */
export async function resolveSourceBuffer(doc: DocumentRecord): Promise<ArrayBuffer | null> {
  const cached = getCachedRawBuffer(doc.id);
  if (cached) return cached;

  const source = await sourceStore.getByDocumentId(doc.id);
  if (!source) return null;

  const buf =
    typeof source.data === 'string'
      ? new TextEncoder().encode(source.data).buffer
      : await readBlobArrayBuffer(source.data);
  cacheRawBuffer(doc.id, buf);
  return buf;
}

/**
 * 核對使用者重新上傳的檔案是否與原檔 SHA-256 一致；通過後存入記憶體暫存（若開啟保存原始檔則同步補存）。
 */
export async function verifyAndCacheReupload(
  doc: DocumentRecord,
  file: File,
  saveSourceLocally: boolean
): Promise<{ buffer: ArrayBuffer; sourceId?: string }> {
  if (!doc.sourceSha256) {
    throw new PipelineError('SOURCE_MISMATCH', 'segment', '此文件缺少原始檔案雜湊紀錄，無法安全驗證重傳檔案。');
  }
  const buffer = await readBlobArrayBuffer(file);
  const sha256 = await computeSha256Hex(buffer);

  if (sha256 !== doc.sourceSha256) {
    throw new PipelineError('SOURCE_MISMATCH', 'segment', '所選檔案與原本匯入的檔案不一致，請重新選擇相同檔案以保留進度與編輯結果。');
  }

  cacheRawBuffer(doc.id, buffer);
  let sourceId: string | undefined;
  if (saveSourceLocally) {
    // C-171：存原始檔前查 IDB 配額（與匯入路徑 App.handleImportComplete 同一檢查）
    await assertStorageQuotaForBytes(buffer.byteLength);
    sourceId = doc.sourceId ?? `src-${doc.id}`;
    await sourceStore.save({
      id: sourceId,
      documentId: doc.id,
      format: doc.sourceFormat,
      fileName: file.name,
      mimeType:
        file.type ||
        (doc.sourceFormat === 'pdf' ? 'application/pdf' : 'application/epub+zip'),
      data: file,
      byteLength: buffer.byteLength,
      sha256,
      createdAt: Date.now(),
    });
  }
  return { buffer, ...(sourceId ? { sourceId } : {}) };
}
