// pdf.ts 解構階段 2（F）：跨模組共用 regex（規劃 §2 constants.ts，
// 就近原則下只留跨模組者；單一模組使用者之常數跟隨該模組）。
// 自 parsers/pdf.ts A 區逐字搬移，僅加上 export，regex 內容零改變。

export const CJK_CHAR_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;

export const LEADING_OUTLINE_NUM_RE = /^(?:[壹貳參叁肆伍陸柒捌玖拾]+|[一二三四五六七八九十]+|\d{1,2}|[a-zａ-ｚ])$/;

export const OUTLINE_MAJOR_RE = /^[壹貳參叁肆伍陸柒捌玖拾]+(?:[、，,.．]\s*|\s+)\S/;
export const OUTLINE_MID_RE = /^[一二三四五六七八九十]+(?:[、，,.．]\s*|\s+(?!\d))\S/;
export const OUTLINE_SMALL_RE = /^\d{1,2}(?:(?:[、，]\s*|[.．,](?!\d)\s*)|\s+)\S/;

// pdf.ts 解構階段 3（G）：句末判定 regex，layout／restore／heading 與
// pdf.ts 殘餘（assembleBlocks，階段 5 搬移）跨模組共用，置於本檔。
export const STRICT_SENTENCE_END_RE = /[。！？!?.](?:[」』”"'）)\]]+)?$/;

// pdf.ts 解構階段 3（K）：句末／標題結尾／清單起始 regex，heading 與
// pdf.ts 殘餘（assembleBlocks，階段 5 搬移）跨模組共用，置於本檔。
export const SENTENCE_END_RE = /[。！？…!?.;:：]$/;
export const HEADING_DISALLOWED_END_RE = /[。！？!?.]$/;
export const HEADING_DISALLOWED_END_ALLOW_Q_RE = /[。！!.]$/;
export const LIST_ITEM_START_RE =
  /^(?:[a-zａ-ｚ](?:(?:[、，]\s*|[.．](?![A-Za-z0-9.．])\s*|,(?!\d)\s*)|\s+)\S|\d{1,2}(?:(?:[、)]\s*|[.．](?!\d)\s*)|\s+)\S|[壹貳參叁叄肆伍陸柒捌玖拾一二三四五六七八九十]+(?:(?:[、]\s*|[.．]\s*)|\s+)\S|[（(][壹貳參叁叄肆伍陸柒捌玖拾一二三四五六七八九十\d]+[）)]\s*\S)/;
