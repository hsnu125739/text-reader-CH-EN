import type {
  DocCategory,
  DocStyleState,
  ImportProgress,
} from '@reader/shared';
import type {
  ExtractParams,
  FormatAdapter,
  ProbeResult,
} from '../../adapters/formats/registry';
import type {
  CleanedDoc,
  ExtractedDoc,
  FinalizedDoc,
  StructuredDoc,
} from '../../domain/block-boundary';
import { PipelineError, type PipelineStage } from '../../domain/errors';
import type {
  StageName,
  StageOutcome,
  StageRunContext,
} from '../../domain/stage';
import type { CategoryDecision } from '../../domain/types';
import type { MixedLangMode } from '../../types/settings';
import {
  classificationService,
  type ClassificationService,
  type ClassifyFn,
  type ClassifyPagesFn,
  type MatchTemplateFn,
} from '../classification';
import type { NoticeSink } from '../notices';
import { patchOutcome, type GraphNode, type SyncGraphNode } from './executor';
import {
  buildExtractParams,
  routeKindOf,
  templateMatchFor,
  type RouteKind,
} from './routing';
import {
  acquireStage,
  classifyStage,
  cleanStage,
  compositeExtractStage,
  extractStage,
  finalizeStage,
  probeStage,
  runCleanStage,
  runFinalizeStage,
  runStructureStage,
  structureStage,
  type AcquiredSource,
} from './stages';

/**
 * 階段圖宣告（A1）：順序、分支、跳過全部宣告在此，executor 只讀圖
 * 執行——新增階段／改順序只改本表。節點 glue 只選狀態槽位並呼叫
 * 階段；capabilities 解讀歸 routing，階段實作歸 stages。
 * 匯入圖：Acquire? → Probe → Extract（複合｜通用）→ Classify?
 * → Clean? → Structure? → Finalize（複合路由跳過中段直通，§4.4）。
 * 同步子圖（部分進入，§1.2）：Clean → Structure（→ Finalize）。
 */

export interface StageChainImportPorts {
  /** 直接指定互斥類別（跳過 AI 分類） */
  category?: DocCategory;
  /** 整份 AI 分類（開啟 AI 整理時傳入；失敗降級 prose，Q-04） */
  classify?: ClassifyFn;
  /** 逐頁 AI 分類（僅 supportsPerUnitClassify 格式經複合階段呼叫） */
  classifyPages?: ClassifyPagesFn;
  /** 直接指定各頁互斥類別（僅 supportsPerUnitClassify） */
  pageCategories?: Record<number, DocCategory>;
  /** 強制每一頁獨立判定類別（僅 supportsPerUnitClassify；分段首段強制 false） */
  perPageClassify?: boolean;
  /** 範本指紋比對（僅 supportsTemplate 格式啟用，capabilities 閘門） */
  matchTemplate?: MatchTemplateFn;
  mixedLangMode?: MixedLangMode;
  /** 是否對長文件啟用分段解析（預設 true；僅 supportsStagedLoad 格式生效） */
  stagedLoading?: boolean;
  onNotice?: NoticeSink;
  onProgress?: (progress: ImportProgress) => void;
  signal?: AbortSignal;
  /** 測試注入點（fake 分類服務／確定性 id 與時間） */
  classification?: ClassificationService;
  now?: () => string;
  newId?: () => string;
}

/** 匯入鏈組裝規格：來源差異只在此組裝，圖本體無來源分支 */
export interface ChainSpec<Input> {
  adapter: FormatAdapter<Input>;
  /** 本機檔案：Acquire 節點讀檔後以 onAcquired 組裝後續輸入 */
  acquire?: {
    file: File;
    onAcquired: (source: AcquiredSource) => Partial<ImportChainState<Input>>;
  };
  /** 貼上／網頁：意圖本身即輸入（無 Acquire 節點） */
  initial?: Partial<ImportChainState<Input>>;
}

/** 匯入鏈狀態槽位：每節點只寫自己負責的槽位（型別真流通） */
export interface ImportChainState<Input> {
  source?: AcquiredSource;
  probeInput?: Input;
  extractInput?: (params: ExtractParams) => Input;
  /** 本機檔案名：有值才回報 parsing／analyzing／done 進度（舊路徑文案） */
  progressLabel?: string;
  /** 分段首段完成後計算 SHA 並暫存原始檔（本機分段格式） */
  stagedBuffer?: ArrayBuffer;
  probe?: ProbeResult;
  kind?: RouteKind;
  extracted?: ExtractedDoc;
  decision?: CategoryDecision;
  cleaned?: CleanedDoc;
  structured?: StructuredDoc;
  finalized?: FinalizedDoc;
}

export interface ImportChainEnv<Input> {
  spec: ChainSpec<Input>;
  ports: StageChainImportPorts;
  ctx: StageRunContext;
  mixedLangMode: MixedLangMode;
}

/** 圖狀態槽位讀取：順序錯誤（前置節點未產出）大聲失敗，不靜默 undefined */
export function requireSlot<State, Key extends keyof State>(
  state: Readonly<State>,
  key: Key,
  node: PipelineStage,
): NonNullable<State[Key]> {
  const value = state[key];
  if (value === undefined || value === null) {
    throw new PipelineError(
      'UNKNOWN',
      node,
      `階段圖狀態缺少 ${String(key)}（節點順序或條件宣告錯誤）。`,
    );
  }
  return value as NonNullable<State[Key]>;
}

type ImportNode<Input> = GraphNode<ImportChainState<Input>, ImportChainEnv<Input>>;
type ImportState<Input> = Readonly<ImportChainState<Input>>;

/** 節點宣告 helper：階段呼叫＋產出寫入狀態槽位，圖表只剩宣告 */
function defineNode<Input, Out>(
  name: StageName,
  when: ImportNode<Input>['when'],
  runStage: (
    state: ImportState<Input>,
    env: ImportChainEnv<Input>,
  ) => Promise<StageOutcome<Out>>,
  merge: (value: Out, state: ImportState<Input>, env: ImportChainEnv<Input>) =>
    Partial<ImportChainState<Input>>,
): ImportNode<Input> {
  return {
    name,
    when,
    async run(state, env) {
      const outcome = await runStage(state, env);
      return patchOutcome(outcome, merge(outcome.value, state, env));
    },
  };
}

const standardOnly = <Input>(state: ImportState<Input>) => state.kind === 'standard';

/** 匯入階段圖（宣告即文件：順序與條件在此一表） */
export function buildImportGraph<Input>(): ImportNode<Input>[] {
  const extractInput = (state: ImportState<Input>, env: ImportChainEnv<Input>) => {
    const params = buildExtractParams(
      env.spec.adapter,
      requireSlot(state, 'probe', 'extract'),
      env.ports,
    );
    const message = !state.progressLabel
      ? undefined
      : state.probe?.staged
        ? state.probe.staged.message
        : `正在解析 ${state.progressLabel}…`;
    return {
      input: requireSlot(state, 'extractInput', 'extract')(params),
      params,
      ...(message ? { message } : {}),
    };
  };
  return [
    defineNode(
      'acquire',
      (_state, env) => env.spec.acquire !== undefined,
      (_state, env) =>
        acquireStage.run(
          { file: env.spec.acquire!.file, format: env.spec.adapter.format },
          env.ctx,
        ),
      (source, _state, env) => ({
        source,
        ...env.spec.acquire!.onAcquired(source),
      }),
    ),
    {
      // 路由種類與 capabilities 一致性於 Probe 前判定（舊順序：
      // Acquire 後、Probe 前大聲失敗），kind 寫入狀態供條件節點讀
      name: 'probe',
      async run(state, env) {
        const kind = routeKindOf(env.spec.adapter);
        const outcome = await probeStage(env.spec.adapter).run(
          requireSlot(state, 'probeInput', 'probe'),
          env.ctx,
        );
        return patchOutcome(outcome, { probe: outcome.value, kind });
      },
    },
    defineNode(
      'extract',
      (state) => state.kind === 'composite',
      (state, env) =>
        compositeExtractStage(env.spec.adapter, env.ports.category).run(
          extractInput(state, env),
          env.ctx,
        ),
      (structured) => ({ structured }),
    ),
    defineNode(
      'extract',
      standardOnly,
      (state, env) =>
        extractStage(env.spec.adapter).run(extractInput(state, env), env.ctx),
      (extracted) => ({ extracted }),
    ),
    defineNode(
      'classify',
      standardOnly,
      (state, env) =>
        classifyStage({
          classification: env.ports.classification ?? classificationService,
          classify: env.ports.classify,
          matchTemplate: templateMatchFor(env.spec.adapter, env.ports),
        }).run(
          {
            doc: requireSlot(state, 'extracted', 'classify'),
            specifiedCategory: env.ports.category,
          },
          env.ctx,
        ),
      (decision) => ({ decision }),
    ),
    defineNode(
      'clean',
      standardOnly,
      (state, env) =>
        cleanStage.run(
          {
            doc: requireSlot(state, 'extracted', 'clean'),
            decision: requireSlot(state, 'decision', 'clean'),
          },
          env.ctx,
        ),
      (cleaned) => ({ cleaned }),
    ),
    defineNode(
      'structure',
      standardOnly,
      (state, env) =>
        structureStage.run(
          { doc: requireSlot(state, 'cleaned', 'structure') },
          env.ctx,
        ),
      (structured) => ({ structured }),
    ),
    defineNode(
      'finalize',
      undefined,
      (state, env) =>
        finalizeStage.run(
          {
            doc: requireSlot(state, 'structured', 'finalize'),
            mixedLangMode: env.mixedLangMode,
          },
          // 貼上／網頁舊路徑無 analyzing 進度：僅本機檔案回報
          state.progressLabel ? env.ctx : { ...env.ctx, onProgress: undefined },
        ),
      (finalized) => ({ finalized }),
    ),
  ];
}

// ── 同步子圖（部分進入：同步完成鏈／分段續載子集） ─────────────────────────

export interface SyncChainState {
  extracted: ExtractedDoc;
  decision: CategoryDecision;
  cleaned?: CleanedDoc;
  structured?: StructuredDoc;
  finalized?: FinalizedDoc;
}

export interface SyncChainEnv {
  /** Finalize 節點必填（續載子集不跑 Finalize，可缺省） */
  mixedLangMode?: MixedLangMode;
  /** 分段續載沿用前段樣式接續（同步完成鏈缺省） */
  priorStyleState?: DocStyleState;
}

type SyncNode = SyncGraphNode<SyncChainState, SyncChainEnv>;

function defineSyncNode<Out>(
  name: StageName,
  runStage: (state: Readonly<SyncChainState>, env: SyncChainEnv) => StageOutcome<Out>,
  merge: (value: Out) => Partial<SyncChainState>,
): SyncNode {
  return {
    name,
    run(state, env) {
      const outcome = runStage(state, env);
      return patchOutcome(outcome, merge(outcome.value));
    },
  };
}

const cleanSync = defineSyncNode(
  'clean',
  (state) => runCleanStage({ doc: state.extracted, decision: state.decision }),
  (cleaned) => ({ cleaned }),
);
const structureSync = defineSyncNode(
  'structure',
  (state, env) =>
    runStructureStage({
      doc: requireSlot(state, 'cleaned', 'structure'),
      priorStyleState: env.priorStyleState,
    }),
  (structured) => ({ structured }),
);
const finalizeSync = defineSyncNode(
  'finalize',
  (state, env) =>
    runFinalizeStage({
      doc: requireSlot(state, 'structured', 'finalize'),
      mixedLangMode: requireSlot(env, 'mixedLangMode', 'finalize'),
    }),
  (finalized) => ({ finalized }),
);

/** 同步完成鏈：Clean → Structure → Finalize（parsePastedText） */
export const SYNC_COMPLETE_GRAPH: readonly SyncNode[] = [
  cleanSync,
  structureSync,
  finalizeSync,
];

/** 分段續載子集：Clean → Structure（Finalize 由續載合併邏輯處理） */
export const CLEAN_STRUCTURE_GRAPH: readonly SyncNode[] = [cleanSync, structureSync];
