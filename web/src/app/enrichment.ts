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
 * 決策套用在 core/ai-decisions（純函數、門檻 0.72、無 text 欄位）。
 * M5 子管線化（§4.6）：三步＋PUA 內部改呼叫 app/enrich-subpipeline
 * 具名子階段（Clean／Structure 標注子集＋AI 決策套用）；本檔保留
 * 觸發／冷卻／批次排程／通知（深模組不拆），對外入口不變。
 */
import type { DocumentRecord } from '@reader/shared';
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
import {
  glyphMapKey,
  makeGlyphMapEntry,
  planGlyphTableRestore,
  usablePuaFont,
  type GlyphMapUpsertOutcome,
} from '../core/glyph-map';
import { applyGlyphMapToDocument } from '../core/rebuild';
import type { GlyphMapEntry } from '../types/storage';
import { capabilitiesOf } from '../domain/capabilities';
import {
  collectPuaGlyphs,
  formatCodePoint,
  renderPuaContactSheet,
  type PuaGlyphInfo,
} from '../core/pua';
import { resolveSourceBuffer } from '../core/staged-loader';
import {
  selectAiWindow,
  selectBlocksForAiHierarchy,
  selectCrossPageMergePairs,
} from '../core/ai-decisions';
import { defaultStageContext } from '../domain/types';
import type { StageRunContext } from '../domain/stage';
import { BackgroundTaskRunner } from './background-tasks';
import {
  enrichCleanStage,
  enrichHierarchyStage,
  enrichMergeStage,
  enrichPuaStage,
  type EnrichAiPorts,
  type EnrichCommitMeta,
  type EnrichmentSettings,
} from './enrich-subpipeline';

export type { EnrichmentSettings };

export type EnrichmentTrigger =
  | 'on-open'
  | 'near-playback'
  | 'segment-loaded'
  | 'manual';

export interface EnrichmentNotice {
  type: 'info' | 'error';
  message: string;
}

/** 編排所需的外部能力（ports）：App 組裝注入，測試以 fake 注入，永不真打 AI。 */
export interface EnrichmentPorts {
  /** 目前文件最新快照（非 target 時回 null 或其他 id，編排據此中止） */
  getActiveDoc: () => DocumentRecord | null;
  getSettings: () => EnrichmentSettings;
  /** 目前播放句 index（決定預設起始區塊，與移出前相同） */
  getPlayerIndex: () => number;
  /** commit 至 UI 狀態並落盤；回 false 表示 tombstone 丟棄 */
  commitDoc: (doc: DocumentRecord, meta?: EnrichCommitMeta) => Promise<boolean>;
  onAiBusyChange?: (busy: boolean) => void;
  onAiNotice?: (notice: EnrichmentNotice | null) => void;
  onPuaBusyChange?: (docId: string | null) => void;
  onPuaError?: (error: { docId: string; message: string } | null, docId: string) => void;
  /** F3 衝突候選回報（供 PuaGlyphDialog 顯示兩個候選字供使用者點選） */
  onPuaContested?: (
    contested: { docId: string; candidates: Record<string, string[]> } | null,
    docId: string,
  ) => void;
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
  /**
   * F3 PUA 對映表 port（App 注入 glyphMapStore；未注入時行為與 F3 前相同）：
   * 查表命中直接還原（零 API、不需解鎖/AI 開關）、未命中才送 Vision、
   * 辨識結果寫回。表存取失敗降級為既有 Vision 流程，不阻擋辨識。
   */
  glyphMapTable?: {
    list: () => Promise<GlyphMapEntry[]>;
    upsert: (
      entries: readonly GlyphMapEntry[],
    ) => Promise<
      Array<{ key: string; outcome: GlyphMapUpsertOutcome; entry: GlyphMapEntry }>
    >;
  };
  now?: () => number;
}

export class EnrichmentOrchestrator {
  private readonly ports: EnrichmentPorts;
  private readonly runner: BackgroundTaskRunner;
  /** 429 冷卻截止時間（集中管理；auto 觸發在冷卻期不重打，保護額度） */
  private cooldownUntil = 0;
  /** PUA 已嘗試字元（per doc）：失敗不立即重打，Vision 429 延後（D-01） */
  private puaAttempted = new Map<string, Set<string>>();
  /** F3 既有 glyphMap／建議已回填對映表之文件（per session，避免重複寫入） */
  private puaBackfilledDocs = new Set<string>();
  /** F3 查表簽章去重（同未對映集合＋字體簽章不重複查表與閃爍 Banner） */
  private puaTableCheckedSig = new Map<string, string>();

  /** 刪除／重解析／重上傳後重設該文件的 PUA 嘗試與查表狀態 */
  resetPuaState(docId: string): void {
    this.puaAttempted.delete(docId);
    this.puaBackfilledDocs.delete(docId);
    this.puaTableCheckedSig.delete(docId);
  }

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
    const clearAutoPaused = !auto;

    const getFreshDoc = (): DocumentRecord | null => {
      if (signal.aborted) return null;
      const fresh = this.ports.getActiveDoc();
      if (!fresh || fresh.id !== targetDocId) return null;
      if ((fresh.category ?? 'prose') !== startCategory) return null;
      if (auto && fresh.aiAutoPaused) return null;
      return fresh;
    };

    const commitDoc = async (
      next: DocumentRecord,
      meta?: EnrichCommitMeta,
    ): Promise<boolean> =>
      this.runner.commitIfAlive(targetDocId, signal, () =>
        this.ports.commitDoc(next, meta),
      );

    // 子管線執行上下文：取消／非確定性注入走 ctx，業務相依性走 ports（§2.3）
    const ctx: StageRunContext = {
      signal,
      now: defaultStageContext.now,
      newId: defaultStageContext.newId,
    };

    try {
      const statusCb = (msg: string) => {
        if (!auto) setNoticeIfActive({ type: 'info', message: msg });
      };
      const subPorts: EnrichAiPorts = {
        getFreshDoc,
        getSettings: () => this.ports.getSettings(),
        commitDoc,
        statusCb,
        noteRateLimited: (err) => this.noteRateLimited(err),
      };

      // 子階段 1：Clean 標注子集（role 決策；失敗 throw 中止整輪）
      const clean = (
        await enrichCleanStage.run(
          { ports: subPorts, windowPlan, clearAutoPaused, aiClean, onSentCount: (n) => { sentCount = n; } },
          ctx,
        )
      ).value;
      sentCount = clean.sentCount;
      if (clean.aborted) return;

      // 子階段 2：跨頁合併標注（失敗保留原分段、續 hierarchy）
      const merge = (
        await enrichMergeStage.run({ ports: subPorts, aiMergePairs }, ctx)
      ).value;
      if (merge.aborted) return;
      const mergedCount = merge.mergedCount;
      const mergeError = merge.error;

      // 子階段 3：Structure 標注子集（層次決策；失敗保留規則層級）
      const hierarchy = (
        await enrichHierarchyStage.run({ ports: subPorts, aiHierarchy }, ctx)
      ).value;
      if (hierarchy.aborted) return;
      const plan = hierarchy.plan;
      const hierarchyError = hierarchy.error;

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
   * PUA 背景辨識 job：F3 先查跨文件對映表（字體名＋碼點，命中直接還原，
   * 零 API、不需解鎖／AI 開關；字體缺失／歧義降級不查），未命中才在
   * AI 允許時分批 20 送 Vision、辨識結果寫回表；本機快取建議直接套用
   * （零 API）；不覆蓋使用者已確認對映；已嘗試不重打（429 延後，D-01）；
   * puaAutoPaused（使用者還原原文）時查表與 Vision 皆不跑；文件切換
   * 真取消排隊批次。呼叫時機與移出前 effect 相同（App 轉呼叫）。
   */
  triggerPua(activeDoc: DocumentRecord | null, unlocked: boolean): void {
    const settings = this.ports.getSettings();
    const aiAllowed = unlocked && settings.aiAssistEnabled;
    if (
      !activeDoc ||
      !capabilitiesOf(activeDoc.sourceFormat).supportsGlyphOcr ||
      activeDoc.puaAutoPaused ||
      this.runner.isKindRunning('pua-glyph') ||
      (!aiAllowed && !this.ports.glyphMapTable)
    ) {
      return;
    }

    const docId = activeDoc.id;
    const allGlyphs = collectPuaGlyphs(activeDoc.blocks);
    if (allGlyphs.length === 0) return;

    let attempted = this.puaAttempted.get(docId);
    if (!attempted) {
      attempted = new Set<string>();
      this.puaAttempted.set(docId, attempted);
    }

    const unmapped = allGlyphs.filter(
      (g) => !activeDoc.glyphMap?.[g.char]?.trim(),
    );
    const unappliedSuggestions = aiAllowed
      ? unmapped.filter((g) => Boolean(activeDoc.glyphSuggestions?.[g.char]?.best))
      : [];
    const visionTodo = aiAllowed
      ? unmapped.filter(
          (g) => !activeDoc.glyphSuggestions?.[g.char] && !attempted!.has(g.char),
        )
      : [];
    // 查表候選：未對映且字體唯一可用（字體缺失／歧義降級，不查表不誤還原）
    const tableCandidates = this.ports.glyphMapTable
      ? unmapped.filter((g) => usablePuaFont(activeDoc.puaFonts, g.char))
      : [];
    const tableSig = tableCandidates
      .map((g) => `${g.char}:${usablePuaFont(activeDoc.puaFonts, g.char) ?? ''}`)
      .sort()
      .join('|');
    const needsTableCheck =
      tableCandidates.length > 0 && this.puaTableCheckedSig.get(docId) !== tableSig;
    const backfillPending =
      Boolean(this.ports.glyphMapTable) && !this.puaBackfilledDocs.has(docId);
    if (
      visionTodo.length === 0 &&
      !needsTableCheck &&
      !backfillPending &&
      unappliedSuggestions.length === 0
    ) {
      return;
    }

    const snapshot = activeDoc;
    const started = this.runner.tryRun({
      id: `pua:${docId}`,
      kind: 'pua-glyph',
      documentId: docId,
      onSettled: () => {
        if (!this.runner.isKindRunning('pua-glyph')) {
          this.ports.onPuaBusyChange?.(null);
        }
      },
      run: async (signal) => {
        await this.runPuaJob(snapshot, visionTodo, aiAllowed, tableSig, signal);
      },
    });
    // 純查表（零 API、瞬時）不顯示 busy；可能送 Vision 時與既往相同
    if (started && visionTodo.length > 0) this.ports.onPuaBusyChange?.(docId);
  }

  /**
   * F3 查表段＋本機舊建議段＋Vision 段：
   * 1. 先查跨文件對映表（user 確認與 contested 優先於本機舊建議）；
   * 2. 再對表中未命中且未衝突者套用本機快取建議（零 API）；
   * 3. 最後僅對剩餘未命中且未衝突者分批送 Vision，送前寫表過濾 contested。
   */
  private async runPuaJob(
    snapshot: DocumentRecord,
    visionTodo: PuaGlyphInfo[],
    aiAllowed: boolean,
    tableSig: string,
    signal: AbortSignal,
  ): Promise<void> {
    const docId = snapshot.id;
    let current = snapshot;
    const contestedChars = new Set<string>();
    const contestedCandidates: Record<string, string[]> = {};
    const table = this.ports.glyphMapTable;
    if (table && !signal.aborted) {
      let entries: GlyphMapEntry[] | null = await table
        .list()
        .catch(() => null);
      if (entries && !signal.aborted && this.ports.getActiveDoc()?.id === docId) {
        // 既有資產回填（每文件每 session 一次）：重讀最新文件、以 vision(0.8) 保守寫入，
        // 避免跨機回填把查表自動套用結果漂白升格為 user(1.0)
        const freshForBackfill = this.ports.getActiveDoc();
        if (freshForBackfill && freshForBackfill.id === docId && !this.puaBackfilledDocs.has(docId)) {
          this.puaBackfilledDocs.add(docId);
          const knownKeys = new Set(entries.map((e) => e.key));
          const backfill: GlyphMapEntry[] = [];
          for (const g of collectPuaGlyphs(freshForBackfill.blocks)) {
            const font = usablePuaFont(freshForBackfill.puaFonts, g.char);
            if (!font) continue;
            const codePoint = g.char.codePointAt(0);
            if (codePoint === undefined || knownKeys.has(glyphMapKey(font, codePoint))) {
              continue;
            }
            const rawMapped = freshForBackfill.glyphMap?.[g.char];
            const mapped = typeof rawMapped === 'string' ? rawMapped.trim() : '';
            const rawSug = freshForBackfill.glyphSuggestions?.[g.char]?.best;
            const suggested = typeof rawSug === 'string' ? rawSug.trim() : '';
            const value = mapped || suggested;
            if (!value) continue;
            const entry = makeGlyphMapEntry({
              fontName: font,
              char: g.char,
              value,
              // 僅在明確存在不同值的 AI 建議（代表使用者手動覆寫了 AI 建議）才標 user；
              // 無建議（例如跨書查表自動套用）保守歸 vision，避免查表結果跨機回填被漂白為 user
              source: mapped && suggested && mapped !== suggested ? 'user' : 'vision',
            });
            if (entry) backfill.push(entry);
          }
          if (backfill.length > 0) {
            try {
              const upserted = await table.upsert(backfill);
              const byKey = new Map(entries.map((e) => [e.key, e]));
              for (const r of upserted) byKey.set(r.entry.key, r.entry);
              entries = [...byKey.values()];
            } catch {
              // 回填失敗不阻擋查表／Vision
            }
          }
        }
        const fresh = this.ports.getActiveDoc();
        if (fresh && fresh.id === docId && !fresh.puaAutoPaused) {
          current = fresh;
          const unmappedChars = collectPuaGlyphs(fresh.blocks)
            .filter((g) => !fresh.glyphMap?.[g.char]?.trim())
            .map((g) => g.char);
          const plan = planGlyphTableRestore(unmappedChars, fresh.puaFonts, entries);
          if (tableSig) this.puaTableCheckedSig.set(docId, tableSig);
          if (plan.contested.length > 0) {
            // 衝突對映停止自動套用、不送 Vision 重打，提示手動確認
            for (const c of plan.contested) {
              contestedChars.add(c.char);
              contestedCandidates[c.char] = [c.value, c.challengerValue].filter(Boolean);
            }
            const detail = plan.contested
              .map(
                (c) =>
                  `${formatCodePoint(c.char)}「${c.value}」／「${c.challengerValue}」`,
              )
              .join('、');
            this.ports.onPuaContested?.({ docId, candidates: contestedCandidates }, docId);
            this.ports.onPuaError?.(
              {
                docId,
                message: `造字對映衝突：${detail}，已停止自動套用，請查看並手動確認`,
              },
              docId,
            );
          } else {
            this.ports.onPuaContested?.(null, docId);
            if (aiAllowed) this.ports.onPuaError?.(null, docId);
          }
          if (Object.keys(plan.hits).length > 0) {
            const settings = this.ports.getSettings();
            const applied = applyGlyphMapToDocument(
              fresh,
              { ...(fresh.glyphMap ?? {}), ...plan.hits },
              settings.mixedLangMode,
              settings.readingOptions,
            );
            const committed = await this.runner.commitIfAlive(
              docId,
              signal,
              () => this.ports.commitDoc(applied, { aiOp: 'pua' }),
            );
            if (!committed) return;
            current = this.ports.getActiveDoc() ?? applied;
            if (current.id !== docId) return;
          }
        }
      }
    }

    // 跨文件查表之後，才套用本機既有快取建議（排除 contested 與已命中字元）
    if (aiAllowed && !signal.aborted && !current.puaAutoPaused) {
      const unapplied = collectPuaGlyphs(current.blocks).filter(
        (g) =>
          !contestedChars.has(g.char) &&
          !current.glyphMap?.[g.char]?.trim() &&
          Boolean(current.glyphSuggestions?.[g.char]?.best),
      );
      if (unapplied.length > 0) {
        const mergedMap: Record<string, string> = { ...(current.glyphMap ?? {}) };
        for (const g of unapplied) {
          const best = current.glyphSuggestions?.[g.char]?.best;
          if (best) mergedMap[g.char] = best;
        }
        const settings = this.ports.getSettings();
        const applied = applyGlyphMapToDocument(
          current,
          mergedMap,
          settings.mixedLangMode,
          settings.readingOptions,
        );
        const committed = await this.runner.commitIfAlive(
          docId,
          signal,
          () => this.ports.commitDoc(applied, { aiOp: 'pua' }),
        );
        if (!committed) return;
        current = this.ports.getActiveDoc() ?? applied;
        if (current.id !== docId) return;
      }
    }

    if (!aiAllowed || signal.aborted) return;
    const remaining = visionTodo.filter(
      (g) => !current.glyphMap?.[g.char]?.trim() && !contestedChars.has(g.char),
    );
    if (remaining.length === 0) return;
    await this.runPuaBatches(current, remaining, contestedCandidates, signal);
  }

  private async runPuaBatches(
    snapshot: DocumentRecord,
    todo: PuaGlyphInfo[],
    existingContested: Record<string, string[]>,
    signal: AbortSignal,
  ): Promise<void> {
    const docId = snapshot.id;
    const attempted = this.puaAttempted.get(docId) ?? new Set<string>();
    this.puaAttempted.set(docId, attempted);
    const contestedCandidates: Record<string, string[]> = { ...existingContested };
    try {
      const table = this.ports.glyphMapTable;
      // 子階段：PUA 造字辨識（逐批送 Vision、先寫表過濾 contested 再套用、逐批 commit）
      const outcome = await enrichPuaStage.run(
        {
          snapshot,
          todo,
          getActiveDoc: () => this.ports.getActiveDoc(),
          getSettings: () => this.ports.getSettings(),
          onBatchAttempted: (chars) => {
            for (const ch of chars) attempted.add(ch);
          },
          filterAutoApply: table
            ? async (batchCollected, freshDoc) => {
                const blocked = new Set<string>();
                const entries = Object.entries(batchCollected)
                  .map(([char, suggestion]) =>
                    makeGlyphMapEntry({
                      fontName: usablePuaFont(freshDoc.puaFonts, char),
                      char,
                      value: suggestion.best,
                      source: 'vision',
                    }),
                  )
                  .filter((entry): entry is GlyphMapEntry => Boolean(entry));
                if (entries.length === 0) return blocked;
                try {
                  const results = await table.upsert(entries);
                  const contested = results.filter((r) => r.outcome === 'contested');
                  if (contested.length > 0) {
                    for (const r of contested) {
                      const ch = String.fromCodePoint(r.entry.codePoint);
                      blocked.add(ch);
                      contestedCandidates[ch] = [
                        r.entry.value,
                        r.entry.contested?.value ?? '',
                      ].filter(Boolean);
                    }
                    const detail = contested
                      .map(
                        (r) =>
                          `${formatCodePoint(String.fromCodePoint(r.entry.codePoint))}「${r.entry.value}」／「${r.entry.contested?.value ?? ''}」`,
                      )
                      .join('、');
                    this.ports.onPuaContested?.(
                      { docId, candidates: { ...contestedCandidates } },
                      docId,
                    );
                    this.ports.onPuaError?.(
                      {
                        docId,
                        message: `造字對映衝突：${detail}，已停止自動套用，請查看並手動確認`,
                      },
                      docId,
                    );
                  }
                } catch {
                  // 寫回失敗不阻擋當次套用
                }
                return blocked;
              }
            : undefined,
          commitIfAlive: (nextDoc) =>
            this.runner.commitIfAlive(docId, signal, () =>
              this.ports.commitDoc(nextDoc, { aiOp: 'pua' }),
            ),
          recognizePuaGlyphs: this.ports.recognizePuaGlyphs ?? defaultRecognizePuaGlyphs,
          resolveSourceBuffer: this.ports.resolveSourceBuffer ?? resolveSourceBuffer,
          renderPuaContactSheet: this.ports.renderPuaContactSheet ?? renderPuaContactSheet,
        },
        {
          signal,
          now: defaultStageContext.now,
          newId: defaultStageContext.newId,
        },
      );
      if (outcome.value.collectedCount > 0) {
        this.ports.refreshQuota?.();
      }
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
