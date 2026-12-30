import type { DocChunkMeta, DocumentRecord } from '@reader/shared';
import { getSourceByDocumentId, saveSource } from '../db/storage';

// ponytail: 目前僅對 >20 頁 PDF 與 >10 章 EPUB 啟用分段解析；若日後出現數十 MB 純文字/DOCX 再擴充。
export const PDF_STAGED_PAGE_THRESHOLD = 20;
export const PDF_STAGED_CHUNK_PAGES = 10;
export const EPUB_STAGED_CHAPTER_THRESHOLD = 10;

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

/** 計算 ArrayBuffer / Uint8Array 之 SHA-256 十六進位字串（供重傳核對檔案一致性） */
export async function computeSha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const view = data instanceof Uint8Array ? data : new Uint8Array(data);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 依總頁數／總章數建立分段解析清單（Chunk 0 為已解析，其餘標為 pending）。
 */
export function buildStagedChunkMetas(
  format: 'pdf' | 'epub',
  totalUnits: number,
  firstChunkStats: { blockCount: number; sentenceCount: number }
): DocChunkMeta[] {
  const chunkSize = format === 'epub' ? 1 : PDF_STAGED_CHUNK_PAGES;
  const metas: DocChunkMeta[] = [];
  let index = 0;
  for (let start = 1; start <= totalUnits; start += chunkSize) {
    const end = Math.min(totalUnits, start + chunkSize - 1);
    const label =
      format === 'epub'
        ? `第 ${start} 章`
        : start === end
          ? `第 ${start} 頁`
          : `第 ${start}–${end} 頁`;
    const isFirst = index === 0;
    metas.push({
      index,
      label,
      pageStart: start,
      pageEnd: end,
      parseStatus: isFirst ? 'parsed' : 'pending',
      blockCount: isFirst ? firstChunkStats.blockCount : 0,
      sentenceCount: isFirst ? firstChunkStats.sentenceCount : 0,
      sentenceStart: isFirst ? 0 : firstChunkStats.sentenceCount,
    });
    index++;
  }
  return metas;
}

function readBlobArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer();
  }
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new Error('無法讀取檔案內容'));
    reader.readAsArrayBuffer(blob);
  });
}

/**
 * 解析後續 pending Chunk 前取得原始檔：先查記憶體暫存，沒有再查 IndexedDB `sources`，兩者都沒有回傳 null。
 */
export async function resolveSourceBuffer(doc: DocumentRecord): Promise<ArrayBuffer | null> {
  const cached = getCachedRawBuffer(doc.id);
  if (cached) return cached;

  const source = await getSourceByDocumentId(doc.id);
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
    throw new Error('此文件缺少原始檔案雜湊紀錄，無法安全驗證重傳檔案。');
  }
  const buffer = await readBlobArrayBuffer(file);
  const sha256 = await computeSha256Hex(buffer);

  if (sha256 !== doc.sourceSha256) {
    throw new Error('所選檔案與原本匯入的檔案不一致，請重新選擇相同檔案以保留進度與編輯結果。');
  }

  cacheRawBuffer(doc.id, buffer);
  let sourceId: string | undefined;
  if (saveSourceLocally) {
    sourceId = doc.sourceId ?? `src-${doc.id}`;
    await saveSource({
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
