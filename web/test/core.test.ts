import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '@reader/shared';
import type { VoiceOption } from '../src/api/client';
import {
  buildVoiceGroups,
  formatVoiceOptionLabel,
  reconcileVoiceSettings,
} from '../src/components/SettingsDrawer';
import {
  cleanTextForSpeech,
  collapseCjkSpaces,
  expandBibleReferencesForSpeech,
  isAcademicMetadataNoise,
  isCopyrightLineNoise,
  isMusicalNotationNoise,
  stripBibleCitationsForSpeech,
} from '../src/core/cleaner';
import { applyRulesForCategory } from '../src/core/rule-registry';
import {
  applyAiDecisions,
  expandAiDecisions,
  parsePastedText,
  restoreRuleRoles,
  selectBlocksForAiClean,
  updateDocumentCategory,
  updateDocumentMixedLangMode,
} from '../src/core/pipeline';
import { splitTextIntoSentences } from '../src/core/sentences';
import {
  buildSpeakingPayload,
  escapeXml,
  prepareSentenceSpeech,
} from '../src/core/ssml';

describe('除噪、分句、混讀、SSML 與 AI 決策還原（AC-07 / AC-08）', () => {
  it('cleanTextForSpeech 移除長裸網址（>30 字）與註腳標記', () => {
    const raw =
      '請見研究報告[1]與附錄[註2]，詳情在 https://example.com/very/long/path/with/many/query?params=12345 說明。';
    const cleaned = cleanTextForSpeech(raw);
    expect(cleaned).not.toContain('[1]');
    expect(cleaned).not.toContain('[註2]');
    expect(cleaned).not.toContain('https://example.com/very/long');
    expect(cleaned).toContain('請見研究報告與附錄');
  });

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
      role: 'h1' as const,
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

  it('applyAiDecisions 100% 保留原文不改寫，restoreRuleRoles 完整還原', () => {
    const doc = parsePastedText(
      ['導覽列雜訊文字', '', '真正的文章標題', '', '這是正文第一句。這是第二句。'].join('\n')
    );
    const originalTexts = doc.blocks.map((b) => b.text);
    const originalRuleRoles = doc.blocks.map((b) => b.ruleRole);

    const cleaned = applyAiDecisions(
      doc,
      [
        { id: doc.blocks[0].id, role: 'noise' },
        { id: doc.blocks[1].id, role: 'h1' },
      ],
      'auto_per_sentence'
    );

    expect(cleaned.aiCleaned).toBe(true);
    // 100% 保留原文一字不差
    expect(cleaned.blocks.map((b) => b.text)).toEqual(originalTexts);
    expect(cleaned.blocks.map((b) => b.ruleRole)).toEqual(originalRuleRoles);
    expect(cleaned.blocks[0].role).toBe('noise');
    expect(cleaned.blocks[0].skipped).toBe(true);
    expect(cleaned.blocks[1].role).toBe('h1');
    expect(cleaned.sentences.some((s) => s.text.includes('導覽列雜訊文字'))).toBe(false);

    // 一鍵還原規則判斷
    const restored = restoreRuleRoles(cleaned, 'auto_per_sentence');
    expect(restored.aiCleaned).toBe(false);
    expect(restored.blocks.map((b) => b.text)).toEqual(originalTexts);
    expect(restored.blocks.map((b) => b.role)).toEqual(originalRuleRoles);
    expect(restored.blocks[0].skipped).toBe(false);
    expect(restored.sentences.some((s) => s.text.includes('導覽列雜訊文字'))).toBe(true);
  });

  it('isMusicalNotationNoise 辨識和弦／調號／簡譜雜訊且不誤殺英文單字 A', () => {
    expect(isMusicalNotationNoise('G D Em Bm')).toBe(true);
    expect(isMusicalNotationNoise('G7 C D Bm')).toBe(true);
    expect(isMusicalNotationNoise('Em')).toBe(true);
    expect(isMusicalNotationNoise('G 大調 3/4')).toBe(true);
    expect(isMusicalNotationNoise('1=G 4/4')).toBe(true);
    expect(isMusicalNotationNoise('| 5 1 1 | 2. 2 1 |')).toBe(true);
    expect(isMusicalNotationNoise('A')).toBe(false);
    expect(isMusicalNotationNoise('A D E')).toBe(true);
    expect(isMusicalNotationNoise('（一）神渴望，進人裏，')).toBe(false);
    expect(isMusicalNotationNoise('G major scale tutorial')).toBe(false);
  });

  it('collapseCjkSpaces 僅壓縮中文字與中文標點間空白，保留英文空白', () => {
    expect(collapseCjkSpaces('（一）神 渴 望， 進 人 裏，')).toBe('（一）神渴望，進人裏，');
    expect(collapseCjkSpaces('這個 API 支援 JSON 格式。')).toBe('這個 API 支援 JSON 格式。');
    expect(collapseCjkSpaces('Hello world from TypeScript.')).toBe('Hello world from TypeScript.');
  });

  it('通用規則 vs 互斥類別專屬規則彼此隔離不誤傷', () => {
    const blocks = [
      { id: 'b-1', order: 0, role: 'body' as const, ruleRole: 'body' as const, text: '---', skipped: false },
      { id: 'b-2', order: 1, role: 'body' as const, ruleRole: 'body' as const, text: 'G D Em Bm', skipped: false },
      { id: 'b-3', order: 2, role: 'body' as const, ruleRole: 'body' as const, text: '神 渴 望', skipped: false },
      { id: 'b-4', order: 3, role: 'body' as const, ruleRole: 'body' as const, text: 'doi:10.1234/abc.2026', skipped: false },
      { id: 'b-5', order: 4, role: 'body' as const, ruleRole: 'body' as const, text: '• 第一項重點', skipped: false },
    ];

    // prose：僅通用規則，只有裝飾分隔線被跳過，其他保留原樣
    const proseOut = applyRulesForCategory(blocks, 'prose');
    expect(proseOut[0].skipped).toBe(true);
    expect(proseOut[1].skipped).toBe(false);
    expect(proseOut[2].text).toBe('神 渴 望');
    expect(proseOut[3].skipped).toBe(false);
    expect(proseOut[4].text).toBe('• 第一項重點');

    // sheet_music：濾和弦 + 壓縮中文字間空白，不動 academic / slides
    const musicOut = applyRulesForCategory(blocks, 'sheet_music');
    expect(musicOut[1].skipped).toBe(true);
    expect(musicOut[2].text).toBe('神渴望');
    expect(musicOut[3].skipped).toBe(false);
    expect(musicOut[4].text).toBe('• 第一項重點');

    // academic：濾 DOI，不動和弦 / 中文字間空白 / bullet
    expect(isAcademicMetadataNoise('doi:10.1234/abc.2026')).toBe(true);
    const acadOut = applyRulesForCategory(blocks, 'academic');
    expect(acadOut[1].skipped).toBe(false);
    expect(acadOut[2].text).toBe('神 渴 望');
    expect(acadOut[3].skipped).toBe(true);

    // slides：清除行首孤立符號，不動和弦 / DOI
    const slidesOut = applyRulesForCategory(blocks, 'slides');
    expect(slidesOut[1].skipped).toBe(false);
    expect(slidesOut[3].skipped).toBe(false);
    expect(slidesOut[4].text).toBe('第一項重點');
  });

  it('stripBibleCitationsForSpeech 精準省略引用出處並保留內文破折號與附經文行首節號', () => {
    // 保留非出處破折號，只移除句尾破折號引出的純出處
    expect(
      stripBibleCitationsForSpeech('壹 牧養人—顧惜並餧養人最好的路，把我們作成信徒的榜樣—帖後三 9：')
    ).toBe('壹 牧養人—顧惜並餧養人最好的路，把我們作成信徒的榜樣：');

    expect(
      stripBibleCitationsForSpeech(
        '一 主耶穌是榜樣，使父得著榮耀─約六 57，賽七 14～15，約五 19，四 34，十七 4。'
      )
    ).toBe('一 主耶穌是榜樣，使父得著榮耀。');

    // 移除括號內純出處並保留標點
    expect(
      stripBibleCitationsForSpeech(
        '保羅不信靠自己，只信靠那叫死人復活的神，（林後一 9，）乃靠神的恩典，（12，）以及與神是一。（18～20。）'
      )
    ).toBe('保羅不信靠自己，只信靠那叫死人復活的神，乃靠神的恩典，以及與神是一。');

    // 縮排附經文行首節號必須完整保留照唸
    expect(
      stripBibleCitationsForSpeech('帖前 2:1 弟兄們，你們自己原曉得，並不是徒然的。')
    ).toBe('帖前 2:1 弟兄們，你們自己原曉得，並不是徒然的。');

    // 句末破折號引出的純出處後方接著紅字短筆記時，仍應正確省略出處
    expect(
      stripBibleCitationsForSpeech('二 人的奧祕也是神——創一 26，亞十二 1，林前二 11。神格的奧秘-基督')
    ).toBe('二 人的奧祕也是神。神格的奧秘-基督');

    // bible_outline h1 與 h2 序號後補單一空白
    const spaced = applyRulesForCategory(
      [
        { id: 'b-h1', order: 0, role: 'h1', ruleRole: 'h1', text: '壹聖經裏面所說的奧祕。', skipped: false },
        { id: 'b-h2', order: 1, role: 'h2', ruleRole: 'h2', text: '一宇宙的奧祕。', skipped: false },
      ],
      'bible_outline'
    );
    expect(spaced.map((b) => b.text)).toEqual([
      '壹 聖經裏面所說的奧祕。',
      '一 宇宙的奧祕。',
    ]);

    // 確認版權行偵測
    expect(isCopyrightLineNoise('© 2026 Living Stream Ministry')).toBe(true);

    // SSML 整合驗證：skipBibleCitations false 照唸 vs true 略過
    const s = {
      id: 'b-1-s0',
      blockId: 'b-1',
      index: 0,
      text: '主耶穌是榜樣─約六 57，賽七 14～15。',
      lang: 'zh' as const,
      role: 'h2' as const,
      isBlockEnd: true,
      estimatedSeconds: 3,
    };
    const keep = buildSpeakingPayload(s, 'cmn-TW-Wavenet-A', 'wavenet', false, {
      skipBibleCitations: false,
    });
    const skip = buildSpeakingPayload(s, 'cmn-TW-Wavenet-A', 'wavenet', false, {
      skipBibleCitations: true,
    });
    expect(keep.content).toContain('約六 57');
    expect(skip.content).toBe('主耶穌是榜樣。');

    // prepareSentenceSpeech：多類別文件僅於 bible_outline 頁省略引用經文，純出處句回傳 null
    const multiDoc = {
      category: 'prose' as const,
      pageCategories: { 1: 'prose' as const, 2: 'bible_outline' as const },
      blocks: [
        { id: 'b-p1', order: 0, role: 'body' as const, ruleRole: 'body' as const, text: '一般頁。', pageNumber: 1, skipped: false },
        { id: 'b-p2', order: 1, role: 'body' as const, ruleRole: 'body' as const, text: '綱目頁。', pageNumber: 2, skipped: false },
      ],
    };
    const baseSettings = {
      aiAssistEnabled: true,
      skipBibleCitations: true,
      ssmlEnabled: false,
      zhVoiceName: 'cmn-TW-Wavenet-A',
      enVoiceName: 'en-US-Wavenet-D',
      defaultTier: 'wavenet' as const,
    };
    const proseRes = prepareSentenceSpeech(multiDoc, { ...s, blockId: 'b-p1' }, baseSettings);
    const outlineRes = prepareSentenceSpeech(multiDoc, { ...s, blockId: 'b-p2' }, baseSettings);
    const emptyCiteRes = prepareSentenceSpeech(
      multiDoc,
      { ...s, blockId: 'b-p2', text: '（約六 57，林後一 9。）' },
      baseSettings
    );
    expect(proseRes?.content).toContain('約六 57');
    expect(outlineRes?.content).toBe('主耶穌是榜樣。');
    expect(emptyCiteRes).toBeNull();

    // 漏洞 1：不誤刪純中文序號括號
    expect(stripBibleCitationsForSpeech('信徒（二）')).toBe('信徒（二）');
    expect(stripBibleCitationsForSpeech('（一）重點')).toBe('（一）重點');

    // 漏洞 2：補抓省略書卷名且無波浪號／節的破折號出處
    expect(stripBibleCitationsForSpeech('基督『被交給人是為我們的過犯』——四25。')).toBe(
      '基督『被交給人是為我們的過犯』。'
    );
    expect(stripBibleCitationsForSpeech('白白的稱義我們——三22，24。')).toBe('白白的稱義我們。');
    expect(stripBibleCitationsForSpeech('在祂一切所是裏享受祂——一1，15，十四17。')).toBe(
      '在祂一切所是裏享受祂。'
    );
    expect(stripBibleCitationsForSpeech('使徒的行事為人扮演重要角色—一 5，9，二 1：')).toBe(
      '使徒的行事為人扮演重要角色：'
    );

    // 脫鉤 aiAssistEnabled：關閉 AI 整理時，bible_outline 仍會套用 skipBibleCitations
    const outlineNoAi = prepareSentenceSpeech(
      multiDoc,
      { ...s, blockId: 'b-p2' },
      { ...baseSettings, skipBibleCitations: true }
    );
    expect(outlineNoAi?.content).toBe('主耶穌是榜樣。');

    // 書卷簡稱展開為「某書幾章幾節」，並防護中文詞彙誤判
    expect(expandBibleReferencesForSpeech('羅5:12')).toBe('羅馬書5章12節');
    expect(expandBibleReferencesForSpeech('太1:1')).toBe('馬太福音1章1節');
    expect(expandBibleReferencesForSpeech('帖前 2:1 弟兄們')).toBe('帖撒羅尼迦前書2章1節 弟兄們');
    expect(expandBibleReferencesForSpeech('詩 19:1～2')).toBe('詩篇19篇1到2節');
    expect(expandBibleReferencesForSpeech('約一 1:9')).toBe('約翰一書1章9節');
    expect(expandBibleReferencesForSpeech('約一1')).toBe('約翰福音一章1節');
    expect(expandBibleReferencesForSpeech('讀經：羅一1，15，五1～11，十一36')).toBe(
      '讀經：羅馬書一章1節，15節，五章1到11節，十一章36節'
    );
    expect(expandBibleReferencesForSpeech('大約 10:30 開始，最多 1:2，我們再來一次。')).toBe(
      '大約 10:30 開始，最多 1:2，我們再來一次。'
    );

    // skipBibleCitations 為 false 時，bible_outline 仍自動展開破折號出處
    const expandedNoSkip = prepareSentenceSpeech(
      multiDoc,
      { ...s, blockId: 'b-p2' },
      { ...baseSettings, skipBibleCitations: false }
    );
    expect(expandedNoSkip?.content).toBe('主耶穌是榜樣─約翰福音六章57節，以賽亞書七章14到15節。');
  });

  it('buildVoiceGroups、formatVoiceOptionLabel 與 reconcileVoiceSettings 依語系與等級分組並標註性別', () => {
    const gcpVoices: VoiceOption[] = [
      { name: 'cmn-TW-Wavenet-A', languageCode: 'cmn-TW', tier: 'wavenet', ssmlGender: 'FEMALE' },
      { name: 'cmn-TW-Wavenet-B', languageCode: 'cmn-TW', tier: 'wavenet', ssmlGender: 'MALE' },
      { name: 'cmn-CN-Wavenet-A', languageCode: 'cmn-CN', tier: 'wavenet', ssmlGender: 'FEMALE' },
      { name: 'cmn-CN-Chirp3-HD-Achernar', languageCode: 'cmn-CN', tier: 'chirp3_hd', ssmlGender: 'FEMALE' },
      { name: 'cmn-CN-Chirp3-HD-Aoede', languageCode: 'cmn-CN', tier: 'chirp3_hd', ssmlGender: 'FEMALE' },
      { name: 'cmn-CN-Chirp3-HD-Kore', languageCode: 'cmn-CN', tier: 'chirp3_hd', ssmlGender: 'FEMALE' },
      { name: 'cmn-CN-Chirp3-HD-Leda', languageCode: 'cmn-CN', tier: 'chirp3_hd', ssmlGender: 'FEMALE' },
      { name: 'cmn-CN-Chirp3-HD-Charon', languageCode: 'cmn-CN', tier: 'chirp3_hd', ssmlGender: 'MALE' },
      { name: 'cmn-CN-Chirp3-HD-Orus', languageCode: 'cmn-CN', tier: 'chirp3_hd', ssmlGender: 'MALE' },
      { name: 'cmn-CN-Chirp3-HD-Iapetus', languageCode: 'cmn-CN', tier: 'chirp3_hd', ssmlGender: 'MALE' },
      { name: 'cmn-CN-Chirp3-HD-Zubenelgenubi', languageCode: 'cmn-CN', tier: 'chirp3_hd', ssmlGender: 'MALE' },
      { name: 'en-US-Wavenet-D', languageCode: 'en-US', tier: 'wavenet', ssmlGender: 'MALE' },
      { name: 'en-US-Neural2-D', languageCode: 'en-US', tier: 'neural2', ssmlGender: 'MALE' },
      { name: 'en-US-Chirp3-HD-Achernar', languageCode: 'en-US', tier: 'chirp3_hd', ssmlGender: 'FEMALE' },
      { name: 'en-US-Chirp3-HD-Aoede', languageCode: 'en-US', tier: 'chirp3_hd', ssmlGender: 'FEMALE' },
      { name: 'en-US-Chirp3-HD-Charon', languageCode: 'en-US', tier: 'chirp3_hd', ssmlGender: 'MALE' },
    ];

    expect(formatVoiceOptionLabel(gcpVoices[0])).toBe('cmn-TW-Wavenet-A（女）');
    expect(formatVoiceOptionLabel(gcpVoices[1])).toBe('cmn-TW-Wavenet-B（男）');

    const zhGroups = buildVoiceGroups(gcpVoices, 'zh');
    expect(zhGroups.map((g) => g.label)).toEqual([
      '繁體中文・WaveNet（基本）',
      '簡體中文・Chirp 3（最自然）',
    ]);
    expect(zhGroups[1].voices.map((v) => v.name)).toEqual([
      'cmn-CN-Chirp3-HD-Aoede',
      'cmn-CN-Chirp3-HD-Kore',
      'cmn-CN-Chirp3-HD-Leda',
      'cmn-CN-Chirp3-HD-Charon',
      'cmn-CN-Chirp3-HD-Orus',
      'cmn-CN-Chirp3-HD-Iapetus',
    ]);

    const enGroups = buildVoiceGroups(gcpVoices, 'en-US');
    expect(enGroups.map((g) => g.label)).toEqual([
      'WaveNet（基本）',
      'Neural2（進階）',
      'Chirp 3（最自然）',
    ]);
    expect(enGroups[2].voices.map((v) => v.name)).toEqual([
      'en-US-Chirp3-HD-Aoede',
      'en-US-Chirp3-HD-Charon',
    ]);

    // 離線空清單時僅提供繁中 WaveNet 備援，且不得出現簡中 WaveNet 或不存在的 cmn-TW Neural2／Chirp 3 假聲線
    const fallbackZh = buildVoiceGroups([], 'zh');
    expect(fallbackZh.map((g) => g.label)).toEqual(['繁體中文・WaveNet（基本）']);
    expect(formatVoiceOptionLabel(fallbackZh[0].voices[0])).toBe('cmn-TW-Wavenet-A（女）');
    const fallbackZhNames = fallbackZh.flatMap((g) => g.voices.map((v) => v.name));
    expect(fallbackZhNames).not.toContain('cmn-TW-Neural2-A');
    expect(fallbackZhNames).not.toContain('cmn-TW-Chirp3-HD-Aoede');

    // 自動修正已存進 IndexedDB 的無效 cmn-TW-Neural2-A，同時保留有效 en-US-Neural2-D
    const broken = {
      ...DEFAULT_SETTINGS,
      zhVoiceName: 'cmn-TW-Neural2-A',
      enVoiceName: 'en-US-Neural2-D',
    };
    const fixed = reconcileVoiceSettings(broken, gcpVoices);
    expect(fixed.zhVoiceName).toBe('cmn-TW-Wavenet-A');
    expect(fixed.enVoiceName).toBe('en-US-Neural2-D');
    expect(reconcileVoiceSettings(fixed, gcpVoices)).toBe(fixed);

    // 保留精選 cmn-CN-Chirp3-HD-Aoede，校正被刪減的 cmn-CN-Chirp3-HD-Achernar
    const chosenCn = {
      ...DEFAULT_SETTINGS,
      zhVoiceName: 'cmn-CN-Chirp3-HD-Aoede',
      enVoiceName: 'en-US-Chirp3-HD-Aoede',
    };
    expect(reconcileVoiceSettings(chosenCn, gcpVoices)).toBe(chosenCn);

    const removedCn = {
      ...DEFAULT_SETTINGS,
      zhVoiceName: 'cmn-CN-Chirp3-HD-Achernar',
      enVoiceName: 'en-US-Chirp3-HD-Aoede',
    };
    expect(reconcileVoiceSettings(removedCn, gcpVoices).zhVoiceName).toBe('cmn-TW-Wavenet-A');

    // 已存的簡中 WaveNet 自動校正回繁中 WaveNet
    const removedCnWavenet = {
      ...DEFAULT_SETTINGS,
      zhVoiceName: 'cmn-CN-Wavenet-A',
      enVoiceName: 'en-US-Wavenet-D',
    };
    expect(reconcileVoiceSettings(removedCnWavenet, gcpVoices).zhVoiceName).toBe('cmn-TW-Wavenet-A');
  });

  it('selectBlocksForAiClean 跳過明確區塊與長正文、去重關鍵候選並正確展開決策', () => {
    const longBody = '這是一段超過六十五個字元的完整中文正文段落內容，完全沒有任何異常特徵訊號，語意通順自然流暢，非常適合一般讀者連續閱讀並直接進行語音朗讀，不需要再次花費額度重複檢查。';
    const blocks = [
      // 首尾 5 塊範圍內，依策略保留
      { id: 'b-01', order: 0, role: 'h1' as const, ruleRole: 'h1' as const, text: '壹 羅馬書啟示在創造裏的神', skipped: false },
      { id: 'b-02', order: 1, role: 'noise' as const, ruleRole: 'noise' as const, text: '- 1 -', skipped: true },
      { id: 'b-03', order: 2, role: 'body' as const, ruleRole: 'body' as const, text: '短標題候選', skipped: false },
      { id: 'b-04', order: 3, role: 'body' as const, ruleRole: 'body' as const, text: '重複頁首文字', pageNumber: 1, skipped: false },
      { id: 'b-05', order: 4, role: 'body' as const, ruleRole: 'body' as const, text: '重複頁首文字', pageNumber: 2, skipped: false },
      // 中段明確不送 AI
      { id: 'b-06', order: 5, role: 'body' as const, ruleRole: 'body' as const, text: longBody, pageNumber: 2, skipped: false },
      { id: 'b-07', order: 6, role: 'body' as const, ruleRole: 'body' as const, text: '羅1:1 基督耶穌的奴僕保羅，蒙召的使徒，被分別出來歸於神福音的。', pageNumber: 2, skipped: false },
      { id: 'b-08', order: 7, role: 'h2' as const, ruleRole: 'h2' as const, text: '一 神是看不見的', pageNumber: 2, skipped: false },
      // 中段疑似引言（引號開頭）仍應送 AI
      { id: 'b-09', order: 8, role: 'body' as const, ruleRole: 'body' as const, text: `「${longBody}`, pageNumber: 2, skipped: false },
      // 頁尾邊緣長正文（>=100 字）不應再被誤送 AI
      { id: 'b-10', order: 9, role: 'body' as const, ruleRole: 'body' as const, text: `${longBody}再補一段字數讓這塊超過一百字元以確認不會誤送。`, pageNumber: 2, skipped: false },
      // 尾端 5 塊保留
      { id: 'b-11', order: 10, role: 'body' as const, ruleRole: 'body' as const, text: '短結語一', pageNumber: 3, skipped: false },
      { id: 'b-12', order: 11, role: 'body' as const, ruleRole: 'body' as const, text: '短結語二', pageNumber: 3, skipped: false },
      { id: 'b-13', order: 12, role: 'body' as const, ruleRole: 'body' as const, text: '短結語三', pageNumber: 3, skipped: false },
      { id: 'b-14', order: 13, role: 'body' as const, ruleRole: 'body' as const, text: '短結語四', pageNumber: 3, skipped: false },
      { id: 'b-15', order: 14, role: 'body' as const, ruleRole: 'body' as const, text: '短結語五', pageNumber: 3, skipped: false },
    ];

    const { candidates, duplicateGroups } = selectBlocksForAiClean(blocks);
    const ids = candidates.map((c) => c.id);
    // 規則 noise、明確 h1/h2、附經文、非邊緣長正文及 >=100 字頁緣長正文均應被排除
    expect(ids).not.toContain('b-01');
    expect(ids).not.toContain('b-02');
    expect(ids).not.toContain('b-06');
    expect(ids).not.toContain('b-07');
    expect(ids).not.toContain('b-08');
    expect(ids).not.toContain('b-10');
    // 重複頁首只送 1 筆代表，疑似引言保留
    expect(ids).toContain('b-03');
    expect(ids).toContain('b-04');
    expect(ids).not.toContain('b-05');
    expect(ids).toContain('b-09');

    // 驗證 50 字預覽、pageNumber 與跨 noise 擷取的 prevTail
    const c3 = candidates.find((c) => c.id === 'b-03')!;
    expect(c3.prevTail).toBe('壹 羅馬書啟示在創造裏的神');
    const c9 = candidates.find((c) => c.id === 'b-09')!;
    expect(c9.preview.length).toBe(50);
    expect(c9.pageNumber).toBe(2);
    expect(c9.prevTail).toBe('一 神是看不見的');

    const expanded = expandAiDecisions([{ id: 'b-04', role: 'noise' }], duplicateGroups);
    expect(expanded).toEqual([
      { id: 'b-04', role: 'noise' },
      { id: 'b-05', role: 'noise' },
    ]);
  });

  it('updateDocumentCategory 強制切換分類時清除逐頁分類、套用新規則並重建句子', () => {
    const base = parsePastedText('一般內文。', '測試');
    const doc = {
      ...base,
      category: 'prose' as const,
      pageCategories: { 1: 'prose' as const, 2: 'slides' as const },
      blocks: [
        {
          id: 'b-1',
          order: 0,
          role: 'h1' as const,
          ruleRole: 'h1' as const,
          text: '壹神永遠的經綸',
          pageNumber: 1,
          skipped: false,
        },
        {
          id: 'b-2',
          order: 1,
          role: 'body' as const,
          ruleRole: 'body' as const,
          text: '© 2026 Gospel Book Room',
          pageNumber: 1,
          skipped: false,
        },
      ],
    };

    const updated = updateDocumentCategory(doc, 'bible_outline', 'auto_per_sentence');
    expect(updated.category).toBe('bible_outline');
    expect(updated.pageCategories).toBeUndefined();
    expect('pageCategories' in updated).toBe(false);
    expect(updated.blocks[0].text).toBe('壹 神永遠的經綸');
    expect(updated.blocks[1].role).toBe('noise');
    expect(updated.blocks[1].skipped).toBe(true);
    expect(updated.sentences.map((s) => s.text)).toEqual(['壹 神永遠的經綸']);
  });
});
