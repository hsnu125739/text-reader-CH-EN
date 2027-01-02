// S10 測試依模組拆分（P27）：原 core.test.ts 之「特徵、信心與範本（features / confidence / templates）」部分，
// it 內容逐字搬移、未改斷言。
import { describe, expect, it } from 'vitest';
import {
  CURRENT_PIPELINE_VERSION,
  type BlockRole,
} from '@reader/shared';
import {
  DEFAULT_SETTINGS,
} from '../src/types/settings';
import {
  expandBibleReferencesForSpeech,
} from '../src/domain/bible';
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
  getRulesForCategory,
  type BlockRule,
} from '../src/core/rule-registry';
import { analyzeDocumentStructure } from '../src/core/structure/hierarchy';
import { fillSettingsDefaults } from '../src/adapters/db';
import { buildPdfBytes } from './pdf-builder';
import {
  parseLocalFile,
  parsePastedText,
} from '../src/app/orchestrator';
import {
  selectBlocksForAiClean,
} from '../src/core/ai-decisions';
import {
  reanalyzeDocument,
  recordUserOverride,
} from '../src/core/reanalyze';
import {
  extractUrlTemplateSignature,
  invalidateTemplateOnUserOverride,
  matchTemplate,
  recordTemplateObservation,
} from '../src/core/templates';
import {
  getApplicableReadingOptions,
  renderDocumentScript,
} from '../src/core/speech';

describe('特徵、信心與範本（features / confidence / templates）', () => {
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
      i === 0 ? { ...b, role: 'heading' as const, ruleRole: 'heading' as const, level: 2, ruleLevel: 2, flags: ['heading_too_long' as const] } : b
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

  it('P6 更細區塊角色（verse / caption / sidenote / meta / toc）、管線版本 1（S2 重起）與中英第二聲線／範本開關', () => {
    expect(CURRENT_PIPELINE_VERSION).toBe(1); // S2 三版號從 1 重起
    expect(DEFAULT_SETTINGS.zhDialogueVoiceName).toBe('');
    expect(DEFAULT_SETTINGS.enDialogueVoiceName).toBe('');
    expect(DEFAULT_SETTINGS.templateFingerprintEnabled).toBe(true);
    const defaultMigrated = fillSettingsDefaults({ skipBibleCitations: false });
    expect(defaultMigrated.zhDialogueVoiceName).toBe('');
    expect(defaultMigrated.enDialogueVoiceName).toBe('');
    expect(defaultMigrated.templateFingerprintEnabled).toBe(true);
    // S2 乾淨重設不遷移舊 dialogueVoiceName 欄位（Q-14），缺省補空字串
    const legacyZh = fillSettingsDefaults({} as Parameters<typeof fillSettingsDefaults>[0]);
    expect(legacyZh.zhDialogueVoiceName).toBe('');
    expect(legacyZh.enDialogueVoiceName).toBe('');
    expect(fillSettingsDefaults({ templateFingerprintEnabled: false }).templateFingerprintEnabled).toBe(false);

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
      ['heading', false, '第一章 總覽'], // F2 章節編號升 heading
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
});
