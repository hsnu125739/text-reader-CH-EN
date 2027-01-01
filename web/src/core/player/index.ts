/**
 * 播放器門面（A2）：對外只有 ReaderPlayer 實作、PlayerFacade 介面、
 * PlayerState 與狀態判讀 helper；呼叫端 import 路徑 `core/player` 不變。
 * 內部分工（外部不得直引，eslint 強制）：
 *   facade        門面介面（play/pause/seek/狀態訂閱）＋F3 預載接口
 *   reader-player 播放狀態機（句序推進、暫停、睡眠定時、MediaSession）
 *   synthesis     合成／音訊快取／快取鍵／額度消耗點封裝（adapters 注入）
 *   preload       F3 離線預載引擎（計畫／估算／循序執行，經 synthesis 填快取）
 */
export { ReaderPlayer } from './reader-player';
export {
  playerErrorMessage,
  playerIsLoading,
  playerIsPlaying,
  type PlayerFacade,
  type PlayerPreloadPort,
  type PlayerState,
  type PlayerStateListener,
  type PlayerStatus,
  type PreloadEstimate,
  type PreloadHandle,
  type PreloadProgress,
  type PreloadRange,
  type SleepTimerMode,
} from './facade';
