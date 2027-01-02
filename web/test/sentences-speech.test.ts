// S10 測試依模組拆分（P27）：原 core.test.ts 之「分句與朗讀稿（sentences / speech）」部分，
// it 內容逐字搬移、未改斷言。
import { describe, expect, it } from 'vitest';
import {
  type BlockRole,
  type VoiceTier,
} from '@reader/shared';
import {
  DEFAULT_SETTINGS,
} from '../src/types/settings';
import {
  applyRulesForCategory,
} from '../src/core/rule-registry';
import { analyzeDocumentStructure } from '../src/core/structure/hierarchy';
import {
  parsePastedText,
} from '../src/app/orchestrator';
import {
  updateDocumentBlocks,
  updateDocumentMixedLangMode,
  updateDocumentReadingOptions,
} from '../src/core/rebuild';
import {
  applyAiDecisions,
} from '../src/core/ai-decisions';
import {
  applyOverridesToBlocks,
  assignBlockAnchors,
  recordUserOverride,
} from '../src/core/reanalyze';
import { splitTextIntoSentences } from '../src/core/sentences';
import { getApplicableReadingOptions, getReadingOption, getSettingsReadingOptions, renderDocumentScript } from '../src/core/speech';
import { annotateText, renderSentenceScript } from '../src/core/speech/script';
import { resolveReadingProfile } from '../src/core/speech/options';
import { escapeXml, serializeSsml, validateSsmlWellFormed } from '../src/core/speech/ssml-builder';
import { buildSpeakingPayload, prepareSentenceSpeech } from '../src/core/speech/prepare';

describe('分句與朗讀稿（sentences / speech）', () => {
  it('中英文分句：閉合引號黏著、保護縮寫與小數點、單句超長上限切分', () => {
    const zh = splitTextIntoSentences('他說：「你好嗎？」接著微笑道：「一切順利！」');
    expect(zh).toEqual(['他說：「你好嗎？」', '接著微笑道：「一切順利！」']);

    const en = splitTextIntoSentences(
      'Dr. Smith met Mrs. Lee in the U.S. e.g. at 3.14 p.m. today. Everything went well!'
    );
    expect(en).toEqual([
      'Dr. Smith met Mrs. Lee in the U.S. e.g. at 3.14 p.m. today.',
      'Everything went well!',
    ]);

    // 中文超長句（> 220 字）自動於逗號處再切分且 UTF-8 bytes 遠低於 5000
    const longZh = Array.from({ length: 30 }, () => '這是一段測試文字，').join('') + '結束。';
    const zhParts = splitTextIntoSentences(longZh);
    expect(zhParts.length).toBeGreaterThan(1);
    const enc = new TextEncoder();
    for (const part of zhParts) {
      expect(part.length).toBeLessThanOrEqual(220);
      expect(enc.encode(part).byteLength).toBeLessThan(5000);
    }

    // 英文超長句（> 450 字）自動切分
    const longEn =
      Array.from({ length: 40 }, (_, i) => `segment number ${i},`).join(' ') + ' done.';
    const enParts = splitTextIntoSentences(longEn);
    expect(enParts.length).toBeGreaterThan(1);
    for (const part of enParts) {
      expect(part.length).toBeLessThanOrEqual(450);
      expect(enc.encode(part).byteLength).toBeLessThan(5000);
    }
  });

  it('中英混讀：auto_per_sentence 與 document_primary 切換', () => {
    const doc = parsePastedText(
      [
        '這個 API 支援 JSON 格式回傳，並確保繁體中文朗讀自然流暢。',
        '',
        'The service enforces strict monthly quotas.',
      ].join('\n')
    );

    expect(doc.primaryLang).toBe('zh');
    expect(doc.sentences.map((s) => s.lang)).toEqual(['zh', 'en']);

    const primaryOnly = updateDocumentMixedLangMode(
      { ...doc, lastSentenceIndex: 99 },
      'document_primary'
    );
    expect(primaryOnly.sentences.map((s) => s.lang)).toEqual(['zh', 'zh']);
    expect(primaryOnly.lastSentenceIndex).toBe(primaryOnly.sentences.length - 1);
    expect(primaryOnly.totalEstimatedSeconds).toBeGreaterThan(0);

    // 英文為主的文章（CJK < 20%）主語言判為 en
    const enDoc = parsePastedText(
      'This entire document is written in English with only two 中文 words.'
    );
    expect(enDoc.primaryLang).toBe('en');
  });

  it('SSML 跳脫、角色模板、Chirp 3: HD 移除 pitch 與 ssmlEnabled 關閉', () => {
    expect(escapeXml(`A & B < C > "D" 'E'`)).toBe(
      'A &amp; B &lt; C &gt; &quot;D&quot; &apos;E&apos;'
    );

    const h1 = {
      id: 'b-001-s0',
      blockId: 'b-001',
      index: 0,
      text: '第 1 章 <序> & "簡介"',
      lang: 'zh' as const,
      role: 'heading' as const,
      level: 1,
      isBlockEnd: true,
      estimatedSeconds: 2,
    };

    const wavenetH1 = buildSpeakingPayload(h1, 'cmn-TW-Wavenet-A', 'wavenet', true);
    expect(wavenetH1.inputType).toBe('ssml');
    expect(wavenetH1.languageCode).toBe('cmn-TW');
    expect(wavenetH1.content).toBe(
      '<speak><break time="400ms"/><prosody rate="92%" pitch="-1st">第 1 章 &lt;序&gt; &amp; &quot;簡介&quot;</prosody><break time="650ms"/></speak>'
    );

    // Chirp 3: HD 不得含 pitch 屬性
    const chirpH1 = buildSpeakingPayload(h1, 'cmn-TW-Chirp3-HD-Aoede', 'chirp3_hd', true);
    expect(chirpH1.content).not.toContain('pitch=');
    expect(chirpH1.content).toContain('<break time="400ms"/>');
    expect(chirpH1.content).toContain('rate="92%"');

    // 簡體中文替代聲線應正確帶入 cmn-CN languageCode
    const cnNeural2 = buildSpeakingPayload(h1, 'cmn-CN-Neural2-A', 'neural2', true);
    expect(cnNeural2.languageCode).toBe('cmn-CN');
    const cnChirp = buildSpeakingPayload(h1, 'cmn-CN-Chirp3-HD-Aoede', 'chirp3_hd', true);
    expect(cnChirp.languageCode).toBe('cmn-CN');
    expect(cnChirp.content).not.toContain('pitch=');

    // ssmlEnabled = false 改送純文字
    const plainH1 = buildSpeakingPayload(h1, 'cmn-TW-Wavenet-A', 'wavenet', false);
    expect(plainH1.inputType).toBe('text');
    expect(plainH1.content).toBe('第 1 章 <序> & "簡介"');

    // body 段落中 vs 段落末句
    const midBody = buildSpeakingPayload(
      { ...h1, role: 'body', text: '一般句子。', isBlockEnd: false },
      'cmn-TW-Wavenet-A',
      'wavenet',
      true
    );
    expect(midBody.content).toBe('<speak>一般句子。</speak>');

    const endBody = buildSpeakingPayload(
      { ...h1, role: 'body', text: '段落結尾。', isBlockEnd: true },
      'cmn-TW-Wavenet-A',
      'wavenet',
      true
    );
    expect(endBody.content).toBe('<speak>段落結尾。<break time="320ms"/></speak>');
  });

  it('朗讀稿層（P1）：renderSentenceScript 輸出 edits / display / spoken / billableChars 並尊重選項開關', () => {
    const sentence = {
      id: 'b-1-s0',
      blockId: 'b-1',
      index: 0,
      text: '主耶穌是榜樣─約六 57，賽七 14～15。[1]',
      lang: 'zh' as const,
      role: 'numbered' as const,
      level: 2,
      isBlockEnd: true,
      estimatedSeconds: 3,
    };

    // 1. bible_outline 預設（skipCitations=false, expandRefs=true）：保留破折號、展開書卷、省略註腳
    const expandProfile = resolveReadingProfile('bible_outline', {
      readingOptions: { 'bible.skipCitations': false, 'bible.expandRefs': true },
    });
    const expanded = renderSentenceScript(sentence, expandProfile, {
      ssmlEnabled: true,
      tier: 'wavenet',
    });
    expect(expanded.display).toBe(sentence.text);
    expect(expanded.spoken).toBe('主耶穌是榜樣─約翰福音六章57節，以賽亞書七章14到15節。');
    expect(expanded.edits).toEqual([
      {
        start: 7,
        end: 21,
        from: '約六 57，賽七 14～15',
        to: '約翰福音六章57節，以賽亞書七章14到15節',
        spanType: 'bible_ref',
      },
      { start: 22, end: 25, from: '[1]', to: '', spanType: 'footnote_mark' },
    ]);
    const expectedSsml = buildSpeakingPayload(sentence, 'cmn-TW-Wavenet-A', 'wavenet', true, {
      skipBibleCitations: false,
      expandBibleRefs: true,
    });
    expect(expanded.billableChars).toBe(expectedSsml.content.length);

    // 2. skipCitations=true：僅略過括號內出處與註腳；括號外破折號出處維持照唸並展開書卷
    const skipProfile = resolveReadingProfile('bible_outline', {
      readingOptions: { 'bible.skipCitations': true, 'bible.expandRefs': true },
    });
    const skippedParen = renderSentenceScript(
      { ...sentence, text: '主耶穌是榜樣（約六 57，賽七 14～15）。[1]' },
      skipProfile,
      { ssmlEnabled: false, tier: 'wavenet' }
    );
    expect(skippedParen.spoken).toBe('主耶穌是榜樣。');
    expect(skippedParen.edits.map((e) => e.spanType)).toEqual(['citation_paren', 'footnote_mark']);
    expect(skippedParen.billableChars).toBe('主耶穌是榜樣。'.length);

    const keepDash = renderSentenceScript(sentence, skipProfile, {
      ssmlEnabled: false,
      tier: 'wavenet',
    });
    expect(keepDash.spoken).toBe('主耶穌是榜樣─約翰福音六章57節，以賽亞書七章14到15節。');

    // 3. expandRefs=false：不展開書卷簡稱（bible_outline 仍轉為「本篇讀經：」）
    const noExpandProfile = resolveReadingProfile('bible_outline', {
      readingOptions: { 'bible.skipCitations': false, 'bible.expandRefs': false },
    });
    const noExpand = renderSentenceScript(
      { ...sentence, text: '讀經：羅5:12' },
      noExpandProfile,
      { ssmlEnabled: false }
    );
    expect(noExpand.spoken).toBe('本篇讀經：羅5:12');
    expect(noExpand.edits).toEqual([]);

    // 4. 純出處句略過後無可唸字元 → spoken='' 且 billableChars=0
    const pureCite = renderSentenceScript(
      { ...sentence, text: '（約六 57，林後一 9。）' },
      skipProfile
    );
    expect(pureCite.spoken).toBe('');
    expect(pureCite.billableChars).toBe(0);

    // 5. 長網址與分句邊界保護：不於長網址內的 ? / . 或括號出處內的 ； 斷句
    const withLongUrl =
      '請見 https://example.com/very/long/path/with/query?a=1&b=2.html 說明。下一句！';
    expect(annotateText(withLongUrl).map((s) => s.type)).toEqual(['url']);
    expect(splitTextIntoSentences(withLongUrl)).toEqual([
      '請見 https://example.com/very/long/path/with/query?a=1&b=2.html 說明。',
      '下一句！',
    ]);
    expect(splitTextIntoSentences('見證（林後一 9；約三 16）後段。')).toEqual([
      '見證（林後一 9；約三 16）後段。',
    ]);
  });

  it('型別化 SSML 建構器：全角色與三種語音等級輸出皆通過 DOMParser well-formed 驗證', () => {
    const roles: BlockRole[] = [
      'heading',
      'numbered',
      'body',
      'quote',
      'table',
      'code',
      'footnote',
      'noise',
      'verse',
      'caption',
      'sidenote',
      'meta',
      'toc',
    ];
    const tiers: VoiceTier[] = ['wavenet', 'neural2', 'chirp3_hd'];

    for (const role of roles) {
      for (const tier of tiers) {
        for (const isBlockEnd of [false, true]) {
          const payload = buildSpeakingPayload(
            {
              id: `s-${role}-${tier}`,
              blockId: 'b-1',
              index: 0,
              text: '測試 <標籤> & "引號" \'單引號\'。',
              lang: 'zh',
              role,
              isBlockEnd,
              estimatedSeconds: 1,
            },
            tier === 'chirp3_hd' ? 'cmn-CN-Chirp3-HD-Aoede' : 'cmn-TW-Wavenet-A',
            tier,
            true
          );
          expect(payload.inputType).toBe('ssml');
          const check = validateSsmlWellFormed(payload.content);
          expect(check.valid, `${role}/${tier}/${isBlockEnd}: ${check.error}`).toBe(true);
          if (tier === 'chirp3_hd') {
            expect(payload.content).not.toContain('pitch=');
          }
        }
      }
    }

    // 驗證進階節點（phoneme / say-as / sub / prosody / break）與跳脫
    const richSsml = serializeSsml(
      [
        { type: 'break', time: '200ms' },
        {
          type: 'prosody',
          rate: '95%',
          pitch: '-1st',
          children: [
            { type: 'phoneme', alphabet: 'pinyin', ph: 'san1', text: '參' },
            { type: 'say-as', interpretAs: 'cardinal', text: '2026' },
            { type: 'sub', alias: '應用程式介面', text: 'API & SDK' },
          ],
        },
      ],
      'chirp3_hd'
    );
    expect(richSsml).not.toContain('pitch=');
    expect(richSsml).toContain('<phoneme alphabet="pinyin" ph="san1">參</phoneme>');
    expect(richSsml).toContain('<say-as interpret-as="cardinal">2026</say-as>');
    expect(richSsml).toContain('<sub alias="應用程式介面">API &amp; SDK</sub>');
    expect(validateSsmlWellFormed(richSsml).valid).toBe(true);
    expect(validateSsmlWellFormed('<speak><unclosed></speak>').valid).toBe(false);
  });

  it('renderDocumentScript 輸出純文字朗讀稿且總計費字元與 prepareSentenceSpeech 完全一致', () => {
    const doc = {
      category: 'bible_outline' as const,
      blocks: [
        { id: 'b-1', order: 0, role: 'numbered' as const, ruleRole: 'numbered' as const, level: 1, text: '壹 讀經：羅一1', skipped: false },
        { id: 'b-2', order: 1, role: 'body' as const, ruleRole: 'body' as const, text: '神是愛（約三16）。（18～20。）', skipped: false },
      ],
      sentences: [
        { id: 'b-1-s0', blockId: 'b-1', index: 0, text: '壹 讀經：羅一1', lang: 'zh' as const, role: 'numbered' as const, level: 1, isBlockEnd: true, estimatedSeconds: 2 },
        { id: 'b-2-s0', blockId: 'b-2', index: 1, text: '神是愛（約三16）。', lang: 'zh' as const, role: 'body' as const, isBlockEnd: false, estimatedSeconds: 2 },
        { id: 'b-2-s1', blockId: 'b-2', index: 2, text: '（18～20。）', lang: 'zh' as const, role: 'body' as const, isBlockEnd: true, estimatedSeconds: 1 },
      ],
    };

    const settings = {
      ...DEFAULT_SETTINGS,
      readingOptions: { 'bible.skipCitations': true, 'bible.expandRefs': true },
    };

    const script = renderDocumentScript(doc, settings);
    expect(script.sentences.length).toBe(3);
    expect(script.sentences[0].spoken).toBe('壹 讀經：羅馬書一章1節');
    expect(script.sentences[1].spoken).toBe('神是愛。');
    expect(script.sentences[2].spoken).toBe('');
    expect(script.sentences[2].billableChars).toBe(0);
    expect(script.plainText).toBe('壹 讀經：羅馬書一章1節\n\n神是愛。');
    expect(script.plainText).not.toContain('<speak>');

    // 總計費字元應與逐句 prepareSentenceSpeech 加總完全相等
    const sumPrepared = doc.sentences.reduce((sum, s) => {
      const prepared = prepareSentenceSpeech(doc, s, settings);
      return sum + (prepared ? prepared.content.length : 0);
    }, 0);
    expect(script.totalBillableChars).toBe(sumPrepared);
  });

  it('文字正規化與發音詞典（P5）：逐項涵蓋全部 P0b 聽測必修正項目且嚴防誤判', () => {
    const speakPlain = (text: string, category: 'prose' | 'bible_outline' = 'prose') => {
      const doc = parsePastedText(text, 'P5測試', { category });
      return renderDocumentScript(doc, { ...DEFAULT_SETTINGS, ssmlEnabled: false }).plainText;
    };

    // 1. 聖經全名＋冒號章節（g6-13）
    expect(speakPlain('參看羅馬書8:28。')).toBe('參看羅馬書8章28節。');
    expect(speakPlain('讀詩篇23:1。')).toBe('讀詩篇23篇1節。');
    // 越界全名章節不誤改
    expect(speakPlain('參看羅馬書99:1。')).toBe('參看羅馬書99:1。');

    // 2. 千分位逗號與 NT$ 貨幣（g3-01、g3-02、g4-08）
    expect(speakPlain('總共 1,234 筆，累計 12,345,678 元，售價 NT$1,200。')).toBe(
      '總共 1234 筆，累計 12345678 元，售價 新台幣1200元。'
    );

    // 3. 版本號防 Chirp 3 語系崩潰（g7-07）
    expect(speakPlain('v2.1.0 已於 GitHub 發布。')).toBe('版本2點1點0 已於 GitHub 發布。');

    // 4. 耗時、比分、評分斜線、序數羅馬數字、整千年份（g2-04、g2-06、g5-08、g5-09、g1-04）
    expect(speakPlain('選手跑出 00:45:12，目前勝率 2:0，評分 4/5 顆星。')).toBe(
      '選手跑出 0小時45分12秒，目前勝率 2比0，評分 4斜線5 顆星。'
    );
    expect(speakPlain('請見第IV節與 2000年 紀錄。')).toBe('請見第四節與 兩千年 紀錄。');

    // 5. 台灣慣用單位、電話與代碼逐位讀（g4-05、g4-06、g4-01、g4-02、g8-04a）
    expect(speakPlain('包裹重達 25kg，面積 120cm²。')).toBe('包裹眾達 25公斤，面積 120平方公分。');
    expect(speakPlain('市話 02-2345-6789，手機 0912-345-678，代碼是 1998。')).toBe(
      '市話 零二，二三四五，六七八九，手機 零九一二，三四五，六七八，代碼是 一九九八。'
    );

    // 6. 大寫序號「參」與內建發音詞典（g6-01、g8-01a、g6-02、g6-03、g6-12）
    expect(speakPlain('壹 貳 參 肆')).toBe('壹 貳 三 肆');
    expect(speakPlain('參、本案結論')).toBe('三、本案結論');
    expect(speakPlain('查考使徒行傳與帖撒羅尼迦前書，學習保羅為人正直且為人禱告。')).toBe(
      '查考使徒行撰與鐵撒羅尼迦前書，學習保羅為人正直且衛人禱告。'
    );
    // 書卷簡稱展開後亦套用發音詞典（帖前 2:1 → 鐵撒羅尼迦前書2章1節；徒 1:8 → 使徒行撰1章8節）
    expect(speakPlain('帖前 2:1 與 徒 1:8', 'bible_outline')).toBe(
      '鐵撒羅尼迦前書2章1節 與 使徒行撰1章8節'
    );

    // 7. 經節註解編號 N#M 展開（句首加停頓逗號、句中純展開、嚴防代碼／網址／越界誤判）
    expect(speakPlain('12#1 註解內容文字。')).toBe('12節註1，註解內容文字。');
    expect(speakPlain('12＃1　全形井號與空白。')).toBe('12節註1，全形井號與空白。');
    expect(speakPlain('12#1：已有冒號不重複加逗號。')).toBe('12節註1：已有冒號不重複加逗號。');
    expect(speakPlain('12#1，已有逗號不重複加逗號。')).toBe('12節註1，已有逗號不重複加逗號。');
    expect(speakPlain('請參見 12#1 說明（見 3#2）。')).toBe('請參見 12節註1 說明（見 3節註2）。');
    expect(speakPlain('176#99 最大合法經節。')).toBe('176節註99，最大合法經節。');
    // 越界、前導零、代碼、網址、Markdown 井號絕不誤改
    expect(speakPlain('0#1 測試、01#2、12#01、177#1 與 2026#1。')).toBe(
      '0#1 測試、01#2、12#01、177#1 與 2026#1。'
    );
    expect(speakPlain('參考 C#12、item12#1、12#1a、#1a2b3c 與 https://a.co/12#1 說明。')).toBe(
      '參考 C#12、item12#1、12#1a、#1a2b3c 與 https://a.co/12#1 說明。'
    );

    // 8. 防誤判驗證：已唸對的日常項目絕不誤改
    expect(speakPlain('歡迎參加會議並參考附錄，詳情參看與參照說明。')).toBe(
      '歡迎參加會議並參考附錄，詳情參看與參照說明。'
    );
    expect(speakPlain('日期 2026/01/05 上午 10:30 與 5:02，1998年與 2026年。')).toBe(
      '日期 2026/01/05 上午 10:30 與 5:02，1998年與 2026年。'
    );
    expect(speakPlain('I am testing IV fluids in 2026.')).toBe('I am testing IV fluids in 2026.');

    // 9. 關閉開關後還原原文
    const doc = parsePastedText('12#1 售價 NT$1,200，使徒行傳。');
    const disabled = renderDocumentScript(doc, {
      ...DEFAULT_SETTINGS,
      ssmlEnabled: false,
      readingOptions: {
        ...DEFAULT_SETTINGS.readingOptions,
        'speech.normalize': false,
        'speech.lexicon': false,
      },
    });
    expect(disabled.plainText).toBe('12#1 售價 NT$1,200，使徒行傳。');
  });

  it('使用者自訂發音詞典（P5）：支援 replace / phoneme / sub、優先覆蓋內建、純文字安全降級與 SSML 合法性', () => {
    const doc = parsePastedText('我們為人要喜樂，並呼叫 API。');
    const userLexicon = [
      // 使用者覆寫內建「為人」
      { id: 'u1', match: '為人', action: 'replace' as const, value: '為仁', source: 'user' as const },
      // 拼音 phoneme
      { id: 'u2', match: '喜樂', action: 'phoneme' as const, value: 'xi3 le4', source: 'user' as const },
      // 別名 sub
      { id: 'u3', match: 'API', action: 'sub' as const, value: '應用程式介面', source: 'user' as const },
    ];

    // SSML 模式：輸出 <phoneme> 與 <sub>，並通過 DOMParser well-formed 驗證
    const ssmlPrepared = prepareSentenceSpeech(
      doc,
      doc.sentences[0],
      { ...DEFAULT_SETTINGS, ssmlEnabled: true },
      userLexicon
    );
    expect(ssmlPrepared?.inputType).toBe('ssml');
    expect(ssmlPrepared?.content).toContain('為仁');
    expect(ssmlPrepared?.content).toContain('<phoneme alphabet="pinyin" ph="xi3 le4">喜樂</phoneme>');
    expect(ssmlPrepared?.content).toContain('<sub alias="應用程式介面">API</sub>');
    expect(validateSsmlWellFormed(ssmlPrepared!.content).valid).toBe(true);

    // renderDocumentScript 的 totalBillableChars 與 prepareSentenceSpeech.content.length 精確一致
    const scriptSsml = renderDocumentScript(doc, { ...DEFAULT_SETTINGS, ssmlEnabled: true }, userLexicon);
    expect(scriptSsml.totalBillableChars).toBe(ssmlPrepared!.content.length);
    expect(scriptSsml.plainText).not.toContain('<phoneme');
    expect(scriptSsml.sentences[0].edits.some((e) => e.reason?.includes('拼音：xi3 le4'))).toBe(true);

    // 純文字模式（ssmlEnabled: false）：phoneme 安全略過不輸出 XML 標籤，replace / sub 照常生效
    const plainPrepared = prepareSentenceSpeech(
      doc,
      doc.sentences[0],
      { ...DEFAULT_SETTINGS, ssmlEnabled: false },
      userLexicon
    );
    expect(plainPrepared?.inputType).toBe('text');
    expect(plainPrepared?.content).toBe('我們為仁要喜樂，並呼叫 應用程式介面。');
    expect(plainPrepared?.content).not.toContain('<phoneme');
  });

  it('P6 角色政策、朗讀範圍（full / focused / skim）與閱讀頁／設定頁選項分層', () => {
    const baseDoc = parsePastedText('第一章 測試\n\n正文一句。', '測試', {
      category: 'bible_outline',
    });
    const doc = {
      ...baseDoc,
      category: 'bible_outline' as const,
      blocks: [
        { id: 'b-1', order: 0, role: 'heading' as const, ruleRole: 'heading' as const, level: 1, text: '壹 主標題（創一 1）。', skipped: false },
        { id: 'b-2', order: 1, role: 'verse' as const, ruleRole: 'verse' as const, text: '羅1:1 附經文內容。', skipped: false },
        { id: 'b-3', order: 2, role: 'body' as const, ruleRole: 'body' as const, text: '一般正文說明。', skipped: false },
        { id: 'b-4', order: 3, role: 'caption' as const, ruleRole: 'caption' as const, text: '圖 1：示意圖。', skipped: false },
        { id: 'b-5', order: 4, role: 'sidenote' as const, ruleRole: 'sidenote' as const, text: '神格的奧秘', skipped: false },
        { id: 'b-6', order: 5, role: 'code' as const, ruleRole: 'code' as const, text: 'const x = 1;\nconsole.log(x);', skipped: true },
        { id: 'b-7', order: 6, role: 'footnote' as const, ruleRole: 'footnote' as const, text: '[1] 補充註腳。', skipped: true },
        { id: 'b-8', order: 7, role: 'meta' as const, ruleRole: 'meta' as const, text: '詞：王小明', skipped: true },
      ],
    };

    // 閱讀頁選項僅含通用朗讀範圍（無 verses_only）與該類別專屬；其餘角色選項全移至設定頁
    const plainProse = parsePastedText('一般文章正文內容。', '散文', { category: 'prose' });
    const plainOpts = getApplicableReadingOptions(plainProse);
    const plainPreset = plainOpts.find((o) => o.id === 'reading.preset');
    expect(plainPreset?.choices?.map((c) => c.value)).toEqual(['full', 'focused', 'skim']);
    expect(plainOpts.some((o) => o.id.startsWith('role.'))).toBe(false);

    const richOpts = getApplicableReadingOptions(doc);
    expect(richOpts.find((o) => o.id === 'reading.preset')?.choices?.map((c) => c.value)).toEqual([
      'full',
      'focused',
      'skim',
    ]);
    expect(richOpts.map((o) => o.id)).toEqual([
      'reading.preset',
      'bible.headingStyle',
      'role.verse',
      'bible.skipCitations',
    ]);

    const makeSettings = (readingOptions: Record<string, boolean | string>) => ({
      ...DEFAULT_SETTINGS,
      ssmlEnabled: false,
      readingOptions: {
        ...DEFAULT_SETTINGS.readingOptions,
        ...readingOptions,
      },
    });

    // 1. full（預設）：唸 h1 / verse / body / caption / sidenote，略過 code / footnote / meta
    const fullDoc = updateDocumentReadingOptions(doc, { 'reading.preset': 'full' }, 'auto_per_sentence');
    const fullScript = renderDocumentScript(fullDoc, makeSettings({ 'reading.preset': 'full' }));
    expect(fullScript.plainText).toContain('壹 主標題');
    expect(fullScript.plainText).toContain('羅馬書1章1節 附經文內容。');
    expect(fullScript.plainText).toContain('一般正文說明。');
    expect(fullScript.plainText).toContain('圖 1：示意圖。');
    expect(fullScript.plainText).toContain('神格的奧秘');
    expect(fullScript.plainText).not.toContain('const x = 1');
    expect(fullScript.plainText).not.toContain('補充註腳');
    expect(fullScript.plainText).not.toContain('王小明');

    // 2. focused（精讀）：略過 caption / sidenote / footnote / code / meta，不干涉行內出處選項
    const focusedSettings = makeSettings({ 'reading.preset': 'focused', 'bible.skipCitations': false });
    const focusedScript = renderDocumentScript(fullDoc, focusedSettings);
    expect(focusedScript.plainText).toContain('創世記');
    expect(focusedScript.plainText).toContain('附經文內容');
    expect(focusedScript.plainText).toContain('一般正文說明');
    expect(focusedScript.plainText).not.toContain('圖 1');
    expect(focusedScript.plainText).not.toContain('神格的奧秘');

    // 獨立開啟行內出處略過（限括號內）才省略括號出處
    const focusedSkipScript = renderDocumentScript(
      fullDoc,
      makeSettings({ 'reading.preset': 'focused', 'bible.skipCitations': true })
    );
    expect(focusedSkipScript.plainText).toContain('壹 主標題。');
    expect(focusedSkipScript.plainText).not.toContain('創世記');

    // 3. skim（速覽）：僅唸 h1 / h2 / h3，且停用附經文與行內出處略過
    const skimSettings = makeSettings({ 'reading.preset': 'skim', 'bible.skipCitations': true });
    const skimScript = renderDocumentScript(fullDoc, skimSettings);
    expect(skimScript.plainText).toContain('壹 主標題');
    expect(skimScript.plainText).not.toContain('附經文內容');
    expect(skimScript.plainText).not.toContain('一般正文說明');
    expect(skimScript.plainText).not.toContain('圖 1');
    expect(
      prepareSentenceSpeech(
        fullDoc,
        fullDoc.sentences.find((s) => s.role === 'body')!,
        skimSettings
      )
    ).toBeNull();

    // 4. 角色細部覆寫：code='announce'、caption='announce'、footnote='read'、meta='read'、verse='soft'
    const customOptions = {
      'reading.preset': 'full',
      'role.code': 'announce',
      'role.caption': 'announce',
      'role.footnote': 'read',
      'role.meta': 'read',
      'role.verse': 'soft',
    };
    const rebuilt = updateDocumentReadingOptions(doc, customOptions, 'auto_per_sentence');
    const customSettings = {
      ...DEFAULT_SETTINGS,
      ssmlEnabled: true,
      readingOptions: {
        ...DEFAULT_SETTINGS.readingOptions,
        ...customOptions,
      },
    };
    const customScript = renderDocumentScript(rebuilt, customSettings);
    expect(customScript.plainText).toContain('此處有一段程式碼。');
    expect(customScript.plainText).toContain('此處有一張圖表說明。');
    expect(customScript.plainText).toContain('補充註腳。');
    expect(customScript.plainText).toContain('詞：王小明');
    // 多行 code 僅首句（-s0）提示，次句（-s1）回傳空字串不重複提示
    const codeS0 = rebuilt.sentences.find((s) => s.id === 'b-6-s0')!;
    const codeS1 = rebuilt.sentences.find((s) => s.id === 'b-6-s1')!;
    const codeS0Prepared = prepareSentenceSpeech(rebuilt, codeS0, customSettings);
    expect(codeS0Prepared?.voiceName).toBe(customSettings.zhVoiceName);
    expect(codeS0Prepared?.content).toContain('此處有一段程式碼。');
    expect(prepareSentenceSpeech(rebuilt, codeS1, customSettings)).toBeNull();

    // 預設 verse 採輕量 blockEndBreak（不額外包 prosody/前後 break 以節省計費字元）
    const verseSentence = rebuilt.sentences.find((s) => s.role === 'verse')!;
    const defaultVersePrepared = prepareSentenceSpeech(rebuilt, verseSentence, {
      ...DEFAULT_SETTINGS,
      ssmlEnabled: true,
    });
    expect(defaultVersePrepared?.content).toBe('<speak>羅馬書1章1節 附經文內容。<break time="320ms"/></speak>');

    // verse='soft' 套用柔和前／後停頓並降速至 90%
    const softVersePrepared = prepareSentenceSpeech(rebuilt, verseSentence, customSettings);
    expect(softVersePrepared?.content).toContain('<break time="180ms"/>');
    expect(softVersePrepared?.content).toContain('rate="90%"');
    expect(softVersePrepared?.content).toContain('<break time="260ms"/>');

    // totalBillableChars 與逐句 prepareSentenceSpeech 加總完全一致
    const sumCustom = rebuilt.sentences.reduce((sum, s) => {
      const p = prepareSentenceSpeech(rebuilt, s, customSettings);
      return sum + (p ? p.content.length : 0);
    }, 0);
    expect(customScript.totalBillableChars).toBe(sumCustom);

    // 6. role.verse = 'skip' 時 prepareSentenceSpeech 回傳 null
    expect(
      prepareSentenceSpeech(
        rebuilt,
        verseSentence,
        makeSettings({ 'reading.preset': 'full', 'role.verse': 'skip' })
      )
    ).toBeNull();

    // 7. 使用者手動跳過（roleSource: 'user'）的 footnote 即使 role.footnote='read' 仍維持跳過
    const userSkippedDoc = {
      ...doc,
      blocks: doc.blocks.map((b) =>
        b.id === 'b-7' ? { ...b, roleSource: 'user' as const, skipped: true } : b
      ),
    };
    const rebuiltUserSkip = updateDocumentReadingOptions(
      userSkippedDoc,
      { 'role.footnote': 'read' },
      'auto_per_sentence'
    );
    expect(rebuiltUserSkip.sentences.some((s) => s.blockId === 'b-7')).toBe(false);

    // 7. 未遷移的舊值 reading.preset='verses_only' 在 resolveRolePolicy 退回 'full' 不鎖死
    const proseWithBodySkip = parsePastedText(
      ['第一章 標題', '', '保留正文段落。', '', '被手動跳過的段落。'].join('\n'),
      '一般文章',
      { category: 'prose' }
    );
    const legacyPresetSettings = makeSettings({ 'reading.preset': 'verses_only' });
    const legacyPresetScript = renderDocumentScript(proseWithBodySkip, legacyPresetSettings);
    expect(legacyPresetScript.plainText).toContain('保留正文段落。');

    // 9. 非預設跳過角色（body）若 skipped=true（即使 roleSource 為 'rule' 或 undefined）仍須維持跳過
    const skippedBodyDoc = {
      ...proseWithBodySkip,
      blocks: proseWithBodySkip.blocks.map((b, i) =>
        i === 2 ? { ...b, skipped: true, roleSource: 'rule' as const } : b
      ),
    };
    const rebuiltSkippedBody = updateDocumentReadingOptions(
      skippedBodyDoc,
      { 'reading.preset': 'full' },
      'auto_per_sentence'
    );
    expect(
      rebuiltSkippedBody.sentences.some((s) => s.text.includes('被手動跳過的段落'))
    ).toBe(false);
    const skippedBodyNoSource = {
      ...proseWithBodySkip,
      blocks: proseWithBodySkip.blocks.map((b, i) =>
        i === 2 ? { ...b, skipped: true, roleSource: undefined } : b
      ),
    };
    expect(
      updateDocumentReadingOptions(
        skippedBodyNoSource,
        { 'reading.preset': 'full' },
        'auto_per_sentence'
      ).sentences.some((s) => s.text.includes('被手動跳過的段落'))
    ).toBe(false);
  });

  it('P8 類別專屬韻律與朗讀稿：歌譜節序／副歌重複、簡報去重／報頁、小說場景分隔／對白聲線、經文綱目序號停頓與口語層級', () => {
    // 1. 歌譜（sheet_music）：節序口語化、副歌預設不重複、開啟 sheet.repeatChorus 後於各節後重複
    const songDoc = parsePastedText(
      [
        '（一）神渴望進人裏。',
        '',
        '（副）脫世界進美地。',
        '',
        '（二）基督作我生命。',
        '',
        '（三）建造神的家園。',
      ].join('\n'),
      '進美地',
      { category: 'sheet_music' }
    );
    expect(songDoc.blocks.map((b) => b.text)).toEqual([
      '（一）神渴望進人裏。',
      '（副）脫世界進美地。',
      '（二）基督作我生命。',
      '（三）建造神的家園。',
    ]);
    const songOpts = getApplicableReadingOptions(songDoc).map((o) => o.id);
    expect(songOpts).toContain('sheet.repeatChorus');
    expect(getReadingOption(DEFAULT_SETTINGS, 'sheet.repeatChorus')).toBe(false);

    // 預設 repeatChorus=false：照原文順序且口語化節序／副歌（不改畫面原文）
    const defaultSongScript = renderDocumentScript(songDoc, {
      ...DEFAULT_SETTINGS,
      ssmlEnabled: false,
    });
    expect(defaultSongScript.plainText).toBe(
      ['第一節，神渴望進人裏。', '副歌，脫世界進美地。', '第二節，基督作我生命。', '第三節，建造神的家園。'].join('\n\n')
    );

    // SSML 驗證：歌譜 body 含 rate="92%" 與段末 550ms 停頓且合法 XML
    const songSsml = prepareSentenceSpeech(songDoc, songDoc.sentences[0], {
      ...DEFAULT_SETTINGS,
      ssmlEnabled: true,
    });
    expect(songSsml?.content).toContain('rate="92%"');
    expect(songSsml?.content).toContain('<break time="550ms"/>');
    expect(validateSsmlWellFormed(songSsml!.content).valid).toBe(true);

    // 開啟 sheet.repeatChorus=true：於（二）與（三）後各附加一次副歌
    const repeatSongDoc = updateDocumentReadingOptions(
      songDoc,
      { ...DEFAULT_SETTINGS.readingOptions, 'sheet.repeatChorus': true },
      'auto_per_sentence'
    );
    const repeatSongScript = renderDocumentScript(repeatSongDoc, {
      ...DEFAULT_SETTINGS,
      ssmlEnabled: false,
      readingOptions: { ...DEFAULT_SETTINGS.readingOptions, 'sheet.repeatChorus': true },
    });
    expect(repeatSongScript.sentences.map((s) => s.spoken)).toEqual([
      '第一節，神渴望進人裏。',
      '副歌，脫世界進美地。',
      '第二節，基督作我生命。',
      '副歌，脫世界進美地。',
      '第三節，建造神的家園。',
      '副歌，脫世界進美地。',
    ]);
    expect(repeatSongDoc.sentences.filter((s) => s.id.includes('-rep')).length).toBe(2);

    // 多首歌譜合輯（含第二首副歌在（一）前）：h1 結算並重置副歌模板，（一）結束副歌收集，不跨首串染
    const anthologyDoc = updateDocumentBlocks(
      { ...songDoc, category: 'sheet_music' },
      [
        { id: 'a1', order: 0, role: 'heading', ruleRole: 'heading', level: 1, text: '第一首歌', skipped: false },
        { id: 'a2', order: 1, role: 'body', ruleRole: 'body', text: '（一）甲歌一節。', skipped: false },
        { id: 'a3', order: 2, role: 'body', ruleRole: 'body', text: '（副）甲歌副歌。', skipped: false },
        { id: 'a4', order: 3, role: 'body', ruleRole: 'body', text: '（二）甲歌二節。', skipped: false },
        { id: 'b1', order: 4, role: 'heading', ruleRole: 'heading', level: 1, text: '第二首歌', skipped: false },
        { id: 'b2', order: 5, role: 'body', ruleRole: 'body', text: '（副）乙歌副歌。', skipped: false },
        { id: 'b3', order: 6, role: 'body', ruleRole: 'body', text: '（一）乙歌一節。', skipped: false },
        { id: 'b4', order: 7, role: 'body', ruleRole: 'body', text: '（二）乙歌二節。', skipped: false },
      ],
      'auto_per_sentence',
      { ...DEFAULT_SETTINGS.readingOptions, 'sheet.repeatChorus': true }
    );
    const anthologySpoken = renderDocumentScript(anthologyDoc, {
      ...DEFAULT_SETTINGS,
      ssmlEnabled: false,
      readingOptions: { ...DEFAULT_SETTINGS.readingOptions, 'sheet.repeatChorus': true },
    }).sentences.map((s) => s.spoken);
    expect(anthologySpoken).toEqual([
      '第一首歌',
      '第一節，甲歌一節。',
      '副歌，甲歌副歌。',
      '第二節，甲歌二節。',
      '副歌，甲歌副歌。',
      '第二首歌',
      '副歌，乙歌副歌。',
      '第一節，乙歌一節。',
      '第二節，乙歌二節。',
      '副歌，乙歌副歌。',
    ]);

    // 2. 簡報（slides）：漸進動畫重複頁去重 + 條列 280ms 停頓 + slides.announcePage 報頁與 500ms 換張停頓
    const progressiveSlideBlocks = [
      { id: 'p1-1', order: 0, role: 'heading' as const, ruleRole: 'heading' as const, level: 1, text: '專案架構設計重點', pageNumber: 1, skipped: false },
      { id: 'p1-2', order: 1, role: 'body' as const, ruleRole: 'body' as const, text: '第一點：完全本機解析', pageNumber: 1, skipped: false },
      { id: 'p2-1', order: 2, role: 'heading' as const, ruleRole: 'heading' as const, level: 1, text: '專案架構設計重點', pageNumber: 2, skipped: false },
      { id: 'p2-2', order: 3, role: 'body' as const, ruleRole: 'body' as const, text: '第一點：完全本機解析', pageNumber: 2, skipped: false },
      { id: 'p2-3', order: 4, role: 'body' as const, ruleRole: 'body' as const, text: '第二點：支援離線音訊快取', pageNumber: 2, skipped: false },
      { id: 'p3-1', order: 5, role: 'heading' as const, ruleRole: 'heading' as const, level: 1, text: '下階段規劃', pageNumber: 3, skipped: false },
    ];
    const dedupSlides = applyRulesForCategory(progressiveSlideBlocks, 'slides');
    expect(dedupSlides[0].role).toBe('noise');
    expect(dedupSlides[0].skipped).toBe(true);
    expect(dedupSlides[1].role).toBe('noise');
    expect(dedupSlides[2].skipped).toBe(false);
    expect(dedupSlides[4].skipped).toBe(false);

    const slideDoc = updateDocumentBlocks(
      { ...parsePastedText('臨時', '簡報', { category: 'slides' }), category: 'slides' },
      dedupSlides,
      'auto_per_sentence'
    );
    expect(getApplicableReadingOptions(slideDoc).map((o) => o.id)).toContain('slides.announcePage');
    const slideAnnounceSettings = {
      ...DEFAULT_SETTINGS,
      ssmlEnabled: true,
      readingOptions: { ...DEFAULT_SETTINGS.readingOptions, 'slides.announcePage': true },
    };
    const slideScript = renderDocumentScript(slideDoc, slideAnnounceSettings);
    expect(slideScript.sentences[0].spoken).toBe('第2頁。專案架構設計重點');
    expect(slideScript.sentences[1].spoken).toBe('第一點：完全本機解析');
    expect(slideScript.sentences[3].spoken).toBe('第3頁。下階段規劃');
    const slidePageStartSsml = prepareSentenceSpeech(
      slideDoc,
      slideDoc.sentences[0],
      slideAnnounceSettings
    );
    expect(slidePageStartSsml?.content).toContain('<break time="500ms"/>');
    expect(slidePageStartSsml?.content).toContain('第2頁。');
    expect(validateSsmlWellFormed(slidePageStartSsml!.content).valid).toBe(true);
    const slideBulletSsml = prepareSentenceSpeech(
      slideDoc,
      slideDoc.sentences[1],
      slideAnnounceSettings
    );
    expect(slideBulletSsml?.content).toContain('<break time="280ms"/>');
    expect(validateSsmlWellFormed(slideBulletSsml!.content).valid).toBe(true);

    // 3. 小說／散文（prose + dialogue）：場景分隔 900ms 停頓、對白韻律（無 pitch）與第二聲線切換
    const novelDoc = parsePastedText(
      [
        '夜色漸深，兩人站在車站前。',
        '',
        '「你真的決定今晚出發嗎？」',
        '',
        '「是的，我已經把行囊都準備好了。」',
        '',
        '「路上務必小心！」',
        '',
        '「放心，到站後我立刻聯絡你。」',
        '',
        '***',
        '',
        '隔天清晨，列車緩緩駛進山谷。',
      ].join('\n'),
      '小說測試',
      { category: 'prose' }
    );
    expect(novelDoc.features).toContain('dialogue');
    expect(getSettingsReadingOptions('settings-text').map((o) => o.id)).toContain('prose.dialogueProsody');

    // 場景分隔前一句標記 sceneBreakAfter=true 並輸出 900ms 長停頓
    const beforeScene = novelDoc.sentences.find((s) => s.text.includes('到站後我立刻聯絡你'))!;
    expect(beforeScene.sceneBreakAfter).toBe(true);
    const sceneSsml = prepareSentenceSpeech(novelDoc, beforeScene, {
      ...DEFAULT_SETTINGS,
      ssmlEnabled: true,
    });
    expect(sceneSsml?.content).toContain('<break time="900ms"/>');
    expect(validateSsmlWellFormed(sceneSsml!.content).valid).toBe(true);

    // 引號對白句套用對白韻律（Chirp 3 無 pitch）且預設中英第二聲線為空時維持主聲線
    const dialogueSent = novelDoc.sentences.find((s) => s.text.includes('決定今晚出發'))!;
    const narratorSent = novelDoc.sentences.find((s) => s.text.includes('夜色漸深'))!;
    const chirpSettings = {
      ...DEFAULT_SETTINGS,
      ssmlEnabled: true,
      zhVoiceName: 'cmn-CN-Chirp3-HD-Aoede',
      zhDialogueVoiceName: '',
      enDialogueVoiceName: '',
    };
    const defaultDialogue = prepareSentenceSpeech(novelDoc, dialogueSent, chirpSettings);
    expect(defaultDialogue?.voiceName).toBe('cmn-CN-Chirp3-HD-Aoede');
    expect(defaultDialogue?.content).toContain('rate="103%"');
    expect(defaultDialogue?.content).toContain('<break time="160ms"/>');
    expect(defaultDialogue?.content).not.toContain('pitch=');
    expect(validateSsmlWellFormed(defaultDialogue!.content).valid).toBe(true);

    // 設定中文與英文第二聲線時，中／英對白句各自切換對應第二聲線、敘述句維持主聲線
    const dualVoiceSettings = {
      ...DEFAULT_SETTINGS,
      ssmlEnabled: true,
      zhVoiceName: 'cmn-TW-Wavenet-A',
      enVoiceName: 'en-US-Wavenet-D',
      zhDialogueVoiceName: 'cmn-CN-Chirp3-HD-Charon',
      enDialogueVoiceName: 'en-US-Chirp3-HD-Aoede',
    };
    const dualDialogue = prepareSentenceSpeech(novelDoc, dialogueSent, dualVoiceSettings);
    const dualNarrator = prepareSentenceSpeech(novelDoc, narratorSent, dualVoiceSettings);
    expect(dualDialogue?.voiceName).toBe('cmn-CN-Chirp3-HD-Charon');
    expect(dualDialogue?.languageCode).toBe('cmn-CN');
    expect(dualDialogue?.tier).toBe('chirp3_hd');
    expect(dualDialogue?.cacheKeyInput.startsWith('cmn-CN-Chirp3-HD-Charon|')).toBe(true);
    expect(dualNarrator?.voiceName).toBe('cmn-TW-Wavenet-A');

    const enDialoguePrepared = prepareSentenceSpeech(
      novelDoc,
      { ...dialogueSent, text: '"Are you ready to leave tonight?"', lang: 'en' },
      dualVoiceSettings
    );
    expect(enDialoguePrepared?.voiceName).toBe('en-US-Chirp3-HD-Aoede');
    expect(enDialoguePrepared?.languageCode).toBe('en-US');
    expect(enDialoguePrepared?.tier).toBe('chirp3_hd');

    // 4. 經文綱目（bible_outline）：original（序號後 220ms 停頓）、spoken_level（第一大點…）與 讀經：→本篇讀經：
    const outlineDoc = updateDocumentBlocks(
      { ...parsePastedText('臨時', '綱目', { category: 'bible_outline' }), category: 'bible_outline' },
      analyzeDocumentStructure(
        [
          { id: 'o-0', order: 0, role: 'verse', ruleRole: 'verse', text: '讀經：羅一1', skipped: false },
          { id: 'o-1', order: 1, role: 'body', ruleRole: 'body', text: '參 羅馬書啟示救贖', skipped: false },
          { id: 'o-2', order: 2, role: 'body', ruleRole: 'body', text: '二 基督是我們的生命', skipped: false },
          { id: 'o-3', order: 3, role: 'body', ruleRole: 'body', text: '3 在靈裏行事為人', skipped: false },
        ],
        undefined,
        'bible_outline'
      ),
      'auto_per_sentence'
    );

    // 預設 original：讀經→本篇讀經、參→三、序號後插入 <break time="220ms"/>
    const origRead = prepareSentenceSpeech(outlineDoc, outlineDoc.sentences[0], {
      ...DEFAULT_SETTINGS,
      ssmlEnabled: false,
    });
    expect(origRead?.content).toBe('本篇讀經：羅馬書一章1節');

    const origH1 = prepareSentenceSpeech(outlineDoc, outlineDoc.sentences[1], {
      ...DEFAULT_SETTINGS,
      ssmlEnabled: true,
    });
    expect(origH1?.content).toContain('三<break time="220ms"/>羅馬書啟示救贖');
    expect(validateSsmlWellFormed(origH1!.content).valid).toBe(true);

    const origH2 = prepareSentenceSpeech(outlineDoc, outlineDoc.sentences[2], {
      ...DEFAULT_SETTINGS,
      ssmlEnabled: true,
    });
    expect(origH2?.content).toContain('二<break time="220ms"/>基督是我們的生命');
    expect(validateSsmlWellFormed(origH2!.content).valid).toBe(true);

    const origH3 = prepareSentenceSpeech(outlineDoc, outlineDoc.sentences[3], {
      ...DEFAULT_SETTINGS,
      ssmlEnabled: true,
    });
    expect(origH3?.content).toContain('3<break time="220ms"/>在靈裏行事為人');
    expect(validateSsmlWellFormed(origH3!.content).valid).toBe(true);

    // spoken_level：第一大點／第二中點／第3小點 + 220ms 停頓，且畫面 TextBlock.text 維持原文
    const spokenLevelSettings = {
      ...DEFAULT_SETTINGS,
      ssmlEnabled: true,
      readingOptions: { ...DEFAULT_SETTINGS.readingOptions, 'bible.headingStyle': 'spoken_level' },
    };
    const spokenScript = renderDocumentScript(outlineDoc, spokenLevelSettings);
    expect(spokenScript.sentences.map((s) => s.spoken)).toEqual([
      '本篇讀經：羅馬書一章1節',
      '第三大點，羅馬書啟示救贖',
      '第二中點，基督是我們的生命',
      '第3小點，在靈裏行事為人',
    ]);
    expect(outlineDoc.blocks[1].text).toBe('參 羅馬書啟示救贖');
    const spokenH1 = prepareSentenceSpeech(outlineDoc, outlineDoc.sentences[1], spokenLevelSettings);
    expect(spokenH1?.content).toContain('第三大點，<break time="220ms"/>羅馬書啟示救贖');
    expect(validateSsmlWellFormed(spokenH1!.content).valid).toBe(true);
  });

  it('M2：速覽模式排除無序項目符號與 level/numbering 清除', () => {
    const base = parsePastedText('佔位文字', '速覽與清除測試', { category: 'bible_outline' });

    // 速覽模式：保留 heading 與有序 numbered，排除無序項目符號（isBullet: true）
    const mixedDoc = parsePastedText(
      ['# 主標題', '', '1. 第一點', '', '- 無序項目甲', '', '- 無序項目乙', '', '正文段落。'].join('\n'),
      '速覽測試'
    );
    const skimDoc = updateDocumentReadingOptions(
      mixedDoc,
      { 'reading.preset': 'skim' },
      'auto_per_sentence'
    );
    expect(skimDoc.sentences.some((s) => s.text.includes('無序項目'))).toBe(false);
    const skimScript = renderDocumentScript(skimDoc, {
      ...DEFAULT_SETTINGS,
      readingOptions: { ...DEFAULT_SETTINGS.readingOptions, 'reading.preset': 'skim' },
    });
    expect(skimScript.sentences.filter((s) => s.spoken).map((s) => s.spoken)).toEqual([
      '主標題',
      '1. 第一點',
    ]);

    // 多句 numbered 區塊只有第一句攜帶 numbering，避免 s1 被誤切前綴
    const multiSentDoc = updateDocumentBlocks(
      { ...parsePastedText('臨時', '多句綱目', { category: 'bible_outline' }), category: 'bible_outline' },
      analyzeDocumentStructure(
        [
          {
            id: 'ms-0',
            order: 0,
            role: 'body',
            ruleRole: 'body',
            text: '壹 神永遠的定旨。因此我們需要天天享受祂。',
            skipped: false,
          },
        ],
        undefined,
        'bible_outline'
      ),
      'auto_per_sentence'
    );
    expect(multiSentDoc.sentences.map((s) => s.numbering?.rawToken ?? null)).toEqual(['壹', null]);
    const multiSentScript = renderDocumentScript(multiSentDoc, {
      ...DEFAULT_SETTINGS,
      readingOptions: { ...DEFAULT_SETTINGS.readingOptions, 'bible.headingStyle': 'spoken_level' },
    });
    expect(multiSentScript.sentences.map((s) => s.spoken)).toEqual([
      '第一大點，神永遠的定旨。',
      '因此我們需要天天享受祂。',
    ]);

    // 段首多層數字點號（1.1.、10.）不斷句
    expect(splitTextIntoSentences('1.1. 導論說明。')).toEqual(['1.1. 導論說明。']);
    expect(splitTextIntoSentences('10. 第十點說明。')).toEqual(['10. 第十點說明。']);

    // recordUserOverride 改為非標題角色清除舊 level；applyOverridesToBlocks 清除過期 level/numbering
    const ovSource = {
      ...base,
      blocks: [
        {
          id: 'ov-1',
          order: 0,
          role: 'numbered' as const,
          ruleRole: 'numbered' as const,
          level: 2,
          ruleLevel: 2,
          levelSource: 'rule' as const,
          text: '一 舊中點',
          skipped: false,
          numbering: { sig: 's', tokenType: 'CJK_LOWER', value: 1, interval: 1, prefixLen: 2, rawToken: '一', isBullet: false },
        },
      ],
      overrides: [{ anchor: assignBlockAnchors([{ id: 'ov-1', order: 0, role: 'numbered', ruleRole: 'numbered', text: '一 舊中點', skipped: false }])[0].anchor!, role: 'heading' as const, level: 2 }],
    };
    const clearedOvs = recordUserOverride(ovSource, 'ov-1', { role: 'body' });
    expect(clearedOvs[0].role).toBe('body');
    expect(clearedOvs[0].level).toBeUndefined();
    const { blocks: ovApplied } = applyOverridesToBlocks(ovSource.blocks, clearedOvs);
    expect(ovApplied[0].role).toBe('body');
    expect(ovApplied[0].level).toBeUndefined();
    expect(ovApplied[0].numbering).toBeUndefined();

    // applyAiDecisions 將 numbered 改為 heading/body 時清除過期 numbering
    const aiCleared = applyAiDecisions(
      ovSource,
      [{ id: 'ov-1', role: 'heading', confidence: 0.95 }],
      'auto_per_sentence'
    );
    expect(aiCleared.blocks[0].role).toBe('heading');
    expect(aiCleared.blocks[0].numbering).toBeUndefined();

  });
});
