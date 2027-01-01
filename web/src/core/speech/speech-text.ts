/**
 * Speech 階段朗讀層文字清理（主流程階段契約設計 §4.3，M3）：
 * 原 core/cleaner.ts 的 bareUrlRe／footnoteRe／cleanTextForSpeech 逐字搬移
 * （行為零改變）。朗讀層不污染文件層——文件層除噪在 core/clean，
 * 此處只處理送往 TTS 前的裸網址／註腳標記／空白；規則引擎與 parser
 * 以 cleanTextForSpeech 長度探測「移除後是否為空」屬唯讀探測，不改原文。
 * 葉模組（零 import），避免 speech/script ↔ rule-registry 循環。
 */
/** 裸網址（超過 30 字元時於朗讀文字中移除）；/g regex 以 factory 回傳新實例（P33） */
export function bareUrlRe(): RegExp {
  return /https?:\/\/[^\s<>()[\]{}"'「」『』，。！？；：、]+/gi;
}

/** 句中註腳標記：[1]、[12]、[註1]、[注 2]；/g regex 以 factory 回傳新實例（P33） */
export function footnoteRe(): RegExp {
  return /\[\s*(?:[註注]\s*)?\d+\s*\]/g;
}

/**
 * 清理即將送往 TTS 的朗讀文字：
 * - 移除長度 > 30 字元的裸網址
 * - 移除上標式註腳編號（如 [1]、[註1]）
 * - 整理多餘空白
 */
export function cleanTextForSpeech(text: string): string {
  const withoutLongUrls = text.replace(bareUrlRe(), (match) =>
    match.length > 30 ? '' : match
  );
  const withoutFootnotes = withoutLongUrls.replace(footnoteRe(), '');
  return withoutFootnotes.replace(/[ \t]+/g, ' ').trim();
}

