/**
 * Clean 階段門面（主流程階段契約設計 §4.3／§6.2 M3，DoD：cleaner 對外
 * export ≤3）：原 core/cleaner.ts 36 export 已內部化——文件層謂詞住
 * clean/predicates（合法消費者限 Extract 預清理／Finalize／Enrich／
 * 規則引擎，eslint 邊界強制）、聖經知識回 domain/bible 單一住所、
 * 朗讀清理歸 core/speech/speech-text；cleaner.ts 本身刪除（0 export）。
 * 對外只剩階段入口 runCleanSteps 與步驟順序宣告 CLEAN_STEP_NAMES（2）。
 */
export { CLEAN_STEP_NAMES, runCleanSteps } from './steps';
