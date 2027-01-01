import { PipelineError } from '../domain/errors';

/**
 * 本機檔案讀取 adapter（M1 純搬移）：Acquire 階段與
 * 舊路徑編排共用，File → ArrayBuffer，零上傳後端。
 */
export async function readFileAsArrayBuffer(file: File): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === 'function') {
    return file.arrayBuffer();
  }
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () =>
      reject(
        reader.error ??
          new PipelineError('READ_FAILED', 'acquire', '無法讀取檔案內容', { retryable: true }),
      );
    reader.readAsArrayBuffer(file);
  });
}
