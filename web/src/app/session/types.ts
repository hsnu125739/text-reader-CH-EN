/**
 * 閱讀 session 型別（A3）：狀態快照、意圖介面與 ports 契約。
 * 實作在 ./controller，外部只經 ./index 門面取用。
 */
import type {
  DocCategory,
  DocumentRecord,
  ProgressAnchor,
  TemplateFingerprintRecord,
} from '@reader/shared';
import type { NextAiActionInfo } from '../../domain/ai-decisions';
import type { PersistedBlock } from '../../domain/types';
import type {
  PlayerPreloadPort,
  SleepTimerMode,
} from '../../core/player';
import type { reanalyzeDocument } from '../../core/reanalyze';
import type {
  documentStore,
  glyphMapStore,
  lexiconStore,
  sourceStore,
  templateStore,
} from '../../adapters/db';
import type { SettingsPatch, UserSettings } from '../../types/settings';
import type { LexiconEntry } from '../../types/storage';
import type { BlockEditOp, RestoreKind, RestorePlan } from '../edit-document';
import type { EnrichmentTrigger } from '../enrichment';
import type { PipelineNotice } from '../notices';
import type {
  SessionLocateOptions,
  SessionLocateResult,
  SessionLocateTarget,
} from './locate';

/** 三種閱讀模式判別聯合（S5）：模式間耦合由條件判斷改為結構隔離 */
export type ReaderModeState =
  | { kind: 'read' }
  | { kind: 'edit' }
  | { kind: 'script' };

export interface SessionAiState {
  busy: boolean;
  notice: { type: 'info' | 'error'; message: string } | null;
  puaBusyDocId: string | null;
  puaError: { docId: string; message: string } | null;
  /** F3 跨文件對映衝突候選（供 PuaGlyphDialog 顯示衝突候選字） */
  puaContested?: { docId: string; candidates: Record<string, string[]> } | null;
}

export interface SessionSegmentState {
  busy: boolean;
  missingSourceDocId: string | null;
  error: string | null;
}

export interface PendingReanalyze {
  title: string;
  userBlockEditCount: number;
  onConfirm: () => Promise<void>;
}

/** ReaderView／App 殼層呈現的 session 快照（identity 僅隨狀態變更） */
export interface ReaderSessionState {
  doc: DocumentRecord | null;
  mode: ReaderModeState;
  ai: SessionAiState;
  segments: SessionSegmentState;
  pendingRestore: RestorePlan | null;
  pendingReanalyze: PendingReanalyze | null;
  reanalyzeConfirmBusy: boolean;
}

/** 自動 AI 觸發觀察（ReaderView effect 餵入，政策判定在 controller） */
export interface AutoAiObservation {
  docId: string;
  enabled: boolean;
  busy: boolean;
  aiAutoPaused: boolean | undefined;
  currentBlockIndex: number;
  nextAiAction: NextAiActionInfo;
}

export interface AutoAiNearObservation extends AutoAiObservation {
  nearBottom: boolean;
  visibleEnd: number;
}

/** 自動續載觀察（near-bottom 渲染視窗展開仍屬呈現層，先於本判定） */
export interface AutoSegmentObservation {
  docId: string;
  nextPendingIndex: number | null;
  busy: boolean;
  missingSource: boolean;
  error: string | null;
}

/**
 * ReaderView 唯一意圖介面（A3 收斂 25 callback）：呈現層只呼叫
 * 意圖、不持有 session 邏輯；identity 由 controller 保證穩定，
 * memo 子組件不因父層重渲染連帶更新。
 */
export interface ReaderSessionIntents {
  // 播放（轉發播放器門面；倍速同時落設定）
  playSentence: (sentenceIndex: number) => void;
  togglePlay: () => void;
  prevSentence: () => void;
  nextSentence: () => void;
  changeRate: (rate: number) => void;
  changeSleepTimer: (mode: SleepTimerMode) => void;
  dismissPlaybackError: () => void;
  // 模式
  toggleEditMode: () => void;
  toggleScriptMode: () => void;
  // AI 整理／還原
  cleanAi: (options: {
    trigger: EnrichmentTrigger;
    fromBlockIndex?: number;
  }) => boolean;
  dismissAiNotice: () => void;
  requestRestore: (kind: RestoreKind) => void;
  dismissUnmatchedOverrides: () => void;
  // 分段續載
  loadNextSegment: () => boolean;
  reuploadSource: (file: File) => void;
  dismissSegmentError: () => void;
  // 編輯
  /** docId 守衛：debounce flush 可能在文件切換後抵達，過期意圖丟棄 */
  updateBlock: (docId: string, blockId: string, patch: Partial<PersistedBlock>) => void;
  confirmReviewBlock: (docId: string, block: PersistedBlock) => void;
  blockEdit: (docId: string, op: BlockEditOp) => void;
  applyGlyphMap: (glyphMap: Record<string, string>) => void;
  dismissPuaBanner: (dismissedKey: string) => void;
  changeCategory: (category: DocCategory) => void;
  changeReadingOption: (id: string, value: boolean | string) => void;
  saveLexiconEntry: (entry: LexiconEntry) => void;
  // 自動觸發政策（effect 觀察餵入）
  observeAutoAiOnOpen: (obs: AutoAiObservation) => void;
  observeAutoAiNear: (obs: AutoAiNearObservation) => void;
  observeAutoSegmentNearBottom: (obs: AutoSegmentObservation) => void;
  observeAutoSegmentNearPlayback: (
    obs: AutoSegmentObservation & {
      currentIndex: number;
      isPlaying: boolean;
      sentenceCount: number;
    },
  ) => void;
  // 定位（F1 搜尋跳轉／F2 書籤）：解析＋播放器定位，捲動呈現由 ReaderView 依結果執行
  locate: (
    target: SessionLocateTarget,
    options?: SessionLocateOptions,
  ) => Promise<SessionLocateResult | null>;
  /** PUA 對話框縮圖載入原始檔（經 session 調度，避免 UI 直觸 IDB） */
  loadSourceBuffer: (doc: DocumentRecord) => Promise<ArrayBuffer | null>;
  // 離線預載（F3）：估算（不耗額度）與批次預載，轉發播放器門面
  estimatePreload: PlayerPreloadPort['estimatePreload'];
  preload: PlayerPreloadPort['preload'];
  /** 更新本月額度（F3 面板開啟／重新估算前，避免以過期額度評估） */
  refreshQuota: () => void;
  // 導覽
  back: () => void;
  openSettings: () => void;
}

/** session 所需的外部能力（ports）：App 組裝注入，測試以 fake 注入，永不真打 AI/TTS。 */
export interface ReaderSessionPorts {
  getSettings: () => UserSettings;
  getTemplates: () => TemplateFingerprintRecord[];
  getLexicon: () => LexiconEntry[];
  /** 摘要衍生 upsert（書架清單與文件一致的單一入口） */
  upsertSummary: (doc: DocumentRecord, moveToTop?: boolean) => void;
  removeSummary: (id: string) => void;
  /** 播放進度只寫摘要層（C-165），完整文件不觸碰 */
  applyProgressToSummary: (
    docId: string,
    anchor: ProgressAnchor | undefined,
    index: number,
    updatedAt: string,
  ) => void;
  upsertTemplate: (template: TemplateFingerprintRecord) => void;
  upsertLexiconEntry: (entry: LexiconEntry) => void;
  onAppNotice: (notice: PipelineNotice) => void;
  patchSettings: (patch: SettingsPatch) => void;
  openSettings: () => void;
  refreshCacheStats: () => Promise<void> | void;
  // 背景編排（enrichment／segment／runner 由 App 組裝，經 port 轉發）
  cancelBackgroundExcept: (documentId: string | null) => void;
  cancelBackgroundDocument: (documentId: string) => void;
  triggerAi: (options: {
    trigger: EnrichmentTrigger;
    fromBlockIndex?: number;
  }) => boolean;
  triggerPua: (doc: DocumentRecord | null, unlocked: boolean) => void;
  loadNextSegment: (targetChunkIndex?: number) => boolean;
  reuploadSource: (file: File) => Promise<void>;
  // 播放器門面轉發
  pausePlayback: () => void;
  playSentence: (sentenceIndex: number) => void;
  /** 只定位不播放（F1 搜尋跳轉／F2 書籤回到位置；不觸發 TTS 合成） */
  positionSentence: (sentenceIndex: number) => void;
  togglePlay: () => void;
  prevSentence: () => void;
  nextSentence: () => void;
  setPlaybackRate: (rate: number) => void;
  setSleepTimer: (mode: SleepTimerMode) => void;
  clearPlaybackError: () => void;
  /** 離線預載估算／執行（F3，轉發播放器 PlayerPreloadPort） */
  estimatePreload: PlayerPreloadPort['estimatePreload'];
  preload: PlayerPreloadPort['preload'];
  refreshQuota: () => void;
  /**
   * 開書呈現（view transition＋捲動歸零）屬殼層呈現，App 注入；
   * 未注入時直接 activate（測試）。
   */
  presentDocumentOpen?: (activate: () => void, doc: DocumentRecord) => void;
  // 測試接縫（預設真實 store／reanalyze；測試注入 fake，零 IDB）
  stores?: {
    document?: Pick<
      typeof documentStore,
      'get' | 'save' | 'update' | 'delete' | 'isTombstoned' | 'updateProgress'
    >;
    source?: Pick<typeof sourceStore, 'getByDocumentId'>;
    template?: Pick<typeof templateStore, 'save'>;
    lexicon?: Pick<typeof lexiconStore, 'save'>;
    glyphMap?: Pick<typeof glyphMapStore, 'upsert'>;
  };
  reanalyze?: typeof reanalyzeDocument;
}

