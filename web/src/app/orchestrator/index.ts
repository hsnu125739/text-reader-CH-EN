/**
 * 主流程 orchestrator 門面（A1 拆分）：對外介面只有匯入／續載
 * 入口與其參數型別，呼叫端 import 路徑 `app/orchestrator` 不變。
 * 內部分工（外部不得直引，eslint 強制）：
 *   graph    階段圖宣告（順序／分支／跳過；改流程只改此表）
 *   executor 讀圖執行器（取消／降級彙總統一語意，不識格式）
 *   routing  格式路由表（adapter 分派＋capabilities 解讀）
 *   stages   階段實作（Probe／Extract 入口＋通用階段本體）
 *   entries  公開入口組裝（ChainSpec／ports、進度與 record 邊界）
 *   segment  分段續載入口
 */
export {
  parseFetchedHtml,
  parseFetchedHtmlAsync,
  parseLocalFile,
  parsePastedText,
  parsePastedTextAsync,
  runStageChainImport,
  type DocumentClassifier,
  type DocumentClassifyResult,
  type DocumentPagesClassifier,
  type DocumentPagesClassifyResult,
  type DocumentSample,
  type ParseOptions,
} from './entries';
export type { StageChainImportPorts } from './graph';
export { loadPendingSegment } from './segment';
