import type { DocumentRecord, SentenceItem } from '@reader/shared';
import { describe, expect, it } from 'vitest';
import { resolveUserLexicon } from '../src/core/speech/lexicon';
import {
  BUILTIN_POLYPHONE_RULES,
  BUILTIN_TW_LOCALIZATION_RULES,
  PROTECT_WORDS,
} from '../src/core/speech/lexicon-data';
import { prepareSentenceSpeech } from '../src/core/speech/prepare';
import { validateSsmlWellFormed } from '../src/core/speech/ssml-builder';
import { DEFAULT_SETTINGS, type UserSettings } from '../src/types/settings';
import type { LexiconEntry } from '../src/types/storage';

function makeDocAndSentence(text: string, lang: 'zh' | 'en' = 'zh'): {
  doc: DocumentRecord;
  sentence: SentenceItem;
} {
  const sentence: SentenceItem = {
    id: 'b1-s0',
    blockId: 'b1',
    index: 0,
    text,
    lang,
    role: 'body',
    isBlockEnd: true,
    estimatedSeconds: 2,
  };
  const doc: DocumentRecord = {
    id: 'lex-test-doc',
    title: '發音測試',
    sourceFormat: 'paste',
    detectedLayout: 'horizontal',
    category: 'prose',
    primaryLang: lang,
    blocks: [
      { id: 'b1', order: 0, role: 'body', ruleRole: 'body', text, skipped: false },
    ],
    sentences: [sentence],
    lastSentenceIndex: 0,
    totalEstimatedSeconds: 2,
    aiCleaned: false,
    createdAt: '2027-01-02T00:00:00.000Z',
    updatedAt: '2027-01-02T00:00:00.000Z',
  };
  return { doc, sentence };
}

const WAVENET_PLAIN: UserSettings = {
  ...DEFAULT_SETTINGS,
  ssmlEnabled: false,
  zhVoiceName: 'cmn-TW-Wavenet-A',
  defaultTier: 'wavenet',
};

const CHIRP3_PLAIN: UserSettings = {
  ...DEFAULT_SETTINGS,
  ssmlEnabled: false,
  zhVoiceName: 'cmn-CN-Chirp3-HD-Aoede',
  defaultTier: 'chirp3_hd',
};

function speak(
  text: string,
  settings: UserSettings,
  userLexicon?: readonly LexiconEntry[],
  lang: 'zh' | 'en' = 'zh'
): string {
  const { doc, sentence } = makeDocAndSentence(text, lang);
  return prepareSentenceSpeech(doc, sentence, settings, userLexicon)?.content ?? '';
}

describe('WaveNet / Chirp 3: HD 實證分層詞典與 Trie 引擎', () => {
  it('資料完整性：PROTECT_WORDS 與多音／台灣異讀詞表無鍵值衝突', () => {
    const prot = new Set(PROTECT_WORDS);
    const poly = new Set(BUILTIN_POLYPHONE_RULES.map((r) => r.match));
    const tw = new Set(BUILTIN_TW_LOCALIZATION_RULES.map((r) => r.match));
    for (const w of prot) {
      expect(poly.has(w), `protect 與 polyphone 衝突：${w}`).toBe(false);
      expect(tw.has(w), `protect 與 tw_localization 衝突：${w}`).toBe(false);
    }
  });

  it('保護詞與跨詞邊界陷阱不會被誤改', () => {
    const traps = [
      '因為人需要休息，所以先停一下。',
      '我看不出差別，溫差造成誤差，公差正常，表現差強人意。',
      '就差我去看而已，只差他去拿就齊了。',
      '這條路很長了，還有好處到處可見。',
    ];
    for (const s of traps) {
      expect(speak(s, WAVENET_PLAIN)).toBe(s);
      expect(speak(s, CHIRP3_PLAIN)).toBe(s);
    }
  });

  it('雙引擎皆錯條目與語境規則（差派遣／還歸還）於 WaveNet 與 Chirp 3 同時生效', () => {
    const src =
      '讀使徒行傳，領公差費的肥差，動如參商吃薄餅，露馬腳、上供、應許、礦藏、轉載、盛飯，媽媽差我去把錢還給他。';
    const expected =
      '讀使徒行撰，領公拆費的肥拆，動如申商吃雹餅，漏馬腳、上共、英許、礦葬、轉宰、呈飯，媽媽拆我去把錢環給他。';
    expect(speak(src, WAVENET_PLAIN)).toBe(expected);
    expect(speak(src, CHIRP3_PLAIN)).toBe(expected);
  });

  it('僅 WaveNet 錯條目只在 WaveNet 生效，不干擾 Chirp 3', () => {
    const src =
      '交差與相調，顯露真相不強人所難不牽強，口供今朝鮮為人知，連累處女航模樣投奔。';
    expect(speak(src, WAVENET_PLAIN)).toBe(
      '交拆與相條，顯路真相不搶人所難不牽搶，口共今招顯為人知，連壘楚女航姆樣投笨。',
    );
    expect(speak(src, CHIRP3_PLAIN)).toBe(src);
  });

  it('僅 Chirp 3 錯條目與長動詞語境只在 Chirp 3 生效，不干擾 WaveNet', () => {
    const src =
      '外行一目十行，數不清屈指可數不可勝數，數見不鮮的外傳露臉露一手，強迫強求一應俱全，名角一覺醒來看朝陽藏傳省親，臉上長了一顆痘痘。';
    expect(speak(src, WAVENET_PLAIN)).toBe(src);
    expect(speak(src, CHIRP3_PLAIN)).toBe(
      '外航一目十航，暑不清屈指可暑不可勝暑，碩見不仙的外撰漏臉漏一手，搶迫搶求一英俱全，名決一較醒來看招陽葬傳醒親，臉上掌了一顆痘痘。',
    );
  });

  it('得著：Chirp 3 在 SSML 模式對「著」輸出 phoneme zhao2，純文字安全退回，WaveNet 保持原樣', () => {
    const chirpSsml = speak('需要得著供應。', { ...CHIRP3_PLAIN, ssmlEnabled: true });
    expect(chirpSsml).toContain('得<phoneme alphabet="pinyin" ph="zhao2">著</phoneme>供應。');
    expect(validateSsmlWellFormed(chirpSsml).valid).toBe(true);

    expect(speak('需要得著供應。', CHIRP3_PLAIN)).toBe('需要得著供應。');

    const wavenetSsml = speak('需要得著供應。', { ...WAVENET_PLAIN, ssmlEnabled: true });
    expect(wavenetSsml).not.toContain('phoneme');
    expect(wavenetSsml).toContain('需要得著供應。');
  });

  it('台灣慣用讀音獨立開關（預設開）：Chirp 3 全套用，WaveNet 僅「角色→腳色」；關閉即全停', () => {
    const src = '把垃圾丟進垃圾車，看蝸牛與品質發酵，研究微笑主角與角色。';
    // 預設開啟：WaveNet 僅改「角色→腳色」，其餘台灣模型原音即準不改字
    expect(speak(src, WAVENET_PLAIN)).toBe(
      '把垃圾丟進垃圾車，看蝸牛與品質發酵，研究微笑主角與腳色。',
    );
    // 預設開啟：Chirp 3 (cmn-CN) 全部轉為台灣讀音
    expect(speak(src, CHIRP3_PLAIN)).toBe(
      '把樂色丟進樂色車，看瓜牛與品直發孝，研舊維笑主腳與腳色。',
    );
    // 關閉獨立開關：兩引擎皆不動任何台灣異讀詞（含角色），但多音字仍運作
    const twOffWave: UserSettings = {
      ...WAVENET_PLAIN,
      readingOptions: { ...WAVENET_PLAIN.readingOptions, 'speech.twLocalization': false },
    };
    const twOffChirp: UserSettings = {
      ...CHIRP3_PLAIN,
      readingOptions: { ...CHIRP3_PLAIN.readingOptions, 'speech.twLocalization': false },
    };
    expect(speak(src, twOffWave)).toBe(src);
    expect(speak(src, twOffChirp)).toBe(src);
    expect(speak('領公差費看角色', twOffWave)).toBe('領公拆費看角色');
  });

  it('使用者自訂詞典優先權最高，可覆寫保護詞與內建規則；英文句不誤觸中文詞庫', () => {
    const custom: LexiconEntry[] = [
      { id: 'u1', match: '差別', action: 'replace', value: '拆別', source: 'user' },
      { id: 'u2', match: '肥差', action: 'replace', value: '肥差原音', source: 'user' },
    ];
    expect(speak('差別與肥差', WAVENET_PLAIN, custom)).toBe('拆別與肥差原音');
    expect(speak('Role and quality test.', WAVENET_PLAIN, undefined, 'en')).toBe(
      'Role and quality test.',
    );
  });

  it('「為人」雙涵義語境區分：二聲做人維持原音、四聲替人轉「衛人」（Chirp 3 同步修「著想→酌想」）', () => {
    const wei2 =
      '他為人處世正直，行事為人謙和，為人死板或為人死忠，為人父母與為人師表，生而為人不為人知。';
    expect(speak(wei2, WAVENET_PLAIN)).toBe(wei2);
    expect(speak(wei2, CHIRP3_PLAIN)).toBe(wei2);

    const wei4 = '他總為人著想、為人服務、為人禱告、為人捨命、為人死、為人贖罪。';
    expect(speak(wei4, WAVENET_PLAIN)).toBe(
      '他總衛人著想、衛人服務、衛人禱告、衛人捨命、衛人死、衛人贖罪。',
    );
    expect(speak(wei4, CHIRP3_PLAIN)).toBe(
      '他總衛人酌想、衛人服務、衛人禱告、衛人捨命、衛人死、衛人贖罪。',
    );

    const naturalWei4 = '捨己為人、為人類福祉、為人民服務，因為人需要成為人與作為人。';
    expect(speak(naturalWei4, WAVENET_PLAIN)).toBe(naturalWei4);
    expect(speak(naturalWei4, CHIRP3_PLAIN)).toBe(naturalWei4);
  });

  it('resolveUserLexicon 維持穩定陣列參考（不混入內建詞條，確保 userTrieCache 命中）', () => {
    expect(resolveUserLexicon(undefined, 'prose', [])).toBe(resolveUserLexicon([], 'prose', []));
    const custom: LexiconEntry[] = [
      { id: 'u1', match: '專名', action: 'replace', value: '磚名', source: 'user' },
    ];
    const first = resolveUserLexicon(custom, 'prose', ['bible_refs']);
    const second = resolveUserLexicon(custom, 'prose', ['bible_refs']);
    expect(first).toBe(second);
    expect(first).toHaveLength(1);
  });
});
