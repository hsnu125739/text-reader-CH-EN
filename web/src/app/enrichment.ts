/**
 * Enrichment orchestrator（S4，架構書 v2 §6.1）。
 *
 * AI 三步（role clean → cross-page merge → hierarchy）＋ PUA 造字辨識 job
 * 的唯一編排住所。觸發時機逐字複刻移出前 App.handleAiClean / PUA effect：
 * 開啟後背景漸進（on-open）、播放/捲動靠近未整理區段（near-playback）、
 * segment 載入後續跑（segment-loaded）、手動（manual）——Q-05 漸進省額度
 * 原則不漂移。冷卻／防重入／文件切換中止集中於此＋BackgroundTaskRunner，
 * AbortSignal 真取消排隊批次（額度只減不增）；已 commit 批次不受取消影響。
 *
 * 失敗語意逐字複刻：role 失敗中止整輪、merge 失敗續 hierarchy、
 * hierarchy 失敗保留規則層級；每批 commit 落盤；429 設冷卻。
 * 決策套用在 domain/ai-decisions（純函數、門檻 0.72、無 text 欄位）。
 */
import type {
  DocumentRecord,
  PuaGlyphSuggestion,
  TextBlock,
} from '@reader/shared';
import {
  aiClean as defaultAiClean,
  aiHierarchy as defaultAiHierarchy,
  aiMergePairs as defaultAiMergePairs,
  ApiClientError,
  isAbortError,
  recognizePuaGlyphs as defaultRecognizePuaGlyphs,
  type AiCleanBlockInput,
  type AiCleanDecision,
  type AiHierarchyDecision,
  type AiHierarchyItemInput,
  type AiHierarchyKind,
  type AiMergeDecision,
  type AiMergePairInput,
  type AiOcrGlyphsRequest,
  type AiOcrGlyphsResponse,
} from '../api/client';
import { applyGlyphMapToDocument } from '../core/pipeline';
import {
  buildNumberedPuaContexts,
  collectPuaGlyphs,
  renderPuaContactSheet,
  type PuaGlyphInfo,
} from '../core/pua';
import { resolveSourceBuffer } from '../core/staged-loader';
import {
  applyAiDecisions,
  applyAiHierarchyDecisions,
  applyAiMergeDecisions,
  expandAiDecisions,
  selectAiWindow,
  selectBlocksForAiHierarchy,
  selectCrossPageMergePairs,
} from '../domain/ai-decisions';
import type { MixedLangMode } from '../types/settings';
import { BackgroundTaskRunner } from './background-tasks';

export type EnrichmentTrigger =
  | 'on-open'
  | 'near-playback'
  | 'segment-loaded'
  | 'manual';

export interface EnrichmentNotice {
  type: 'info' | 'error';
  message: string;
}

export interface EnrichmentSettings {
  mixedLangMode: MixedLangMode;
  readingOptions: Record<string, boolean | string>;
  aiAssistEnabled: boolean;
}

/** 編排所需的外部能力（ports）：App 組裝注入，測試以 fake 注入，永不真打 AI。 */
export interface EnrichmentPorts {
  /** 目前文件最新快照（非 target 時回 null 或其他 id，編排據此中止） */
  getActiveDoc: () => DocumentRecord | null;
  getSettings: () => EnrichmentSettings;
  /** 目前播放句 index（決定預設起始區塊，與移出前相同） */
  getPlayerIndex: () => number;
  /** commit 至 UI 狀態並落盤；回 false 表示 tombstone 丟棄 */
  commitDoc: (doc: DocumentRecord) => Promise<boolean>;
  onAiBusyChange?: (busy: boolean) => void;
  onAiNotice?: (notice: EnrichmentNotice | null) => void;
  onPuaBusyChange?: (docId: string | null) => void;
  onPuaError?: (error: { docId: string; message: string } | null, docId: string) => void;
  refreshQuota?: () => void;
  aiClean?: (
    blocks: AiCleanBlockInput[],
    onStatus: ((message: string) => void) | undefined,
    onBatchDone: (decisions: AiCleanDecision[]) => Promise<void>,
    options: { signal: AbortSignal },
  ) => Promise<AiCleanDecision[]>;
  aiMergePairs?: (
    pairs: AiMergePairInput[],
    onStatus: ((message: string) => void) | undefined,
    options: { signal: AbortSignal },
  ) => Promise<AiMergeDecision[]>;
  aiHierarchy?: (
    kind: AiHierarchyKind,
    items: AiHierarchyItemInput[],
    onStatus: ((message: string) => void) | undefined,
    options: { signal: AbortSignal },
  ) => Promise<AiHierarchyDecision[]>;
  recognizePuaGlyphs?: (
    req: AiOcrGlyphsRequest,
    options: { signal: AbortSignal },
  ) => Promise<AiOcrGlyphsResponse>;
  resolveSourceBuffer?: (doc: DocumentRecord) => Promise<ArrayBuffer | null>;
  renderPuaContactSheet?: typeof renderPuaContactSheet;
  now?: () => number;
}

export class EnrichmentOrchestrator {
  private readonly ports: EnrichmentPorts;
  private readonly runner: BackgroundTaskRunner;
  /** 429 冷卻截止時間（集中管理；auto 觸發在冷卻期不重打，保護額度） */
  private cooldownUntil = 0;
  /** PUA 已嘗試字元（per doc）：失敗不立即重打，Vision 429 延後（D-01） */
  private puaAttempted = new Map<string, Set<string>>();

  constructor(ports: EnrichmentPorts, runner: BackgroundTaskRunner) {
    this.ports = ports;
    this.runner = runner;
  }

  get aiBusy(): boolean {
    return this.runner.isKindRunning('ai-structure');
  }

  get cooldownRemainingMs(): number {
    return Math.max(0, this.cooldownUntil - (this.ports.now?.() ?? Date.now()));
  }

  /** 文件切換/離開：真取消該文件以外（或全部）的 enrichment 排隊批次。 */
  cancelExceptDocument(documentId: string | null): void {
    if (documentId === null) {
      this.runner.cancel({ kind: 'ai-structure' });
      this.runner.cancel({ kind: 'pua-glyph' });
    } else {
      this.runner.cancel({ kind: 'ai-structure', exceptDocumentId: documentId });
      this.runner.cancel({ kind: 'pua-glyph', exceptDocumentId: documentId });
    }
  }

  private noteRateLimited(err: unknown): void {
    if (err instanceof ApiClientError && err.code === 'RATE_LIMITED') {
      const now = this.ports.now?.() ?? Date.now();
      this.cooldownUntil = now + (err.retryAfterSec ? err.retryAfterSec * 1000 : 60_000);
    }
  }

  /**
   * AI 三步觸發入口。回 true 表示已啟動一輪（呼叫端據此記錄已嘗試，
   * 與移出前 handleAiClean 回傳語意相同）；防重入/冷卻/暫停/無工作回 false。
   */
  triggerAi(options: { trigger: EnrichmentTrigger; fromBlockIndex?: number }): boolean {
    const auto = options.trigger !== 'manual';
    const targetDoc = this.ports.getActiveDoc();
    if (!targetDoc || this.aiBusy) return false;
    const now = this.ports.now?.() ?? Date.now();
    if (auto && (targetDoc.aiAutoPaused || now < this.cooldownUntil)) return false;

    const targetDocId = targetDoc.id;
    const startCategory = targetDoc.category ?? 'prose';
    const currentBlockId = targetDoc.sentences[this.ports.getPlayerIndex()]?.blockId;
    const defaultStart = currentBlockId
      ? Math.max(0, targetDoc.blocks.findIndex((b) => b.id === currentBlockId))
      : 0;
    const startIdx = options.fromBlockIndex ?? defaultStart;
    const windowPlan = selectAiWindow(targetDoc, startIdx);
    const initialHierarchy = selectBlocksForAiHierarchy(targetDoc.blocks, targetDoc.category, {
      onlyUnconfirmed: true,
    });
    const hasHierarchyWork =
      initialHierarchy.headingItems.length > 0 || initialHierarchy.numberedItems.length > 0;
    const hasMergeWork = selectCrossPageMergePairs(targetDoc.blocks).length > 0;
    const hasRoleWork =
      windowPlan.candidates.length > 0 ||
      windowPlan.cachedDecisions.length > 0 ||
      windowPlan.autoCheckedIds.length > 0;

    const setNoticeIfActive = (notice: EnrichmentNotice | null) => {
      if (this.ports.getActiveDoc()?.id === targetDocId) this.ports.onAiNotice?.(notice);
    };

    if (!hasRoleWork && !hasMergeWork && !hasHierarchyWork) {
      if (!targetDoc.aiAutoRan) {
        const marked: DocumentRecord = { ...targetDoc, aiAutoRan: true };
        void this.ports.commitDoc(marked);
      }
      if (!auto) {
        setNoticeIfActive({ type: 'info', message: '所有區塊皆已整理完畢，無需再呼叫 AI。' });
      }
      return false;
    }

    const started = this.runner.tryRun({
      id: `ai:${targetDocId}`,
      kind: 'ai-structure',
      documentId: targetDocId,
      onSettled: () => this.ports.onAiBusyChange?.(false),
      run: async (signal) => {
        await this.runAiSteps({
          targetDocId,
          startCategory,
          auto,
          windowPlan,
          signal,
          setNoticeIfActive,
        });
      },
    });
    if (started) {
      // 同步反映 busy（tombstone 檢查為非同步，不讓 UI 遲一拍）
      this.ports.onAiBusyChange?.(true);
      setNoticeIfActive(null);
    }
    return started;
  }

  private async runAiSteps(args: {
    targetDocId: string;
    startCategory: string;
    auto: boolean;
    windowPlan: ReturnType<typeof selectAiWindow>;
    signal: AbortSignal;
    setNoticeIfActive: (notice: EnrichmentNotice | null) => void;
  }): Promise<void> {
    const { targetDocId, startCategory, auto, windowPlan, signal, setNoticeIfActive } = args;
    const aiClean = this.ports.aiClean ?? defaultAiClean;
    const aiMergePairs = this.ports.aiMergePairs ?? defaultAiMergePairs;
    const aiHierarchy = this.ports.aiHierarchy ?? defaultAiHierarchy;
    let sentCount = 0;
    const cachedCount = windowPlan.cachedDecisions.length;
    let autoCheckedApplied = false;
    const clearAutoPaused = !auto;

    const getFreshDoc = (): DocumentRecord | null => {
      if (signal.aborted) return null;
      const fresh = this.ports.getActiveDoc();
      if (!fresh || fresh.id !== targetDocId) return null;
      if ((fresh.category ?? 'prose') !== startCategory) return null;
      if (auto && fresh.aiAutoPaused) return null;
      return fresh;
    };

    const commitDoc = async (next: DocumentRecord): Promise<boolean> =>
      this.runner.commitIfAlive(targetDocId, signal, async () => {
        await this.ports.commitDoc(next);
      });

    try {
      const statusCb = (msg: string) => {
        if (!auto) setNoticeIfActive({ type: 'info', message: msg });
      };

      // 先落盤快取命中與明確免檢區塊（零 token 消耗）
      if (windowPlan.cachedDecisions.length > 0 || windowPlan.autoCheckedIds.length > 0) {
        const fresh = getFreshDoc();
        if (!fresh) return;
        const curSettings = this.ports.getSettings();
        const next = applyAiDecisions(fresh, windowPlan.cachedDecisions, curSettings.mixedLangMode, {
          autoCheckedIds: windowPlan.autoCheckedIds,
          readingOptions: curSettings.readingOptions,
          clearAutoPaused,
        });
        autoCheckedApplied = true;
        if (!(await commitDoc(next))) return;
      }

      // 分批呼叫 API，每批完成立即合併至最新 doc 並寫入 IndexedDB；
      // 取消時排隊批次不送出（client 佇列真取消），已 commit 批次保留。
      let abortedByChange = false;
      if (windowPlan.candidates.length > 0) {
        await aiClean(
          windowPlan.candidates,
          statusCb,
          async (batchDecisions) => {
            if (abortedByChange) return;
            const fresh = getFreshDoc();
            if (!fresh) {
              abortedByChange = true;
              return;
            }
            const cacheUpdates: Record<string, { role: TextBlock['role'] | 'none'; confidence?: number }> = {};
            for (const d of batchDecisions) {
              const key = windowPlan.candidateKeys.get(d.id);
              if (key) {
                cacheUpdates[key] = {
                  role: d.role,
                  ...(d.confidence !== undefined ? { confidence: d.confidence } : {}),
                };
              }
            }
            const curSettings = this.ports.getSettings();
            const expanded = expandAiDecisions(batchDecisions, windowPlan.duplicateGroups);
            const next = applyAiDecisions(fresh, expanded, curSettings.mixedLangMode, {
              ...(autoCheckedApplied ? {} : { autoCheckedIds: windowPlan.autoCheckedIds }),
              cacheUpdates,
              readingOptions: curSettings.readingOptions,
              clearAutoPaused,
            });
            autoCheckedApplied = true;
            sentCount += batchDecisions.length;
            await commitDoc(next);
          },
          { signal },
        );
        if (abortedByChange) return;
      }

      const beforeMerge = getFreshDoc();
      if (!beforeMerge) return;
      const mergePairs = selectCrossPageMergePairs(beforeMerge.blocks);
      let mergedCount = 0;
      let mergeError: string | null = null;
      if (mergePairs.length > 0) {
        try {
          const mDecisions = await aiMergePairs(mergePairs, statusCb, { signal });
          const fresh = getFreshDoc();
          if (!fresh) return;
          const curSettings = this.ports.getSettings();
          const merged = applyAiMergeDecisions(
            fresh,
            mDecisions,
            curSettings.mixedLangMode,
            curSettings.readingOptions,
          );
          mergedCount = merged.mergedCount;
          if (merged.doc !== fresh) await commitDoc(merged.doc);
        } catch (err) {
          if (isAbortError(err) || signal.aborted) return;
          this.noteRateLimited(err);
          mergeError =
            err instanceof Error ? err.message : '跨頁合併判斷失敗，已保留原分段。';
        }
      }

      const beforeHierarchy = getFreshDoc();
      if (!beforeHierarchy) return;
      const plan = selectBlocksForAiHierarchy(beforeHierarchy.blocks, beforeHierarchy.category, {
        onlyUnconfirmed: true,
      });
      let hierarchyError: string | null = null;
      if (plan.headingItems.length > 0 || plan.numberedItems.length > 0) {
        try {
          if (plan.headingItems.length > 0) {
            const hDecisions = await aiHierarchy('heading', plan.headingItems, statusCb, { signal });
            const fresh = getFreshDoc();
            if (!fresh) return;
            const curSettings = this.ports.getSettings();
            const next = applyAiHierarchyDecisions(
              fresh,
              hDecisions,
              curSettings.mixedLangMode,
              plan.headingGroupMembers,
              curSettings.readingOptions,
            );
            await commitDoc(next);
          }
          if (plan.numberedItems.length > 0) {
            const nDecisions = await aiHierarchy('numbered', plan.numberedItems, statusCb, { signal });
            const fresh = getFreshDoc();
            if (!fresh) return;
            const curSettings = this.ports.getSettings();
            const next = applyAiHierarchyDecisions(
              fresh,
              nDecisions,
              curSettings.mixedLangMode,
              plan.numberedGroupMembers,
              curSettings.readingOptions,
            );
            await commitDoc(next);
          }
        } catch (err) {
          if (isAbortError(err) || signal.aborted) return;
          this.noteRateLimited(err);
          hierarchyError =
            err instanceof Error ? err.message : 'AI 層次確認失敗，已保留規則層級。';
        }
      }

      const finalFresh = getFreshDoc();
      if (!finalFresh) return;
      if (!finalFresh.aiAutoRan || (clearAutoPaused && finalFresh.aiAutoPaused)) {
        const finalized: DocumentRecord = { ...finalFresh, aiAutoRan: true };
        if (clearAutoPaused) delete finalized.aiAutoPaused;
        await commitDoc(finalized);
      }

      const subErrors = [
        mergeError ? `跨頁合併失敗（已保留原分段）：${mergeError}` : '',
        hierarchyError ? `層次確認失敗（已保留規則層級）：${hierarchyError}` : '',
      ].filter(Boolean);
      if (subErrors.length > 0) {
        const savedCount = sentCount + cachedCount;
        setNoticeIfActive({
          type: 'error',
          message:
            savedCount > 0
              ? `角色整理已保存 ${savedCount} 筆，但${subErrors.join('；')}`
              : `AI ${subErrors.join('；')}`,
        });
      } else if (!auto) {
        const remainingAfter = Math.max(0, windowPlan.remainingCount - windowPlan.windowCandidateCount);
        const summary = [
          sentCount > 0 ? `送出判斷 ${sentCount} 筆` : '',
          cachedCount > 0 ? `快取沿用 ${cachedCount} 筆` : '',
          mergedCount > 0 ? `跨頁合併 ${mergedCount} 筆` : '',
          plan.headingItems.length > 0 ? `標題層次 ${plan.headingItems.length} 筆` : '',
          plan.numberedItems.length > 0 ? `編號層次 ${plan.numberedItems.length} 筆` : '',
        ]
          .filter(Boolean)
          .join('、');
        setNoticeIfActive({
          type: 'info',
          message: `本區間整理完成（${summary || '已確認無需調整'}；${remainingAfter > 0 ? `尚餘 ${remainingAfter} 個待整理區塊` : '全文已整理完畢'}）。`,
        });
      }
      this.ports.refreshQuota?.();
    } catch (err) {
      // 真取消靜默結束：已 commit 批次保留，不顯示錯誤、不設冷卻
      if (isAbortError(err) || signal.aborted) return;
      this.noteRateLimited(err);
      const savedParts = [
        sentCount > 0 ? `API ${sentCount} 筆` : '',
        cachedCount > 0 ? `快取 ${cachedCount} 筆` : '',
      ]
        .filter(Boolean)
        .join('、');
      const savedHint = savedParts ? `已保存前段（${savedParts}），其餘` : '';
      const message =
        err instanceof ApiClientError && err.code === 'RATE_LIMITED'
          ? `${savedHint}因免費 AI 額度達速率限制已暫停，請稍後再點繼續。`
          : err instanceof Error
            ? `${savedHint ? `${savedHint}處理失敗：` : ''}${err.message}`
            : 'AI 智慧整理失敗，請稍後再試。';
      setNoticeIfActive({ type: 'error', message });
    }
  }

  /**
   * PUA 背景辨識 job（開啟 AI 選項時）：本機快取建議直接套用（零 API），
   * 未辨識字元分批 20 送 Vision；不覆蓋使用者已確認對映；已嘗試不重打
   * （429 延後，D-01）；文件切換真取消排隊批次。
   * 呼叫時機與移出前 effect 相同（activeDoc/設定變化時由 App 轉呼叫）。
   */
  triggerPua(activeDoc: DocumentRecord | null, unlocked: boolean): void {
    const settings = this.ports.getSettings();
    if (
      !unlocked ||
      !settings.aiAssistEnabled ||
      !activeDoc ||
      activeDoc.sourceFormat !== 'pdf' ||
      activeDoc.puaAutoPaused ||
      this.runner.isKindRunning('pua-glyph')
    ) {
      return;
    }

    const docId = activeDoc.id;
    const allGlyphs = collectPuaGlyphs(activeDoc.blocks);
    if (allGlyphs.length === 0) return;

    // 若本機已有先前快取的 AI 建議但尚未套用，直接套用（零 API 消耗）
    const unappliedSuggestions = allGlyphs.filter(
      (g) =>
        !activeDoc.glyphMap?.[g.char]?.trim() &&
        Boolean(activeDoc.glyphSuggestions?.[g.char]?.best),
    );
    if (unappliedSuggestions.length > 0) {
      const mergedMap: Record<string, string> = { ...(activeDoc.glyphMap ?? {}) };
      for (const g of unappliedSuggestions) {
        const best = activeDoc.glyphSuggestions?.[g.char]?.best;
        if (best) mergedMap[g.char] = best;
      }
      const applied = applyGlyphMapToDocument(
        activeDoc,
        mergedMap,
        settings.mixedLangMode,
        settings.readingOptions,
      );
      void this.ports.commitDoc(applied);
      return;
    }

    let attempted = this.puaAttempted.get(docId);
    if (!attempted) {
      attempted = new Set<string>();
      this.puaAttempted.set(docId, attempted);
    }

    const todo = allGlyphs.filter(
      (g) =>
        !activeDoc.glyphMap?.[g.char]?.trim() &&
        !activeDoc.glyphSuggestions?.[g.char] &&
        !attempted!.has(g.char),
    );
    if (todo.length === 0) return;

    for (const g of todo) attempted.add(g.char);
    const snapshot = activeDoc;
    const started = this.runner.tryRun({
      id: `pua:${docId}`,
      kind: 'pua-glyph',
      documentId: docId,
      onSettled: () => this.ports.onPuaBusyChange?.(null),
      run: async (signal) => {
        this.ports.onPuaError?.(null, docId);
        await this.runPuaBatches(snapshot, todo, signal);
      },
    });
    if (started) this.ports.onPuaBusyChange?.(docId);
  }

  private async runPuaBatches(
    snapshot: DocumentRecord,
    todo: PuaGlyphInfo[],
    signal: AbortSignal,
  ): Promise<void> {
    const docId = snapshot.id;
    const recognize = this.ports.recognizePuaGlyphs ?? defaultRecognizePuaGlyphs;
    const resolveBuffer = this.ports.resolveSourceBuffer ?? resolveSourceBuffer;
    const renderSheet = this.ports.renderPuaContactSheet ?? renderPuaContactSheet;
    try {
      const buffer = await resolveBuffer(snapshot);
      if (!buffer || signal.aborted) return;
      const batches: PuaGlyphInfo[][] = [];
      for (let i = 0; i < todo.length; i += 20) {
        batches.push(todo.slice(i, i + 20));
      }

      const collected: Record<string, PuaGlyphSuggestion> = {};
      for (const batch of batches) {
        if (signal.aborted || this.ports.getActiveDoc()?.id !== docId) return;
        const sheet = await renderSheet(buffer, batch);
        if (!sheet) continue;
        const items = buildNumberedPuaContexts(snapshot.blocks, batch, snapshot.glyphMap);
        const { results } = await recognize(
          {
            imageBase64: sheet.base64,
            imageMimeType: sheet.mimeType,
            items,
          },
          { signal },
        );
        batch.forEach((g, idx) => {
          const sug = results[String(idx + 1)];
          if (sug && sug.best) collected[g.char] = sug;
        });
      }

      if (signal.aborted || Object.keys(collected).length === 0) return;
      const fresh = this.ports.getActiveDoc();
      if (!fresh || fresh.id !== docId) return;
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
      const settings = this.ports.getSettings();
      const nextDoc = fresh.puaAutoPaused
        ? withSuggestions
        : applyGlyphMapToDocument(
            withSuggestions,
            mergedMap,
            settings.mixedLangMode,
            settings.readingOptions,
          );
      await this.runner.commitIfAlive(docId, signal, async () => {
        await this.ports.commitDoc(nextDoc);
      });
      this.ports.refreshQuota?.();
    } catch (err) {
      if (isAbortError(err) || signal.aborted) return;
      // D-01：Vision 429 延後——設冷卻且已嘗試字元不重打，錯誤可見
      this.noteRateLimited(err);
      if (this.ports.getActiveDoc()?.id === docId) {
        this.ports.onPuaError?.(
          {
            docId,
            message: err instanceof Error ? err.message : 'AI 造字辨識失敗',
          },
          docId,
        );
      }
    }
  }
}
