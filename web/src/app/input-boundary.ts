import type { SourceFormat } from '@reader/shared';
import type { RawBlock } from '../domain/types';
import { capabilitiesOf } from '../domain/capabilities';
import { PipelineError } from '../domain/errors';
import type { Degradation } from '../domain/types';

/**
 * 輸入邊界統一（S3，C-171／Q-11／D-05）：
 * - 空內容全格式報錯、不建文件（EMPTY_CONTENT）
 * - txt/md/貼上/docx/網頁（url/gdoc）抽出文字 50 萬字硬上限（INPUT_TOO_LARGE）
 * - PDF/EPUB 100MB 軟警告不硬擋：回傳 notice 介面，編排層提示儲存佔用；
 *   存原始檔前以 checkStorageQuota 查 IDB 配額，不足明確報錯。
 * 門檻唯一來源為 FORMAT_CAPABILITIES.inputLimit（S1 凍結宣告），此處只執行。
 */

export const HARD_CHAR_LIMIT = 500_000;

export function assertNonEmptyText(text: string, formatLabel: string): void {
  if (!text.trim()) {
    throw new PipelineError(
      'EMPTY_CONTENT',
      'acquire',
      `${formatLabel}內容為空，未建立文件。請確認檔案或貼上內容後再試。`,
    );
  }
}

export function assertHardCharLimit(charCount: number, formatLabel: string): void {
  if (charCount > HARD_CHAR_LIMIT) {
    throw new PipelineError(
      'INPUT_TOO_LARGE',
      'acquire',
      `${formatLabel}文字長度為 ${charCount.toLocaleString()} 字元，超過 ${HARD_CHAR_LIMIT.toLocaleString()} 字元上限，建議拆分為多個較小的檔案再分別匯入。`,
    );
  }
}

/** 抽出文字字數（blocks text 合計；docx/網頁硬上限以此計，D-05） */
export function extractedCharCount(blocks: readonly Pick<RawBlock, 'text'>[]): number {
  return blocks.reduce((acc, b) => acc + b.text.length, 0);
}

export function assertExtractedWithinLimit(
  format: SourceFormat,
  blocks: readonly Pick<RawBlock, 'text'>[],
): void {
  const policy = capabilitiesOf(format).inputLimit;
  if (policy.kind !== 'hard-chars') return;
  const count = extractedCharCount(blocks);
  if (count > policy.maxChars) {
    throw new PipelineError(
      'INPUT_TOO_LARGE',
      'extract',
      `抽出文字長度為 ${count.toLocaleString()} 字元，超過 ${policy.maxChars.toLocaleString()} 字元上限，建議拆分為多個較小的檔案再分別匯入。`,
    );
  }
}

export function assertBlocksNonEmpty(
  blocks: readonly Pick<RawBlock, 'text'>[],
  formatLabel: string,
): void {
  const hasReadable = blocks.some((b) => b.text.trim().length > 0);
  if (!hasReadable) {
    throw new PipelineError(
      'EMPTY_CONTENT',
      'extract',
      `${formatLabel}未包含可讀取的文字內容，未建立文件。`,
    );
  }
}

/**
 * 軟警告降級事實（PDF/EPUB，D-05；M2 改 degradations 形狀）：
 * 超過門檻回傳 stage='probe' 的 Degradation，不 throw；編排層經
 * StageOutcome 統一轉非阻斷 notice（app/notices 映射 kind='input'）。
 * S7 起 PDF 由封裝 adapter probe 呼叫（與 EPUB 一致），不觸碰 pdf.ts 解析。
 */
export function softSizeDegradation(
  format: SourceFormat,
  byteLength: number,
): Degradation | null {
  const policy = capabilitiesOf(format).inputLimit;
  if (policy.kind !== 'soft-bytes') return null;
  if (byteLength <= policy.warnBytes) return null;
  const mb = (byteLength / (1024 * 1024)).toFixed(1);
  const warnMb = Math.round(policy.warnBytes / (1024 * 1024));
  return {
    stage: 'probe',
    code: 'SOFT_SIZE_WARNING',
    message: `檔案大小約 ${mb} MB，超過 ${warnMb} MB 提示門檻，將佔用較多本機儲存空間；仍可繼續匯入。`,
  };
}

export interface StorageQuotaEstimate {
  usage?: number;
  quota?: number;
}

/**
 * 存原始檔前 IDB 配額檢查介面（C-171）：estimate 可注入（測試／不同瀏覽器），
 * 預設 navigator.storage.estimate。配額明確不足時 throw 友善訊息；
 * 無法取得估計時放行（不誤擋），僅留 console。
 */
export async function assertStorageQuotaForBytes(
  byteLength: number,
  estimate?: () => Promise<StorageQuotaEstimate>,
): Promise<void> {
  const getEstimate =
    estimate ??
    (typeof navigator !== 'undefined' && navigator.storage?.estimate
      ? () => navigator.storage.estimate()
      : undefined);
  if (!getEstimate) return;
  let est: StorageQuotaEstimate;
  try {
    est = await getEstimate();
  } catch (err) {
    console.warn('[input] 無法取得儲存配額估計，略過檢查：', err);
    return;
  }
  if (est.quota === undefined || est.usage === undefined) return;
  const remaining = est.quota - est.usage;
  if (byteLength > remaining) {
    throw new PipelineError(
      'STORAGE_FAILED',
      'storage',
      '本機儲存空間不足，無法保存此檔案。請清理音訊快取或原始檔後再試。',
    );
  }
}
