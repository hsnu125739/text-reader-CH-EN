import type { DocumentRecord, VoiceTier } from '@reader/shared';
import type { UserSettings } from '../../types/settings';
import type { LexiconEntry } from '../../types/storage';

/**
 * 播放器門面型別（A2 speech barrel 收窄）：UI／hooks 只依賴本介面
 * 與 PlayerState，不接觸合成（SSML／TTS 請求）、音訊快取鍵與額度
 * 判定——那些封裝在 reader-player／synthesis 與 core/speech 內部。
 */

export type SleepTimerMode = 'off' | '15' | '30' | '45' | '60' | 'chapter';

/**
 * 播放狀態判別聯合（S5，架構書 §7.5）：旗標式狀態改為單一 status，
 * 非法組合（同時 loading 又 error 等）編譯期不可能。
 * idle＝未播放（無文件／播畢／切換文件）；paused＝有定位句可續播。
 */
export type PlayerStatus =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'playing' }
  | { kind: 'paused' }
  | { kind: 'error'; message: string };

export interface PlayerState {
  documentId: string | null;
  currentIndex: number;
  status: PlayerStatus;
  playbackRate: number;
  sleepTimer: SleepTimerMode;
  sleepRemainingSec: number | null;
}

export const playerIsPlaying = (state: PlayerState): boolean =>
  state.status.kind === 'playing';
export const playerIsLoading = (state: PlayerState): boolean =>
  state.status.kind === 'loading';
export const playerErrorMessage = (state: PlayerState): string | null =>
  state.status.kind === 'error' ? state.status.message : null;

export type PlayerStateListener = (state: PlayerState) => void;

/**
 * F3 離線預載（A2 預留形狀落地）：ReaderPlayer implements
 * PlayerPreloadPort，經既有 SentenceAudioSource 填音訊快取。
 * 與既有 prefetch（C-170 定位後 N 句預跑）共用同一合成來源與
 * in-flight 去重：同一句同時被播放／預跑／預載需要時只合成一次，
 * 已快取句永不重合成（額度保護）。預載為使用者明示的批次任務，
 * 暫停／定位播放不取消它；切換文件、朗讀設定或詞典改變（朗讀稿
 * 失效）時自動取消，避免為已失效的句子消耗額度。
 */
export interface PreloadRange {
  /** 起始句 index（含）；實作時夾限至文件句數範圍 */
  fromIndex: number;
  /** 結束句 index（含）；章節預載即章節句區間 */
  toIndex: number;
}

/**
 * 預載前估算（不合成、不耗額度）：待合成字元只計未快取且未在
 * 合成中的唯一朗讀稿（重複句共用同一快取鍵只計一次），分 tier
 * 供 UI 對照各等級剩餘額度。字元數與朗讀稿計費估算同一口徑
 * （送往 TTS 的內容長度）。
 */
export interface PreloadEstimate {
  /** 夾限後實際範圍（無文件／空文件時 fromIndex>toIndex） */
  range: PreloadRange;
  /** 範圍內可朗讀句數（不可朗讀句不計入 total，另計 skipped） */
  total: number;
  /** 範圍內不可朗讀句數（政策略過／無可唸內容，預載時直接跳過） */
  skipped: number;
  /** 已在音訊快取的句數（不耗額度） */
  cached: number;
  /** 已在合成中（播放／預跑進行中）的句數（額度已承諾，不重計） */
  inFlight: number;
  /** 待合成句數（total − cached − inFlight） */
  pending: number;
  /** 待合成預估字元（唯一朗讀稿去重後） */
  pendingChars: number;
  /** 待合成字元分 tier（僅含 pending>0 的 tier） */
  pendingCharsByTier: Partial<Record<VoiceTier, number>>;
}

export interface PreloadProgress {
  /** 可朗讀句總數（與 estimate.total 同口徑） */
  total: number;
  /** 已處理句數（cached＋synthesized＋failed；取消／致命錯誤時小於 total） */
  completed: number;
  /** 已在音訊快取或已在合成中、未新增額度消耗 */
  cached: number;
  /** 本次新合成並寫入快取 */
  synthesized: number;
  /** 本次新合成字元（額度實際消耗口徑） */
  synthesizedChars: number;
  /** 合成失敗句數（失敗不中斷整批，續跑下一句） */
  failed: number;
  /** 使用者取消或文件／設定失效而中止（已完成部分保留在快取） */
  cancelled: boolean;
  /**
   * 致命錯誤訊息（額度用完／通行碼失效／後端未設定）：整批提前
   * 停止，未處理句不計入 failed；一般單句失敗為 null。
   */
  fatalError: string | null;
}

export interface PreloadHandle {
  readonly done: Promise<PreloadProgress>;
  cancel(): void;
}

export interface PlayerPreloadPort {
  /** 預載前估算（只探測快取，不合成、不耗額度） */
  estimatePreload(range: PreloadRange): Promise<PreloadEstimate>;
  /**
   * 逐句循序預載（速率與額度保護，不並發打 TTS）；同一時間僅
   * 一批，新一批取代並取消舊批。done 永不 reject：結果以
   * PreloadProgress 回報（失敗／取消／致命錯誤皆在形狀內）。
   */
  preload(
    range: PreloadRange,
    onProgress?: (progress: PreloadProgress) => void,
  ): PreloadHandle;
}

/**
 * 播放器門面：播放／暫停／定位（seek）／狀態訂閱與設定注入。
 * seek 為定位播放的正式名稱（ReaderPlayer.playFrom 為相容別名保留）。
 */
export interface PlayerFacade {
  getState(): PlayerState;
  /** 訂閱狀態變化（不立即回放現值；先 getState 取初值）。回傳取消訂閱。 */
  subscribe(listener: PlayerStateListener): () => void;
  setDocument(doc: DocumentRecord | null): void;
  updateSettings(settings: UserSettings): void;
  updateLexicon(entries: readonly LexiconEntry[]): void;
  play(): Promise<void>;
  pause(): void;
  togglePlay(): void;
  /** 定位至指定句並播放（越界夾限；不可朗讀句自動跳下一句） */
  seek(index: number): Promise<void>;
  /**
   * 只定位至指定句不播放（F1 搜尋跳轉／F2 書籤回到位置）：越界夾限、
   * 中止進行中合成並暫停、不觸發 TTS（不耗額度）；同句定位等同暫停。
   * 進度經 onProgress 落盤，與 seek 一致。
   */
  positionAt(index: number): void;
  prev(): void;
  next(): void;
  clearError(): void;
  setPlaybackRate(rate: number): void;
  setSleepTimer(mode: SleepTimerMode): void;
  destroy(): void;
}
