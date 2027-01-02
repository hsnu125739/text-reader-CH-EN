/**
 * opencc-js 字典子路徑（opencc-js/dict/*）無型別宣告：每個字典模組
 * default export 為 `src dst|src dst|…` 字串（逐字轉換查表用）。
 */
declare module 'opencc-js/dict/*' {
  const dict: string;
  export default dict;
}
