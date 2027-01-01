/**
 * 階段契約（主流程階段契約設計 §二／§三，M1 落地）：
 * 主流程（app 層 orchestrator）擁有階段圖，逐階段呼叫 Stage 入口；
 * 階段相依性一律經 input/output 型別參數傳遞，ctx 只放取消／進度／
 * 非確定性注入，不放業務資料。失敗一律 throw PipelineError（domain/errors），
 * 降級不 throw、回傳值＋degradations[]，由主流程統一轉非阻斷 notice（Q-04）。
 *
 * 11 階段（D-S1：Clean 與 Structure 分開——清理是格式無關除噪、
 * Structure 是類別相關階層，變更理由不同）。
 * M1 txt、M2 全部非 PDF、M4 PDF 複合階段走完整匯入鏈
 * （Acquire→Finalize）；Persist 階段 M4 落地（app/persist）；
 * M5 Enrich 子管線（app/enrich-subpipeline）＋Rebuild 階段
 * （core/rebuild）落地，pipeline.ts 解散（§7.2）；Speech 入口
 * 形狀凍結名稱，barrel 收窄不在本設計範圍（§7.3）。
 *
 * D-S4 落地（M5）：lint 強制中間層禁用持久化區塊型別
 * （持久化區塊型別），僅邊界模組可見 PersistedBlock
 * （domain/block-boundary、core/rebuild、domain/ai-decisions、
 * app/edit-document、core/reanalyze、components、App 組裝層）；
 * parser 內部依 §4.1 零改（Extract 內部形狀，邊界轉換為 Raw）。
 */

export type StageName =
  | 'acquire'
  | 'probe'
  | 'extract'
  | 'classify'
  | 'clean'
  | 'structure'
  | 'finalize'
  | 'persist'
  | 'enrich'
  | 'rebuild'
  | 'speech';

/**
 * 降級事實（Q-04：分類／儲存失敗顯示非阻斷提示的資料來源）。
 * stage 自 M1 擴充為 StageName；'template'／'rule'／'storage' 為既有
 * 子階段標籤（notice 可見性映射依此），隨 M3–M5 收攏逐步改標所屬階段，
 * 新降級一律標 StageName。
 */
export interface Degradation {
  stage: StageName | 'template' | 'rule' | 'storage';
  code: string;
  message: string;
}

/** 階段進度回報：階段只回報事實，主流程聚合後轉 UI 進度形狀 */
export interface StageProgress {
  stage: StageName;
  done: number;
  total?: number;
  message: string;
}

/**
 * 階段執行上下文：取消（真取消）、進度、非確定性注入（沿用既有
 * StageContext 的 now/newId）。業務相依性走 input 參數，不走 ctx（§2.3）。
 */
export interface StageRunContext {
  signal: AbortSignal;
  onProgress?: (progress: StageProgress) => void;
  now: () => string;
  newId: () => string;
}

/**
 * 階段結果：有值必回傳，降級以 degradations[] 明示（kind 區分有無降級）；
 * 失敗一律 throw PipelineError，不回傳錯誤值（§2.1）。
 */
export type StageOutcome<Out> =
  | { kind: 'ok'; value: Out; degradations: Degradation[] }
  | { kind: 'degraded'; value: Out; degradations: Degradation[] };

/** 依 degradations 是否為空組裝 outcome，kind 不由呼叫端手寫（避免不一致） */
export function stageOutcome<Out>(
  value: Out,
  degradations: readonly Degradation[] = [],
): StageOutcome<Out> {
  const list = [...degradations];
  return list.length > 0
    ? { kind: 'degraded', value, degradations: list }
    : { kind: 'ok', value, degradations: list };
}

/** 單一階段入口：格式處理器只實作 Probe／Extract，其餘階段格式無關 */
export interface Stage<In, Out> {
  readonly name: StageName;
  run(input: In, ctx: StageRunContext): Promise<StageOutcome<Out>>;
}

/**
 * 階段內小模組（§五，D-S2 程式碼清單宣告）：純轉換、上下文型別明示，
 * 宣告即文件——增刪步驟＝改清單一行＋加小模組，不做 runtime 外掛系統。
 * 需要 IO 的步驟不進此形狀，留在階段 run 內（副作用只在 Persist／Enrich）。
 */
export interface StageStep<Ctx> {
  readonly name: string;
  apply(ctx: Ctx): Ctx;
}

/** 取消檢查點：主流程於階段邊界呼叫，取消後不產出後續階段結果 */
export function assertStageNotAborted(ctx: StageRunContext): void {
  if (ctx.signal.aborted) {
    throw new DOMException('匯入已取消', 'AbortError');
  }
}
