import {
  assertStageNotAborted,
  stageOutcome,
  type Degradation,
  type StageName,
  type StageOutcome,
  type StageRunContext,
} from '../../domain/stage';

/**
 * 階段圖執行器（A1）：只讀圖執行，不認識任何格式、階段實作或業務
 * 型別——新增階段／改順序／加條件只改 graph 宣告，執行器零改
 * （OCP）。統一語意在此收斂：逐節點取消檢查（階段邊界）、
 * degradations 逐節點交給 hook（主流程統一轉 notice，Q-04）、
 * 節點產出以 patch 合併進狀態；失敗一律由節點 throw
 * PipelineError，執行器不吞錯、不重試。
 */

export interface GraphNode<State, Env> {
  readonly name: StageName;
  /** 條件節點：false 時跳過（分支只讀路由宣告，不讀格式名） */
  readonly when?: (state: Readonly<State>, env: Env) => boolean;
  run(state: Readonly<State>, env: Env): Promise<StageOutcome<Partial<State>>>;
}

export interface SyncGraphNode<State, Env> {
  readonly name: StageName;
  readonly when?: (state: Readonly<State>, env: Env) => boolean;
  run(state: Readonly<State>, env: Env): StageOutcome<Partial<State>>;
}

export interface GraphHooks {
  onDegradations?: (degradations: readonly Degradation[]) => void;
}

/** 階段 outcome → 狀態 patch outcome（degradations 原樣流通） */
export function patchOutcome<Patch>(
  outcome: StageOutcome<unknown>,
  patch: Patch,
): StageOutcome<Patch> {
  return stageOutcome(patch, outcome.degradations);
}

export async function runGraph<State, Env extends { ctx: StageRunContext }>(
  graph: readonly GraphNode<State, Env>[],
  initial: State,
  env: Env,
  hooks: GraphHooks = {},
): Promise<State> {
  let state = initial;
  for (const node of graph) {
    if (node.when && !node.when(state, env)) continue;
    assertStageNotAborted(env.ctx);
    const outcome = await node.run(state, env);
    assertStageNotAborted(env.ctx);
    hooks.onDegradations?.(outcome.degradations);
    state = { ...state, ...outcome.value };
  }
  return state;
}

/** 同步子圖執行（部分進入：Clean→Structure→Finalize 子集，§1.2） */
export function runGraphSync<State, Env>(
  graph: readonly SyncGraphNode<State, Env>[],
  initial: State,
  env: Env,
  hooks: GraphHooks = {},
): State {
  let state = initial;
  for (const node of graph) {
    if (node.when && !node.when(state, env)) continue;
    const outcome = node.run(state, env);
    hooks.onDegradations?.(outcome.degradations);
    state = { ...state, ...outcome.value };
  }
  return state;
}
