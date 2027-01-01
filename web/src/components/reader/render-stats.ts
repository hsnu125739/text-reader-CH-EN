/**
 * 渲染隔離量測（S5 DoD 佐證）：ReaderBlock／ScriptItem 每次 render 遞增，
 * 供 render 計數測試驗證播放換句／打字不觸發全文重渲染。無 UI 讀取。
 */
export const readerRenderStats = {
  blockRenders: 0,
  scriptItemRenders: 0,
};
