import type { Degradation } from '../domain/types';

/**
 * 非阻斷提示通道（S3，C-167／Q-04＋D-04）：
 * 分類降級、儲存失敗、規則 throw 跳過、輸入軟警告以 notice 呈現（不跳 modal、
 * 不阻斷匯入／閱讀）；其他次要降級維持靜默。degradations[] 為資料來源。
 */
export interface PipelineNotice {
  kind: 'classify' | 'storage' | 'rule' | 'input' | 'contract';
  code: string;
  message: string;
}

export type NoticeSink = (notice: PipelineNotice) => void;

/** 哪些 degradation 需可見化（Q-04：分類/儲存；D-04：規則跳過） */
const VISIBLE_STAGES = new Set<Degradation['stage']>(['classify', 'storage', 'rule']);

export function degradationToNotice(d: Degradation): PipelineNotice | null {
  // M2：Probe 軟警告以 degradations 形狀流通，可見化映射回 input notice
  if (d.stage === 'probe' && d.code === 'SOFT_SIZE_WARNING') {
    return { kind: 'input', code: d.code, message: d.message };
  }
  // F2：簡轉繁字典載入失敗保留簡體原文，使用者須知悉（非阻斷）
  if (d.code === 'S2T_CONVERSION_FAILED' || d.code === 'S2T_CONVERSION_UNAVAILABLE') {
    return { kind: 'input', code: d.code, message: d.message };
  }
  if (!VISIBLE_STAGES.has(d.stage)) return null;
  return { kind: d.stage as PipelineNotice['kind'], code: d.code, message: d.message };
}

export function emitDegradationNotices(
  degradations: readonly Degradation[],
  sink?: NoticeSink,
): PipelineNotice[] {
  const notices: PipelineNotice[] = [];
  for (const d of degradations) {
    const notice = degradationToNotice(d);
    if (!notice) continue;
    notices.push(notice);
    sink?.(notice);
  }
  return notices;
}

export function storageFailureNotice(err: unknown): PipelineNotice {
  const detail =
    err instanceof Error && err.message ? err.message : '本機儲存發生未知錯誤。';
  return {
    kind: 'storage',
    code: 'STORAGE_FAILED',
    message: `儲存失敗，內容可能未保存到本機書架：${detail}`,
  };
}

/**
 * 儲存失敗可見化包裝（C-167）：執行儲存動作，失敗時發 notice 並回傳
 * { ok:false } 而非靜默吞掉；成功回傳 { ok:true, value }。
 * 原始錯誤保留 console。呼叫端決定是否繼續（非阻斷）。
 */
export async function withStorageNotice<T>(
  action: () => Promise<T>,
  sink?: NoticeSink,
): Promise<{ ok: true; value: T } | { ok: false; notice: PipelineNotice }> {
  try {
    return { ok: true, value: await action() };
  } catch (err) {
    console.error('[storage] 儲存失敗原始錯誤：', err);
    const notice = storageFailureNotice(err);
    sink?.(notice);
    return { ok: false, notice };
  }
}
