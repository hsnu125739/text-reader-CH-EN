/**
 * 瘦身字典等價護欄（2027-01-02）：自建轉換器（script-dict.ts）
 * 必須與原 opencc-js 鏈（逐字原則過濾後）輸出完全一致。
 * opencc-js 僅以 devDependency 供本測試與產生器使用，不進 bundle。
 * 升級 opencc-js／重跑產生器後，本測試即行為不變的證據。
 */
import { describe, expect, it } from 'vitest';
import { ConverterFactory } from 'opencc-js/core';
import stCharacters from 'opencc-js/dict/STCharacters';
import stPhrases from 'opencc-js/dict/STPhrases';
import tsCharacters from 'opencc-js/dict/TSCharacters';
import tsPhrases from 'opencc-js/dict/TSPhrases';
import twVariants from 'opencc-js/dict/TWVariants';
import twVariantsPhrases from 'opencc-js/dict/TWVariantsPhrases';
import { buildScriptConverters, filterDisambiguationPhrases } from '../src/core/script-dict';

type DictEntry = readonly [string, string];
const parse = (dict: string): DictEntry[] =>
  dict.split('|').map((entry) => entry.split(' ') as unknown as DictEntry);

function legacyConverter(
  characters: string,
  phrases: string,
  variantChain?: string[],
): (text: string) => string {
  const charMap = new Map(parse(characters));
  const disambiguation = filterDisambiguationPhrases(parse(phrases), charMap);
  const groups: unknown[] = [[disambiguation, characters]];
  if (variantChain) groups.push(variantChain);
  return ConverterFactory(...(groups as never[])) as (text: string) => string;
}

const legacyS2t = legacyConverter(stCharacters, stPhrases, [
  twVariantsPhrases,
  twVariants,
]);
const legacyT2s = legacyConverter(tsCharacters, tsPhrases);
const { s2t, t2s } = buildScriptConverters();

/** 全部字典 src 串接（含分隔）＋消歧案例＋IDS 序列，作等價比對文本 */
function probeTexts(): string[] {
  const allSrc = [
    ...parse(stCharacters),
    ...parse(stPhrases),
    ...parse(tsCharacters),
    ...parse(tsPhrases),
    ...parse(twVariants),
    ...parse(twVariantsPhrases),
  ].map(([src]) => src);
  const texts: string[] = [
    '头发出发干杯干活皇后后面公里时钟表面信息软件网络视频',
    '這本書講述了學習中文的方法，頭髮與乾杯，皇后在後面。',
    '⿰氵⿱艹⿻弓丨这⿲彳亍彳发',
    '喫茶小舖的張棟樑，裏面有羣衆與牀。',
    '',
    'abc 123 這這这这',
  ];
  // 分批串接全部 src（無分隔，驗證跨條目邊界的最長匹配行為）
  for (let i = 0; i < allSrc.length; i += 2000) {
    texts.push(allSrc.slice(i, i + 2000).join(''));
    texts.push(allSrc.slice(i, i + 2000).join('。'));
  }
  return texts;
}

describe('瘦身字典與原 opencc-js 鏈等價', () => {
  it('s2t 全部探針文本輸出一致', () => {
    for (const text of probeTexts()) {
      expect(s2t(text)).toBe(legacyS2t(text));
    }
  });

  it('t2s 全部探針文本輸出一致', () => {
    for (const text of probeTexts()) {
      expect(t2s(text)).toBe(legacyT2s(text));
    }
  });

  it('每個字典 src 單獨轉換一致', () => {
    const allSrc = [
      ...parse(stPhrases),
      ...parse(tsPhrases),
    ].map(([src]) => src);
    for (const src of allSrc) {
      expect(s2t(src)).toBe(legacyS2t(src));
      expect(t2s(src)).toBe(legacyT2s(src));
    }
  });
});
