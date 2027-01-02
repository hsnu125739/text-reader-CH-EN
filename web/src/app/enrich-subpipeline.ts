/**
 * Enrich 子管線（主流程階段契約設計 §4.6／§6.2 M5）：Enrich 階段對外
 * 入口不變（文件＋區段，部分進入），內部改呼叫具名子階段——
 *   enrich-clean     Clean 標注子集（AI role 決策套用；快取/免檢先落盤）
 *   enrich-merge     跨頁合併標注（AI merge 決策套用）
 *   enrich-hierarchy Structure 標注子集（AI 層次決策套用）
 *   enrich-pua       PUA 造字辨識（Vision 建議套用）
 * 冷卻／批次排程／rate-limit／觸發時機／通知文案留在 app/enrichment
 * （深模組不拆）；子階段只做「選取→AI 決策→套用→commit」，
 * 相依性一律經 input ports 參數注入（§2.3），取消經 StageRunContext。
 * AI 決策型別無 text 欄位（shared/contract），原文不可改寫由型別保證；
 * 漸進語意不變（Q-05：只整理讀到區段、省額度，視窗選取在
 * core/ai-decisions selectAiWindow）。失敗語意逐字複刻 M4 前行為：
 * role 失敗 throw 中止整輪、merge／hierarchy 失敗回 error 續行、
 * 每批 commit 落盤、取消靜默（呼叫端判定）。
 */
import type {
  BlockRole,
  DocumentRecord,
  PuaGlyphSuggestion } from '@reader/shared';
import {
  isAbortError,
  type AiCleanBlockInput,
  type AiCleanDecision,
  type AiHierarchyDecision,
  type AiHierarchyItemInput,
  type AiHierarchyKind,
  type AiMergeDecision,
  type AiMergePairInput,
  type AiOcrGlyphsRequest,
  type AiOcrGlyphsResponse } from '../api/client';
import { applyGlyphMapToDocument } from '../core/rebuild';
import {
  buildNumberedPuaContexts,
  type PuaGlyphInfo,
  type renderPuaContactSheet } from '../core/pua';
import {
  applyAiDecisions,
  applyAiHierarchyDecisions,
  applyAiMergeDecisions,
  expandAiDecisions,
  selectBlocksForAiHierarchy,
  selectCrossPageMergePairs,
  type AiWindowPlan } from '../core/ai-decisions';
import {
  stageOutcome,
  type StageOutcome,
  type StageRunContext } from '../domain/stage';
import type { MixedLangMode } from '../types/settings';

/** Enrich 設定切片（§2.3 設定以參數傳入，不讀全域） */
export interface EnrichmentSettings {
  mixedLangMode: MixedLangMode;
  readingOptions: Record<string, boolean | string>;
  aiAssistEnabled: boolean;
}

export type EnrichSubStageName =
  | 'enrich-clean'
  | 'enrich-merge'
  | 'enrich-hierarchy'
  | 'enrich-pua';

/** Enrich 子階段入口：與 Stage 同形狀，name 為子階段名（stage 恆 enrich） */
export interface EnrichSubStage<In, Out> {
  readonly name: EnrichSubStageName;
  run(input: In, ctx: StageRunContext): Promise<StageOutcome<Out>>;
}

/** AI 三步子階段共用 ports（編排層組裝注入，測試以 fake 注入） */
export interface EnrichAiPorts {
  /** 目前文件最新快照；文件切換／類別變更／暫停／取消時回 null 中止 */
  getFreshDoc: () => DocumentRecord | null;
  getSettings: () => EnrichmentSettings;
  /** commit 至 UI 狀態並落盤（tombstone／取消時回 false） */
  commitDoc: (doc: DocumentRecord) => Promise<boolean>;
  statusCb: (message: string) => void;
  /** 429 冷卻登記（編排層集中管理，保護額度） */
  noteRateLimited: (err: unknown) => void;
}

export interface EnrichCleanInput {
  ports: EnrichAiPorts;
  windowPlan: AiWindowPlan;
  clearAutoPaused: boolean;
  /** 每批 commit 後回報累計送出數（失敗時編排層據此組已保存提示） */
  onSentCount?: (sentCount: number) => void;
  aiClean: (
    blocks: AiCleanBlockInput[],
    onStatus: ((message: string) => void) | undefined,
    onBatchDone: (decisions: AiCleanDecision[]) => Promise<void>,
    options: { signal: AbortSignal },
  ) => Promise<AiCleanDecision[]>;
}

export interface EnrichCleanOutput {
  sentCount: number;
  cachedCount: number;
  /** 文件切換等中止整輪（呼叫端靜默結束） */
  aborted: boolean;
}

/**
 * Clean 標注子集：先落盤快取命中與明確免檢（零 token），再分批呼叫
 * AI role 判斷、每批合併至最新 doc 並 commit；取消時排隊批次不送出
 * （client 佇列真取消），已 commit 批次保留。
 */
export const enrichCleanStage: EnrichSubStage<EnrichCleanInput, EnrichCleanOutput> = {
  name: 'enrich-clean',
  async run({ ports, windowPlan, clearAutoPaused, onSentCount, aiClean }, ctx) {
    const cachedCount = windowPlan.cachedDecisions.length;
    let sentCount = 0;
    let autoCheckedApplied = false;

    if (windowPlan.cachedDecisions.length > 0 || windowPlan.autoCheckedIds.length > 0) {
      const fresh = ports.getFreshDoc();
      if (!fresh) return stageOutcome({ sentCount, cachedCount, aborted: true });
      const curSettings = ports.getSettings();
      const next = applyAiDecisions(fresh, windowPlan.cachedDecisions, curSettings.mixedLangMode, {
        autoCheckedIds: windowPlan.autoCheckedIds,
        readingOptions: curSettings.readingOptions,
        clearAutoPaused,
      });
      autoCheckedApplied = true;
      if (!(await ports.commitDoc(next))) {
        return stageOutcome({ sentCount, cachedCount, aborted: true });
      }
    }

    let abortedByChange = false;
    if (windowPlan.candidates.length > 0) {
      await aiClean(
        windowPlan.candidates,
        ports.statusCb,
        async (batchDecisions) => {
          if (abortedByChange) return;
          const fresh = ports.getFreshDoc();
          if (!fresh) {
            abortedByChange = true;
            return;
          }
          const cacheUpdates: Record<string, { role: BlockRole | 'none'; confidence?: number }> = {};
          for (const d of batchDecisions) {
            const key = windowPlan.candidateKeys.get(d.id);
            if (key) {
              cacheUpdates[key] = {
                role: d.role,
                ...(d.confidence !== undefined ? { confidence: d.confidence } : {}),
              };
            }
          }
          const curSettings = ports.getSettings();
          const expanded = expandAiDecisions(batchDecisions, windowPlan.duplicateGroups);
          const next = applyAiDecisions(fresh, expanded, curSettings.mixedLangMode, {
            ...(autoCheckedApplied ? {} : { autoCheckedIds: windowPlan.autoCheckedIds }),
            cacheUpdates,
            readingOptions: curSettings.readingOptions,
            clearAutoPaused,
          });
          autoCheckedApplied = true;
          sentCount += batchDecisions.length;
          onSentCount?.(sentCount);
          await ports.commitDoc(next);
        },
        { signal: ctx.signal },
      );
      if (abortedByChange) return stageOutcome({ sentCount, cachedCount, aborted: true });
    }
    return stageOutcome({ sentCount, cachedCount, aborted: false });
  },
};

export interface EnrichMergeInput {
  ports: EnrichAiPorts;
  aiMergePairs: (
    pairs: AiMergePairInput[],
    onStatus: ((message: string) => void) | undefined,
    options: { signal: AbortSignal },
  ) => Promise<AiMergeDecision[]>;
}

export interface EnrichMergeOutput {
  mergedCount: number;
  error: string | null;
  aborted: boolean;
}

/** 跨頁合併標注：失敗保留原分段、回 error 續 hierarchy（不 throw） */
export const enrichMergeStage: EnrichSubStage<EnrichMergeInput, EnrichMergeOutput> = {
  name: 'enrich-merge',
  async run({ ports, aiMergePairs }, ctx) {
    const beforeMerge = ports.getFreshDoc();
    if (!beforeMerge) return stageOutcome({ mergedCount: 0, error: null, aborted: true });
    const mergePairs = selectCrossPageMergePairs(beforeMerge.blocks);
    let mergedCount = 0;
    let error: string | null = null;
    if (mergePairs.length > 0) {
      try {
        const mDecisions = await aiMergePairs(mergePairs, ports.statusCb, { signal: ctx.signal });
        const fresh = ports.getFreshDoc();
        if (!fresh) return stageOutcome({ mergedCount, error, aborted: true });
        const curSettings = ports.getSettings();
        const merged = applyAiMergeDecisions(
          fresh,
          mDecisions,
          curSettings.mixedLangMode,
          curSettings.readingOptions,
        );
        mergedCount = merged.mergedCount;
        if (merged.doc !== fresh) await ports.commitDoc(merged.doc);
      } catch (err) {
        if (isAbortError(err) || ctx.signal.aborted) {
          return stageOutcome({ mergedCount, error, aborted: true });
        }
        ports.noteRateLimited(err);
        error = err instanceof Error ? err.message : '跨頁合併判斷失敗，已保留原分段。';
      }
    }
    return stageOutcome({ mergedCount, error, aborted: false });
  },
};

export interface EnrichHierarchyInput {
  ports: EnrichAiPorts;
  aiHierarchy: (
    kind: AiHierarchyKind,
    items: AiHierarchyItemInput[],
    onStatus: ((message: string) => void) | undefined,
    options: { signal: AbortSignal },
  ) => Promise<AiHierarchyDecision[]>;
}

export interface EnrichHierarchyOutput {
  plan: ReturnType<typeof selectBlocksForAiHierarchy>;
  error: string | null;
  aborted: boolean;
}

/** Structure 標注子集：heading／numbered 層次確認，失敗保留規則層級 */
export const enrichHierarchyStage: EnrichSubStage<
  EnrichHierarchyInput,
  EnrichHierarchyOutput
> = {
  name: 'enrich-hierarchy',
  async run({ ports, aiHierarchy }, ctx) {
    const beforeHierarchy = ports.getFreshDoc();
    if (!beforeHierarchy) {
      const emptyPlan = selectBlocksForAiHierarchy([], undefined, { onlyUnconfirmed: true });
      return stageOutcome({ plan: emptyPlan, error: null, aborted: true });
    }
    const plan = selectBlocksForAiHierarchy(beforeHierarchy.blocks, beforeHierarchy.category, {
      onlyUnconfirmed: true,
    });
    let error: string | null = null;
    if (plan.headingItems.length > 0 || plan.numberedItems.length > 0) {
      try {
        if (plan.headingItems.length > 0) {
          const hDecisions = await aiHierarchy('heading', plan.headingItems, ports.statusCb, {
            signal: ctx.signal,
          });
          const fresh = ports.getFreshDoc();
          if (!fresh) return stageOutcome({ plan, error, aborted: true });
          const curSettings = ports.getSettings();
          const next = applyAiHierarchyDecisions(
            fresh,
            hDecisions,
            curSettings.mixedLangMode,
            plan.headingGroupMembers,
            curSettings.readingOptions,
          );
          await ports.commitDoc(next);
        }
        if (plan.numberedItems.length > 0) {
          const nDecisions = await aiHierarchy('numbered', plan.numberedItems, ports.statusCb, {
            signal: ctx.signal,
          });
          const fresh = ports.getFreshDoc();
          if (!fresh) return stageOutcome({ plan, error, aborted: true });
          const curSettings = ports.getSettings();
          const next = applyAiHierarchyDecisions(
            fresh,
            nDecisions,
            curSettings.mixedLangMode,
            plan.numberedGroupMembers,
            curSettings.readingOptions,
          );
          await ports.commitDoc(next);
        }
      } catch (err) {
        if (isAbortError(err) || ctx.signal.aborted) {
          return stageOutcome({ plan, error, aborted: true });
        }
        ports.noteRateLimited(err);
        error = err instanceof Error ? err.message : 'AI 層次確認失敗，已保留規則層級。';
      }
    }
    return stageOutcome({ plan, error, aborted: false });
  },
};

export interface EnrichPuaInput {
  snapshot: DocumentRecord;
  todo: PuaGlyphInfo[];
  getActiveDoc: () => DocumentRecord | null;
  getSettings: () => EnrichmentSettings;
  /** runner 存活檢查下 commit（文件切換／取消不落盤） */
  commitIfAlive: (doc: DocumentRecord) => Promise<boolean>;
  recognizePuaGlyphs: (
    req: AiOcrGlyphsRequest,
    options: { signal: AbortSignal },
  ) => Promise<AiOcrGlyphsResponse>;
  resolveSourceBuffer: (doc: DocumentRecord) => Promise<ArrayBuffer | null>;
  renderPuaContactSheet: typeof renderPuaContactSheet;
}

export interface EnrichPuaOutput {
  collectedCount: number;
  aborted: boolean;
  /** F3：本輪 Vision 辨識結果（字元→建議），供編排層寫回對映表；中止時為空 */
  collected: Record<string, PuaGlyphSuggestion>;
}

/**
 * PUA 造字辨識子階段：未辨識字元分批 20 送 Vision；不覆蓋使用者已
 * 確認對映；已嘗試不重打由編排層 attempted 集合保證（D-01）。
 * 失敗 throw 由編排層轉冷卻／錯誤通知（與 M4 前相同）。
 */
export const enrichPuaStage: EnrichSubStage<EnrichPuaInput, EnrichPuaOutput> = {
  name: 'enrich-pua',
  async run(input, ctx) {
    const { snapshot, todo } = input;
    const docId = snapshot.id;
    const buffer = await input.resolveSourceBuffer(snapshot);
    if (!buffer || ctx.signal.aborted) {
      return stageOutcome({ collectedCount: 0, aborted: true, collected: {} });
    }
    const batches: PuaGlyphInfo[][] = [];
    for (let i = 0; i < todo.length; i += 20) {
      batches.push(todo.slice(i, i + 20));
    }

    const collected: Record<string, PuaGlyphSuggestion> = {};
    for (const batch of batches) {
      if (ctx.signal.aborted || input.getActiveDoc()?.id !== docId) {
        return stageOutcome({ collectedCount: 0, aborted: true, collected: {} });
      }
      const sheet = await input.renderPuaContactSheet(buffer, batch);
      if (!sheet) continue;
      const items = buildNumberedPuaContexts(snapshot.blocks, batch, snapshot.glyphMap);
      const { results } = await input.recognizePuaGlyphs(
        {
          imageBase64: sheet.base64,
          imageMimeType: sheet.mimeType,
          items,
        },
        { signal: ctx.signal },
      );
      batch.forEach((g, idx) => {
        const sug = results[String(idx + 1)];
        if (sug && sug.best) collected[g.char] = sug;
      });
    }

    if (ctx.signal.aborted || Object.keys(collected).length === 0) {
      return stageOutcome({
        collectedCount: 0,
        aborted: ctx.signal.aborted,
        collected: {},
      });
    }
    const fresh = input.getActiveDoc();
    if (!fresh || fresh.id !== docId) {
      return stageOutcome({ collectedCount: 0, aborted: true, collected: {} });
    }
    const mergedSuggestions: Record<string, PuaGlyphSuggestion> = {
      ...(fresh.glyphSuggestions ?? {}),
      ...collected,
    };
    const mergedMap: Record<string, string> = { ...(fresh.glyphMap ?? {}) };
    for (const [ch, sug] of Object.entries(collected)) {
      if (!mergedMap[ch]?.trim()) mergedMap[ch] = sug.best;
    }
    const withSuggestions: DocumentRecord = {
      ...fresh,
      glyphSuggestions: mergedSuggestions,
    };
    const settings = input.getSettings();
    const nextDoc = fresh.puaAutoPaused
      ? withSuggestions
      : applyGlyphMapToDocument(
          withSuggestions,
          mergedMap,
          settings.mixedLangMode,
          settings.readingOptions,
        );
    await input.commitIfAlive(nextDoc);
    return stageOutcome({
      collectedCount: Object.keys(collected).length,
      aborted: false,
      collected,
    });
  },
};

/** 子階段宣告順序（宣告即文件，§5.1；PUA 為獨立觸發子階段） */
export const ENRICH_SUB_STAGE_NAMES: readonly EnrichSubStageName[] = [
  enrichCleanStage.name,
  enrichMergeStage.name,
  enrichHierarchyStage.name,
  enrichPuaStage.name,
];
