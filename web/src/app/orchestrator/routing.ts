import type { DocCategory, SourceFormat } from '@reader/shared';
import { LOCAL_FILE_ADAPTERS } from '../../adapters/formats';
import { htmlAdapter, pasteAdapter } from '../../adapters/formats/non-pdf';
import {
  EXTENSION_FORMATS,
  type ExtractParams,
  type FormatAdapter,
  type LocalFileInput,
  type ProbeResult,
} from '../../adapters/formats/registry';
import { PipelineError } from '../../domain/errors';
import type {
  ClassifyFn,
  ClassifyPagesFn,
  MatchTemplateFn,
} from '../classification';

/**
 * 格式路由表（A1）：「哪個來源走哪個 adapter、capabilities 如何
 * 解讀成階段圖分支與 Extract 參數」全部住此一處；graph／executor／
 * entries 不解讀 capabilities、不寫格式名分支（eslint 強制）。
 * 新增格式＝adapter 註冊一行（adapters/formats）＋capabilities
 * 宣告，本表與階段圖零改；路由種類只有兩種（複合／通用鏈），
 * 由 classifyTiming＋structuredOutput 一致性決定（設計 §4.4）。
 */

/** 路由種類：composite＝pre-extract 複合階段直通 Finalize；standard＝通用鏈 */
export type RouteKind = 'composite' | 'standard';

/** 路由政策切片（StageChainImportPorts 的結構子集，介面隔離） */
export interface RoutePolicy {
  category?: DocCategory;
  pageCategories?: Record<number, DocCategory>;
  perPageClassify?: boolean;
  classify?: ClassifyFn;
  classifyPages?: ClassifyPagesFn;
  matchTemplate?: MatchTemplateFn;
  stagedLoading?: boolean;
}

export type LocalFileRoute =
  | { kind: 'legacy-doc' }
  | { kind: 'unsupported'; ext: string }
  | {
      kind: 'routed';
      format: SourceFormat;
      adapter: FormatAdapter<LocalFileInput>;
    };

/** 本機檔案名 → 路由判定（副檔名查表；錯誤呈現時機由入口控制） */
export function resolveLocalFileRoute(fileName: string): LocalFileRoute {
  const ext = fileName.includes('.')
    ? fileName.slice(fileName.lastIndexOf('.') + 1).toLowerCase()
    : '';
  if (ext === 'doc') return { kind: 'legacy-doc' };
  const format = EXTENSION_FORMATS[ext];
  const adapter = format ? LOCAL_FILE_ADAPTERS[format] : undefined;
  if (!format || !adapter) return { kind: 'unsupported', ext };
  return { kind: 'routed', format, adapter };
}

export function pasteRoute() {
  return pasteAdapter;
}

export function htmlRoute(sourceFormat: 'url' | 'gdoc') {
  return htmlAdapter(sourceFormat);
}

/**
 * 路由種類判定＋capabilities 一致性檢查：classifyTiming 與
 * structuredOutput 須一致（pre-extract⇔structured 複合階段、
 * post-extract⇔raw 通用鏈），不一致視為契約錯誤大聲失敗。
 */
export function routeKindOf<Input>(adapter: FormatAdapter<Input>): RouteKind {
  const caps = adapter.capabilities;
  const composite = caps.classifyTiming === 'pre-extract';
  if (composite !== caps.structuredOutput) {
    throw new PipelineError(
      'UNKNOWN',
      'probe',
      `格式 ${adapter.format} 的 capabilities 不一致（classifyTiming=${caps.classifyTiming}、structuredOutput=${caps.structuredOutput}），複合階段契約要求兩者同真或同假。`,
    );
  }
  return composite ? 'composite' : 'standard';
}

/** probe 是否估算分段規劃（僅 supportsStagedLoad 且未停用） */
export function shouldProbeStaged<Input>(
  adapter: FormatAdapter<Input>,
  policy: Pick<RoutePolicy, 'stagedLoading'>,
): boolean {
  return policy.stagedLoading !== false && adapter.capabilities.supportsStagedLoad;
}

/**
 * Extract 參數組裝（capabilities 閘門唯一住所）：分段首段 range；
 * 複合路由才傳分類政策與分類服務窄介面（§2.4），其中
 * supportsPerUnitClassify／supportsTemplate 決定逐頁分類／範本
 * 比對是否傳入；分段首段 perPageClassify 強制 false（長文件首段
 * 只跑一次整份分類，避免逐頁連打整本書，舊行為）。
 */
export function buildExtractParams<Input>(
  adapter: FormatAdapter<Input>,
  probe: ProbeResult,
  policy: RoutePolicy,
): ExtractParams {
  const caps = adapter.capabilities;
  const staged = probe.staged;
  const composite = caps.classifyTiming === 'pre-extract';
  return {
    ...(staged ? { range: staged.ranges[0] } : {}),
    ...(composite
      ? {
          category: policy.category,
          pageCategories: policy.pageCategories,
          perPageClassify: caps.supportsPerUnitClassify
            ? staged
              ? false
              : policy.perPageClassify
            : undefined,
          classify: policy.classify,
          classifyPages: caps.supportsPerUnitClassify
            ? policy.classifyPages
            : undefined,
          matchTemplate: caps.supportsTemplate ? policy.matchTemplate : undefined,
        }
      : {}),
  };
}

export interface SegmentRoute {
  adapter: FormatAdapter<LocalFileInput>;
  /** 產出已結構化（複合格式直通）或需走 Clean→Structure 子集 */
  structuredOutput: boolean;
}

/** 分段續載路由（supportsStagedLoad 宣告可續載格式） */
export function resolveSegmentRoute(sourceFormat: SourceFormat): SegmentRoute {
  const adapter = LOCAL_FILE_ADAPTERS[sourceFormat];
  if (!adapter || !adapter.capabilities.supportsStagedLoad) {
    throw new PipelineError(
      'SEGMENT_UNSUPPORTED',
      'segment',
      `目前不支援 ${sourceFormat} 的分段續載。`,
    );
  }
  return { adapter, structuredOutput: adapter.capabilities.structuredOutput };
}

/** Classify 階段範本比對閘門（僅 supportsTemplate 格式啟用，Q-02） */
export function templateMatchFor<Input>(
  adapter: FormatAdapter<Input>,
  policy: Pick<RoutePolicy, 'matchTemplate'>,
): MatchTemplateFn | undefined {
  return adapter.capabilities.supportsTemplate ? policy.matchTemplate : undefined;
}
