/**
 * opencc-js 字典子路徑無型別宣告（僅等價護欄測試以 devDependency
 * 形式引用舊字典，runtime 已不依賴 opencc-js）。
 */
declare module 'opencc-js/dict/*' {
  const dict: string;
  export default dict;
}
