import { describe, expect, it } from 'vitest';
import type { TextBlock } from '@reader/shared';
import { applyRulesForBlocksByPage } from '../src/core/rule-registry';
import {
  analyzeNumberingHierarchy,
  assignHeadingLevels,
  inferNumberingHierarchy,
  isFakeHeading,
  selectNumberingGroupSamples,
} from '../src/core/structure/hierarchy';
import {
  computeIndentSlot,
  detectNumberings,
  normalizeBulletChar,
  type NumberingInputItem,
} from '../src/core/structure/numbering';

describe('M1 通用編號辨認引擎（numbering.ts）', () => {
  it('行首縮排槽位量化與 Symbol/Wingdings 私用區符號映射', () => {
    expect(computeIndentSlot('正文')).toEqual({ leadingLen: 0, indentSlot: 0 });
    expect(computeIndentSlot('  正文')).toEqual({ leadingLen: 2, indentSlot: 1 });
    expect(computeIndentSlot('　　正文')).toEqual({ leadingLen: 2, indentSlot: 2 });
    expect(computeIndentSlot('\t正文')).toEqual({ leadingLen: 1, indentSlot: 2 });
    expect(computeIndentSlot('   正文')).toEqual({ leadingLen: 3, indentSlot: 2 });

    expect(normalizeBulletChar('\uF0B7')).toBe('•');
    expect(normalizeBulletChar('\uF0A7')).toBe('▪');
    expect(normalizeBulletChar('\uF06E')).toBe('■');
    expect(normalizeBulletChar('\uF06F')).toBe('○');
    expect(normalizeBulletChar('\uF076')).toBe('◆');
    expect(normalizeBulletChar('\uF0FC')).toBe('✓');
    expect(normalizeBulletChar('\uF099')).toBe('•'); // 未知 PUA 統一歸為 •
  });

  it('路徑 A：原生清單優先於手打解析，忽略空白項目，並追蹤 ilvl 下層重置與區間編號', () => {
    const items: NumberingInputItem[] = [
      {
        text: '   ',
        hint: { nativeList: { numId: '10', ilvl: 0, numFmt: 'decimal', lvlText: '%1.', isMultiLevel: true } },
      },
      {
        text: '1. 即使文字像手打仍走原生',
        hint: { nativeList: { numId: '10', ilvl: 0, numFmt: 'decimal', lvlText: '%1.', isMultiLevel: true } },
      },
      {
        text: '子項甲',
        hint: { nativeList: { numId: '10', ilvl: 1, numFmt: 'lowerLetter', lvlText: '%2.', isMultiLevel: true } },
      },
      {
        text: '子項乙',
        hint: { nativeList: { numId: '10', ilvl: 1, numFmt: 'lowerLetter', lvlText: '%2.', isMultiLevel: true } },
      },
      {
        text: '第二大項',
        hint: { nativeList: { numId: '10', ilvl: 0, numFmt: 'decimal', lvlText: '%1.', isMultiLevel: true } },
      },
      {
        text: '重新起算子項',
        hint: { nativeList: { numId: '10', ilvl: 1, numFmt: 'lowerLetter', lvlText: '%2.', isMultiLevel: true } },
      },
    ];

    const nums = detectNumberings(items, 'prose');
    expect(nums.map((n) => (n ? [n.source, n.value, n.interval] : null))).toEqual([
      null,
      ['native', 1, 1],
      ['native', 1, 1],
      ['native', 2, 1],
      ['native', 2, 1],
      ['native', 1, 2],
    ]);
  });

  it('bible_outline：正確識別 壹/一/2./a. 四層編號，並擋下續行、小數、縮寫、千分位與偽中文數字誤判', () => {
    const items: NumberingInputItem[] = [
      { text: '壹 彼前一章啟示三一神奮力作工：' },
      { text: '一 三一神經過了一個過程：' },
      { text: '2.彼前一章二十節說，基督被豫先知道、被豫定。' },
      { text: 'a.基督在創立世界以前豫先被神知道，意思是祂被神豫定——20節。' },
      { text: '二，以全形逗點切割的中點標題。' },
      { text: '三,以半形逗點切割的中點標題。' },
      // 應排除的邊界案例
      { text: '一切點，都是我們法理救贖的一部分。', hint: { isContinuingLine: true } },
      { text: '一，就必須接納所有在基督裏的眾信徒。', hint: { isContinuingLine: true } },
      { text: '3.14 是圓周率的近似值。' },
      { text: '1,000 個聖徒聚集在一起。' },
      { text: 'e.g. 這是英文縮寫範例。' },
      { text: 'a.m. 上午時間標記。' },
      { text: 'x.com 網址前綴不應當編號。' },
      { text: '1.甲' }, // 剩餘有效內文 < 2 字
      { text: '週 一' }, // 星期標記
      { text: '一一、不可將逐位中文當作十一。' },
      { text: '一二 不可將逐位中文當作十二。' },
      { text: '第一一章 不可將逐位中文當作第十一章。' },
    ];

    const nums = detectNumberings(items, 'bible_outline');
    expect(nums.slice(0, 6).map((n) => [n?.tokenType, n?.rawToken, n?.delimClass, n?.value])).toEqual([
      ['CJK_UPPER', '壹', 'space1', 1],
      ['CJK_LOWER', '一', 'space1', 1],
      ['DECIMAL', '2', 'dot', 2],
      ['ALPHA_LOWER', 'a', 'dot', 1],
      ['CJK_LOWER', '二', 'comma', 2],
      ['CJK_LOWER', '三', 'comma', 3],
    ]);
    expect(nums.slice(6)).toEqual(new Array(12).fill(null));
  });

  it('括號後接全形頓號／句點會納入 prefixLen，避免誤算有效內文長度', () => {
    const items: NumberingInputItem[] = [
      { text: '（一）、前言說明文字' },
      { text: '（二）、甲' }, // 扣除頓號後僅 1 字
    ];
    const nums = detectNumberings(items, 'prose');
    expect(nums[0]?.prefixLen).toBe(4);
    expect(items[0].text.slice(nums[0]!.prefixLen)).toBe('前言說明文字');
    expect(nums[1]).toBeNull();
  });

  it('規則 b：段內同類接續排除（含 h.→i. 行內列舉），但略過成對引號／方括號內容', () => {
    const items: NumberingInputItem[] = [
      { text: '1. 甲方案 2. 乙方案 都是可行選擇。' },
      { text: '（一）第一點 （二）第二點 一起說明。' },
      { text: 'h. 甲方案 i. 乙方案 屬於行內列舉。' },
      { text: '一、主說：「二、神在起初創造天地。」' },
      { text: '2. 獨立條目內容包含「3. 引文內數字」不應排除。' },
      { text: '3. 獨立條目內容包含“4. 雙引號內數字”不應排除。' },
    ];

    const nums = detectNumberings(items, 'prose');
    expect(nums[0]).toBeNull();
    expect(nums[1]).toBeNull();
    expect(nums[2]).toBeNull();
    expect(nums[3]?.tokenType).toBe('CJK_LOWER');
    expect(nums[4]?.tokenType).toBe('DECIMAL');
    expect(nums[5]?.tokenType).toBe('DECIMAL');
  });

  it('羅馬數字 vs 英文字母歧義消解（含穿插 skip 區塊仍維持 h.→i. 連貫）', () => {
    const items: NumberingInputItem[] = [
      { text: 'h. 第八項英文字母條目。' },
      { text: '彼前一 3 經文附行', skip: true },
      { text: 'i. 接在 h. 後方應改判為英文字母第九項。' },
      { text: 'j. 第十項英文字母條目。' },
      { text: 'I. 獨立大寫羅馬數字第一項。' },
      { text: 'II. 大寫羅馬數字第二項。' },
      { text: 'iiii. 非規範羅馬數字應排除。' },
    ];

    const nums = detectNumberings(items, 'prose');
    expect(nums.map((n) => (n ? [n.tokenType, n.value] : null))).toEqual([
      ['ALPHA_LOWER', 8],
      null,
      ['ALPHA_LOWER', 9],
      ['ALPHA_LOWER', 10],
      ['ROMAN_UPPER', 1],
      ['ROMAN_UPPER', 2],
      null,
    ]);
  });

  it('規則 7：弱佔位（單半形空白／分隔型符號）孤立時淘汰，形成接續鏈時保留', () => {
    const items: NumberingInputItem[] = [
      { text: '1 個人走在安靜的街道上。' }, // 孤立弱佔位
      { text: '1. 強佔位邊界切開兩段。' }, // 強佔位阻斷
      { text: 'a 第一個英文字母條目。' },
      { text: 'b 第二個英文字母條目。' },
      { text: '- 第一個破折號項目。' },
      { text: '- 第二個破折號項目。' },
      { text: '*這是強調文字* 不是清單。' },
      { text: '-5 度是很低的氣溫。' },
    ];

    const nums = detectNumberings(items, 'prose');
    expect(nums.map((n) => (n ? [n.tokenType, n.rawToken] : null))).toEqual([
      null,
      ['DECIMAL', '1'],
      ['ALPHA_LOWER', 'a'],
      ['ALPHA_LOWER', 'b'],
      ['BULLET_OPEN', '-'],
      ['BULLET_OPEN', '-'],
      null,
      null,
    ]);
  });

  it('類別策略隔離：sheet_music 支援（副）且僅允許括號節次；prose 不誤抓（副）；slides 排除 2:7', () => {
    const songItems: NumberingInputItem[] = [
      { text: '（一）神渴望與人聯結為一。' },
      { text: '（副）哈利路亞讚美主。' },
      { text: '1. 不要誤抓一般數字。' },
      { text: '• 不要誤抓項目符號。' },
    ];
    const songNums = detectNumberings(songItems, 'sheet_music');
    expect(songNums.map((n) => (n ? [n.tokenType, n.rawToken] : null))).toEqual([
      ['CJK_LOWER', '一'],
      ['CHORUS', '副'],
      null,
      null,
    ]);

    expect(detectNumberings([{ text: '（副）總經理說明方案內容。' }], 'prose')).toEqual([null]);

    const slideItems: NumberingInputItem[] = [
      { text: '2:7 就生了頭胎的兒子。' },
      { text: '• 第一個簡報重點。' },
      { text: '○ 第二個次要重點。' },
    ];
    const slideNums = detectNumberings(slideItems, 'slides');
    expect(slideNums.map((n) => (n ? [n.tokenType, n.isBullet] : null))).toEqual([
      null,
      ['BULLET_SOLID', true],
      ['BULLET_OPEN', true],
    ]);
  });

  it('PDF leadingGapRatio > 0.5 時將單空白視為強佔位，避免單獨條目被規則 7 誤殺', () => {
    const items: NumberingInputItem[] = [
      { text: '一 單獨出現但具明確排版間距的綱目', hint: { leadingGapRatio: 0.75 } },
      { text: '一 沒有排版間距且孤立的散文行', hint: { leadingGapRatio: 0.04 } },
    ];
    const nums = detectNumberings(items, 'prose');
    expect(nums[0]?.tokenType).toBe('CJK_LOWER');
    expect(nums[1]).toBeNull();
  });
});

describe('M1 層次確認引擎（hierarchy.ts）', () => {
  it('標題層次確認：原生層級壓縮、視覺排序，且混合來源中字級大於書籤的無標記標題排在更上層', () => {
    const explicit = assignHeadingLevels([
      { index: 0, text: '章標題', hint: { explicitHeadingLevel: 2 } },
      { index: 1, text: '小標題', hint: { explicitHeadingLevel: 4 } },
    ]);
    expect([explicit.get(0), explicit.get(1)]).toEqual([1, 2]);

    const visual = assignHeadingLevels([
      { index: 0, text: '主標', hint: { fontSize: 18, alignment: 'center', isBold: true } },
      { index: 1, text: '副標一', hint: { fontSize: 14, alignment: 'left', isBold: true } },
      { index: 2, text: '副標二', hint: { fontSize: 14, alignment: 'left', isBold: true } },
      { index: 3, text: '細標', hint: { fontSize: 14, alignment: 'left', isBold: false } },
    ]);
    expect([visual.get(0), visual.get(1), visual.get(2), visual.get(3)]).toEqual([1, 2, 2, 3]);

    // 混合來源：同視覺樣式對齊書籤；大於書籤者排在書籤上方；小於者排在下方
    const mixed = assignHeadingLevels([
      { index: 0, text: '封面大標', hint: { fontSize: 22, alignment: 'center', isBold: true } },
      { index: 1, text: '書籤主標', hint: { explicitHeadingLevel: 1, fontSize: 16, alignment: 'center' } },
      { index: 2, text: '同級無書籤', hint: { fontSize: 16, alignment: 'center' } },
      { index: 3, text: '較小無書籤', hint: { fontSize: 13, alignment: 'left' } },
    ]);
    expect([mixed.get(0), mixed.get(1), mixed.get(2), mixed.get(3)]).toEqual([1, 2, 2, 3]);
  });

  it('4 層經文綱目（壹 → 一 → 1. → a.）靠遞增夾帶重置與中層阻斷清除精確分出 4 層', () => {
    const items: NumberingInputItem[] = [
      { text: '壹 大點一：' },
      { text: '一 中點一：' },
      { text: '1.小點一。' },
      { text: '2.小點二：' },
      { text: 'a.次小點一。' },
      { text: 'b.次小點二。' },
      { text: '二 中點二：' },
      { text: '1.小點一（被中點二重置）。' },
      { text: '2.小點二（被中點二重置）：' },
      { text: 'a.次小點一（被小點二重置）。' },
      { text: 'b.次小點二。' },
      { text: '貳 大點二：' },
      { text: '一 中點一（被大點二重置）：' },
      { text: '1.小點一。' },
      { text: 'a.次小點一。' },
    ];

    const { hierarchy: result } = analyzeNumberingHierarchy(items, 'bible_outline');
    expect(result.groups.length).toBe(4);
    expect(result.chains.length).toBe(1);
    expect(result.isolatedGroupIds).toEqual([]);
    expect(result.levels.get(0)).toBe(1); // 壹
    expect(result.levels.get(1)).toBe(2); // 一
    expect(result.levels.get(2)).toBe(3); // 1.
    expect(result.levels.get(4)).toBe(4); // a.
    expect(result.levels.get(11)).toBe(1); // 貳
    expect(result.levels.get(12)).toBe(2); // 一
    expect(result.levels.get(13)).toBe(3); // 1.
    expect(result.levels.get(14)).toBe(4); // a.
  });

  it('證據 3：多層數字語法深度（1. → 1.1 → 1.1.1）建立強邊並分層', () => {
    const items: NumberingInputItem[] = [
      { text: '1. 緒論說明。' },
      { text: '1.1 研究背景。' },
      { text: '1.1.1 歷史演進。' },
      { text: '1.2 研究動機。' },
      { text: '2. 方法設計。' },
    ];

    const { hierarchy: result } = analyzeNumberingHierarchy(items, 'academic');
    expect([0, 1, 2, 3, 4].map((i) => result.levels.get(i))).toEqual([1, 2, 3, 2, 1]);
  });

  it('證據 2：原生多層次清單與跳層步長保留（ilvl 0 → ilvl 2）', () => {
    const items: NumberingInputItem[] = [
      { text: '頂層甲', hint: { nativeList: { numId: '5', ilvl: 0, numFmt: 'decimal', lvlText: '%1.', isMultiLevel: true } } },
      { text: '跳層乙', hint: { nativeList: { numId: '5', ilvl: 2, numFmt: 'lowerLetter', lvlText: '%3.', isMultiLevel: true } } },
    ];
    const { hierarchy: result } = analyzeNumberingHierarchy(items, 'prose');
    expect([result.levels.get(0), result.levels.get(1)]).toEqual([1, 2]);
    expect(result.chains[0].steps).toEqual([1, 2]);
  });

  it('項目符號禁止成為有序編號的父層，無邊群組與同間隙多孤立群組依先驗權重保留區分', () => {
    const isolatedItems: NumberingInputItem[] = [
      { text: '• 項目符號一。' },
      { text: '• 項目符號二。' },
      { text: '壹 獨立大點標題。' },
      { text: '一 獨立中點標題。' },
      { text: '1. 獨立小點標題。' },
      { text: '（一）獨立括號條目。' },
    ];
    const { hierarchy: isoRes } = analyzeNumberingHierarchy(isolatedItems, 'bible_outline');
    expect([2, 3, 4, 5, 0].map((i) => isoRes.levels.get(i))).toEqual([1, 2, 3, 4, 5]);

    // 同一間隙（主鍊 壹→一 之下）同時存在 1. 與 a. 兩個孤立群組，不可壓成同一層
    const gapItems: NumberingInputItem[] = [
      { text: '壹 大點一' },
      { text: '一 中點一' },
      { text: '二 中點二' },
      { text: '貳 大點二' },
      { text: '一 中點一' },
      { text: '1. 孤立小點' },
      { text: 'a. 孤立次小點' },
    ];
    const { hierarchy: gapRes } = analyzeNumberingHierarchy(gapItems, 'bible_outline');
    expect([gapRes.levels.get(0), gapRes.levels.get(1), gapRes.levels.get(5), gapRes.levels.get(6)]).toEqual([
      1, 2, 3, 4,
    ]);
  });

  it('局部手打循環錯誤時由 DAG 移除最弱邊保持無環與主結構', () => {
    const items: NumberingInputItem[] = [
      { text: '一 中點一' },
      { text: '1. 小點一' },
      { text: '2. 小點二' },
      { text: '二 中點二' },
      { text: '1. 小點一' },
      { text: '2. 小點二' },
      { text: '三 中點三' },
      { text: '1. 小點一' },
      { text: '2. 小點二' },
      { text: '3. 小點三' },
      { text: '一 誤重置中點' },
    ];
    const { hierarchy: result } = analyzeNumberingHierarchy(items, 'bible_outline');
    expect([result.levels.get(0), result.levels.get(1)]).toEqual([1, 2]);
  });

  it('selectNumberingGroupSamples：方案一充分抽樣、單筆群組與超過 maxTotal 群組皆正確運作', () => {
    const items: NumberingInputItem[] = [];
    for (let m = 1; m <= 3; m++) {
      items.push({ text: `${['壹', '貳', '參'][m - 1]} 大點${m}` });
      for (let s = 1; s <= 15; s++) {
        items.push({ text: `${s}. 第${m}大點下的第${s}小點內容` });
      }
    }
    const { hierarchy: result } = analyzeNumberingHierarchy(items, 'bible_outline');
    const samples = selectNumberingGroupSamples(result.groups, 80);

    expect(samples.length).toBe(2);
    expect(samples[0].sampleIndices.length).toBe(3);
    expect(samples[1].sampleIndices.length).toBe(8);
    expect(samples[1].sampleIndices).toContain(1);
    expect(samples[1].sampleIndices).toContain(17);
    expect(samples[1].sampleIndices).toContain(33);
    expect(samples.reduce((sum, s) => sum + s.sampleIndices.length, 0)).toBeLessThanOrEqual(80);

    // 單筆群組與超過 maxTotal（85 群組、上限 80）
    const manyItems: NumberingInputItem[] = Array.from({ length: 85 }, (_, i) => ({
      text: `1. 獨立縮排群組${i}`,
      hint: { leftIndent: i * 2 },
    }));
    const { hierarchy: manyRes } = analyzeNumberingHierarchy(manyItems, 'prose');
    expect(manyRes.groups.length).toBe(85);
    const manySamples = selectNumberingGroupSamples(manyRes.groups, 80);
    expect(manySamples.length).toBe(85);
    expect(manySamples.reduce((sum, s) => sum + s.sampleIndices.length, 0)).toBe(80);
    expect(manySamples[0].sampleIndices.length).toBe(1);
    expect(manySamples[84].sampleIndices.length).toBe(0);

    // 保留直接呼叫 inferNumberingHierarchy([]) 的空陣列行為
    expect(inferNumberingHierarchy([]).groups).toEqual([]);
  });

  it('經文綱目實戰回歸：全形字母 ａ/ｂ/ｃ 辨認為 ALPHA_LOWER，句尾破折號聖經出處不誤觸發規則 b', () => {
    const items: NumberingInputItem[] = [
      { text: '一 主耶穌是榜樣—約六 57，賽七 14～15，二 16。' },
      { text: '四 彼得囑咐長老要作群羊的榜樣─五 1～3。' },
      { text: '7 使徒顧惜信徒—帖前二 7～ 8，參加四 19：' },
      { text: 'ａ 藉掩飾而貪婪，就是混亂或攙混神的話。' },
      { text: 'ｂ 也是為利假裝敬虔。' },
      { text: 'ｃ 我們能給主用多少在於動機。' },
    ];
    const parsed = detectNumberings(items, 'bible_outline');
    expect(parsed.map((p) => p?.tokenType)).toEqual([
      'CJK_LOWER',
      'CJK_LOWER',
      'DECIMAL',
      'ALPHA_LOWER',
      'ALPHA_LOWER',
      'ALPHA_LOWER',
    ]);
    expect(parsed.slice(3).map((p) => p?.value)).toEqual([1, 2, 3]);

    // 多破折號、一般行內破折號列舉、全形破折號出處、全形字母行內續號與 ｈ.→i. 歧義消解
    const edgeItems: NumberingInputItem[] = [
      { text: '一 前段—甲解釋—約三 16。' },
      { text: '二 前段－五 1～3。' },
      { text: '1. 甲方案—請見說明 2. 乙方案' },
      { text: 'ａ. 甲方案 ｂ. 乙方案' },
      { text: 'ｈ. 全形第八項。' },
      { text: 'i. 接在全形 ｈ. 後應改判為英文字母第九項。' },
    ];
    const edgeParsed = detectNumberings(edgeItems, 'bible_outline');
    expect(edgeParsed.map((p) => p?.tokenType ?? null)).toEqual([
      'CJK_LOWER',
      'CJK_LOWER',
      null,
      null,
      'ALPHA_LOWER',
      'ALPHA_LOWER',
    ]);
    expect(edgeParsed[5]?.value).toBe(9);
  });

  it('跨頁無點線目錄區段與網頁導覽列：目錄頁標記 toc 並於正文第一章重複時停止，導覽列標記 noise', () => {
    const mk = (id: string, text: string, pageNumber: number, role: TextBlock['role'] = 'heading'): TextBlock => ({
      id,
      order: 0,
      role,
      ruleRole: role,
      level: role === 'heading' ? 2 : undefined,
      ruleLevel: role === 'heading' ? 2 : undefined,
      text,
      pageNumber,
      skipped: false,
    });
    const raw: TextBlock[] = [
      mk('t0', '目录', 1),
      mk('t1', '南加州长老同工聚会', 1),
      mk('t2', '第一章 留在生命里并看见神经纶的异象，以蒙保守在主的恢复中', 1),
      mk('t3', '第十六章 借着在话里劳苦而预备自己为主说话，并借着迫切和不住地祷告', 1),
      mk('t4', '得着活力', 1, 'body'),
      mk('t5', '第十八章 供应主恢复主要项目的重点，认识自己，有活力，并且顾到基督', 2),
      mk('t6', '的身体', 2, 'body'),
      mk('t7', '第二十七章 有负担为着主的权益、建立活力排、并训练圣徒顾到召会的需', 2),
      mk('t8', '要', 2, 'body'),
      // 正文第 3 頁：第一章重複出現，必須立即停止目錄標記！
      mk('c1', '第一章 留在生命里并看见神经纶的异象，以蒙保守在主的恢复中', 3),
      mk('nav1', '回目錄 下一篇', 3, 'body'),
      mk('p1', '上一篇我們討論了生命的救恩。', 3, 'body'),
      mk('c2', '第二章 活力排的兴起', 9),
      mk('nav2', '上一篇 回目錄 下一篇', 9, 'body'),
    ];

    const out = applyRulesForBlocksByPage(raw, 'prose', { 1: 'prose', 2: 'prose', 3: 'prose', 9: 'prose' });
    const byId = new Map(out.map((b) => [b.id, b]));

    for (const id of ['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7', 't8']) {
      expect(byId.get(id)?.role).toBe('toc');
      expect(byId.get(id)?.skipped).toBe(true);
      expect(byId.get(id)?.level).toBeUndefined();
    }
    // 正文第一章、第二章與一般段落必須完整保留
    expect(byId.get('c1')?.role).toBe('heading');
    expect(byId.get('c1')?.skipped).toBe(false);
    expect(byId.get('p1')?.role).toBe('body');
    expect(byId.get('p1')?.skipped).toBe(false);
    expect(byId.get('c2')?.role).toBe('heading');
    expect(byId.get('c2')?.skipped).toBe(false);
    // 網頁導覽列必須標記 noise 並跳過
    expect(byId.get('nav1')?.role).toBe('noise');
    expect(byId.get('nav1')?.skipped).toBe(true);
    expect(byId.get('nav2')?.role).toBe('noise');
    expect(byId.get('nav2')?.skipped).toBe(true);
  });

  it('標題相似度分群＋DAG 分層＋上限 h6＋假標題過濾', () => {
    // 不同字型／顏色／2pt 微差縮排＋依字數微調的大字級篇名應聚成同一層 h1
    const levels = assignHeadingLevels([
      { index: 0, text: '篇名甲', hint: { fontSize: 56, alignment: 'left', isBold: true, fontFamily: 'fontA', color: '#4d4d4d', leftIndent: 8 } },
      { index: 1, text: '篇名乙', hint: { fontSize: 52, alignment: 'center', isBold: false, fontFamily: 'fontB', color: '#676767', leftIndent: 0 } },
      { index: 2, text: '篇名丙', hint: { fontSize: 47, alignment: 'left', isBold: true, fontFamily: 'fontC', color: '#4d4d4d', leftIndent: 28 } },
      { index: 3, text: '篇名丁', hint: { fontSize: 43, alignment: 'left', isBold: false, fontFamily: 'fontD', color: '#828282', leftIndent: 26 } },
      { index: 4, text: '方框標甲', hint: { fontSize: 27, alignment: 'center', isBold: false, fontFamily: 'fontE' } },
      { index: 5, text: '方框標乙', hint: { fontSize: 25.5, alignment: 'center', isBold: false, fontFamily: 'fontF' } },
      { index: 6, text: '文內小標甲', hint: { fontSize: 19.5, alignment: 'left', isBold: false, leftIndent: 14 } },
      { index: 7, text: '文內小標乙', hint: { fontSize: 19.5, alignment: 'left', isBold: false, leftIndent: 20 } },
    ]);
    expect([0, 1, 2, 3].map((i) => levels.get(i))).toEqual([1, 1, 1, 1]);
    expect([4, 5].map((i) => levels.get(i))).toEqual([2, 2]);
    expect([6, 7].map((i) => levels.get(i))).toEqual([3, 3]);

    // 超過 6 層的標題一律壓平為 h6
    const deep = assignHeadingLevels([
      { index: 0, text: 'H1', hint: { fontSize: 48 } },
      { index: 1, text: 'H2', hint: { fontSize: 38 } },
      { index: 2, text: 'H3', hint: { fontSize: 30 } },
      { index: 3, text: 'H4', hint: { fontSize: 24 } },
      { index: 4, text: 'H5', hint: { fontSize: 19 } },
      { index: 5, text: 'H6', hint: { fontSize: 15 } },
      { index: 6, text: 'H7', hint: { fontSize: 12 } },
      { index: 7, text: 'H8', hint: { fontSize: 9.5 } },
    ]);
    expect([0, 1, 2, 3, 4, 5, 6, 7].map((i) => deep.get(i))).toEqual([1, 2, 3, 4, 5, 6, 6, 6]);

    // 假標題過濾：純數字、單字亂碼裝飾、小於正文 95% 的標記；保留真實漢字與多字亂碼篇名
    expect(isFakeHeading('9 10', 15.5, 16)).toBe(true);
    expect(isFakeHeading('14 65', 14, 16)).toBe(true);
    expect(isFakeHeading('ۋ', 57, 17)).toBe(true);
    expect(isFakeHeading('3 D', 7, 17)).toBe(true);
    expect(isFakeHeading('序', 24, 16)).toBe(false);
    expect(isFakeHeading('ԧࣇ࡚۞ г', 54, 17)).toBe(false);
  });
});
