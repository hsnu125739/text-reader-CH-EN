// S10 測試依模組拆分（P27）：原 core.test.ts 之「AI 決策與管線（domain/ai-decisions / pipeline）」部分，
// it 內容逐字搬移、未改斷言。
import { describe, expect, it } from 'vitest';
import {
  getReviewQueueBlocks,
} from '../src/core/confidence';
import {
  parsePastedText,
  parsePastedTextAsync,
} from '../src/app/orchestrator';
import {
  applyGlyphMapToDocument,
  updateDocumentCategory,
} from '../src/core/rebuild';
import {
  applyAiDecisions,
  applyAiHierarchyDecisions,
  applyAiMergeDecisions,
  buildAiPreviewKey,
  describeNextAiAction,
  expandAiDecisions,
  restoreRuleRoles,
  selectAiWindow,
  selectBlocksForAiClean,
  selectBlocksForAiHierarchy,
  selectCrossPageMergePairs,
} from '../src/domain/ai-decisions';

describe('AI 決策與管線（domain/ai-decisions / pipeline）', () => {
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
