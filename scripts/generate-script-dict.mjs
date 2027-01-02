/**
 * 產生瘦身版繁簡字典（web/src/core/script-dict-data.ts）。
 *
 * 背景（2027-01-02 使用者定案「要瘦身」）：原 vendor-opencc lazy chunk
 * gzip 約 465kB，主因 STPhrases 全表 49238 條打包進前端；但逐字原則
 * 下詞表只保留一對多消歧條目（9788 條），其餘打包了也永遠不用。
 * 本腳本在建置外（devDependency opencc-js）抽出實際需要的條目並以
 * 緊湊編碼寫成資料檔，runtime 不再依賴 opencc-js：
 *
 * - 字元表：src／dst 兩條平行字串（依 src code point 排序），
 *   identity 條目（src===dst）丟棄——trie 最長匹配下不影響輸出，
 *   也不阻擋更長詞條匹配，行為等價。
 * - 消歧詞表：只保留「逐字轉換結果異於詞條結果」者；每條編碼為
 *   `src>偏差`，偏差為（位置 hex digit＋正確字）序列，相對逐字
 *   轉換結果標記——多數詞條只有 1 處偏差。條目排序後再 front-coding
 *   （首字元為與前條共同前綴長度 base36），以 `|` 連接。
 * - TWVariantsPhrases／TWVariants 條目少，原樣保留 `src dst|…`。
 *
 * 重新產生：node scripts/generate-script-dict.mjs
 * （升級 opencc-js 後重跑，並跑 script-convert 測試與 corpus 驗證。）
 */
/* global console, Buffer, URL -- Node 建置腳本，非瀏覽器程式碼 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const load = async (name) =>
  (await import(`opencc-js/dict/${name}`)).default;
const parse = (dict) => dict.split('|').map((entry) => entry.split(' '));

const [stCharacters, stPhrases, tsCharacters, tsPhrases, twVariantsPhrases, twVariants] =
  await Promise.all(
    ['STCharacters', 'STPhrases', 'TSCharacters', 'TSPhrases', 'TWVariantsPhrases', 'TWVariants'].map(load),
  );

/** 逐字原則詞表過濾：只保留逐字結果異於詞條的消歧條目 */
function filterDisambiguation(phrases, charMap) {
  return phrases.filter(
    ([src, dst]) => [...src].map((ch) => charMap.get(ch) ?? ch).join('') !== dst,
  );
}

/** 字元表 → [src 平行字串, dst 平行字串]（去 identity、依 src 排序） */
function encodeCharacters(dict) {
  const entries = parse(dict)
    .filter(([src, dst]) => src !== dst)
    .sort((a, b) => a[0].codePointAt(0) - b[0].codePointAt(0));
  return [entries.map(([src]) => src).join(''), entries.map(([, dst]) => dst).join(''), entries.length];
}

/** 消歧詞表 → front-coded `src>偏差` 條目字串 */
function encodePhrases(phrases, charMap) {
  const lines = phrases
    .map(([src, dst]) => {
      const srcChars = [...src];
      const dstChars = [...dst];
      const deviations = srcChars
        .map((ch, i) => {
          const charConverted = charMap.get(ch) ?? ch;
          return charConverted !== dstChars[i]
            ? `${i.toString(16)}${dstChars[i]}`
            : '';
        })
        .join('');
      return `${src}>${deviations}`;
    })
    .sort();
  let prev = '';
  const coded = lines.map((line) => {
    let prefix = 0;
    while (prefix < Math.min(prev.length, line.length) && prev[prefix] === line[prefix]) {
      prefix++;
    }
    prev = line;
    return `${prefix.toString(36)}${line.slice(prefix)}`;
  });
  return [coded.join('|'), lines.length];
}

const stCharMap = new Map(parse(stCharacters));
const tsCharMap = new Map(parse(tsCharacters));
const [stCharSrc, stCharDst, stCharCount] = encodeCharacters(stCharacters);
const [tsCharSrc, tsCharDst, tsCharCount] = encodeCharacters(tsCharacters);
const [stPhraseData, stPhraseCount] = encodePhrases(
  filterDisambiguation(parse(stPhrases), stCharMap),
  stCharMap,
);
const [tsPhraseData, tsPhraseCount] = encodePhrases(
  filterDisambiguation(parse(tsPhrases), tsCharMap),
  tsCharMap,
);

const out = `/**
 * 瘦身版繁簡字典資料（自動產生，勿手改）。
 *
 * 產生器：scripts/generate-script-dict.mjs（資料源自 OpenCC 字典，
 * 經 opencc-js 1.4.2 抽取；OpenCC 為 Apache-2.0，opencc-js 為
 * MIT AND Apache-2.0）。逐字原則下只含實際需要的條目：
 * 字元表一對一＋一對多消歧詞表＋TWVariants，編碼方式見產生器檔頭。
 * 解碼與轉換器在 script-dict.ts（同屬 lazy chunk，繁體文件零下載）。
 */

/** 簡→繁字元表 src（與 ST_CHAR_DST 逐字對應，${stCharCount} 條） */
export const ST_CHAR_SRC = ${JSON.stringify(stCharSrc)};
export const ST_CHAR_DST = ${JSON.stringify(stCharDst)};
/** 繁→簡字元表 src（與 TS_CHAR_DST 逐字對應，${tsCharCount} 條，identity 已去除） */
export const TS_CHAR_SRC = ${JSON.stringify(tsCharSrc)};
export const TS_CHAR_DST = ${JSON.stringify(tsCharDst)};
/** 簡→繁消歧詞表（front-coded，${stPhraseCount} 條） */
export const ST_PHRASES = ${JSON.stringify(stPhraseData)};
/** 繁→簡消歧詞表（front-coded，${tsPhraseCount} 條） */
export const TS_PHRASES = ${JSON.stringify(tsPhraseData)};
/** TWVariants 專名保護（identity，12 條）與異體字正規化（39 條），原樣 src dst 格式 */
export const TW_VARIANTS_PHRASES = ${JSON.stringify(twVariantsPhrases)};
export const TW_VARIANTS = ${JSON.stringify(twVariants)};
`;

const target = fileURLToPath(new URL('../web/src/core/script-dict-data.ts', import.meta.url));
writeFileSync(target, out);
console.log(
  `wrote ${target}: ST chars ${stCharCount}, TS chars ${tsCharCount}, ` +
    `ST phrases ${stPhraseCount}, TS phrases ${tsPhraseCount}, bytes ${Buffer.byteLength(out)}`,
);
