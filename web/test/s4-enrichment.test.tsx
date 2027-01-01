/**
 * S4 Enrichment 與 App 用例抽取驗證：fake API 永不真打 AI/TTS、不用通行碼。
 * 覆蓋：背景任務抽象、orchestrator 觸發時機/失敗語意/真取消、PUA job、
 * 還原二選一 C-168、api client AbortSignal+401 注入、hooks 單元。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentRecord } from '@reader/shared';
import {
  aiClean,
  ApiClientError,
  configureApiClient,
  getQuota,
} from '../src/api/client';
import { BackgroundTaskRunner } from '../src/app/background-tasks';
import {
  planRestore,
  restoreWithChoice,
  DEFAULT_RESTORE_CHOICE,
} from '../src/app/edit-document';
import {
  EnrichmentOrchestrator,
  type EnrichmentNotice,
  type EnrichmentPorts,
} from '../src/app/enrichment';
import {
  parsePastedText,
} from '../src/app/orchestrator';
import { applyAiDecisions, selectAiWindow } from '../src/domain/ai-decisions';
import { useLibrary } from '../src/hooks/useLibrary';
import { useQuotaVoices } from '../src/hooks/useQuotaVoices';
import { classifySettingsChange, useSettings } from '../src/hooks/useSettings';
import { useUnlock } from '../src/hooks/useUnlock';
import { DEFAULT_SETTINGS } from '../src/types/settings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const flush = () => new Promise((r) => setTimeout(r, 0));
async function flushUntil(cond: () => boolean, tries = 100): Promise<void> {
  for (let i = 0; i < tries && !cond(); i++) await flush();
  expect(cond()).toBe(true);
}

function makeDoc(): DocumentRecord {
  const doc = parsePastedText(
    [
      '導覽列雜訊文字',
      '',
      '真正的文章標題',
      '',
      '這是正文第一句。這是第二句。',
      '',
      '短短一行',
      '',
      '另一段需要判斷的文字內容在這裡。',
    ].join('\n'),
  );
  return doc;
}

interface Harness {
  orchestrator: EnrichmentOrchestrator;
  runner: BackgroundTaskRunner;
  getDoc: () => DocumentRecord;
  commits: DocumentRecord[];
  notices: (EnrichmentNotice | null)[];
  busyLog: boolean[];
  setDoc: (doc: DocumentRecord | null) => void;
}

function makeHarness(
  initial: DocumentRecord,
  ports: Partial<EnrichmentPorts> = {},
  runner = new BackgroundTaskRunner(),
): Harness {
  let active: DocumentRecord | null = initial;
  const commits: DocumentRecord[] = [];
  const notices: (EnrichmentNotice | null)[] = [];
  const busyLog: boolean[] = [];
  const orchestrator = new EnrichmentOrchestrator(
    {
      getActiveDoc: () => active,
      getSettings: () => ({
        mixedLangMode: 'auto_per_sentence',
        readingOptions: {},
        aiAssistEnabled: true,
      }),
      getPlayerIndex: () => 0,
      commitDoc: async (doc) => {
        active = doc;
        commits.push(doc);
        return true;
      },
      onAiBusyChange: (b) => busyLog.push(b),
      onAiNotice: (n) => notices.push(n),
      ...ports,
    },
    runner,
  );
  return {
    orchestrator,
    runner,
    getDoc: () => active!,
    commits,
    notices,
    busyLog,
    setDoc: (doc) => {
      active = doc;
    },
  };
}

const okAiClean: NonNullable<EnrichmentPorts['aiClean']> = async (blocks, _s, onBatch) => {
  const decisions = blocks.map((b) => ({ id: b.id, role: 'body' as const, confidence: 0.9 }));
  await onBatch(decisions);
  return decisions;
};
const okMerge: NonNullable<EnrichmentPorts['aiMergePairs']> = async () => [];
const okHierarchy: NonNullable<EnrichmentPorts['aiHierarchy']> = async () => [];

describe('S4 背景任務抽象', () => {
  it('防重入、真取消、tombstone 執行前與 commit 前檢查', async () => {
    const tombstoned = new Set<string>(['dead']);
    const runner = new BackgroundTaskRunner({
      isTombstoned: async (id) => tombstoned.has(id),
    });
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const task = {
      id: 'ai:doc1',
      kind: 'ai-structure' as const,
      documentId: 'doc1',
      run: async () => {
        runs++;
        await gate;
      },
    };
    expect(runner.tryRun(task)).toBe(true);
    expect(runner.tryRun(task)).toBe(false); // 防重入
    await flushUntil(() => runs === 1);
    expect(runner.cancel({ documentId: 'doc1' })).toBe(1);
    release();
    await flushUntil(() => runner.activeCount === 0);

    // tombstone：不執行 run（不耗額度）
    let deadRuns = 0;
    expect(
      runner.tryRun({
        id: 'ai:dead',
        kind: 'ai-structure',
        documentId: 'dead',
        run: async () => {
          deadRuns++;
        },
      }),
    ).toBe(true);
    await flushUntil(() => runner.activeCount === 0);
    expect(deadRuns).toBe(0);

    // commitIfAlive：取消/tombstone 時不 commit
    const ctrl = new AbortController();
    let committed = 0;
    expect(await runner.commitIfAlive('doc1', ctrl.signal, async () => { committed++; })).toBe(true);
    ctrl.abort();
    expect(await runner.commitIfAlive('doc1', ctrl.signal, async () => { committed++; })).toBe(false);
    expect(
      await runner.commitIfAlive('dead', new AbortController().signal, async () => { committed++; }),
    ).toBe(false);
    expect(committed).toBe(1);
  });
});

describe('S4 enrichment orchestrator（fake API）', () => {
  it('觸發時機：auto 暫停不跑、手動可跑；三步成功每批 commit 且原文不變', async () => {
    const doc = { ...makeDoc(), aiAutoPaused: true };
    expect(selectAiWindow(doc, 0).candidates.length).toBeGreaterThan(0);
    const calls: string[] = [];
    const h = makeHarness(doc, {
      aiClean: async (b, s, onBatch, o) => { calls.push('clean'); return okAiClean(b, s, onBatch, o); },
      aiMergePairs: async (...a) => { calls.push('merge'); return okMerge(...a); },
      aiHierarchy: async (...a) => { calls.push('hierarchy'); return okHierarchy(...a); },
    });
    // Q-05：auto 觸發在暫停時不呼叫 AI（省額度、漸進不漂移）
    expect(h.orchestrator.triggerAi({ trigger: 'on-open' })).toBe(false);
    expect(h.orchestrator.triggerAi({ trigger: 'near-playback' })).toBe(false);
    expect(calls).toEqual([]);
    // 手動觸發可跑且清除暫停
    expect(h.orchestrator.triggerAi({ trigger: 'manual' })).toBe(true);
    await flushUntil(() => !h.orchestrator.aiBusy && h.commits.length > 0);
    expect(calls[0]).toBe('clean');
    expect(h.getDoc().aiAutoRan).toBe(true);
    expect(h.getDoc().aiAutoPaused).toBeUndefined();
    expect(h.getDoc().blocks.map((b) => b.text)).toEqual(doc.blocks.map((b) => b.text));
    expect(h.busyLog).toEqual([true, false]);
  });

  it('失敗語意：role 失敗中止整輪；merge 失敗續 hierarchy；hierarchy 失敗保留規則', async () => {
    // role 失敗 → merge/hierarchy 不呼叫
    let mergeCalls = 0;
    let hierarchyCalls = 0;
    const h1 = makeHarness(makeDoc(), {
      aiClean: async () => { throw new Error('role boom'); },
      aiMergePairs: async () => { mergeCalls++; return []; },
      aiHierarchy: async () => { hierarchyCalls++; return []; },
    });
    expect(h1.orchestrator.triggerAi({ trigger: 'manual' })).toBe(true);
    await flushUntil(() => !h1.orchestrator.aiBusy);
    expect(mergeCalls).toBe(0);
    expect(hierarchyCalls).toBe(0);
    expect(h1.notices.at(-1)).toEqual({ type: 'error', message: 'role boom' });

    // merge/hierarchy 需要有工作才會呼叫：以跨頁配對與標題層級構造
    const base = makeDoc();
    const song = { fontSize: 12, isBold: false, fontFamily: 'Song', alignment: 'left' as const, gapBeforeRatio: 1.2, gapAfterRatio: 1.1, weight: 5 };
    const withWork: DocumentRecord = {
      ...base,
      sourceFormat: 'pdf',
      blocks: base.blocks.map((b, i) => ({
        ...b,
        style: song,
        pageNumber: i < 3 ? 1 : 2,
        ...(i === 1 ? { role: 'heading' as const, ruleRole: 'heading' as const, level: 1, ruleLevel: 1 } : {}),
        ...(i === 2 ? { text: '跨頁未完成的句子還沒有' } : {}),
        ...(i === 3 ? { text: '結束就到了下一頁。' } : {}),
      })),
    };
    const order: string[] = [];
    const h2 = makeHarness(withWork, {
      aiClean: async (blocks, _s, onBatch) => {
        const decisions = blocks.map((b) => ({ id: b.id, role: 'none' as const, confidence: 0.9 }));
        await onBatch(decisions);
        return decisions;
      },
      aiMergePairs: async () => { order.push('merge'); throw new Error('merge boom'); },
      aiHierarchy: async () => { order.push('hierarchy'); throw new Error('hier boom'); },
    });
    expect(h2.orchestrator.triggerAi({ trigger: 'manual' })).toBe(true);
    await flushUntil(() => !h2.orchestrator.aiBusy);
    // merge 失敗仍續 hierarchy；兩者錯誤彙總提示不靜默、規則層級保留
    expect(order).toEqual(['merge', 'hierarchy']);
    const last = h2.notices.at(-1);
    expect(last?.type).toBe('error');
    expect(last?.message).toContain('跨頁合併失敗（已保留原分段）');
    expect(last?.message).toContain('層次確認失敗（已保留規則層級）');
  });

  it('429 冷卻：auto 在冷卻期不重打（額度保護）', async () => {
    let cleanCalls = 0;
    const h = makeHarness(makeDoc(), {
      aiClean: async () => {
        cleanCalls++;
        throw new ApiClientError(429, { code: 'RATE_LIMITED', message: 'rate limited' }, 60);
      },
      aiMergePairs: okMerge,
      aiHierarchy: okHierarchy,
    });
    expect(h.orchestrator.triggerAi({ trigger: 'on-open' })).toBe(true);
    await flushUntil(() => !h.orchestrator.aiBusy);
    expect(cleanCalls).toBe(1);
    expect(h.orchestrator.cooldownRemainingMs).toBeGreaterThan(0);
    expect(h.orchestrator.triggerAi({ trigger: 'near-playback' })).toBe(false);
    expect(h.orchestrator.triggerAi({ trigger: 'segment-loaded' })).toBe(false);
    expect(cleanCalls).toBe(1);
    expect(h.notices.at(-1)?.message).toContain('免費 AI 額度達速率限制已暫停');
  });

  it('真取消：離開文件取消排隊批次，已 commit 批次保留且不顯示錯誤', async () => {
    const doc = makeDoc();
    const h = makeHarness(doc, {
      aiClean: async (blocks, _s, onBatch, { signal }) => {
        const first = blocks.slice(0, 1).map((b) => ({ id: b.id, role: 'noise' as const, confidence: 0.95 }));
        await onBatch(first); // 第一批 commit
        await new Promise<never>((_resolve, reject) => {
          if (signal.aborted) reject(new DOMException('aborted', 'AbortError'));
          else {
            signal.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError')),
            );
          }
        });
        return first;
      },
      aiMergePairs: okMerge,
      aiHierarchy: okHierarchy,
    });
    expect(h.orchestrator.triggerAi({ trigger: 'on-open' })).toBe(true);
    await flushUntil(() => h.commits.length >= 1);
    const committedTexts = h.getDoc().blocks.map((b) => b.text);
    h.orchestrator.cancelExceptDocument(null); // 離開文件
    await flushUntil(() => !h.orchestrator.aiBusy);
    expect(h.getDoc().blocks.map((b) => b.text)).toEqual(committedTexts);
    expect(h.notices.filter((n) => n?.type === 'error')).toEqual([]);
  });

  it('applyAiDecisions 純函數：不改輸入、門檻 0.72、注入時間確定性、無 text 改寫', () => {
    const doc = makeDoc();
    const target = doc.blocks.find((b) => b.role !== 'heading')!;
    const snapshot = JSON.stringify(doc);
    const low = applyAiDecisions(
      doc,
      [{ id: target.id, role: 'noise', confidence: 0.71 }],
      'auto_per_sentence',
      { nowIso: '2027-01-01T00:00:00.000Z' },
    );
    expect(JSON.stringify(doc)).toBe(snapshot); // 輸入不被修改
    const lowBlock = low.blocks.find((b) => b.id === target.id)!;
    if (target.ruleRole !== 'noise') {
      expect(lowBlock.role).toBe(target.ruleRole); // <0.72 退回規則
      expect(lowBlock.flags).toContain('ai_rule_disagree');
    }
    const high = applyAiDecisions(
      doc,
      [{ id: target.id, role: 'noise', confidence: 0.72 }],
      'auto_per_sentence',
      { nowIso: '2027-01-01T00:00:00.000Z' },
    );
    expect(high.blocks.find((b) => b.id === target.id)!.role).toBe('noise');
    expect(high.blocks.map((b) => b.text)).toEqual(doc.blocks.map((b) => b.text));
    expect(high.updatedAt).toBe('2027-01-01T00:00:00.000Z');
  });
});

describe('S4 PUA job（fake API）', () => {
  function puaDoc(): DocumentRecord {
    const base = makeDoc();
    return {
      ...base,
      sourceFormat: 'pdf',
      blocks: base.blocks.map((b, i) =>
        i === 0 ? { ...b, text: '造字\uE001測試', rawText: '造字\uE001測試', pageNumber: 1 } : b,
      ),
    };
  }

  it('快取建議直接套用零 API；未辨識送 Vision 後套用且不覆蓋 user 對映', async () => {
    let recognizeCalls = 0;
    const cached: DocumentRecord = {
      ...puaDoc(),
      glyphSuggestions: { '\uE001': { best: '龘', alts: [] } },
    };
    const h1 = makeHarness(cached, {
      recognizePuaGlyphs: async () => { recognizeCalls++; return { results: {}, modelUsed: 'fake' }; },
    });
    h1.orchestrator.triggerPua(cached, true);
    await flush();
    expect(recognizeCalls).toBe(0);
    expect(h1.getDoc().glyphMap?.['\uE001']).toBe('龘');

    const fresh = puaDoc();
    const h2 = makeHarness(fresh, {
      resolveSourceBuffer: async () => new ArrayBuffer(8),
      renderPuaContactSheet: async () => ({ base64: 'AA==', mimeType: 'image/png' as const }),
      recognizePuaGlyphs: async () => {
        recognizeCalls++;
        return { results: { '1': { best: '龘', alts: [] } }, modelUsed: 'fake' };
      },
    });
    h2.orchestrator.triggerPua(fresh, true);
    await flushUntil(() => h2.getDoc().glyphMap?.['\uE001'] === '龘');
    expect(recognizeCalls).toBe(1);
  });

  it('Vision 失敗顯示錯誤且已嘗試不立即重打（D-01 延後）', async () => {
    let calls = 0;
    const errors: unknown[] = [];
    const doc = puaDoc();
    const h = makeHarness(doc, {
      resolveSourceBuffer: async () => new ArrayBuffer(8),
      renderPuaContactSheet: async () => ({ base64: 'AA==', mimeType: 'image/png' as const }),
      recognizePuaGlyphs: async () => {
        calls++;
        throw new ApiClientError(429, { code: 'RATE_LIMITED', message: 'vision quota' });
      },
      onPuaError: (e) => errors.push(e),
    });
    h.orchestrator.triggerPua(doc, true);
    await flushUntil(() => errors.some((e) => e !== null));
    expect(calls).toBe(1);
    h.orchestrator.triggerPua(h.getDoc(), true);
    await flush();
    expect(calls).toBe(1); // attempted 防重打
  });
});

describe('S4 還原二選一 C-168', () => {
  function docWithUserCorrection(): DocumentRecord {
    const base = makeDoc();
    const blocks = base.blocks.map((b, i) =>
      i === 2 ? { ...b, role: 'quote' as const, roleSource: 'user' as const, skipped: false } : b,
    );
    const anchor = blocks[2].anchor!;
    return {
      ...base,
      blocks,
      aiCleaned: true,
      overrides: [{ anchor, role: 'quote', skipped: false, text: '使用者改過的文字。' }],
    };
  }
  const settings = { mixedLangMode: 'auto_per_sentence' as const, readingOptions: {} };

  it('有 user 修正需提示且預設保留；無修正不提示', () => {
    expect(DEFAULT_RESTORE_CHOICE).toBe('keep-user');
    const plan = planRestore(docWithUserCorrection(), 'rules');
    expect(plan.requiresChoice).toBe(true);
    expect(plan.userCorrectionCount).toBe(1);
    expect(planRestore(makeDoc(), 'rules').requiresChoice).toBe(false);
  });

  it('保留：user 角色與文字套回；完全覆蓋：修正與 overrides 清除', () => {
    const doc = docWithUserCorrection();
    const kept = restoreWithChoice(doc, 'rules', 'keep-user', settings);
    const keptBlock = kept.blocks[2];
    expect(keptBlock.role).toBe('quote');
    expect(keptBlock.roleSource).toBe('user');
    expect(keptBlock.text).toBe('使用者改過的文字。');
    expect(kept.overrides).toHaveLength(1);

    const overwritten = restoreWithChoice(doc, 'rules', 'overwrite', settings);
    expect(overwritten.blocks[2].role).toBe(overwritten.blocks[2].ruleRole);
    expect(overwritten.blocks[2].text).not.toBe('使用者改過的文字。');
    expect(overwritten.overrides).toBeUndefined();
    expect(overwritten.unmatchedOverrides).toBeUndefined();
  });

  it('套不回進 unmatched 不靜默丟失（snapshot 結構改變）', () => {
    const doc = docWithUserCorrection();
    const snapDoc: DocumentRecord = {
      ...doc,
      previousSnapshot: {
        blocks: doc.blocks.map((b, i) => ({
          ...b,
          id: `snap-${i}`,
          text: `完全不同的段落 ${i}，內容與原來無關。`,
          anchor: `0|完全不同的段落${i}|${i}`,
          roleSource: 'rule' as const,
        })),
        category: 'prose',
        savedAt: '2027-01-01T00:00:00.000Z',
      },
    };
    const restored = restoreWithChoice(snapDoc, 'snapshot', 'keep-user', settings);
    expect(restored.unmatchedOverrides?.length).toBeGreaterThan(0);
    expect(restored.unmatchedOverrides?.[0].text).toContain('使用者改過的文字');
  });
});

describe('S4 hooks', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  function renderHook<T>(useHook: () => T): { current: T } {
    const box = { current: undefined as T };
    function Probe() {
      box.current = useHook();
      return null;
    }
    act(() => root.render(<Probe />));
    return box;
  }

  it('useSettings：變更分類與落盤', () => {
    const persisted: unknown[] = [];
    const hook = renderHook(() => useSettings(async (s) => { persisted.push(s); }));
    expect(classifySettingsChange(DEFAULT_SETTINGS, DEFAULT_SETTINGS).needsDocumentRebuild).toBe(false);
    act(() => {
      hook.current.changeSettings({ ...DEFAULT_SETTINGS, mixedLangMode: 'document_primary' });
    });
    expect(hook.current.settings.mixedLangMode).toBe('document_primary');
    expect(persisted).toHaveLength(1);
  });

  it('useQuotaVoices：序號防護舊回應不覆蓋', async () => {
    const resolvers: ((v: never) => void)[] = [];
    const quota = (n: number) =>
      ({
        monthKey: '2027-01',
        aiRequestsToday: n,
        tiers: {
          wavenet: { tier: 'wavenet', usedChars: 0, hardLimitChars: 1, freeTierChars: 1 },
          neural2: { tier: 'neural2', usedChars: 0, hardLimitChars: 1, freeTierChars: 1 },
          chirp3_hd: { tier: 'chirp3_hd', usedChars: 0, hardLimitChars: 1, freeTierChars: 1 },
        },
      }) as never;
    const hook = renderHook(() =>
      useQuotaVoices({
        fetchQuota: () => new Promise((r) => resolvers.push(r as never)),
        fetchVoices: async () => [],
      }),
    );
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => { p1 = hook.current.refreshQuota(); });
    act(() => { p2 = hook.current.refreshQuota(); });
    await act(async () => { resolvers[1](quota(2)); await p2; });
    expect(hook.current.quota?.aiRequestsToday).toBe(2);
    await act(async () => { resolvers[0](quota(1)); await p1; });
    expect(hook.current.quota?.aiRequestsToday).toBe(2); // 舊回應被丟棄
  });

  it('useLibrary：摘要單一 commit 入口；useUnlock：解鎖與鎖定', async () => {
    const lib = renderHook(() => useLibrary());
    const doc = makeDoc();
    act(() => { lib.current.upsertSummary(doc, true); });
    expect(lib.current.docs).toHaveLength(1);
    expect(lib.current.docs[0].id).toBe(doc.id);
    act(() => { lib.current.removeDoc(doc.id); });
    expect(lib.current.docs).toHaveLength(0);

    const unlock = renderHook(() => useUnlock({ verify: async () => {} }));
    await act(async () => { await unlock.current.handleUnlock('fake-passcode'); });
    expect(unlock.current.unlocked).toBe(true);
    act(() => { unlock.current.handleLock(); });
    expect(unlock.current.unlocked).toBe(false);
  });
});

describe('S4 api client AbortSignal 與 401 注入（fake fetch）', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    configureApiClient({ onUnauthorized: null });
  });

  it('401 handler 注入與 dispose 不誤清', async () => {
    let unauthorized = 0;
    const dispose = configureApiClient({ onUnauthorized: () => { unauthorized++; } });
    vi.stubGlobal('fetch', async () =>
      new Response(
        JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'bad passcode' } }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      ),
    );
    await expect(getQuota()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(unauthorized).toBe(1);
    dispose();
    await expect(getQuota()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(unauthorized).toBe(1);
  });

  it('已取消 signal 不送出請求；排隊中取消不送出第二批', async () => {
    let fetchCalls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => (releaseFirst = r));
    vi.stubGlobal('fetch', async () => {
      fetchCalls++;
      if (fetchCalls === 1) await firstGate;
      return new Response(JSON.stringify({ decisions: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    // 已取消：零 fetch
    const pre = new AbortController();
    pre.abort();
    await expect(
      aiClean([{ id: 'a', preview: 'x', charCount: 1 }], undefined, undefined, { signal: pre.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchCalls).toBe(0);

    // 第一批佔佇列、第二批排隊中取消 → 第二批永不送出
    const first = aiClean([{ id: 'a', preview: 'x', charCount: 1 }]);
    await flushUntil(() => fetchCalls === 1);
    const secondCtrl = new AbortController();
    const second = aiClean([{ id: 'b', preview: 'y', charCount: 1 }], undefined, undefined, {
      signal: secondCtrl.signal,
    });
    secondCtrl.abort();
    releaseFirst();
    await expect(first).resolves.toEqual([]);
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchCalls).toBe(1);
  });
});
