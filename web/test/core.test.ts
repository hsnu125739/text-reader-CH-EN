import { describe, expect, it } from 'vitest';
import {
  CURRENT_PIPELINE_VERSION,
  DEFAULT_SETTINGS,
  type BlockRole,
  type VoiceTier,
} from '@reader/shared';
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
import {
  BLOCK_FLAG_LABELS,
  detectBlockQualityFlags,
  getBlockFlagGroup,
  getReviewQueueBlocks,
  LOW_CONFIDENCE_THRESHOLD,
} from '../src/core/confidence';
import {
  BIBLE_BOOK_MAX_CHAPTERS,
  detectDocumentFeatures,
  isValidBibleChapter,
  parseChineseNumber,
} from '../src/core/features';
import {
  applyRulesForCategory,
  ensureBibleHeadingSpaces,
  getRulesForCategory,
  type BlockRule,
} from '../src/core/rule-registry';
import { analyzeDocumentStructure } from '../src/core/structure/hierarchy';
import {
  migrateDocumentRoles,
  splitDocumentIntoChunks,
  toDocumentSummary,
} from '../src/db/storage';
import {
  buildChunkMetasFromRanges,
  buildStagedChunkMetas,
  computeSha256Hex,
  evictRawBuffer,
  getCachedRawBuffer,
  planEpubRanges,
  verifyAndCacheReupload,
} from '../src/core/staged-loader';
import { buildPdfBytes } from './pdf-builder';
import {
  applyAiDecisions,
  applyAiMergeDecisions,
  applyGlyphMapToDocument,
  buildAiPreviewKey,
  describeNextAiAction,
  loadPendingChunk,
  parseLocalFile,
  selectAiWindow,
  selectCrossPageMergePairs,
  applyAiHierarchyDecisions,
  expandAiDecisions,
  parseLocalFile,
  parsePastedText,
  parsePastedTextAsync,
  restoreRuleRoles,
  selectBlocksForAiClean,
  selectBlocksForAiHierarchy,
  updateDocumentBlocks,
  updateDocumentCategory,
  updateDocumentMixedLangMode,
  updateDocumentReadingOptions,
} from '../src/core/pipeline';
import {
  applyOverridesToBlocks,
  assignBlockAnchors,
  buildSourceBlobRecord,
  reanalyzeDocument,
  recordUserOverride,
  restorePreviousSnapshot,
} from '../src/core/reanalyze';
import {
  extractUrlTemplateSignature,
  invalidateTemplateOnUserOverride,
  matchTemplate,
  recordTemplateObservation,
} from '../src/core/templates';
import { buildPdfBytes } from './pdf-builder';
import { splitTextIntoSentences } from '../src/core/sentences';
import {
  annotateText,
  getApplicableReadingOptions,
  getDisplayHeadingLevel,
  getReadingOption,
  getSettingsReadingOptions,
  renderDocumentScript,
  renderSentenceScript,
  resolveReadingProfile,
  serializeSsml,
  validateSsmlWellFormed,
} from '../src/core/speech';
import {
  applyGlyphMapToBlocks,
  buildNumberedPuaContexts,
  collectPuaGlyphs,
  PUA_CHAR_RE,
} from '../src/core/pua';
import {
  buildSpeakingPayload,
  escapeXml,
  prepareSentenceSpeech,
} from '../src/core/ssml';
import { migrateSettings } from '../src/db/storage';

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

  it('applyAiDecisions 依信心合併、100% 保留原文，restoreRuleRoles 完整還原並記錄 aiAutoRan', () => {
    const doc = parsePastedText(
      [
        '導覽列雜訊文字',
        '',
        '真正的文章標題',
        '',
        '這是正文第一句。這是第二句。',
        '',
        '第四段低信心不同意見段落。',
        '',
        '第五段低信心但與規則一致段落。',
      ].join('\n')
    );
    const originalTexts = doc.blocks.map((b) => b.text);
    const originalRuleRoles = doc.blocks.map((b) => b.ruleRole);

    const cleaned = applyAiDecisions(
      doc,
      [
        // 高信心且與規則不一致 → 直接採納 AI，不標待確認，保留 ruleRole 供還原
        { id: doc.blocks[0].id, role: 'noise', confidence: 0.97 },
        { id: doc.blocks[1].id, role: 'heading', confidence: 0.91 },
        // 'none' → 維持規則判斷，標記 none_answer 待確認
        { id: doc.blocks[2].id, role: 'none', confidence: 0.42 },
        // 低信心且與規則不一致 → 維持規則判斷，標記 ai_rule_disagree 待確認
        { id: doc.blocks[3].id, role: 'numbered', confidence: 0.55 },
        // 低信心但與規則一致 → 不標記待確認
        { id: doc.blocks[4].id, role: originalRuleRoles[4], confidence: 0.51 },
      ],
      'auto_per_sentence'
    );

    expect(cleaned.aiCleaned).toBe(true);
    expect(cleaned.aiAutoRan).toBe(true);
    // 100% 保留原文一字不差
    expect(cleaned.blocks.map((b) => b.text)).toEqual(originalTexts);
    expect(cleaned.blocks.map((b) => b.ruleRole)).toEqual(originalRuleRoles);
    expect(cleaned.blocks[0].role).toBe('noise');
    expect(cleaned.blocks[0].skipped).toBe(true);
    expect(cleaned.blocks[0].roleSource).toBe('ai');
    expect(cleaned.blocks[0].roleConfidence).toBe(0.97);
    expect(cleaned.blocks[0].flags).toBeUndefined();
    expect(cleaned.blocks[1].role).toBe('heading');
    expect(cleaned.blocks[1].level).toBe(1);
    expect(cleaned.blocks[1].roleSource).toBe('ai');
    expect(cleaned.blocks[1].roleConfidence).toBe(0.91);
    expect(cleaned.blocks[1].flags).toBeUndefined();
    // 'none' 回應保留原有角色與 skipped，僅記信心度與 none_answer 旗標
    expect(cleaned.blocks[2].role).toBe(originalRuleRoles[2]);
    expect(cleaned.blocks[2].skipped).toBe(false);
    expect(cleaned.blocks[2].roleConfidence).toBe(0.42);
    expect(cleaned.blocks[2].flags).toEqual(['none_answer']);
    // 不一致且信心 < 0.72 → 維持規則判斷並標記 ai_rule_disagree
    expect(cleaned.blocks[3].role).toBe(originalRuleRoles[3]);
    expect(cleaned.blocks[3].roleSource).toBe('rule');
    expect(cleaned.blocks[3].roleConfidence).toBe(0.55);
    expect(cleaned.blocks[3].flags).toEqual(['ai_rule_disagree']);
    // 與規則一致即使信心偏低也不標記
    expect(cleaned.blocks[4].role).toBe(originalRuleRoles[4]);
    expect(cleaned.blocks[4].roleSource).toBe('ai');
    expect(cleaned.blocks[4].flags).toBeUndefined();
    expect(getReviewQueueBlocks(cleaned.blocks).map((b) => b.id)).toEqual([
      doc.blocks[2].id,
      doc.blocks[3].id,
    ]);
    expect(cleaned.sentences.some((s) => s.text.includes('導覽列雜訊文字'))).toBe(false);

    // 再次套用相同 role 應移除 none_answer 與 ai_rule_disagree
    const cleanedAgain = applyAiDecisions(
      cleaned,
      [
        { id: doc.blocks[2].id, role: originalRuleRoles[2], confidence: 0.88 },
        { id: doc.blocks[3].id, role: 'numbered', confidence: 0.85 },
      ],
      'auto_per_sentence'
    );
    expect(cleanedAgain.blocks[2].roleSource).toBe('ai');
    expect(cleanedAgain.blocks[2].roleConfidence).toBe(0.88);
    expect(cleanedAgain.blocks[2].flags).toBeUndefined();
    expect(cleanedAgain.blocks[3].role).toBe('numbered');
    expect(cleanedAgain.blocks[3].roleSource).toBe('ai');
    expect(cleanedAgain.blocks[3].flags).toBeUndefined();

    // 一鍵還原規則判斷（清除 roleConfidence 與 AI flags，並保留 aiAutoRan 防呆）
    const restored = restoreRuleRoles(cleaned, 'auto_per_sentence');
    expect(restored.aiCleaned).toBe(false);
    expect(restored.aiAutoRan).toBe(true);
    expect(restored.blocks.map((b) => b.text)).toEqual(originalTexts);
    expect(restored.blocks.map((b) => b.role)).toEqual(originalRuleRoles);
    expect(restored.blocks[0].skipped).toBe(false);
    expect(restored.blocks[0].roleSource).toBe('rule');
    expect(restored.blocks[0].roleConfidence).toBeUndefined();
    expect(restored.blocks[0].flags).toBeUndefined();
    expect(restored.blocks[2].roleConfidence).toBeUndefined();
    expect(restored.blocks[2].flags).toBeUndefined();
    expect(restored.blocks[3].flags).toBeUndefined();
    expect(restored.sentences.some((s) => s.text.includes('導覽列雜訊文字'))).toBe(true);
  });

  it('parsePastedTextAsync 與 updateDocumentCategory 正確保存並清除類別來源與信心度', async () => {
    const aiDoc = await parsePastedTextAsync('這是一段需要分類的測試內容。', '測試', {
      classify: async () => ({ category: 'academic', confidence: 0.94 }),
    });
    expect(aiDoc.category).toBe('academic');
    expect(aiDoc.categorySource).toBe('ai');
    expect(aiDoc.categoryConfidence).toBe(0.94);

    const fallbackDoc = await parsePastedTextAsync('降級測試內容。', '測試', {
      classify: async () => {
        throw new Error('rate limit');
      },
    });
    expect(fallbackDoc.category).toBe('prose');
    expect(fallbackDoc.categorySource).toBe('default');
    expect(fallbackDoc.categoryConfidence).toBeUndefined();

    const userOverridden = updateDocumentCategory(
      { ...aiDoc, pageCategories: { 1: 'academic' }, pageCategoryConfidences: { 1: 0.9 } },
      'prose',
      'auto_per_sentence'
    );
    expect(userOverridden.categorySource).toBe('user');
    expect(userOverridden.categoryConfidence).toBeUndefined();
    expect(userOverridden.pageCategories).toBeUndefined();
    expect(userOverridden.pageCategoryConfidences).toBeUndefined();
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

    // bible_outline CJK_UPPER 與 CJK_LOWER 序號後補單一空白
    const spaced = ensureBibleHeadingSpaces(
      [
        {
          id: 'b-h1',
          order: 0,
          role: 'numbered',
          ruleRole: 'numbered',
          level: 1,
          ruleLevel: 1,
          text: '壹聖經裏面所說的奧祕。',
          skipped: false,
          numbering: { sig: 'u', tokenType: 'CJK_UPPER', value: 1, interval: 1, prefixLen: 1, rawToken: '壹', isBullet: false },
        },
        {
          id: 'b-h2',
          order: 1,
          role: 'numbered',
          ruleRole: 'numbered',
          level: 2,
          ruleLevel: 2,
          text: '一宇宙的奧祕。',
          skipped: false,
          numbering: { sig: 'l', tokenType: 'CJK_LOWER', value: 1, interval: 1, prefixLen: 1, rawToken: '一', isBullet: false },
        },
      ],
      'bible_outline'
    );
    expect(spaced.map((b) => b.text)).toEqual([
      '壹 聖經裏面所說的奧祕。',
      '一 宇宙的奧祕。',
    ]);
    expect(spaced[0].numbering?.prefixLen).toBe(2);

    // 確認版權行偵測
    expect(isCopyrightLineNoise('© 2026 Living Stream Ministry')).toBe(true);

    // SSML 整合驗證：skipBibleCitations 僅略過括號內出處，括號外破折號出處保留照唸
    const sParen = {
      id: 'b-1-s0',
      blockId: 'b-1',
      index: 0,
      text: '主耶穌是榜樣（約六 57，賽七 14～15）。',
      lang: 'zh' as const,
      role: 'numbered' as const,
      level: 2,
      isBlockEnd: true,
      estimatedSeconds: 3,
    };
    const sDash = {
      ...sParen,
      text: '主耶穌是榜樣─約六 57，賽七 14～15。',
    };
    const keep = buildSpeakingPayload(sParen, 'cmn-TW-Wavenet-A', 'wavenet', false, {
      skipBibleCitations: false,
    });
    const skip = buildSpeakingPayload(sParen, 'cmn-TW-Wavenet-A', 'wavenet', false, {
      skipBibleCitations: true,
    });
    const keepDash = buildSpeakingPayload(sDash, 'cmn-TW-Wavenet-A', 'wavenet', false, {
      skipBibleCitations: true,
    });
    expect(keep.content).toContain('約六 57');
    expect(skip.content).toBe('主耶穌是榜樣。');
    expect(keepDash.content).toContain('約六 57');

    // prepareSentenceSpeech：多類別文件僅於 bible_outline 頁省略括號內出處，純出處句回傳 null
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
    const proseRes = prepareSentenceSpeech(multiDoc, { ...sParen, blockId: 'b-p1' }, baseSettings);
    const outlineRes = prepareSentenceSpeech(multiDoc, { ...sParen, blockId: 'b-p2' }, baseSettings);
    const emptyCiteRes = prepareSentenceSpeech(
      multiDoc,
      { ...sParen, blockId: 'b-p2', text: '（約六 57，林後一 9。）' },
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

    // 脫鉤 aiAssistEnabled：關閉 AI 整理時，bible_outline 仍會套用 skipBibleCitations（括號內）
    const outlineNoAi = prepareSentenceSpeech(
      multiDoc,
      { ...sParen, blockId: 'b-p2' },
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
      { ...sDash, blockId: 'b-p2' },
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
      { id: 'b-01', order: 0, role: 'numbered' as const, ruleRole: 'numbered' as const, level: 1, text: '壹 羅馬書啟示在創造裏的神', skipped: false },
      { id: 'b-02', order: 1, role: 'noise' as const, ruleRole: 'noise' as const, text: '- 1 -', skipped: true },
      { id: 'b-03', order: 2, role: 'body' as const, ruleRole: 'body' as const, text: '短標題候選', skipped: false },
      { id: 'b-04', order: 3, role: 'body' as const, ruleRole: 'body' as const, text: '重複頁首文字', pageNumber: 1, skipped: false },
      { id: 'b-05', order: 4, role: 'body' as const, ruleRole: 'body' as const, text: '重複頁首文字', pageNumber: 2, skipped: false },
      // 中段明確不送 AI
      { id: 'b-06', order: 5, role: 'body' as const, ruleRole: 'body' as const, text: longBody, pageNumber: 2, skipped: false },
      { id: 'b-07', order: 6, role: 'body' as const, ruleRole: 'body' as const, text: '羅1:1 基督耶穌的奴僕保羅，蒙召的使徒，被分別出來歸於神福音的。', pageNumber: 2, skipped: false },
      { id: 'b-08', order: 7, role: 'numbered' as const, ruleRole: 'numbered' as const, level: 2, text: '一 神是看不見的', pageNumber: 2, skipped: false },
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

    // 預設跳過的 code / footnote 區塊不應送給 AI 也不應污染 prevTail
    const skippedBlocks = [
      { id: 's-1', order: 0, role: 'body' as const, ruleRole: 'body' as const, text: '前段正文', skipped: false },
      { id: 's-2', order: 1, role: 'code' as const, ruleRole: 'code' as const, text: 'const secret = 1;', skipped: true },
      { id: 's-3', order: 2, role: 'footnote' as const, ruleRole: 'footnote' as const, text: '[1] 註腳文字', skipped: true },
      { id: 's-4', order: 3, role: 'body' as const, ruleRole: 'body' as const, text: '後段短文', skipped: false },
    ];
    const skippedRes = selectBlocksForAiClean(skippedBlocks);
    expect(skippedRes.candidates.map((c) => c.id)).toEqual(['s-1', 's-4']);
    expect(skippedRes.candidates.find((c) => c.id === 's-4')?.prevTail).toBe('前段正文');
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
          role: 'numbered' as const,
          ruleRole: 'numbered' as const,
          level: 1,
          ruleLevel: 1,
          text: '壹神永遠的經綸',
          pageNumber: 1,
          skipped: false,
          numbering: { sig: 'u', tokenType: 'CJK_UPPER', value: 1, interval: 1, prefixLen: 1, rawToken: '壹', isBullet: false },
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

  it('設定遷移（migrateSettings）與選項註冊表（getApplicableReadingOptions / getSettingsReadingOptions）', () => {
    // 1. 舊版（缺 settingsVersion）skipBibleCitations: true → 遷移且文字處理四項重設為 true，升至 v3
    const migrated = migrateSettings({
      skipBibleCitations: true,
      readingOptions: {
        'reading.preset': 'verses_only',
        'bible.expandRefs': false,
        'speech.normalize': false,
        'speech.lexicon': false,
        'prose.dialogueProsody': false,
      },
    });
    expect(migrated.settingsVersion).toBe(3);
    expect(migrated.readingOptions['reading.preset']).toBe('full');
    expect(migrated.readingOptions['bible.skipCitations']).toBe(true);
    expect(migrated.readingOptions['bible.expandRefs']).toBe(true);
    expect(migrated.readingOptions['speech.normalize']).toBe(true);
    expect(migrated.readingOptions['speech.lexicon']).toBe(true);
    expect(migrated.readingOptions['prose.dialogueProsody']).toBe(true);
    expect(migrated.skipBibleCitations).toBe(true);
    expect(getReadingOption(migrated, 'bible.skipCitations')).toBe(true);

    // 1b. v2 舊預設 'bible.skipCitations': false 遷移至 v3 後移除，使經文綱目套用預設略過、一般文章維持照唸
    const migratedFromV2 = migrateSettings({
      settingsVersion: 2,
      skipBibleCitations: false,
      readingOptions: { 'bible.skipCitations': false },
    });
    expect(migratedFromV2.settingsVersion).toBe(3);
    expect(migratedFromV2.readingOptions['bible.skipCitations']).toBeUndefined();
    expect(getReadingOption(migratedFromV2, 'bible.skipCitations', 'bible_outline')).toBe(true);
    expect(getReadingOption(migratedFromV2, 'bible.skipCitations', 'prose')).toBe(false);
    expect(getReadingOption(DEFAULT_SETTINGS, 'bible.skipCitations', 'bible_outline')).toBe(true);
    expect(getReadingOption(DEFAULT_SETTINGS, 'bible.skipCitations', 'prose')).toBe(false);

    // 2. 已升至 v3 的設定手動關閉文字處理與行內出處略過 → 不再被遷移覆蓋
    const v3Custom = migrateSettings({
      settingsVersion: 3,
      skipBibleCitations: false,
      readingOptions: {
        'bible.skipCitations': false,
        'bible.expandRefs': false,
        'speech.normalize': false,
      },
    });
    expect(v3Custom.readingOptions['bible.skipCitations']).toBe(false);
    expect(v3Custom.readingOptions['bible.expandRefs']).toBe(false);
    expect(v3Custom.readingOptions['speech.normalize']).toBe(false);
    expect(v3Custom.skipBibleCitations).toBe(false);
    expect(getReadingOption(v3Custom, 'bible.skipCitations', 'bible_outline')).toBe(false);

    // 2b. 朗讀範圍「精讀」選項需清楚標示略過項目
    const presetOpt = getApplicableReadingOptions({ category: 'prose' }).find(
      (o) => o.id === 'reading.preset'
    );
    expect(presetOpt?.choices?.find((c) => c.value === 'focused')?.label).toBe(
      '精讀（略過圖表、附註、程式碼）'
    );

    // 3. 動態閱讀頁選項查詢：只含通用與類別專屬，文字處理與角色朗讀改由設定頁管理
    expect(getApplicableReadingOptions({ category: 'prose' }).map((o) => o.id)).toEqual([
      'reading.preset',
    ]);
    expect(
      getApplicableReadingOptions({ category: 'bible_outline' }).map((o) => o.id)
    ).toEqual([
      'reading.preset',
      'bible.headingStyle',
      'role.verse',
      'bible.skipCitations',
    ]);
    expect(
      getApplicableReadingOptions({
        category: 'prose',
        pageCategories: { 1: 'prose', 2: 'bible_outline' },
      }).map((o) => o.id)
    ).toEqual([
      'reading.preset',
      'bible.headingStyle',
      'role.verse',
      'bible.skipCitations',
    ]);
    expect(getSettingsReadingOptions('settings-text').map((o) => o.id)).toEqual([
      'prose.dialogueProsody',
      'speech.normalize',
      'speech.lexicon',
      'bible.expandRefs',
    ]);
    expect(getSettingsReadingOptions('settings-role').map((o) => o.id)).toEqual([
      'role.caption',
      'role.footnote',
      'role.code',
      'role.sidenote',
      'role.meta',
    ]);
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

  it('特徵層（P2）：BIBLE_BOOK_MAX_CHAPTERS 驗證與越界章數攔截', () => {
    expect(BIBLE_BOOK_MAX_CHAPTERS['創']).toBe(50);
    expect(BIBLE_BOOK_MAX_CHAPTERS['詩']).toBe(150);
    expect(BIBLE_BOOK_MAX_CHAPTERS['羅']).toBe(16);
    expect(BIBLE_BOOK_MAX_CHAPTERS['啟']).toBe(22);

    expect(isValidBibleChapter('羅', 16)).toBe(true);
    expect(isValidBibleChapter('羅', 17)).toBe(false);
    expect(isValidBibleChapter('羅', 99)).toBe(false);
    expect(isValidBibleChapter('太', 28)).toBe(true);
    expect(isValidBibleChapter('太', 35)).toBe(false);
    expect(isValidBibleChapter('詩', 150)).toBe(true);
    expect(isValidBibleChapter('詩', 151)).toBe(false);

    expect(parseChineseNumber('三')).toBe(3);
    expect(parseChineseNumber('二十八')).toBe(28);
    expect(parseChineseNumber('一百一十九')).toBe(119);
    expect(parseChineseNumber('一一九')).toBe(119);
    expect(parseChineseNumber('一百五十')).toBe(150);

    // 越界章數與日常詞彙均不得誤展開
    expect(expandBibleReferencesForSpeech('羅99:1 與 太35:1 與 羅二十1 不應展開。')).toBe(
      '羅99:1 與 太35:1 與 羅二十1 不應展開。'
    );
    expect(expandBibleReferencesForSpeech('大約 10:30 開始，最多 1:2，我們再來一次。')).toBe(
      '大約 10:30 開始，最多 1:2，我們再來一次。'
    );
    // 合法邊界章數照常展開
    expect(expandBibleReferencesForSpeech('詩一一九105 與 啟22:21 與 約一 5:1')).toBe(
      '詩篇一一九篇105節 與 啟示錄22章21節 與 約翰一書5章1節'
    );
  });

  it('特徵層（P2）：detectDocumentFeatures 偵測各項特徵、防誤判，並讓一般文章內彼前三18自動展開', () => {
    const mkBlock = (id: string, text: string, role: BlockRole = 'body') => ({
      id,
      order: 0,
      role,
      ruleRole: role,
      text,
      skipped: role === 'noise' || role === 'code' || role === 'footnote',
    });

    // 1. 一般文章含多字簡稱「彼前三18」→ 自動偵測 bible_refs，並在 prose 類別展開書卷與顯示選項
    const proseWithRef = parsePastedText('基督曾一次為罪受死，就是義的代替不義的。（彼前三18）', '清晨系列');
    expect(proseWithRef.category).toBe('prose');
    expect(proseWithRef.features).toContain('bible_refs');
    expect(getApplicableReadingOptions(proseWithRef).map((o) => o.id)).toEqual([
      'reading.preset',
      'bible.skipCitations',
    ]);
    const proseScript = renderDocumentScript(proseWithRef, {
      ...DEFAULT_SETTINGS,
      ssmlEnabled: false,
    });
    expect(proseScript.plainText).toContain('彼得前書三章18節');

    // 2. 一般散文含越界章數／時間／單次單字簡稱 → 不誤判為 bible_refs
    const plainFeatures = detectDocumentFeatures([
      mkBlock('b1', '會議大約 10:30 開始，最多 1:2 完成，編號羅99:1 與太35:1。'),
      mkBlock('b2', '單次出現（約一1）不應單憑孤例誤判一般文章。'),
    ]);
    expect(plainFeatures).not.toContain('bible_refs');

    // 3. 兩處不同單字簡稱合法中文章節 → 達門檻偵測 bible_refs
    const multiSingleFeatures = detectDocumentFeatures([
      mkBlock('b1', '第一段引用（約一1）與（羅八28）。'),
    ]);
    expect(multiSingleFeatures).toContain('bible_refs');

    // 4. footnotes / code / tables / numeric_dense / latin_dense / math
    const richFeatures = detectDocumentFeatures([
      mkBlock('b1', '研究指出[1] 2026 年共計 1234567890 筆資料，公式 $\\frac{a}{b}$。'),
      mkBlock('b2', 'const x = 1;', 'code'),
      mkBlock('b3', '欄位：數值', 'table'),
      mkBlock('b4', '[1] 註腳說明', 'footnote'),
      mkBlock('b5', 'This paragraph contains enough English Latin characters for detection.'),
    ]);
    expect(richFeatures).toEqual(
      expect.arrayContaining(['footnotes', 'code', 'tables', 'numeric_dense', 'latin_dense', 'math'])
    );
    expect(richFeatures).not.toContain('bible_refs');
  });

  it('特徵層（P2）：BlockRule 支援 { feature: FeatureId } 條件過濾', () => {
    const customRules: BlockRule[] = [
      { id: 'c', description: 'common', appliesTo: 'common', apply: (b) => b },
      { id: 'cat', description: 'category', appliesTo: ['prose'], apply: (b) => b },
      { id: 'feat-bible', description: 'bible feature', appliesTo: { feature: 'bible_refs' }, apply: (b) => b },
      { id: 'feat-code', description: 'code feature', appliesTo: { feature: 'code' }, apply: (b) => b },
    ];

    expect(getRulesForCategory('prose', [], customRules).map((r) => r.id)).toEqual(['c', 'cat']);
    expect(getRulesForCategory('prose', ['bible_refs'], customRules).map((r) => r.id)).toEqual([
      'c',
      'cat',
      'feat-bible',
    ]);
    expect(
      getRulesForCategory('academic', ['bible_refs', 'code'], customRules).map((r) => r.id)
    ).toEqual(['c', 'feat-bible', 'feat-code']);
  });

  it('來源保留與重跑（P3）：assignBlockAnchors 與 applyOverridesToBlocks 精準／前綴轉移與未對應文字編輯', () => {
    const blocks = assignBlockAnchors([
      { id: 'b-1', order: 0, role: 'body', ruleRole: 'body', text: '重複段落內容', pageNumber: 1, skipped: false },
      { id: 'b-2', order: 1, role: 'body', ruleRole: 'body', text: '重複段落內容', pageNumber: 1, skipped: false },
      { id: 'b-3', order: 2, role: 'body', ruleRole: 'body', text: '這是一段在重跑後會被合併延長的正文內容。', pageNumber: 2, skipped: false },
      { id: 'b-4', order: 3, role: 'body', ruleRole: 'body', text: '會消失的獨立區塊文字', pageNumber: 2, skipped: false },
    ]);

    expect(blocks[0].anchor).toBe('1|重複段落內容|0');
    expect(blocks[1].anchor).toBe('1|重複段落內容|1');
    expect(blocks[2].anchor).toMatch(/^2\|這是一段在重跑後會被合併延長的正文內容。\|0$/);

    const overrides = [
      // 1. 精準命中第二個重複區塊 → role / skipped / text 完整轉移
      { anchor: blocks[1].anchor!, role: 'quote' as const, skipped: false, text: '手動修訂後的引言' },
      // 2. 前綴命中（區塊邊界變長，前 12 字相同但後段不同）→ 轉移 role / skipped，text 進 unmatchedOverrides
      { anchor: blocks[2].anchor!, role: 'heading' as const, level: 2, skipped: true, text: '使用者原本改寫的文字' },
      // 3. 完全未命中且含文字編輯 → 進 unmatchedOverrides
      { anchor: blocks[3].anchor!, text: '已消失區塊的手動編輯' },
    ];

    const reparsed = [
      { id: 'n-1', order: 0, role: 'body' as const, ruleRole: 'body' as const, text: '重複段落內容', pageNumber: 1, skipped: false },
      { id: 'n-2', order: 1, role: 'body' as const, ruleRole: 'body' as const, text: '重複段落內容', pageNumber: 1, skipped: false },
      { id: 'n-3', order: 2, role: 'body' as const, ruleRole: 'body' as const, text: '這是一段在重跑後會被合併延長且接上後續更多字句的新段落。', pageNumber: 2, skipped: false },
    ];

    const { blocks: merged, unmatchedOverrides } = applyOverridesToBlocks(reparsed, overrides);
    // 精準命中
    expect(merged[1].role).toBe('quote');
    expect(merged[1].roleSource).toBe('user');
    expect(merged[1].text).toBe('手動修訂後的引言');
    // 前綴命中：轉移 role 與 skipped，保留新版文字，舊文字編輯不靜默丟棄
    expect(merged[2].role).toBe('heading');
    expect(merged[2].level).toBe(2);
    expect(merged[2].levelSource).toBe('user');
    expect(merged[2].roleSource).toBe('user');
    expect(merged[2].skipped).toBe(true);
    expect(merged[2].text).toBe('這是一段在重跑後會被合併延長且接上後續更多字句的新段落。');
    expect(unmatchedOverrides).toHaveLength(2);
    expect(unmatchedOverrides.map((u) => u.text)).toEqual([
      '使用者原本改寫的文字',
      '已消失區塊的手動編輯',
    ]);
  });

  it('來源保留與重跑（P3）：reanalyzeDocument 有 PDF 原始檔完整重跑＋保留覆寫＋一鍵還原；無原始檔退回 rules_only', async () => {
    // 建立含兩行短文字的真實 PDF：slides 模式會保留短行，prose 模式會合併
    const pdfBytes = buildPdfBytes([
      {
        ops: [
          { text: '壹 羅馬書信息總題', x: 72, y: 740, fontSize: 18, font: 'cjk' },
          { text: '這是一段正常正文段落。', x: 72, y: 690, fontSize: 12, font: 'cjk' },
          { text: 'Copyright 2026 Living Stream Ministry', x: 72, y: 60, fontSize: 11, font: 'regular' },
        ],
      },
    ]);
    const pdfFile = new File([pdfBytes], 'sample-outline.pdf', { type: 'application/pdf' });
    const initialDoc = await parseLocalFile(pdfFile, undefined, { category: 'prose' });

    expect(initialDoc.analysis?.pipelineVersion).toBe(CURRENT_PIPELINE_VERSION);
    expect(initialDoc.blocks.every((b) => Boolean(b.anchor))).toBe(true);
    // prose 類別下版權行未被標記為 noise
    expect(initialDoc.blocks.some((b) => b.text.includes('Living Stream') && !b.skipped)).toBe(true);

    // 記錄使用者手動覆寫正文區塊角色為 quote
    const bodyBlock = initialDoc.blocks.find((b) => b.text.includes('這是一段正常正文段落'))!;
    const overrides = recordUserOverride(initialDoc, bodyBlock.id, { role: 'quote' });
    const source = await buildSourceBlobRecord(
      initialDoc.id,
      'pdf',
      new Blob([pdfBytes], { type: 'application/pdf' }),
      { fileName: 'sample-outline.pdf', mimeType: 'application/pdf' }
    );
    expect(source.byteLength).toBe(pdfBytes.byteLength);
    expect(source.sha256).toMatch(/^[0-9a-f]{64}$/);

    const docWithOverrides = { ...initialDoc, sourceId: source.id, overrides };

    // 1. 有原始檔重跑並切換為 bible_outline → mode: 'full'、版權行改判 noise、使用者覆寫保留、存有 previousSnapshot
    const fullRes = await reanalyzeDocument(docWithOverrides, source, {
      category: 'bible_outline',
      mixedLangMode: 'auto_per_sentence',
    });
    expect(fullRes.mode).toBe('full');
    expect(fullRes.doc.id).toBe(initialDoc.id);
    expect(fullRes.doc.category).toBe('bible_outline');
    expect(fullRes.doc.analysis?.pipelineVersion).toBe(CURRENT_PIPELINE_VERSION);
    expect(fullRes.doc.previousSnapshot?.category).toBe('prose');
    expect(
      fullRes.doc.blocks.some((b) => b.text.includes('Living Stream') && b.role === 'noise' && b.skipped)
    ).toBe(true);
    const reBody = fullRes.doc.blocks.find((b) => b.text.includes('這是一段正常正文段落'))!;
    expect(reBody.role).toBe('quote');
    expect(reBody.roleSource).toBe('user');

    // 2. restorePreviousSnapshot 一鍵還原回 prose 與原本區塊
    const restored = restorePreviousSnapshot(fullRes.doc, 'auto_per_sentence');
    expect(restored.category).toBe('prose');
    expect(restored.previousSnapshot).toBeUndefined();
    expect(restored.blocks.some((b) => b.text.includes('Living Stream') && !b.skipped)).toBe(true);

    // 3. 無原始檔時退回 rules_only，仍更新類別與 pipelineVersion 並保留 previousSnapshot
    const rulesOnlyRes = await reanalyzeDocument(initialDoc, undefined, {
      category: 'bible_outline',
      mixedLangMode: 'auto_per_sentence',
    });
    expect(rulesOnlyRes.mode).toBe('rules_only');
    expect(rulesOnlyRes.doc.category).toBe('bible_outline');
    expect(rulesOnlyRes.doc.analysis?.pipelineVersion).toBe(CURRENT_PIPELINE_VERSION);
    expect(rulesOnlyRes.doc.previousSnapshot?.category).toBe('prose');

    // 4. migrateSettings 舊設定缺省 saveSourceLocally → 預設 true
    expect(migrateSettings({ skipBibleCitations: false }).saveSourceLocally).toBe(true);
    expect(migrateSettings({ saveSourceLocally: false }).saveSourceLocally).toBe(false);
  });

  it('信心與品質旗標（P4）：detectBlockQualityFlags 精準抓出綱目跳號、旗標分組與確認保留', async () => {
    expect(LOW_CONFIDENCE_THRESHOLD).toBe(0.72);
    expect(BLOCK_FLAG_LABELS.outline_sequence_break).toBeTruthy();

    // 1. 正常經文綱目（含大點切換後中點／小點重置）不應誤報
    const normalOutline = detectBlockQualityFlags(
      analyzeDocumentStructure(
        [
          { id: 'o1', order: 0, role: 'body', ruleRole: 'body', text: '壹 第一大點', skipped: false },
          { id: 'o2', order: 1, role: 'body', ruleRole: 'body', text: '一 中點一', skipped: false },
          { id: 'o3', order: 2, role: 'body', ruleRole: 'body', text: '1 小點一', skipped: false },
          { id: 'o4', order: 3, role: 'body', ruleRole: 'body', text: '2 小點二', skipped: false },
          { id: 'o5', order: 4, role: 'body', ruleRole: 'body', text: '二 中點二', skipped: false },
          { id: 'o6', order: 5, role: 'body', ruleRole: 'body', text: '1 重新起算小點一', skipped: false },
          { id: 'o7', order: 6, role: 'body', ruleRole: 'body', text: '貳 第二大點', skipped: false },
          { id: 'o8', order: 7, role: 'body', ruleRole: 'body', text: '一 重新起算中點一', skipped: false },
        ],
        undefined,
        'bible_outline'
      ),
      'bible_outline'
    );
    expect(getReviewQueueBlocks(normalOutline)).toEqual([]);

    // 2. 跳號（壹→參、一→三、1→3）應標記 outline_sequence_break
    const brokenOutline = detectBlockQualityFlags(
      analyzeDocumentStructure(
        [
          { id: 'b1', order: 0, role: 'body', ruleRole: 'body', text: '壹 第一大點', skipped: false },
          { id: 'b2', order: 1, role: 'body', ruleRole: 'body', text: '參 跳過貳的大點', skipped: false },
          { id: 'b3', order: 2, role: 'body', ruleRole: 'body', text: '一 中點一', skipped: false },
          { id: 'b4', order: 3, role: 'body', ruleRole: 'body', text: '三 跳過二的中點', skipped: false },
          { id: 'b5', order: 4, role: 'body', ruleRole: 'body', text: '1 小點一', skipped: false },
          { id: 'b6', order: 5, role: 'body', ruleRole: 'body', text: '3 跳過二的小點', skipped: false },
        ],
        undefined,
        'bible_outline'
      ),
      'bible_outline'
    );
    expect(brokenOutline[1].flags).toContain('outline_sequence_break');
    expect(brokenOutline[3].flags).toContain('outline_sequence_break');
    expect(brokenOutline[5].flags).toContain('outline_sequence_break');
    expect(brokenOutline[0].flags).toBeUndefined();

    // 3. 不再單獨觸發 low_confidence；確認過（roleSource='user'）的區塊會清除所有旗標且不進佇列；驗證旗標分組
    const longHeading = '這是一個超過五十個字元的一般文章副標題用來驗證標題過長旗標是否正確觸發並納入待確認清單當中供使用者檢閱。';
    const proseFlagged = detectBlockQualityFlags(
      [
        { id: 'p1', order: 0, role: 'heading', ruleRole: 'body', level: 2, text: '短標題', skipped: false, roleSource: 'ai', roleConfidence: 0.55, flags: ['low_confidence'] },
        { id: 'p2', order: 1, role: 'body', ruleRole: 'body', text: '不一致低信心', skipped: false, roleSource: 'rule', roleConfidence: 0.55, flags: ['ai_rule_disagree'] },
        { id: 'p3', order: 2, role: 'heading', ruleRole: 'heading', level: 2, text: longHeading, skipped: false, roleSource: 'rule' },
        { id: 'p4', order: 3, role: 'heading', ruleRole: 'heading', level: 2, text: longHeading, skipped: false, roleSource: 'user', flags: ['ai_rule_disagree'] },
      ],
      'prose'
    );
    expect(proseFlagged[0].flags).toBeUndefined();
    expect(proseFlagged[1].flags).toEqual(['ai_rule_disagree']);
    expect(getBlockFlagGroup(proseFlagged[1])).toBe('judgment');
    expect(proseFlagged[2].flags).toEqual(['heading_too_long']);
    expect(getBlockFlagGroup(proseFlagged[2])).toBe('structure');
    expect(proseFlagged[3].flags).toBeUndefined();
    expect(getReviewQueueBlocks(proseFlagged).map((b) => b.id)).toEqual(['p2', 'p3']);

    // 4. 確認過的區塊在無原始檔重新分析（含切換分類）後仍保持已確認、不跳回待確認佇列
    const docWithFlag = parsePastedText(`${longHeading}\n\n正常正文段落內容。`, '確認保留測試');
    const flaggedH = docWithFlag.blocks.map((b, i) =>
      i === 0 ? { ...b, role: 'heading' as const, ruleRole: 'heading' as const, level: 2, ruleLevel: 2, flags: ['heading_too_long'] } : b
    );
    const confirmedOverrides = recordUserOverride(
      { ...docWithFlag, blocks: flaggedH },
      flaggedH[0].id,
      { role: 'heading', level: 2, skipped: false }
    );
    const confirmedDoc = {
      ...docWithFlag,
      blocks: flaggedH.map((b, i) => (i === 0 ? { ...b, roleSource: 'user' as const, flags: undefined } : b)),
      overrides: confirmedOverrides,
    };
    const { doc: reanalyzedNoSource } = await reanalyzeDocument(confirmedDoc, undefined, {
      category: 'prose',
      mixedLangMode: 'auto_per_sentence',
    });
    expect(reanalyzedNoSource.blocks[0].roleSource).toBe('user');
    expect(getReviewQueueBlocks(reanalyzedNoSource.blocks)).toEqual([]);
  });

  it('範本指紋與自適應逐頁升級（P4）：連續兩次無人修正自動建立、命中跳過 AI、手動改判解除與低信心升級', async () => {
    // 1. 準備一份真實 2 頁 PDF（含頁首與大點編號，足以形成穩定 PDF 簽章）
    const pdfBytes = buildPdfBytes([
      {
        ops: [
          { text: '2026 Training Outline - 1', x: 72, y: 780, fontSize: 10, font: 'regular' },
          { text: '壹 神永遠的經綸與目的', x: 72, y: 700, fontSize: 16, font: 'cjk' },
          { text: '一 基督是神的具體化身，使我們得著生命。', x: 72, y: 650, fontSize: 12, font: 'cjk' },
        ],
      },
      {
        ops: [
          { text: '2026 Training Outline - 2', x: 72, y: 780, fontSize: 10, font: 'regular' },
          { text: '貳 召會作為基督的身體', x: 72, y: 700, fontSize: 16, font: 'cjk' },
          { text: '一 彼此相愛並建造基督的身體。', x: 72, y: 650, fontSize: 12, font: 'cjk' },
        ],
      },
    ]);
    const makePdfFile = (name: string) =>
      new File([pdfBytes], name, { type: 'application/pdf' });

    // 2. 高信心（0.92）多頁 PDF：不觸發 classifyPages
    let highClassifyPagesCalls = 0;
    const doc1 = await parseLocalFile(makePdfFile('week1.pdf'), undefined, {
      classify: async () => ({ category: 'bible_outline', confidence: 0.92 }),
      classifyPages: async () => {
        highClassifyPagesCalls++;
        return {
          categories: { 1: 'bible_outline', 2: 'bible_outline' },
          confidences: { 1: 0.9, 2: 0.9 },
        };
      },
    });
    expect(highClassifyPagesCalls).toBe(0);
    expect(doc1.fingerprintSignature?.sourceKind).toBe('pdf');

    // 第 1 次觀察 → 尚未 confirmed（候選）
    const tpl1 = recordTemplateObservation([], {
      ...doc1.fingerprintSignature!,
      category: doc1.category!,
    });
    expect(tpl1.confirmed).toBe(false);
    expect(tpl1.hitCount).toBe(1);
    expect(matchTemplate(doc1.fingerprintSignature!, [tpl1])).toBeNull();

    // 第 2 次同簽章無人修正觀察 → 自動確認生效（confirmed: true, autoCreated: true）
    const tpl2 = recordTemplateObservation([tpl1], {
      ...doc1.fingerprintSignature!,
      category: doc1.category!,
    });
    expect(tpl2.confirmed).toBe(true);
    expect(tpl2.autoCreated).toBe(true);
    expect(tpl2.hitCount).toBe(2);

    // 第 3 次匯入命中範本 → 跳過 classify 呼叫，categorySource 為 'fingerprint'
    let thirdClassifyCalls = 0;
    const doc3 = await parseLocalFile(makePdfFile('week3.pdf'), undefined, {
      matchTemplate: (cand) => matchTemplate(cand, [tpl2]),
      classify: async () => {
        thirdClassifyCalls++;
        return { category: 'prose', confidence: 0.99 };
      },
    });
    expect(thirdClassifyCalls).toBe(0);
    expect(doc3.category).toBe('bible_outline');
    expect(doc3.categorySource).toBe('fingerprint');
    expect(doc3.analysis?.templateId).toBe(tpl2.id);

    // 使用者手動改判分類 → invalidateTemplateOnUserOverride 停用範本，下次不再誤套用
    const invalidated = invalidateTemplateOnUserOverride([tpl2], doc3.analysis?.templateId, 'prose');
    expect(invalidated?.confirmed).toBe(false);
    expect(invalidated?.lastModifiedByUser).toBe(true);
    expect(matchTemplate(doc1.fingerprintSignature!, [invalidated!])).toBeNull();

    // 3. 低信心（0.55 < 0.72）多頁 PDF：自動升級呼叫 classifyPages
    let lowClassifyPagesCalls = 0;
    const escalatedDoc = await parseLocalFile(makePdfFile('mixed.pdf'), undefined, {
      classify: async () => ({ category: 'prose', confidence: 0.55 }),
      classifyPages: async (samples) => {
        lowClassifyPagesCalls++;
        expect(samples.length).toBe(2);
        return {
          categories: { 1: 'bible_outline', 2: 'slides' },
          confidences: { 1: 0.88, 2: 0.84 },
        };
      },
    });
    expect(lowClassifyPagesCalls).toBe(1);
    expect(escalatedDoc.pageCategories).toEqual({ 1: 'bible_outline', 2: 'slides' });

    // 4. URL 指紋提取與比對
    const urlSig = extractUrlTemplateSignature('https://blog.example.com/posts/article-1?ref=top');
    expect(urlSig?.signature).toEqual({ hostname: 'blog.example.com', pathPrefix: '/posts' });
    const u1 = recordTemplateObservation([], { ...urlSig!, category: 'prose' });
    const u2 = recordTemplateObservation([u1], { ...urlSig!, category: 'prose' });
    expect(matchTemplate(urlSig!, [u2])?.id).toBe(u2.id);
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
    expect(speakPlain('查考使徒行傳與帖撒羅尼迦前書，學習保羅為人正直。')).toBe(
      '查考使徒行撰與鐵撒羅尼迦前書，學習保羅維人正直。'
    );
    // 書卷簡稱展開後亦套用發音詞典（帖前 2:1 → 鐵撒羅尼迦前書2章1節；徒 1:8 → 使徒行撰1章8節）
    expect(speakPlain('帖前 2:1 與 徒 1:8', 'bible_outline')).toBe(
      '鐵撒羅尼迦前書2章1節 與 使徒行撰1章8節'
    );

    // 7. 防誤判驗證：已唸對的日常項目絕不誤改
    expect(speakPlain('歡迎參加會議並參考附錄，詳情參看與參照說明。')).toBe(
      '歡迎參加會議並參考附錄，詳情參看與參照說明。'
    );
    expect(speakPlain('日期 2026/01/05 上午 10:30 與 5:02，1998年與 2026年。')).toBe(
      '日期 2026/01/05 上午 10:30 與 5:02，1998年與 2026年。'
    );
    expect(speakPlain('I am testing IV fluids in 2026.')).toBe('I am testing IV fluids in 2026.');

    // 8. 關閉開關後還原原文
    const doc = parsePastedText('售價 NT$1,200，使徒行傳。');
    const disabled = renderDocumentScript(doc, {
      ...DEFAULT_SETTINGS,
      ssmlEnabled: false,
      readingOptions: {
        ...DEFAULT_SETTINGS.readingOptions,
        'speech.normalize': false,
        'speech.lexicon': false,
      },
    });
    expect(disabled.plainText).toBe('售價 NT$1,200，使徒行傳。');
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

  it('P6 更細區塊角色（verse / caption / sidenote / meta / toc）、管線版本 4 與中英第二聲線／範本開關遷移', () => {
    expect(CURRENT_PIPELINE_VERSION).toBe(5);
    expect(DEFAULT_SETTINGS.zhDialogueVoiceName).toBe('');
    expect(DEFAULT_SETTINGS.enDialogueVoiceName).toBe('');
    expect(DEFAULT_SETTINGS.templateFingerprintEnabled).toBe(true);
    const defaultMigrated = migrateSettings({ skipBibleCitations: false });
    expect(defaultMigrated.zhDialogueVoiceName).toBe('');
    expect(defaultMigrated.enDialogueVoiceName).toBe('');
    expect(defaultMigrated.templateFingerprintEnabled).toBe(true);
    // 舊 dialogueVoiceName 依語系前綴自動遷移至 zhDialogueVoiceName / enDialogueVoiceName
    const migratedZh = migrateSettings({ dialogueVoiceName: 'cmn-TW-Wavenet-B' });
    expect(migratedZh.zhDialogueVoiceName).toBe('cmn-TW-Wavenet-B');
    expect(migratedZh.enDialogueVoiceName).toBe('');
    const migratedEn = migrateSettings({ dialogueVoiceName: 'en-US-Chirp3-HD-Charon' });
    expect(migratedEn.zhDialogueVoiceName).toBe('');
    expect(migratedEn.enDialogueVoiceName).toBe('en-US-Chirp3-HD-Charon');
    expect(migrateSettings({ templateFingerprintEnabled: false }).templateFingerprintEnabled).toBe(false);

    // 1. 通用角色：toc 與 caption
    const proseDoc = parsePastedText(
      [
        '第一章 總覽',
        '',
        '1.1 系統架構 . . . . . . . 12',
        '',
        '圖 1：系統資料流程示意圖',
        '',
        'Figure 2.1: Latency distribution across tiers.',
        '',
        '這是一段正常正文段落。',
      ].join('\n'),
      '架構文件',
      { category: 'prose' }
    );
    expect(proseDoc.blocks.map((b) => [b.role, b.skipped, b.text])).toEqual([
      ['numbered', false, '第一章 總覽'],
      ['toc', true, '1.1 系統架構 . . . . . . . 12'],
      ['caption', false, '圖 1：系統資料流程示意圖'],
      ['caption', false, 'Figure 2.1: Latency distribution across tiers.'],
      ['body', false, '這是一段正常正文段落。'],
    ]);

    // 2. sheet_music：meta 角色預設跳過
    const musicDoc = parsePastedText(
      ['詞：王小明', '', '曲：陳大華', '', '調：G 大調', '', '（一）神 渴 望 進 美 地。'].join('\n'),
      '詩歌',
      { category: 'sheet_music' }
    );
    expect(musicDoc.blocks.map((b) => [b.role, b.skipped, b.text])).toEqual([
      ['meta', true, '詞：王小明'],
      ['meta', true, '曲：陳大華'],
      ['meta', true, '調：G 大調'],
      ['numbered', false, '（一）神渴望進美地。'],
    ]);

    // 3. bible_outline：verse 與 sidenote 拆分（且不誤拆括號出處與長續句）
    const outlineDoc = parsePastedText(
      [
        '讀經：羅一 1，15',
        '',
        '羅1:1 基督耶穌的奴僕保羅，蒙召的使徒。',
        '',
        '二 人的奧祕也是神——創一 26，亞十二 1，林前二 11。神格的奧秘-基督',
        '',
        '三 括號續引不拆——林後一 9。（18～20。）',
      ].join('\n'),
      '綱目',
      { category: 'bible_outline' }
    );
    expect(outlineDoc.blocks.map((b) => [b.role, b.skipped, b.text])).toEqual([
      ['verse', false, '讀經：羅一 1，15'],
      ['verse', false, '羅1:1 基督耶穌的奴僕保羅，蒙召的使徒。'],
      ['numbered', false, '二 人的奧祕也是神——創一 26，亞十二 1，林前二 11。'],
      ['sidenote', false, '神格的奧秘-基督'],
      ['numbered', false, '三 括號續引不拆——林後一 9。（18～20。）'],
    ]);

    // 4. selectBlocksForAiClean 不送 verse / toc / meta 浪費 AI 額度
    const aiPick = selectBlocksForAiClean([
      ...proseDoc.blocks,
      ...musicDoc.blocks.slice(0, 1),
      ...outlineDoc.blocks.slice(0, 2),
    ]);
    const pickedRoles = new Set(
      aiPick.candidates.map(
        (c) =>
          [...proseDoc.blocks, ...musicDoc.blocks, ...outlineDoc.blocks].find(
            (b) => b.id === c.id
          )?.role
      )
    );
    expect(pickedRoles.has('verse')).toBe(false);
    expect(pickedRoles.has('toc')).toBe(false);
    expect(pickedRoles.has('meta')).toBe(false);
  });

  it('P6 角色政策、朗讀範圍（full / focused / skim）與閱讀頁／設定頁選項分層', () => {
    const baseDoc = parsePastedText('第一章 測試\n\n正文一句。', '測試', {
      category: 'bible_outline',
    });
    const doc = {
      ...baseDoc,
      category: 'bible_outline' as const,
      blocks: [
        { id: 'b-1', order: 0, role: 'h1' as const, ruleRole: 'h1' as const, text: '壹 主標題（創一 1）。', skipped: false },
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

  it('P7 跨格式標題編號序列檢查與正文短清單降回 body（不影響 bible_outline）', () => {
    // 1. 非 bible_outline 標題跳號（第一章→第三章、Chapter 1→3、1.→3.、1.1→1.3）
    const zhFlagged = detectBlockQualityFlags(
      analyzeDocumentStructure(
        [
          { id: 'c1', order: 0, role: 'body', ruleRole: 'body', text: '第一章 序論', skipped: false },
          { id: 'c2', order: 1, role: 'body', ruleRole: 'body', text: '第三章 跳號', skipped: false },
        ],
        undefined,
        'prose'
      ),
      'prose'
    );
    expect(zhFlagged[0].flags).toBeUndefined();
    expect(zhFlagged[1].flags).toContain('outline_sequence_break');

    const enFlagged = detectBlockQualityFlags(
      analyzeDocumentStructure(
        [
          { id: 'c3', order: 0, role: 'body', ruleRole: 'body', text: 'Chapter 1 Intro', skipped: false },
          { id: 'c4', order: 1, role: 'body', ruleRole: 'body', text: 'Chapter 3 Jump', skipped: false },
          { id: 'c5', order: 2, role: 'body', ruleRole: 'body', text: '1. 第一點', skipped: false },
          { id: 'c6', order: 3, role: 'body', ruleRole: 'body', text: '3. 跳號點', skipped: false },
          { id: 'c7', order: 4, role: 'body', ruleRole: 'body', text: '1.1.1 子項一', skipped: false },
          { id: 'c8', order: 5, role: 'body', ruleRole: 'body', text: '1.1.3 跳號子項', skipped: false },
        ],
        undefined,
        'prose'
      ),
      'prose'
    );
    expect(enFlagged[0].flags).toBeUndefined();
    expect(enFlagged[1].flags).toContain('outline_sequence_break');
    expect(enFlagged[2].flags).toBeUndefined();
    expect(enFlagged[3].flags).toContain('outline_sequence_break');
    expect(enFlagged[4].flags).toBeUndefined();
    expect(enFlagged[5].flags).toContain('outline_sequence_break');

    // 2. prose 冒號引導段後方連續短「一、／二、／三、」numbered 降回 body，有正文子段則不降級
    const listBlocks = [
      { id: 'l1', order: 0, role: 'body' as const, ruleRole: 'body' as const, text: '主要有以下三點：', skipped: false },
      { id: 'l2', order: 1, role: 'numbered' as const, ruleRole: 'numbered' as const, level: 2, text: '一、簡單', skipped: false },
      { id: 'l3', order: 2, role: 'numbered' as const, ruleRole: 'numbered' as const, level: 2, text: '二、穩定', skipped: false },
      { id: 'l4', order: 3, role: 'numbered' as const, ruleRole: 'numbered' as const, level: 2, text: '三、安全', skipped: false },
    ];
    const demoted = applyRulesForCategory(listBlocks, 'prose');
    expect(demoted.slice(1).map((b) => [b.role, b.ruleRole])).toEqual([
      ['body', 'body'],
      ['body', 'body'],
      ['body', 'body'],
    ]);

    // bible_outline 豁免
    const outlineKept = applyRulesForCategory(listBlocks, 'bible_outline');
    expect(outlineKept.slice(1).map((b) => b.role)).toEqual(['numbered', 'numbered', 'numbered']);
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
    expect(origH3?.content).toContain('3<break time="220ms"/>在靈裏行事維人');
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
      '第3小點，在靈裏行事維人',
    ]);
    expect(outlineDoc.blocks[1].text).toBe('參 羅馬書啟示救贖');
    const spokenH1 = prepareSentenceSpeech(outlineDoc, outlineDoc.sentences[1], spokenLevelSettings);
    expect(spokenH1?.content).toContain('第三大點，<break time="220ms"/>羅馬書啟示救贖');
    expect(validateSsmlWellFormed(spokenH1!.content).valid).toBe(true);
  });

  it('M2：舊版 h1/h2/h3 文件遷移為 heading/numbered + level，且速覽模式排除無序項目符號', () => {
    const base = parsePastedText('佔位文字', '舊版遷移測試', { category: 'bible_outline' });
    const legacyDoc = {
      ...base,
      blocks: [
        { id: 'm1', order: 0, role: 'h1', ruleRole: 'h1', text: '無序號大標', skipped: false },
        { id: 'm2', order: 1, role: 'h2', ruleRole: 'h2', text: '一 有序號中點', skipped: false },
      ],
      sentences: [
        { id: 'm1-s0', blockId: 'm1', index: 0, text: '無序號大標', lang: 'zh', role: 'h1', isBlockEnd: true, estimatedSeconds: 1 },
        { id: 'm2-s0', blockId: 'm2', index: 1, text: '一 有序號中點', lang: 'zh', role: 'h2', isBlockEnd: true, estimatedSeconds: 1 },
      ],
      overrides: [{ anchor: '0|無序號大標|0', role: 'h3' }],
      previousSnapshot: {
        blocks: [{ id: 'm1', order: 0, role: 'h1', ruleRole: 'h1', text: '無序號大標', skipped: false }],
        savedAt: '2026-01-01T00:00:00.000Z',
      },
    } as unknown as typeof base;

    const { doc: migrated, changed } = migrateDocumentRoles(legacyDoc);
    expect(changed).toBe(true);
    expect(migrated.blocks[0].role).toBe('heading');
    expect(migrated.blocks[0].level).toBe(1);
    expect(migrated.blocks[0].numbering).toBeUndefined();
    expect(migrated.blocks[1].role).toBe('numbered');
    expect(migrated.blocks[1].level).toBe(2);
    expect(migrated.blocks[1].numbering?.tokenType).toBe('CJK_LOWER');
    expect(migrated.sentences[0].role).toBe('heading');
    expect(migrated.sentences[0].level).toBe(1);
    expect(migrated.sentences[1].role).toBe('numbered');
    expect(migrated.sentences[1].level).toBe(2);
    expect(migrated.overrides?.[0].role).toBe('heading');
    expect(migrated.overrides?.[0].level).toBe(3);
    expect(migrated.previousSnapshot?.blocks[0].role).toBe('heading');
    expect(migrateDocumentRoles(migrated).changed).toBe(false);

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

    // migrateDocumentRoles 傳入 skip，避免 noise/verse 中的序號干擾 interval 與 h.→i. 上下文
    const ctxLegacyDoc = {
      ...base,
      blocks: [
        { id: 'c1', order: 0, role: 'h2', ruleRole: 'h2', text: 'h. 第八項', skipped: false },
        { id: 'c2', order: 1, role: 'verse', ruleRole: 'verse', text: 'a. 經文雜訊不可干擾', skipped: false },
        { id: 'c3', order: 2, role: 'h2', ruleRole: 'h2', text: 'i. 第九項', skipped: false },
      ],
      sentences: [],
    } as unknown as typeof base;
    const { doc: ctxMigrated } = migrateDocumentRoles(ctxLegacyDoc);
    expect(ctxMigrated.blocks[2].numbering?.tokenType).toBe('ALPHA_LOWER');
    expect(ctxMigrated.blocks[2].numbering?.value).toBe(9);
  });

  it('M3：selectBlocksForAiHierarchy 群組抽樣（>80筆）、信心加權回填與 restoreRuleRoles 還原 ruleLevel', () => {
    // 1. <= 80 筆直接全數送出，且 skip 區塊不送出
    const smallDoc = parsePastedText(
      ['# 標題甲', '', '## 標題乙', '', '壹 第一大點', '', '一 第一中點', '', '正文。'].join('\n'),
      '小文件',
      { category: 'bible_outline' }
    );
    const smallPlan = selectBlocksForAiHierarchy(smallDoc.blocks, 'bible_outline');
    expect(smallPlan.headingItems.length).toBe(2);
    expect(smallPlan.numberedItems.length).toBe(2);
    expect(smallPlan.numberedGroupMembers.size).toBe(0);

    // 高信心覆寫 level 並記 levelSource='ai'；低信心不一致維持 ruleLevel 並標 ai_rule_disagree；none 標 none_answer
    const applied = applyAiHierarchyDecisions(
      smallDoc,
      [
        { id: smallPlan.headingItems[0].id, level: 2, confidence: 0.91 },
        { id: smallPlan.headingItems[1].id, level: 4, confidence: 0.5 },
        { id: smallPlan.numberedItems[0].id, level: 'none', confidence: 0.3 },
      ],
      'auto_per_sentence'
    );
    expect(applied.blocks[0].level).toBe(2);
    expect(applied.blocks[0].ruleLevel).toBe(1);
    expect(applied.blocks[0].levelSource).toBe('ai');
    expect(applied.blocks[0].levelConfidence).toBe(0.91);
    expect(applied.blocks[0].flags).toBeUndefined();
    expect(applied.blocks[1].level).toBe(2);
    expect(applied.blocks[1].levelSource).toBe('rule');
    expect(applied.blocks[1].flags).toContain('ai_rule_disagree');
    expect(applied.blocks[2].flags).toContain('none_answer');

    // restoreRuleRoles 必須將 level 還原至 ruleLevel 並清除 levelConfidence
    const restored = restoreRuleRoles(applied, 'auto_per_sentence');
    expect(restored.blocks[0].level).toBe(1);
    expect(restored.blocks[0].levelSource).toBe('rule');
    expect(restored.blocks[0].levelConfidence).toBeUndefined();
    expect(restored.blocks[1].flags).toBeUndefined();
    expect(restored.blocks[2].flags).toBeUndefined();

    // 2. > 80 筆啟用方案一：每組抽樣 5–8 筆且總數 <= 80，並以信心加權多數決回填整組
    const bigLines: string[] = [];
    for (let g = 1; g <= 3; g++) {
      bigLines.push(`${['壹', '貳', '參'][g - 1]} 大點${g}`);
      for (let m = 1; m <= 3; m++) {
        bigLines.push(`${['一', '二', '三'][m - 1]} 中點${g}-${m}`);
        for (let k = 1; k <= 10; k++) {
          bigLines.push(`${k}. 小點${g}-${m}-${k}`);
        }
      }
    }
    const bigDoc = parsePastedText(bigLines.join('\n\n'), '長綱目', { category: 'bible_outline' });
    const bigPlan = selectBlocksForAiHierarchy(bigDoc.blocks, 'bible_outline');
    expect(bigPlan.numberedItems.length).toBeGreaterThan(0);
    expect(bigPlan.numberedItems.length).toBeLessThanOrEqual(80);
    expect(bigPlan.numberedGroupMembers.size).toBeGreaterThan(0);
    const decimalEntry = Array.from(bigPlan.numberedGroupMembers.entries()).find(
      ([, ids]) => ids.length === 90
    )!;
    const decimalSamples = bigPlan.numberedItems.filter((it) => it.groupId === decimalEntry[0]);
    expect(decimalSamples.length).toBeGreaterThanOrEqual(5);

    const groupApplied = applyAiHierarchyDecisions(
      bigDoc,
      decimalSamples.map((it, idx) => ({
        id: it.id,
        level: idx === decimalSamples.length - 1 ? 5 : 3,
        confidence: idx === decimalSamples.length - 1 ? 0.6 : 0.9,
      })),
      'auto_per_sentence',
      bigPlan.numberedGroupMembers
    );
    const decimalBlocks = groupApplied.blocks.filter((b) => decimalEntry[1].includes(b.id));
    expect(decimalBlocks.every((b) => b.level === 3 && b.levelSource === 'ai')).toBe(true);

    // 3. applyAiDecisions 將 body 改為 numbered 時自動補齊 numbering
    const bodyDoc = parsePastedText('1. 補齊測試項目', '補齊', { category: 'prose' });
    const forcedBody = {
      ...bodyDoc,
      blocks: bodyDoc.blocks.map((b) => {
        const next = { ...b, role: 'body' as const, ruleRole: 'body' as const };
        delete next.numbering;
        delete next.level;
        delete next.ruleLevel;
        return next;
      }),
    };
    const promoted = applyAiDecisions(
      forcedBody,
      [{ id: forcedBody.blocks[0].id, role: 'numbered', confidence: 0.95 }],
      'auto_per_sentence'
    );
    expect(promoted.blocks[0].role).toBe('numbered');
    expect(promoted.blocks[0].numbering?.tokenType).toBe('DECIMAL');

    // 4. 群組回填邊界：平票不依賴順序、部分 none 加權、整組無回應不標旗標、保護 user 覆寫、二次套用清除舊旗標
    const firstDecimalId = decimalEntry[1][0];
    const secondDecimalId = decimalEntry[1][1];
    const protectedDoc = {
      ...bigDoc,
      blocks: bigDoc.blocks.map((b) => {
        if (b.id === firstDecimalId) {
          return { ...b, roleSource: 'user' as const, level: 4, ruleLevel: 3 };
        }
        if (b.id === secondDecimalId) {
          return { ...b, levelSource: 'user' as const, level: 5, ruleLevel: 3 };
        }
        return b;
      }),
    };

    // 平票（3×L2 0.8 vs 3×L3 0.8）：應保留 ruleLevel 並標記 none_answer，且反轉順序結果一致
    const tieDecisionsA = decimalSamples.slice(0, 6).map((it, idx) => ({
      id: it.id,
      level: idx < 3 ? 2 : 3,
      confidence: 0.8,
    }));
    const tieDecisionsB = [...tieDecisionsA].reverse();
    const tieResA = applyAiHierarchyDecisions(protectedDoc, tieDecisionsA, 'auto_per_sentence', bigPlan.numberedGroupMembers);
    const tieResB = applyAiHierarchyDecisions(protectedDoc, tieDecisionsB, 'auto_per_sentence', bigPlan.numberedGroupMembers);
    const thirdId = decimalEntry[1][2];
    const tieBlockA = tieResA.blocks.find((b) => b.id === thirdId)!;
    const tieBlockB = tieResB.blocks.find((b) => b.id === thirdId)!;
    expect(tieBlockA.level).toBe(3);
    expect(tieBlockA.flags).toContain('none_answer');
    expect(tieBlockA.flags).not.toContain('ai_rule_disagree');
    expect(tieBlockB.level).toBe(tieBlockA.level);
    expect(tieBlockB.flags).toEqual(tieBlockA.flags);
    // 保護 roleSource === 'user' 與 levelSource === 'user'
    expect(tieResA.blocks.find((b) => b.id === firstDecimalId)?.level).toBe(4);
    expect(tieResA.blocks.find((b) => b.id === secondDecimalId)?.level).toBe(5);
    expect(tieResA.blocks.find((b) => b.id === firstDecimalId)?.flags).toBeUndefined();

    // 4× none (0.9) vs 1× L3 (0.9) -> 不得被單一 L3 覆寫，應維持規則層級並標 none_answer
    const manyNoneRes = applyAiHierarchyDecisions(
      protectedDoc,
      decimalSamples.slice(0, 5).map((it, idx) => ({
        id: it.id,
        level: idx === 0 ? 3 : 'none',
        confidence: 0.9,
      })),
      'auto_per_sentence',
      bigPlan.numberedGroupMembers
    );
    expect(manyNoneRes.blocks.find((b) => b.id === thirdId)?.levelSource).not.toBe('ai');
    expect(manyNoneRes.blocks.find((b) => b.id === thirdId)?.flags).toContain('none_answer');

    // 1× none (0.3) vs 4× L3 (0.9) -> 高信心多數勝出
    const oneLowNoneRes = applyAiHierarchyDecisions(
      manyNoneRes,
      decimalSamples.slice(0, 5).map((it, idx) => ({
        id: it.id,
        level: idx === 0 ? 'none' : 3,
        confidence: idx === 0 ? 0.3 : 0.9,
      })),
      'auto_per_sentence',
      bigPlan.numberedGroupMembers
    );
    const resolvedBlock = oneLowNoneRes.blocks.find((b) => b.id === thirdId)!;
    expect(resolvedBlock.level).toBe(3);
    expect(resolvedBlock.levelSource).toBe('ai');
    expect(resolvedBlock.flags).toBeUndefined();
    expect(resolvedBlock.levelConfidence).toBeCloseTo(0.9, 5);

    // 再次呼叫且不含 confidence 時，應清除舊 levelConfidence；整組無回應則保留原層級且不標錯誤旗標
    const clearedConf = applyAiHierarchyDecisions(
      oneLowNoneRes,
      [{ id: thirdId, level: 2 }],
      'auto_per_sentence'
    );
    expect(clearedConf.blocks.find((b) => b.id === thirdId)?.levelConfidence).toBeUndefined();
    const otherGroupEntry = Array.from(bigPlan.numberedGroupMembers.entries()).find(
      ([gid]) => gid !== decimalEntry[0]
    )!;
    const noGroupResp = applyAiHierarchyDecisions(
      bigDoc,
      [{ id: thirdId, level: 2, confidence: 0.9 }],
      'auto_per_sentence',
      new Map([[otherGroupEntry[0], otherGroupEntry[1]]])
    );
    const untouchedMember = noGroupResp.blocks.find((b) => b.id === otherGroupEntry[1][0])!;
    expect(untouchedMember.levelSource).toBe('rule');
    expect(untouchedMember.flags).toBeUndefined();

    // 5. >80 筆時：同樣式不同 ruleLevel 不誤併群組，且無標準前綴之 aiClean 升級 numbered 不遺失
    const splitDoc = {
      ...bigDoc,
      blocks: [
        ...bigDoc.blocks.map((b, i) =>
          b.role === 'numbered' && b.numbering?.tokenType === 'DECIMAL' && i > bigDoc.blocks.length / 2
            ? { ...b, level: 4, ruleLevel: 4 }
            : b
        ),
        {
          id: 'ai-promoted-weird',
          order: bigDoc.blocks.length,
          role: 'numbered' as const,
          ruleRole: 'body' as const,
          level: 2,
          text: '甲項非標準前綴項目',
          skipped: false,
        },
      ],
    };
    const splitPlan = selectBlocksForAiHierarchy(splitDoc.blocks, 'bible_outline');
    expect(splitPlan.numberedItems.length).toBeLessThanOrEqual(80);
    expect(splitPlan.numberedItems.some((it) => it.id === 'ai-promoted-weird')).toBe(true);
    const decimalGroups = Array.from(splitPlan.numberedGroupMembers.entries()).filter(([, ids]) =>
      ids.some((id) => bigDoc.blocks.find((b) => b.id === id)?.numbering?.tokenType === 'DECIMAL')
    );
    expect(decimalGroups.length).toBeGreaterThanOrEqual(2);
    // styleHint 應反映 ruleLevel（而非前次 AI 寫入的 level）
    const driftedDoc = {
      ...smallDoc,
      blocks: smallDoc.blocks.map((b) =>
        b.id === smallPlan.headingItems[0].id
          ? { ...b, level: 5, ruleLevel: 1, levelSource: 'ai' as const }
          : b
      ),
    };
    expect(selectBlocksForAiHierarchy(driftedDoc.blocks, 'bible_outline').headingItems[0].styleHint).toBe(
      '規則L1'
    );
  });

  it('getDisplayHeadingLevel：heading 對應 L1–L6，numbered 往後延一位對應 L2–L6（L6 夾限為 6）', () => {
    expect([1, 2, 3, 4, 5, 6].map((level) => getDisplayHeadingLevel({ role: 'heading', level }))).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
    expect([1, 2, 3, 4, 5, 6].map((level) => getDisplayHeadingLevel({ role: 'numbered', level }))).toEqual([
      2, 3, 4, 5, 6, 6,
    ]);
    expect(getDisplayHeadingLevel({ role: 'numbered' })).toBe(2);
  });

  it('分階段 AI 視窗：PDF 10 頁 / EPUB 1 章 / 動態按鈕文字 / 跨窗快取 / heading 抽樣上限', () => {
    const base = parsePastedText('測試內容。', '長書');
    const makeBlocks = (pages: number) =>
      Array.from({ length: pages }, (_, i) => ({
        id: `p-${i + 1}`,
        order: i,
        role: 'body' as const,
        ruleRole: 'body' as const,
        text: `第 ${i + 1} 頁短段`,
        pageNumber: i + 1,
        skipped: false,
      }));

    // PDF 25 頁：第一窗僅涵蓋第 1–20 頁，動態文字為「整理後二十頁」
    const pdfDoc = { ...base, sourceFormat: 'pdf' as const, blocks: makeBlocks(25) };
    const pdfWin = selectAiWindow(pdfDoc, 0);
    expect(pdfWin.candidates.map((c) => c.pageNumber)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1)
    );
    expect(describeNextAiAction(pdfDoc, 0).label).toBe('整理後二十頁');

    // 標記前 20 頁完成後，剩餘 5 頁可一次完成 → 動態文字切換為「整理全文」
    const afterTwenty = applyAiDecisions(
      pdfDoc,
      pdfWin.candidates.map((c) => ({ id: c.id, role: 'body' as const, confidence: 0.9 })),
      'auto_per_sentence',
      { autoCheckedIds: pdfWin.autoCheckedIds }
    );
    expect(afterTwenty.blocks.slice(0, 20).every((b) => b.aiChecked)).toBe(true);
    expect(describeNextAiAction(afterTwenty, 0).label).toBe('整理全文');

    // 繞回前段未檢時明確標示頁碼範圍（20 頁視窗）
    const onlyLaterDone = applyAiDecisions(
      pdfDoc,
      pdfDoc.blocks.slice(20).map((b) => ({ id: b.id, role: 'body' as const, confidence: 0.9 })),
      'auto_per_sentence'
    );
    const wrapped = describeNextAiAction(onlyLaterDone, 22);
    expect(wrapped.label).toBe('整理全文');
    const longWrappedDoc = { ...base, sourceFormat: 'pdf' as const, blocks: makeBlocks(35) };
    const longWrapped = describeNextAiAction(
      applyAiDecisions(
        longWrappedDoc,
        longWrappedDoc.blocks.slice(25).map((b) => ({ id: b.id, role: 'body' as const, confidence: 0.9 })),
        'auto_per_sentence'
      ),
      30
    );
    expect(longWrapped.label).toBe('整理第 1–20 頁');

    // 只有 autoCheckedIds 時不應誤標 aiCleaned=true
    const autoOnly = applyAiDecisions(pdfDoc, [], 'auto_per_sentence', {
      autoCheckedIds: ['p-1'],
    });
    expect(autoOnly.aiCleaned).toBe(false);

    // EPUB 3 章：第一窗僅涵蓋第 1 章，動態文字為「整理下一章」
    const epubDoc = {
      ...base,
      sourceFormat: 'epub' as const,
      blocks: [
        { id: 'c1-a', order: 0, role: 'body' as const, ruleRole: 'body' as const, text: '第一章甲', pageNumber: 1, skipped: false },
        { id: 'c1-b', order: 1, role: 'body' as const, ruleRole: 'body' as const, text: '第一章乙', pageNumber: 1, skipped: false },
        { id: 'c2-a', order: 2, role: 'body' as const, ruleRole: 'body' as const, text: '重複頁眉', pageNumber: 2, skipped: false },
        { id: 'c3-a', order: 3, role: 'body' as const, ruleRole: 'body' as const, text: '第三章甲', pageNumber: 3, skipped: false },
      ],
    };
    const epubWin = selectAiWindow(epubDoc, 0);
    expect(epubWin.candidates.map((c) => c.id)).toEqual(['c1-a', 'c1-b']);
    expect(describeNextAiAction(epubDoc, 0).label).toBe('整理下一章');

    // 跨窗快取命中：納入 category；長段落（>60字）不產生快取鍵避免前 50 字撞車
    const shortKey = buildAiPreviewKey(epubDoc.blocks[2], 'prose')!;
    expect(buildAiPreviewKey({ role: 'body', text: '長'.repeat(61) }, 'prose')).toBeNull();
    const cachedDoc = {
      ...epubDoc,
      aiPreviewCache: { [shortKey]: { role: 'noise' as const, confidence: 0.95 } },
    };
    const cachedWin = selectAiWindow(cachedDoc, 2);
    expect(cachedWin.candidates).toEqual([]);
    expect(cachedWin.cachedDecisions).toEqual([{ id: 'c2-a', role: 'noise', confidence: 0.95 }]);

    // restoreRuleRoles 應清除 aiChecked 與 aiPreviewCache 並設 aiAutoPaused=true
    const restored = restoreRuleRoles(
      applyAiDecisions(cachedDoc, cachedWin.cachedDecisions, 'auto_per_sentence', {
        cacheUpdates: { [buildAiPreviewKey(epubDoc.blocks[0], 'prose')!]: { role: 'body', confidence: 0.9 } },
      }),
      'auto_per_sentence'
    );
    expect(restored.blocks.some((b) => b.aiChecked)).toBe(false);
    expect(restored.aiPreviewCache).toBeUndefined();
    expect(restored.aiAutoPaused).toBe(true);

    // headingItems 超過 60 筆時啟用分層抽樣上限 <= 60
    const manyHeadings = Array.from({ length: 90 }, (_, i) => ({
      id: `h-${i + 1}`,
      order: i,
      role: 'heading' as const,
      ruleRole: 'heading' as const,
      level: (i % 3) + 1,
      ruleLevel: (i % 3) + 1,
      text: `標題 ${i + 1}`,
      skipped: false,
    }));
    const hPlan = selectBlocksForAiHierarchy(manyHeadings, 'prose');
    expect(hPlan.headingItems.length).toBeLessThanOrEqual(60);
    expect(hPlan.headingGroupMembers.size).toBeGreaterThan(0);
  });

  it('Phase 2 分塊儲存：PDF 10 頁切塊、EPUB 按章切塊與輕量書架摘要', () => {
    const base = parsePastedText('短文。', '測試');
    // 短文維持原樣不剝離
    expect(toDocumentSummary(base).blocks.length).toBe(base.blocks.length);

    // PDF 15 頁 150 blocks
    const pdfBlocks = Array.from({ length: 150 }, (_, i) => ({
      id: `b-${i + 1}`,
      order: i,
      role: 'body' as const,
      ruleRole: 'body' as const,
      text: `內容 ${i + 1}`,
      pageNumber: Math.floor(i / 10) + 1,
      skipped: false,
    }));
    const pdfSentences = pdfBlocks.map((b, i) => ({
      id: `s-${i + 1}`,
      blockId: b.id,
      index: i,
      text: b.text,
      lang: 'zh' as const,
      role: 'body' as const,
      isBlockEnd: true,
      estimatedSeconds: 1,
    }));
    const pdfDoc = { ...base, sourceFormat: 'pdf' as const, blocks: pdfBlocks, sentences: pdfSentences };
    const { metas, records } = splitDocumentIntoChunks(pdfDoc);
    expect(metas.length).toBe(2);
    expect(metas[0].label).toBe('第 1–10 頁');
    expect(metas[1].label).toBe('第 11–15 頁');
    expect(metas[0].sentenceStart).toBe(0);
    expect(metas[1].sentenceStart).toBe(100);
    expect(records.reduce((sum, r) => sum + r.sentences.length, 0)).toBe(150);

    const summary = toDocumentSummary({ ...pdfDoc, chunks: metas });
    expect(summary.blocks).toEqual([]);
    expect(summary.sentences).toEqual([]);
    expect(summary.totalSentencesCount).toBe(150);

    // EPUB 3 章
    const epubDoc = {
      ...base,
      sourceFormat: 'epub' as const,
      blocks: [
        { id: 'c1', order: 0, role: 'body' as const, ruleRole: 'body' as const, text: '一', pageNumber: 1, skipped: false },
        { id: 'c2', order: 1, role: 'body' as const, ruleRole: 'body' as const, text: '二', pageNumber: 2, skipped: false },
        { id: 'c3', order: 2, role: 'body' as const, ruleRole: 'body' as const, text: '三', pageNumber: 3, skipped: false },
      ],
      sentences: [],
    };
    expect(splitDocumentIntoChunks(epubDoc).metas.map((m) => m.label)).toEqual([
      '第 1 章',
      '第 2 章',
      '第 3 章',
    ]);

    // v2 未分塊長文（無 chunks 欄位）不應被 toDocumentSummary 剝離
    expect(toDocumentSummary(pdfDoc).blocks.length).toBe(150);

    // sheet_music repeatChorus 情境：重複副歌句（blockId 指回首段）須保留原播放順序
    const chorusBlocks = Array.from({ length: 125 }, (_, i) => ({
      id: `m-${i + 1}`,
      order: i,
      role: 'body' as const,
      ruleRole: 'body' as const,
      text: `樂段 ${i + 1}`,
      skipped: false,
    }));
    const chorusSentences = [
      { id: 'm-1-s0', blockId: 'm-1', index: 0, text: '副歌A', lang: 'zh' as const, role: 'body' as const, isBlockEnd: true, estimatedSeconds: 1 },
      { id: 'm-70-s0', blockId: 'm-70', index: 1, text: '主歌二', lang: 'zh' as const, role: 'body' as const, isBlockEnd: true, estimatedSeconds: 1 },
      { id: 'm-1-rep1-s0', blockId: 'm-1', index: 2, text: '副歌A', lang: 'zh' as const, role: 'body' as const, isBlockEnd: true, estimatedSeconds: 1 },
    ];
    const chorusDoc = { ...base, sourceFormat: 'txt' as const, blocks: chorusBlocks, sentences: chorusSentences };
    const reassembled = splitDocumentIntoChunks(chorusDoc).records.flatMap((r) => r.sentences);
    expect(reassembled.map((s) => s.id)).toEqual(['m-1-s0', 'm-70-s0', 'm-1-rep1-s0']);
  });

  it('Phase 3 分段解析：PDF 固定 100 頁、EPUB 動態字數預算切段與 SHA-256 重傳核對', async () => {
    // buildStagedChunkMetas (PDF 100 頁/段)
    const pdfMetas = buildStagedChunkMetas('pdf', 208, { blockCount: 300, sentenceCount: 1900 });
    expect(pdfMetas.map((m) => [m.label, m.parseStatus])).toEqual([
      ['第 1–100 頁', 'parsed'],
      ['第 101–200 頁', 'pending'],
      ['第 201–208 頁', 'pending'],
    ]);

    // planEpubRanges (EPUB 動態字數預算，空章合併、單章超預算保底 1 章)
    const epubRanges = planEpubRanges([0, 100, 60_000, 70_000, 80_000, 200_000, 10_000], 150_000);
    expect(epubRanges).toEqual([
      { start: 1, end: 4 },
      { start: 5, end: 5 },
      { start: 6, end: 6 },
      { start: 7, end: 7 },
    ]);
    const epubMetas = buildChunkMetasFromRanges('epub', epubRanges, { blockCount: 50, sentenceCount: 100 });
    expect(epubMetas.map((m) => m.label)).toEqual(['第 1–4 章', '第 5 章', '第 6 章', '第 7 章']);

    // 真實 105 頁 PDF 分段匯入（1–100、101–105）
    const pages = Array.from({ length: 105 }, (_, i) => ({
      ops: [
        {
          text: `Page ${i + 1} content paragraph for staged loading test.`,
          x: 72,
          y: 720,
          fontSize: 12,
        },
      ],
    }));
    const bytes = buildPdfBytes(pages);
    const file = new File([bytes], 'long-book.pdf', { type: 'application/pdf' });
    const doc = await parseLocalFile(file);

    expect(doc.chunks?.length).toBe(2);
    expect(doc.chunks?.map((c) => c.parseStatus)).toEqual(['parsed', 'pending']);
    expect(doc.sourceSha256).toBe(await computeSha256Hex(bytes));
    expect(doc.sourceTotalUnits).toBe(105);
    expect(doc.blocks.every((b) => (b.pageNumber ?? 0) <= 100)).toBe(true);
    expect(getCachedRawBuffer(doc.id)).toBeDefined();

    // 續載第 2 段（第 101–105 頁）：保留舊區塊 ID / 進度，新區塊前綴不撞 ID，句子 index 連續
    const withProgress = { ...doc, lastSentenceIndex: 2 };
    const cachedBuf = getCachedRawBuffer(doc.id)!;
    const { doc: afterChunk1, newChunkRecord } = await loadPendingChunk(
      withProgress,
      cachedBuf,
      1,
      'auto_per_sentence'
    );
    expect(afterChunk1.lastSentenceIndex).toBe(2);
    expect(afterChunk1.chunks?.map((c) => c.parseStatus)).toEqual(['parsed', 'parsed']);
    expect(newChunkRecord.blocks.every((b) => b.id.startsWith('c1-'))).toBe(true);
    expect(new Set(afterChunk1.blocks.map((b) => b.id)).size).toBe(afterChunk1.blocks.length);
    expect(afterChunk1.sentences.map((s) => s.index)).toEqual(
      afterChunk1.sentences.map((_, i) => i)
    );

    // 清除記憶體暫存並驗證 SHA-256 重傳核對
    evictRawBuffer(doc.id);
    expect(getCachedRawBuffer(doc.id)).toBeUndefined();
    const wrongFile = new File([new TextEncoder().encode('wrong')], 'other.pdf', {
      type: 'application/pdf',
    });
    await expect(verifyAndCacheReupload(afterChunk1, wrongFile, false)).rejects.toThrow('不一致');
    expect(getCachedRawBuffer(doc.id)).toBeUndefined();
    const withoutHash = { ...afterChunk1, sourceSha256: undefined };
    await expect(verifyAndCacheReupload(withoutHash, file, false)).rejects.toThrow('缺少');
    const verified = await verifyAndCacheReupload(afterChunk1, file, false);
    expect(verified.buffer.byteLength).toBe(bytes.byteLength);
    expect(getCachedRawBuffer(doc.id)).toBeDefined();
    evictRawBuffer(doc.id);

    // 長篇純掃描 PDF（105 頁無文字層）於建檔首段仍須擋下
    const scannedBytes = buildPdfBytes(Array.from({ length: 105 }, () => ({ ops: [] })));
    const scannedFile = new File([scannedBytes], 'scanned-book.pdf', { type: 'application/pdf' });
    await expect(parseLocalFile(scannedFile)).rejects.toThrow('OCR');
  });

  it('PUA 造字：偵測統計、可逆套用重算特徵、未對映時於朗讀層安全略過', () => {
    const doc = parsePastedText([
      '他說：\uE609我們\uE5E3實看見光。\uE60A',
      '',
      '她說：\uE609主的話是靈。\uE60A',
      '',
      '我說：\uE609阿們。\uE60A',
      '',
      '眾人說：\uE609哈利路亞。\uE60A',
    ].join('\n'));
    const baseDoc = { ...doc, blocks: doc.blocks.map((b) => ({ ...b, pageNumber: 8 })) };

    const glyphs = collectPuaGlyphs(baseDoc.blocks);
    expect(glyphs.map((g) => g.codePoint)).toEqual(['U+E609', 'U+E60A', 'U+E5E3']);
    expect(glyphs[0].count).toBe(4);
    expect(glyphs[0].firstPage).toBe(8);
    expect(glyphs[0].samples.length).toBeGreaterThan(0);

    // 尚未還原造字時，句號後的未知 PUA 收引號會被切為獨立一句，且無 dialogue 特徵
    expect(baseDoc.features).not.toContain('dialogue');
    expect(baseDoc.sentences.slice(0, 2).map((s) => s.text)).toEqual([
      '他說：\uE609我們\uE5E3實看見光。',
      '\uE60A',
    ]);

    const profile = resolveReadingProfile('prose', DEFAULT_SETTINGS, baseDoc.features, []);
    const rendered = renderSentenceScript(baseDoc.sentences[0], profile, 'wavenet', true);
    expect(rendered.display).toBe('他說：\uE609我們\uE5E3實看見光。');
    expect(PUA_CHAR_RE.test(rendered.spoken)).toBe(false);
    expect(rendered.spoken).toBe('他說： 我們 實看見光。');

    const puaOnlyRendered = renderSentenceScript(baseDoc.sentences[1], profile, 'wavenet', true);
    expect(puaOnlyRendered.spoken).toBe('');
    expect(puaOnlyRendered.billableChars).toBe(0);

    const unmappedPayload = buildSpeakingPayload(
      baseDoc.sentences[0],
      'cmn-TW-Wavenet-A',
      'wavenet',
      true
    );
    expect(PUA_CHAR_RE.test(unmappedPayload.content)).toBe(false);
    expect(unmappedPayload.content).toBe(
      '<speak>他說：<break time="300ms"/>我們<break time="300ms"/>實看見光。</speak>'
    );

    const mapped = applyGlyphMapToDocument(
      baseDoc,
      { '\uE609': '『', '\uE60A': '』', '\uE5E3': '著' },
      'auto_per_sentence'
    );
    expect(mapped.blocks[0].text).toBe('他說：『我們著實看見光。』');
    expect(mapped.blocks[0].rawText).toBe('他說：\uE609我們\uE5E3實看見光。\uE60A');
    expect(mapped.sentences.length).toBe(4);
    expect(mapped.sentences[0].text).toBe('他說：『我們著實看見光。』');
    expect(mapped.features).toContain('dialogue');
    expect(collectPuaGlyphs(mapped.blocks).length).toBe(3);

    // 冪等再套用不同對映（必須從 rawText 重算）
    const remapped = applyGlyphMapToBlocks(mapped.blocks, { '\uE5E3': '着' });
    expect(remapped[0].text).toBe('他說：\uE609我們着實看見光。\uE60A');

    // 清除對映還原原文並移除 rawText / glyphMap
    const reverted = applyGlyphMapToDocument(mapped, {}, 'auto_per_sentence');
    expect(reverted.blocks[0].text).toBe('他說：\uE609我們\uE5E3實看見光。\uE60A');
    expect(reverted.blocks[0].rawText).toBeUndefined();
    expect(reverted.glyphMap).toBeUndefined();
    expect(reverted.features).not.toContain('dialogue');

    // 編號上下文：同句多個造字各自標號，且已確認造字直接代入語境
    const ctxUnmapped = buildNumberedPuaContexts(baseDoc.blocks, glyphs);
    expect(ctxUnmapped[0].num).toBe(1);
    expect(ctxUnmapped[0].samples[0]).toContain('【#1】我們【#3】實看見光。【#2】');
    const ctxPartial = buildNumberedPuaContexts(
      baseDoc.blocks,
      glyphs.filter((g) => g.char !== '\uE5E3'),
      { '\uE5E3': '著' }
    );
    expect(ctxPartial[0].samples[0]).toContain('【#1】我們著實看見光。【#2】');
  });

  it('簡體聖經書卷簡稱支援偵測、展開、篇/章單位與越界章數攔截', () => {
    expect(expandBibleReferencesForSpeech('（罗五 10。）')).toBe('（羅馬書五章10節。）');
    expect(expandBibleReferencesForSpeech('（林后三 17~18）')).toBe('（哥林多後書三章17到18節）');
    expect(expandBibleReferencesForSpeech('（约一 4）')).toBe('（約翰福音一章4節）');
    expect(expandBibleReferencesForSpeech('（约一 1:9）')).toBe('（約翰一書1章9節）');
    expect(expandBibleReferencesForSpeech('（约壹一 9。）')).toBe('（約翰壹書一章9節。）');
    expect(expandBibleReferencesForSpeech('（启二 7）')).toBe('（啟示錄二章7節）');
    expect(expandBibleReferencesForSpeech('（诗 23:1）')).toBe('（詩篇23篇1節）');
    expect(expandBibleReferencesForSpeech('（参约十四 6。）')).toBe('（参約翰福音十四章6節。）');
    expect(isValidBibleChapter('罗', 16)).toBe(true);
    expect(isValidBibleChapter('罗', 99)).toBe(false);
    expect(expandBibleReferencesForSpeech('（罗99:1）')).toBe('（罗99:1）');
    expect(
      detectDocumentFeatures(
        [{ id: 'b1', order: 0, role: 'body', ruleRole: 'body', text: '（罗五 10。）（约一 4）', skipped: false }],
        'prose'
      )
    ).toContain('bible_refs');
  });

  it('跨頁合併前置篩選與 AI 決策套用（含統一段落指紋過濾、權重整併、鏈式合併、保留 noise 與 mergeChecked）', () => {
    const song = { fontSize: 12, isBold: false, fontFamily: 'Song', alignment: 'left' as const, gapBeforeRatio: 1.2, gapAfterRatio: 1.1, weight: 5 };
    const hei = { fontSize: 14, isBold: true, fontFamily: 'Hei', alignment: 'left' as const, weight: 5 };
    const blocks = [
      { id: 'b1', order: 0, role: 'body' as const, ruleRole: 'body' as const, text: '我們還沒有', pageNumber: 1, skipped: false, style: { ...song, gapBeforeRatio: 1.5, gapAfterRatio: 0.9, weight: 5 } },
      { id: 'n1', order: 1, role: 'noise' as const, ruleRole: 'noise' as const, text: '1', pageNumber: 1, skipped: true },
      { id: 'b2', order: 2, role: 'body' as const, ruleRole: 'body' as const, text: '開始實行', pageNumber: 2, skipped: false, style: { ...song, weight: 4 } },
      { id: 'b3', order: 3, role: 'body' as const, ruleRole: 'body' as const, text: '神命定的路。', pageNumber: 3, skipped: false, style: { ...song, gapAfterRatio: 1.8, weight: 6 } },
      { id: 'b4', order: 4, role: 'body' as const, ruleRole: 'body' as const, text: '不同樣式尾', pageNumber: 4, skipped: false, style: hei },
      { id: 'b5', order: 5, role: 'body' as const, ruleRole: 'body' as const, text: '完整句子。', pageNumber: 5, skipped: false, style: song },
      { id: 'b6', order: 6, role: 'body' as const, ruleRole: 'body' as const, text: '下一頁開始。', pageNumber: 6, skipped: false, style: song },
      { id: 'b7', order: 7, role: 'body' as const, ruleRole: 'body' as const, text: '未完成句尾', pageNumber: 7, skipped: false, style: song },
      { id: 'b8', order: 8, role: 'body' as const, ruleRole: 'body' as const, text: '獨立段落開頭。', pageNumber: 8, skipped: false, style: song },
    ];
    const pairs = selectCrossPageMergePairs(blocks);
    expect(pairs.map((p) => p.id)).toEqual(['b1|b2', 'b2|b3', 'b7|b8']);

    const doc = {
      ...parsePastedText('佔位文字', '跨頁測試'),
      blocks,
    };
    const { doc: mergedDoc, mergedCount } = applyAiMergeDecisions(
      doc,
      [
        { id: 'b1|b2', merge: true, confidence: 0.95 },
        { id: 'b2|b3', merge: true, confidence: 0.92 },
        { id: 'b7|b8', merge: false, confidence: 0.9 },
      ],
      'auto_per_sentence'
    );
    expect(mergedCount).toBe(2);
    const mergedB1 = mergedDoc.blocks.find((b) => b.id === 'b1');
    expect(mergedB1?.text).toBe('我們還沒有開始實行神命定的路。');
    expect(mergedB1?.mergeChecked).toBe(true);
    expect(mergedB1?.style?.weight).toBe(15);
    expect(mergedB1?.style?.gapBeforeRatio).toBe(1.5);
    expect(mergedB1?.style?.gapAfterRatio).toBe(1.8);
    expect(mergedDoc.blocks.find((b) => b.id === 'n1')?.role).toBe('noise');
    expect(mergedDoc.blocks.some((b) => b.id === 'b2' || b.id === 'b3')).toBe(false);
    expect(mergedDoc.blocks.find((b) => b.id === 'b7')?.text).toBe('未完成句尾');
    expect(mergedDoc.blocks.find((b) => b.id === 'b7')?.mergeChecked).toBe(true);
    // 已標記 mergeChecked 後再次篩選應為空
    expect(selectCrossPageMergePairs(mergedDoc.blocks)).toEqual([]);
  });

  it('PUA 補字後重跑結構化（保留手動覆寫並僅清除變動塊 aiChecked）且跨頁合併不限角色、異角色合併清 aiChecked', () => {
    const puaDoc = {
      ...parsePastedText('佔位', 'PUA 結構化'),
      category: 'prose' as const,
      blocks: [
        { id: 'u1', order: 0, role: 'heading' as const, ruleRole: 'body' as const, roleSource: 'user' as const, level: 2, levelSource: 'user' as const, text: '手動標題\uE5E3', pageNumber: 1, skipped: false, aiChecked: true },
        { id: 'p1', order: 1, role: 'body' as const, ruleRole: 'body' as const, text: '壹 計畫', pageNumber: 1, skipped: false, aiChecked: true },
        { id: 'p2', order: 2, role: 'body' as const, ruleRole: 'body' as const, text: '\uE5F0 目標', pageNumber: 1, skipped: false, aiChecked: true },
        { id: 'p3', order: 3, role: 'body' as const, ruleRole: 'body' as const, text: '未變動內文。', pageNumber: 1, skipped: false, aiChecked: true },
      ],
    };
    const mapped = applyGlyphMapToDocument(
      puaDoc,
      { '\uE5E3': '著', '\uE5F0': '參' },
      'auto_per_sentence'
    );
    expect(mapped.blocks.find((b) => b.id === 'u1')?.role).toBe('heading');
    expect(mapped.blocks.find((b) => b.id === 'u1')?.roleSource).toBe('user');
    expect(mapped.blocks.find((b) => b.id === 'u1')?.level).toBe(2);
    expect(mapped.blocks.find((b) => b.id === 'u1')?.aiChecked).toBeUndefined();
    expect(mapped.blocks.find((b) => b.id === 'p2')?.role).toBe('numbered');
    expect(mapped.blocks.find((b) => b.id === 'p2')?.aiChecked).toBeUndefined();
    expect(mapped.blocks.find((b) => b.id === 'p3')?.aiChecked).toBe(true);

    const style = { fontSize: 14, isBold: false, fontFamily: 'Song', weight: 10 };
    const crossDoc = {
      ...parsePastedText('佔位', '異角色跨頁'),
      blocks: [
        { id: 'c1', order: 0, role: 'body' as const, ruleRole: 'body' as const, text: '（羅五', pageNumber: 1, skipped: false, aiChecked: true, style },
        { id: 'c2', order: 1, role: 'numbered' as const, ruleRole: 'numbered' as const, text: '一 1。）', pageNumber: 2, skipped: false, aiChecked: true, style },
      ],
    };
    expect(describeNextAiAction(crossDoc).mode).toBe('full');
    const pairs = selectCrossPageMergePairs(crossDoc.blocks);
    expect(pairs.map((p) => p.id)).toEqual(['c1|c2']);
    const { doc: merged } = applyAiMergeDecisions(
      crossDoc,
      [{ id: 'c1|c2', merge: true, confidence: 0.95 }],
      'auto_per_sentence'
    );
    expect(merged.blocks[0].role).toBe('body');
    expect(merged.blocks[0].text).toBe('（羅五一 1。）');
    expect(merged.blocks[0].aiChecked).toBeUndefined();
  });
});
