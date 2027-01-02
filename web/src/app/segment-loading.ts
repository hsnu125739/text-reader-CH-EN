/**
 * Segment 續載 job（S4）：自 App.handleLoadNextChunk / handleReuploadSource
 * 移出，經 BackgroundTaskRunner 防重入/取消/tombstone 檢查。
 * 觸發時機不變（捲動靠近底部、播放剩餘 <=15 句、缺原始檔重上傳後），
 * 載入完成後對新段落續跑 AI 整理（segment-loaded 觸發，Q-05 漸進）。
 */
import type { DocumentRecord } from '@reader/shared';
import {
  loadPendingSegment,
} from '../app/orchestrator';
import {
  mergeSegmentIntoDocument,
} from '../core/rebuild';
import {
  resolveSourceBuffer,
  verifyAndCacheReupload,
} from '../core/staged-loader';
import type { MixedLangMode } from '../types/settings';
import { BackgroundTaskRunner } from './background-tasks';

export interface SegmentLoadingPorts {
  getActiveDoc: () => DocumentRecord | null;
  getSettings: () => {
    mixedLangMode: MixedLangMode;
    readingOptions: Record<string, boolean | string>;
    aiAssistEnabled: boolean;
    saveSourceLocally: boolean;
  };
  /** 落盤（O3 updateDoc：回傳實際落盤文件含 merge 結果，tombstone 命中回 null 不復活） */
  saveDoc: (doc: DocumentRecord) => Promise<DocumentRecord | null>;
  /** commit 至 UI 狀態（不落盤；落盤由 saveDoc 先行，與移出前順序相同） */
  commitDoc: (doc: DocumentRecord) => void;
  onBusyChange?: (busy: boolean) => void;
  onMissingSource?: (docId: string | null) => void;
  onError?: (message: string | null) => void;
  /** 新 segment 載入後續跑 AI（fromBlockIndex 為新段落起始區塊） */
  onSegmentLoaded?: (fromBlockIndex: number) => void;
}

export class SegmentLoader {
  private readonly ports: SegmentLoadingPorts;
  private readonly runner: BackgroundTaskRunner;

  constructor(ports: SegmentLoadingPorts, runner: BackgroundTaskRunner) {
    this.ports = ports;
    this.runner = runner;
  }

  get busy(): boolean {
    return this.runner.isKindRunning('segment-load');
  }

  cancelExceptDocument(documentId: string | null): void {
    if (documentId === null) this.runner.cancel({ kind: 'segment-load' });
    else this.runner.cancel({ kind: 'segment-load', exceptDocumentId: documentId });
  }

  /**
   * 載入下一個（或指定）pending segment。回 true 表示已啟動
   * （呼叫端記錄已請求，與移出前回傳語意相同）。
   */
  loadNext(targetChunkIndex?: number, bufferOverride?: ArrayBuffer): boolean {
    const curDoc = this.ports.getActiveDoc();
    if (!curDoc || !curDoc.segments) return false;
    const target =
      targetChunkIndex !== undefined
        ? curDoc.segments.find((c) => c.index === targetChunkIndex && c.parseStatus === 'pending')
        : curDoc.segments.find((c) => c.parseStatus === 'pending');
    if (!target) return false;

    const targetDocId = curDoc.id;
    const snapshot = curDoc;
    const started = this.runner.tryRun({
      id: `segment:${targetDocId}`,
      kind: 'segment-load',
      documentId: targetDocId,
      onSettled: () => this.ports.onBusyChange?.(false),
      run: async (signal) => {
        try {
          const buffer = bufferOverride ?? (await resolveSourceBuffer(snapshot));
          if (signal.aborted) return;
          if (!buffer) {
            if (this.ports.getActiveDoc()?.id === targetDocId) {
              this.ports.onMissingSource?.(targetDocId);
            }
            return;
          }
          const latest = this.ports.getActiveDoc();
          if (!latest || latest.id !== targetDocId) return;
          const settings = this.ports.getSettings();
          const { doc: parsedChunkDoc, segmentPayload, meta: updatedMeta } =
            await loadPendingSegment(
              latest,
              buffer,
              target.index,
              settings.mixedLangMode,
              settings.readingOptions,
            );
          if (signal.aborted) return;

          // 合併進最新 activeDoc 快照，避免遺失 styleState／skippedImagePages 等
          const fresh = this.ports.getActiveDoc();
          if (!fresh || fresh.id !== targetDocId) return;
          const { doc: mergedDoc, mergedSegment } = mergeSegmentIntoDocument(
            fresh,
            segmentPayload,
            updatedMeta,
            parsedChunkDoc.skippedImagePages,
            parsedChunkDoc.largeImagePages,
          );
          const fromBlockIndex = fresh.blocks.length;
          const savedDoc = await this.ports.saveDoc(mergedDoc);
          if (!savedDoc) return; // 已刪除（tombstone）：背景寫入不復活
          if (signal.aborted) return;
          if (this.ports.getActiveDoc()?.id === targetDocId) {
            this.ports.commitDoc(savedDoc);
            this.ports.onMissingSource?.(null);
            // 每載入完新 segment，若開啟 AI 且未暫停，自動對新段落續跑一輪 AI 整理
            if (
              this.ports.getSettings().aiAssistEnabled &&
              !savedDoc.aiAutoPaused &&
              mergedSegment.blocks.length > 0
            ) {
              this.ports.onSegmentLoaded?.(fromBlockIndex);
            }
          }
        } catch (err) {
          if (signal.aborted) return;
          if (this.ports.getActiveDoc()?.id === targetDocId) {
            this.ports.onError?.(err instanceof Error ? err.message : '載入後續分段失敗，請稍後再試。');
          }
        }
      },
    });
    if (started) {
      this.ports.onBusyChange?.(true);
      this.ports.onError?.(null);
    }
    return started;
  }

  /** 缺原始檔時重上傳核對，成功後接續載入下一個 segment。 */
  async reuploadSource(file: File): Promise<void> {
    const curDoc = this.ports.getActiveDoc();
    if (!curDoc || this.busy) return;
    const targetDocId = curDoc.id;
    this.ports.onBusyChange?.(true);
    this.ports.onError?.(null);
    try {
      const { buffer, sourceId } = await verifyAndCacheReupload(
        curDoc,
        file,
        this.ports.getSettings().saveSourceLocally,
      );
      if (this.ports.getActiveDoc()?.id !== targetDocId) {
        this.ports.onBusyChange?.(false);
        return;
      }
      if (sourceId) {
        const active = this.ports.getActiveDoc();
        if (active && active.id === targetDocId) {
          const withSource = { ...active, sourceId };
          this.ports.commitDoc(withSource);
          await this.ports.saveDoc(withSource);
        }
      }
      this.ports.onMissingSource?.(null);
      // 交由 loadNext 接管 busy 狀態（其 finally 釋放）；未啟動則在此釋放
      const started = this.loadNext(undefined, buffer);
      if (!started) this.ports.onBusyChange?.(false);
    } catch (err) {
      this.ports.onBusyChange?.(false);
      if (this.ports.getActiveDoc()?.id === targetDocId) {
        this.ports.onError?.(err instanceof Error ? err.message : '檔案核對失敗，請重新選擇相同檔案。');
      }
    }
  }
}
