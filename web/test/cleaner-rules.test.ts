// S10 測試依模組拆分（P27）：原 core.test.ts 之「除噪與規則（cleaner / rule-registry / bible）」部分，
// it 內容逐字搬移、未改斷言。
import { describe, expect, it } from 'vitest';
import {
  collapseCjkSpaces,
  isAcademicMetadataNoise,
  isMusicalNotationNoise,
} from '../src/core/clean/predicates';
import { cleanTextForSpeech } from '../src/core/speech/speech-text';
import {
  expandBibleReferencesForSpeech,
  isCopyrightLineNoise,
  stripBibleCitationsForSpeech,
} from '../src/domain/bible';
import {
  detectBlockQualityFlags,
} from '../src/core/confidence';
import {
  detectDocumentFeatures,
  isValidBibleChapter,
} from '../src/core/features';
import {
  applyRulesForCategory,
  applyRulesWithContext,
  ensureBibleHeadingSpaces,
} from '../src/core/rule-registry';
import { buildSentencesFromBlocks } from '../src/core/sentences';
import { degradationToNotice } from '../src/app/notices';
import { analyzeDocumentStructure } from '../src/core/structure/hierarchy';
import { buildSpeakingPayload, prepareSentenceSpeech } from '../src/core/speech/prepare';

describe('除噪與規則（cleaner / rule-registry / bible）', () => {
  it('cleanTextForSpeech 移除長裸網址（>30 字）與註腳標記', () => {
    const raw =
      '請見研究報告[1]與附錄[註2]，詳情在 https://example.com/very/long/path/with/many/query?params=12345 說明。';
    const cleaned = cleanTextForSpeech(raw);
    expect(cleaned).not.toContain('[1]');
    expect(cleaned).not.toContain('[註2]');
    expect(cleaned).not.toContain('https://example.com/very/long');
    expect(cleaned).toContain('請見研究報告與附錄');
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
      { id: 'b-2', order: 1, role: 'body' as const, ruleRole: 'body' as const, text: '1=G 4/4', skipped: false },
      { id: 'b-3', order: 2, role: 'body' as const, ruleRole: 'body' as const, text: '神 渴 望', skipped: false },
      { id: 'b-4', order: 3, role: 'body' as const, ruleRole: 'body' as const, text: 'doi:10.1234/abc.2026', skipped: false },
      { id: 'b-5', order: 4, role: 'body' as const, ruleRole: 'body' as const, text: '• 第一項重點', skipped: false },
    ];

    // prose：僅通用規則，只有裝飾分隔線被跳過，調號／簡譜與其他專屬規則保留原樣
    const proseOut = applyRulesForCategory(blocks, 'prose');
    expect(proseOut[0].skipped).toBe(true);
    expect(proseOut[1].skipped).toBe(false);
    expect(proseOut[2].text).toBe('神 渴 望');
    expect(proseOut[3].skipped).toBe(false);
    expect(proseOut[4].text).toBe('• 第一項重點');

    // sheet_music：濾調號／簡譜 + 壓縮中文字間空白，不動 academic / slides
    const musicOut = applyRulesForCategory(blocks, 'sheet_music');
    expect(musicOut[1].skipped).toBe(true);
    expect(musicOut[2].text).toBe('神渴望');
    expect(musicOut[3].skipped).toBe(false);
    expect(musicOut[4].text).toBe('• 第一項重點');

    // academic：濾 DOI，不動調號 / 中文字間空白 / bullet
    expect(isAcademicMetadataNoise('doi:10.1234/abc.2026')).toBe(true);
    const acadOut = applyRulesForCategory(blocks, 'academic');
    expect(acadOut[1].skipped).toBe(false);
    expect(acadOut[2].text).toBe('神 渴 望');
    expect(acadOut[3].skipped).toBe(true);

    // slides：清除行首孤立符號，不動調號 / DOI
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

  it('F 類 P1：prose 夾頁詩歌兩層和弦濾噪（Tier 1＋Tier 2 同頁／±12 區塊窗），產出 0 句 en', () => {
    const mk = (id: string, order: number, text: string, pageNumber?: number) => ({
      id,
      order,
      role: 'body' as const,
      ruleRole: 'body' as const,
      text,
      skipped: false,
      ...(pageNumber !== undefined ? { pageNumber } : {}),
    });

    // 模擬職事文摘 prose 書冊中的夾頁詩歌：無小節線／無調號，修飾和弦與 C G F 同頁交錯
    const paged = applyRulesForCategory(
      [
        mk('p10-1', 0, '第十頁一般信息文章段落。', 10),
        mk('p11-1', 1, 'G D Em Bm', 11),
        mk('p11-2', 2, '神渴望進人裏，與人調和為一。', 11),
        mk('p11-3', 3, 'C G F', 11),
        mk('p11-4', 4, '永遠不分離。', 11),
        mk('p11-5', 5, 'Dm C G', 11),
        mk('p11-6', 6, 'D7', 11),
        mk('p11-alpha', 7, 'A B C', 11), // 連續字母序列即使在詩歌頁仍排除
        // 第 12 頁：每行僅 1 個修飾和弦，但同頁 >=2 行修飾和弦 → 啟動 Tier 2 抓 C G F
        mk('p12-1', 8, 'Dm C G', 12),
        mk('p12-2', 9, '另一首副歌歌詞。', 12),
        mk('p12-3', 10, 'Am F C', 12),
        mk('p12-4', 11, 'C G F', 12),
        // 第 13 頁：純正文頁無音樂證據，孤立純三和弦不誤殺
        mk('p13-1', 12, '第十三頁正文說明。', 13),
        mk('p13-2', 13, 'C G F', 13),
      ],
      'prose',
    );
    const byId = new Map(paged.map((b) => [b.id, b]));
    expect(byId.get('p10-1')?.skipped).toBe(false);
    expect(byId.get('p11-1')?.skipped).toBe(true);
    expect(byId.get('p11-2')?.skipped).toBe(false);
    expect(byId.get('p11-3')?.skipped).toBe(true);
    expect(byId.get('p11-4')?.skipped).toBe(false);
    expect(byId.get('p11-5')?.skipped).toBe(true);
    expect(byId.get('p11-6')?.skipped).toBe(true);
    expect(byId.get('p11-alpha')?.skipped).toBe(false);
    expect(byId.get('p12-1')?.skipped).toBe(true);
    expect(byId.get('p12-2')?.skipped).toBe(false);
    expect(byId.get('p12-3')?.skipped).toBe(true);
    expect(byId.get('p12-4')?.skipped).toBe(true);
    expect(byId.get('p13-2')?.skipped).toBe(false);

    // 第 11–12 頁經句切後 0 句 en，且歌詞完整保留
    const { sentences: hymnSentences } = buildSentencesFromBlocks(
      paged.filter((b) => (b.pageNumber === 11 || b.pageNumber === 12) && b.id !== 'p11-alpha'),
      'zh',
      'auto_per_sentence',
    );
    expect(hymnSentences.filter((s) => s.lang === 'en')).toHaveLength(0);
    expect(hymnSentences.map((s) => s.text).join('')).toContain('神渴望進人裏');
    expect(hymnSentences.map((s) => s.text).join('')).toContain('另一首副歌歌詞');

    // 無頁碼時使用 ±12 區塊視窗：距離 <=12 抓到、距離 >12 不誤殺
    const unpagedInput = [
      mk('u-tier1', 0, 'G D Em Bm'),
      mk('u-near', 1, 'C G F'),
      ...Array.from({ length: 14 }, (_, i) => mk(`u-pad-${i}`, i + 2, `一般正文第 ${i + 1} 段。`)),
      mk('u-far', 16, 'C G F'),
    ];
    const unpaged = applyRulesForCategory(unpagedInput, 'prose');
    expect(unpaged.find((b) => b.id === 'u-tier1')?.skipped).toBe(true);
    expect(unpaged.find((b) => b.id === 'u-near')?.skipped).toBe(true);
    expect(unpaged.find((b) => b.id === 'u-far')?.skipped).toBe(false);
  });

  it('F 類 P1 負例護欄：紙張／維生素／功能鍵／峰會／基因序列／選項／數字行／英文短句全不誤殺', () => {
    const negatives = [
      'A4 B5',
      'A3 A4 B4 B5',
      'B12 D3 E2',
      'F1 F2 F3',
      'G7 G20',
      'G A C T',
      'A C G T',
      'A B C',
      'A B C D',
      'C D E',
      '1 - 2',
      '(3) / (4)',
      '| 5 1 1 | 2. 2 1 |',
      '1=G 4/4',
      'G 大調 3/4',
      'A big dog',
      'Am I right?',
      'AM FM',
      'Am',
    ];
    const blocks = negatives.map((text, i) => ({
      id: `neg-${i}`,
      order: i,
      role: 'body' as const,
      ruleRole: 'body' as const,
      text,
      skipped: false,
      pageNumber: i + 1,
    }));
    const out = applyRulesForCategory(blocks, 'prose');
    for (const b of out) {
      expect(b.skipped, `誤殺負例：${b.text}`).toBe(false);
    }
  });

  it('F 類 P2：編碼亂碼（U+FFFD／控制字元／多套罕見 script 混雜）降 noise 並發非阻斷提示，不誤殺正當多語與 PUA', () => {
    const mk = (id: string, order: number, text: string, role: 'heading' | 'body' = 'heading') => ({
      id,
      order,
      role,
      ruleRole: role,
      text,
      skipped: false,
    });

    const garbledInputs = [
      mk('g-fffd', 0, '標題\uFFFD\uFFFD\uFFFD'),
      mk('g-ctrl', 1, '\u0007\u0008\u001b\u001f'),
      mk('g-soup', 2, '第1章 Жشथก'),
      mk('g-mix', 3, '\uFFFDЖش'),
    ];
    const safeInputs = [
      mk('s-greek', 4, '神學詞彙：λόγος 與 ἀγάπη'),
      mk('s-hebrew', 5, '希伯來文平安：שָׁלוֹם'),
      mk('s-kana', 6, '日文假名：ひらがな與カタカナ'),
      mk('s-hangul', 7, '韓文標題：한글 제목'),
      mk('s-latin-accent', 8, 'Café Über Émile naïve résumé'),
      mk('s-bopomofo', 9, '注音標示：ㄅㄆㄇㄈ'),
      mk('s-math', 10, '公式 α + β = Σ'),
      mk('s-cyrillic-only', 11, 'Привет мир'),
      mk('s-arabic-only', 12, 'مرحبا بالعالم'),
      mk('s-pua', 13, '含造字\uE000\uE001須保留走 PUA 流程'),
      mk('s-single-fffd', 14, '這是一段很長的可讀正文，中間僅偶發一個\uFFFD字元，不應整段被標記略過。', 'body'),
      mk('s-linguistics', 15, '例如俄文 Д 與阿拉伯文 ب 的發音差異說明。', 'body'),
    ];

    const res = applyRulesWithContext([...garbledInputs, ...safeInputs], {
      category: 'prose',
      features: [],
    });
    const byId = new Map(res.blocks.map((b) => [b.id, b]));

    for (const g of garbledInputs) {
      expect(byId.get(g.id)?.role, g.id).toBe('noise');
      expect(byId.get(g.id)?.skipped, g.id).toBe(true);
    }
    for (const s of safeInputs) {
      expect(byId.get(s.id)?.skipped, `誤殺正當內容：${s.text}`).toBe(false);
    }

    // 非阻斷提示通過 notices.ts 可見化通道
    const garbledDeg = res.degradations.find((d) => d.code === 'GARBLED_TEXT_SKIPPED');
    expect(garbledDeg).toBeDefined();
    expect(garbledDeg?.message).toContain('4');
    const notice = degradationToNotice(garbledDeg!);
    expect(notice).toEqual({
      kind: 'rule',
      code: 'GARBLED_TEXT_SKIPPED',
      message: garbledDeg!.message,
    });
  });
});
