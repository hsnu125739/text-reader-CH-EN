import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { pdfAdapter, txtAdapter } from '../src/adapters/formats';
import type { ProbeResult } from '../src/adapters/formats/registry';
import * as facade from '../src/app/orchestrator';
import { runGraph, runGraphSync, type GraphNode } from '../src/app/orchestrator/executor';
import {
  buildImportGraph,
  CLEAN_STRUCTURE_GRAPH,
  SYNC_COMPLETE_GRAPH,
} from '../src/app/orchestrator/graph';
import {
  buildExtractParams,
  resolveLocalFileRoute,
  resolveSegmentRoute,
  routeKindOf,
  shouldProbeStaged,
  templateMatchFor,
} from '../src/app/orchestrator/routing';
import { PipelineError } from '../src/domain/errors';
import { stageOutcome, type StageRunContext } from '../src/domain/stage';

/**
 * A1 orchestrator 拆分驗證：階段圖宣告、執行器通用性（新增階段只改
 * 圖）、格式路由表、門面介面收窄。行為等價由 corpus baseline 與
 * 既有 m1–m5／s7 測試護航；不真打 AI/TTS。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '../src');

function ctx(signal = new AbortController().signal): StageRunContext {
  return { signal, now: () => '2027-01-01T00:00:00.000Z', newId: () => 'id-1' };
}

describe('A1 階段圖宣告（graph）', () => {
  it('匯入圖順序：Acquire→Probe→Extract×2→Classify→Clean→Structure→Finalize', () => {
    const graph = buildImportGraph();
    expect(graph.map((n) => n.name)).toEqual([
      'acquire',
      'probe',
      'extract',
      'extract',
      'classify',
      'clean',
      'structure',
      'finalize',
    ]);
  });

  it('條件節點只讀路由種類：複合跳中段、通用跳複合 Extract、無 acquire 規格跳 Acquire', () => {
    const graph = buildImportGraph();
    const byName = (name: string) => graph.filter((n) => n.name === name);
    const env = (acquire: boolean) =>
      ({ spec: { adapter: txtAdapter, ...(acquire ? { acquire: { file: new File([], 'a.txt'), onAcquired: () => ({}) } } : {}) }, ports: {}, ctx: ctx(), mixedLangMode: 'auto' }) as never;
    expect(byName('acquire')[0].when?.({}, env(true))).toBe(true);
    expect(byName('acquire')[0].when?.({}, env(false))).toBe(false);
    const [compositeExtract, standardExtract] = byName('extract');
    expect(compositeExtract.when?.({ kind: 'composite' }, env(false))).toBe(true);
    expect(compositeExtract.when?.({ kind: 'standard' }, env(false))).toBe(false);
    expect(standardExtract.when?.({ kind: 'standard' }, env(false))).toBe(true);
    for (const name of ['classify', 'clean', 'structure']) {
      expect(byName(name)[0].when?.({ kind: 'standard' }, env(false))).toBe(true);
      expect(byName(name)[0].when?.({ kind: 'composite' }, env(false))).toBe(false);
    }
  });

  it('同步子圖：完成鏈 Clean→Structure→Finalize，續載子集為其前綴', () => {
    expect(SYNC_COMPLETE_GRAPH.map((n) => n.name)).toEqual([
      'clean',
      'structure',
      'finalize',
    ]);
    expect(CLEAN_STRUCTURE_GRAPH.map((n) => n.name)).toEqual(['clean', 'structure']);
    expect(CLEAN_STRUCTURE_GRAPH[0]).toBe(SYNC_COMPLETE_GRAPH[0]);
    expect(CLEAN_STRUCTURE_GRAPH[1]).toBe(SYNC_COMPLETE_GRAPH[1]);
  });
});

describe('A1 執行器通用性（executor 只讀圖）', () => {
  interface State {
    steps: string[];
    value?: number;
  }
  const node = (
    name: GraphNode<State, { ctx: StageRunContext }>['name'],
    label: string,
    when?: GraphNode<State, { ctx: StageRunContext }>['when'],
  ): GraphNode<State, { ctx: StageRunContext }> => ({
    name,
    when,
    async run(state) {
      return stageOutcome(
        { steps: [...state.steps, label], value: (state.value ?? 0) + 1 },
        label === 'b'
          ? [{ stage: 'classify', code: 'X', message: '降級' }]
          : [],
      );
    },
  });

  it('任意節點清單照序執行、條件跳過、降級逐節點交 hook（新增階段只改圖）', async () => {
    const onDegradations = vi.fn();
    const graph = [
      node('probe', 'a'),
      node('extract', 'skip', () => false),
      node('classify', 'b'),
      node('finalize', 'c'),
    ];
    const state = await runGraph(graph, { steps: [] }, { ctx: ctx() }, { onDegradations });
    expect(state.steps).toEqual(['a', 'b', 'c']);
    expect(state.value).toBe(3);
    expect(onDegradations).toHaveBeenCalledTimes(3);
    expect(onDegradations.mock.calls[1][0]).toEqual([
      { stage: 'classify', code: 'X', message: '降級' },
    ]);
  });

  it('取消於節點邊界檢查：預先 abort 不執行任何節點', async () => {
    const run = vi.fn(async () => stageOutcome({}));
    const pre = new AbortController();
    pre.abort();
    await expect(
      runGraph([{ name: 'probe', run }], {}, { ctx: ctx(pre.signal) }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(run).not.toHaveBeenCalled();
  });

  it('同步執行器同語意（條件跳過＋patch 合併）', () => {
    const state = runGraphSync(
      [
        { name: 'clean' as const, run: () => stageOutcome({ steps: ['clean'] }) },
        {
          name: 'structure' as const,
          when: () => false,
          run: () => stageOutcome({ steps: ['never'] }),
        },
      ],
      { steps: [] as string[] },
      {},
    );
    expect(state.steps).toEqual(['clean']);
  });
});

describe('A1 格式路由表（routing）', () => {
  it('本機檔案名路由：副檔名查表、.doc 舊格式、未知格式', () => {
    expect(resolveLocalFileRoute('notes.TXT')).toMatchObject({
      kind: 'routed',
      format: 'txt',
    });
    expect(resolveLocalFileRoute('book.markdown')).toMatchObject({
      kind: 'routed',
      format: 'md',
    });
    expect(resolveLocalFileRoute('old.doc')).toEqual({ kind: 'legacy-doc' });
    expect(resolveLocalFileRoute('x.xyz')).toEqual({ kind: 'unsupported', ext: 'xyz' });
    expect(resolveLocalFileRoute('noext')).toEqual({ kind: 'unsupported', ext: '' });
  });

  it('路由種類由 capabilities 一致性決定，不一致大聲失敗', () => {
    expect(routeKindOf(txtAdapter)).toBe('standard');
    expect(routeKindOf(pdfAdapter)).toBe('composite');
    const wrong = {
      ...txtAdapter,
      capabilities: { ...txtAdapter.capabilities, structuredOutput: true },
    };
    expect(() => routeKindOf(wrong)).toThrow(PipelineError);
  });

  it('Extract 參數閘門：通用鏈只傳 range；複合傳分類政策，分段首段 perPage 強制 false', () => {
    const stagedProbe: ProbeResult = {
      format: 'pdf',
      degradations: [],
      staged: { totalUnits: 10, ranges: [{ start: 1, end: 3 }], message: 'm' },
    };
    const classify = vi.fn();
    const classifyPages = vi.fn();
    const matchTemplate = vi.fn();
    const policy = {
      category: 'prose' as const,
      perPageClassify: true,
      classify,
      classifyPages,
      matchTemplate,
    };
    expect(buildExtractParams(txtAdapter, stagedProbe, policy)).toEqual({
      range: { start: 1, end: 3 },
    });
    expect(buildExtractParams(pdfAdapter, stagedProbe, policy)).toEqual({
      range: { start: 1, end: 3 },
      category: 'prose',
      pageCategories: undefined,
      perPageClassify: false,
      classify,
      classifyPages,
      matchTemplate,
    });
    const unstaged = buildExtractParams(
      pdfAdapter,
      { format: 'pdf', degradations: [] },
      policy,
    );
    expect(unstaged.perPageClassify).toBe(true);
    expect(unstaged).not.toHaveProperty('range');
  });

  it('分段規劃與範本閘門只讀 capabilities；續載資格判定', () => {
    expect(shouldProbeStaged(pdfAdapter, {})).toBe(true);
    expect(shouldProbeStaged(pdfAdapter, { stagedLoading: false })).toBe(false);
    expect(shouldProbeStaged(txtAdapter, {})).toBe(false);
    const matchTemplate = vi.fn();
    expect(templateMatchFor(pdfAdapter, { matchTemplate })).toBe(matchTemplate);
    expect(templateMatchFor(txtAdapter, { matchTemplate })).toBeUndefined();
    expect(resolveSegmentRoute('pdf')).toEqual({
      adapter: pdfAdapter,
      structuredOutput: true,
    });
    expect(() => resolveSegmentRoute('txt')).toThrow(PipelineError);
  });
});

describe('A1 門面介面收窄（index）', () => {
  it('對外只有 7 個入口函數（階段輸入型別與內部鏈函數已內部化）', () => {
    expect(Object.keys(facade).sort()).toEqual([
      'loadPendingSegment',
      'parseFetchedHtml',
      'parseFetchedHtmlAsync',
      'parseLocalFile',
      'parsePastedText',
      'parsePastedTextAsync',
      'runStageChainImport',
    ]);
  });

  it('src 內無任何檔案直引 orchestrator 內部模組（只經門面）', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (full !== path.join(SRC, 'app/orchestrator')) walk(full);
        } else if (/\.tsx?$/.test(entry.name)) {
          const src = readFileSync(full, 'utf8');
          if (/from\s+['"][^'"]*orchestrator\/(graph|executor|routing|stages|entries|segment)['"]/.test(src)) {
            offenders.push(path.relative(SRC, full));
          }
        }
      }
    };
    walk(SRC);
    expect(offenders).toEqual([]);
  });

  it('eslint 內部 import 禁令與格式名分支／D-S4 涵蓋 orchestrator 目錄', () => {
    const config = readFileSync(path.join(HERE, '../../eslint.config.mjs'), 'utf8');
    expect(config).toContain('orchestrator internals are not importable');
    expect(config).toContain("'web/src/app/orchestrator/**/*.ts'");
  });
});
