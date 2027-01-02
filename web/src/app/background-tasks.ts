/**
 * 背景任務抽象（S4，架構書 v2 §6.2）。
 *
 * enrichment（AI 三步）／PUA 辨識／segment 續載／speech 預跑共用同一抽象：
 * 防重入（同 id 不重跑）、AbortSignal 真取消、tombstone 檢查（C-166，
 * 執行前與 commit 前各查一次，命中丟棄不復活）。新增背景任務只需給
 * { id, kind, documentId, run }，不需再複製 state/ref 雙軌旗標。
 */

export type BackgroundTaskKind =
  | 'ai-structure'
  | 'pua-glyph'
  | 'segment-load'
  | 'speech-prefetch';

export interface BackgroundTask {
  /** 防重入鍵：同 id 執行中時 tryRun 回 false（例：`ai:${documentId}`） */
  id: string;
  kind: BackgroundTaskKind;
  documentId: string;
  run: (signal: AbortSignal) => Promise<void>;
  /** run 拋錯時通知（取消不通知）；未提供則吞下避免 unhandled rejection */
  onError?: (err: unknown) => void;
  /** 無論完成/取消/tombstone 跳過/拋錯皆呼叫（釋放 busy 狀態用） */
  onSettled?: () => void;
}

export interface BackgroundTaskRunnerOptions {
  /** tombstone 檢查（C-166）；未提供時不查（測試/無刪除語意場景） */
  isTombstoned?: (documentId: string) => Promise<boolean>;
}

interface ActiveTask {
  task: BackgroundTask;
  controller: AbortController;
}

export class BackgroundTaskRunner {
  private active = new Map<string, ActiveTask>();
  private readonly isTombstoned?: (documentId: string) => Promise<boolean>;

  constructor(options: BackgroundTaskRunnerOptions = {}) {
    this.isTombstoned = options.isTombstoned;
  }

  isRunning(id: string): boolean {
    return this.active.has(id);
  }

  isKindRunning(kind: BackgroundTaskKind, documentId?: string): boolean {
    for (const { task } of this.active.values()) {
      if (task.kind === kind && (documentId === undefined || task.documentId === documentId)) {
        return true;
      }
    }
    return false;
  }

  get activeCount(): number {
    return this.active.size;
  }

  /**
   * 啟動任務；同 id 執行中回 false（防重入，呼叫端據此決定是否記錄已嘗試）。
   * 同步註冊後非同步執行：先查 tombstone（已刪文件不耗 AI/TTS 額度），
   * 再 run(signal)。取消後 run 內的 await 應以 AbortError 結束。
   */
  tryRun(task: BackgroundTask): boolean {
    if (this.active.has(task.id)) return false;
    const controller = new AbortController();
    this.active.set(task.id, { task, controller });
    void (async () => {
      try {
        if (this.isTombstoned && (await this.isTombstoned(task.documentId))) return;
        if (controller.signal.aborted) return;
        await task.run(controller.signal);
      } catch (err) {
        if (!controller.signal.aborted) task.onError?.(err);
      } finally {
        // 僅清自己這一筆：同 id 後續任務（取消後重啟）不受舊 finally 影響
        if (this.active.get(task.id)?.controller === controller) {
          this.active.delete(task.id);
        }
        task.onSettled?.();
      }
    })();
    return true;
  }

  /** 取消符合條件的任務（真取消：signal abort 並同步釋放槽位，允許同 id 立即重啟）。 */
  cancel(filter: { kind?: BackgroundTaskKind; documentId?: string; exceptDocumentId?: string }): number {
    let cancelled = 0;
    for (const [id, { task, controller }] of [...this.active]) {
      if (filter.kind && task.kind !== filter.kind) continue;
      if (filter.documentId && task.documentId !== filter.documentId) continue;
      if (filter.exceptDocumentId && task.documentId === filter.exceptDocumentId) continue;
      this.active.delete(id);
      if (!controller.signal.aborted) {
        controller.abort();
        cancelled++;
      }
    }
    return cancelled;
  }

  /** 文件切換中止：取消非目前文件的所有背景任務（已 commit 批次不受影響）。 */
  cancelExceptDocument(documentId: string | null): number {
    return documentId === null
      ? this.cancel({})
      : this.cancel({ exceptDocumentId: documentId });
  }

  cancelAll(): number {
    return this.cancel({});
  }

  /**
   * commit 前守衛：已取消或文件已刪除（tombstone）時不執行 commit，回 false。
   * 每批 commit 經此守衛，保證離開文件/刪除後不寫回、不復活。
   */
  async commitIfAlive(
    documentId: string,
    signal: AbortSignal,
    commit: () => Promise<boolean | void>,
  ): Promise<boolean> {
    if (signal.aborted) return false;
    if (this.isTombstoned && (await this.isTombstoned(documentId))) return false;
    if (signal.aborted) return false;
    const ok = await commit();
    return ok !== false;
  }
}
