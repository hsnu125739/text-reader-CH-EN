/**
 * 閱讀 session 門面（A3）：對外只有 controller 實作、狀態／意圖／
 * ports 型別、衍生資料純函數與 F1/F2 定位接口型別。內部分工
 * （外部不得直引，eslint 強制）：
 *   controller session 狀態機＋意圖實作＋自動觸發政策
 *   types      快照／意圖／ports 契約
 *   derive     句↔區塊對照、待確認佇列、PUA 彙總等衍生純函數
 *   locate     F1 搜尋跳轉／F2 書籤錨點定位接口型別
 *   locate-resolve 定位目標解析純函數（F1 落地，controller implements SessionLocatePort）
 */
export { ReaderSessionController } from './controller';
export type {
  AutoAiNearObservation,
  AutoAiObservation,
  AutoSegmentObservation,
  PendingReanalyze,
  ReaderModeState,
  ReaderSessionIntents,
  ReaderSessionPorts,
  ReaderSessionState,
  SessionAiState,
  SessionSegmentState,
} from './types';
export {
  deriveCurrentBlockIndex,
  derivePuaGlyphs,
  derivePuaSummary,
  deriveReviewQueues,
  deriveSegmentProgress,
  deriveSentencesByBlock,
  type PuaGlyphInfo,
  type PuaSummary,
  type ReviewQueues,
  type SegmentProgress,
  type SentencesByBlock,
} from './derive';
export type {
  SessionLocateOptions,
  SessionLocatePort,
  SessionLocateResult,
  SessionLocateTarget,
} from './locate';
