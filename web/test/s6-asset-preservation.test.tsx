/**
 * S6 資產保全測試（§6.3 清單逐項證據）：
 * - full 重新分析保留清單（glyph/AI 狀態/aiPreviewCache/sourceSha/進度錨點…）
 * - overrides 未命中全進 unmatched＋UI 提示
 * - AI 決策完全一致保留 C-169（重複區塊、合併整組、歧義不套、位置/全文嚴格）
 * - speech 重合成原則 C-170（只預跑定位後 N 句、失效預跑中止、錨點重新定位）
 * - categorySource user/specified 不被覆蓋、previousSnapshot 保留與還原
 * fake 分類/合成，不真打 AI/TTS、不用通行碼。
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import type { DocumentRecord, TextBlock } from '@reader/shared';
import { ReaderNotices } from '../src/components/reader/ReaderToolbar';
import {
  parsePastedText,
} from '../src/app/orchestrator';
import {
  applyGlyphMapToDocument,
} from '../src/core/rebuild';
import { ReaderPlayer, type PlayerState } from '../src/core/player';
import { planPrefetchIndices, type PlayerAdapters, type PlayerAudioElement } from '../src/core/player/synthesis';
import {
  applyOverridesToBlocks,
  buildSourceBlobRecord,
  reanalyzeDocument,
  restorePreviousSnapshot,
} from '../src/core/reanalyze';
import { carryAiDecisionsExact, describeNextAiAction } from '../src/core/ai-decisions';
import { deriveProgressAnchor } from '../src/domain/progress-anchor';
import { DEFAULT_SETTINGS } from '../src/types/settings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PUA = '\uE000';

function block(partial: Partial<TextBlock> & Pick<TextBlock, 'id' | 'text'>): TextBlock {
  return { order: 0, role: 'body', ruleRole: 'body', skipped: false, ...partial };
}

describe('S6 C-169 AI 決策完全一致保留', () => {
  it('位置＋正規化全文＋重複序號全同才套；空白差異正規化後一致', () => {
    const oldBlocks = [
      block({ id: 'o1', order: 0, pageNumber: 1, text: '重複 段落', role: 'quote', roleSource: 'ai', roleConfidence: 0.9, aiChecked: true }),
      block({ id: 'o2', order: 1, pageNumber: 1, text: '重複段落', role: 'noise', skipped: true, roleSource: 'ai', aiChecked: true }),
      block({ id: 'o3', order: 2, pageNumber: 2, text: '另一頁的段落。', role: 'quote', roleSource: 'ai', aiChecked: true }),
    ];
    const newBlocks = [
      block({ id: 'n1', order: 0, pageNumber: 1, text: '重複段落' }),
      block({ id: 'n2', order: 1, pageNumber: 1, text: '重複　段落' }),
      // 同文但頁碼不同（位置不一致）→ 不套
      block({ id: 'n3', order: 2, pageNumber: 3, text: '另一頁的段落。' }),
    ];
    const res = carryAiDecisionsExact(oldBlocks, newBlocks);
    expect(res.carriedCount).toBe(2);
    expect(res.droppedCount).toBe(1);
    // 重複序號對應：第一筆 quote、第二筆 noise，不互換
    expect(res.blocks[0].role).toBe('quote');
    expect(res.blocks[0].roleConfidence).toBe(0.9);
    expect(res.blocks[1].role).toBe('noise');
    expect(res.blocks[1].skipped).toBe(true);
    expect(res.blocks[2].roleSource).toBeUndefined();
    expect(res.blocks[2].aiChecked).toBeUndefined();
  });

  it('重複次數不一致＝歧義，整組不套', () => {
    const oldBlocks = [
      block({ id: 'o1', pageNumber: 1, text: '相同文字', role: 'quote', roleSource: 'ai', aiChecked: true }),
      block({ id: 'o2', pageNumber: 1, text: '相同文字', role: 'noise', skipped: true, roleSource: 'ai', aiChecked: true }),
    ];
    const newBlocks = [block({ id: 'n1', pageNumber: 1, text: '相同文字' })];
    const res = carryAiDecisionsExact(oldBlocks, newBlocks);
    expect(res.carriedCount).toBe(0);
    expect(res.droppedCount).toBe(2);
    expect(res.blocks[0].aiChecked).toBeUndefined();
  });

  it('全文一字不同不套；user 區塊不攜帶；AI flags/level 攜帶', () => {
    const oldBlocks = [
      block({ id: 'o1', order: 0, pageNumber: 1, text: '標題文字', role: 'heading', ruleRole: 'body', level: 2, ruleLevel: 1, levelSource: 'ai', levelConfidence: 0.8, roleSource: 'ai', aiChecked: true, flags: ['none_answer'] }),
      block({ id: 'o2', order: 1, pageNumber: 1, text: '使用者確認的段落。', role: 'quote', roleSource: 'user', aiChecked: true }),
      block({ id: 'o3', order: 2, pageNumber: 1, text: '舊版文字內容。', role: 'quote', roleSource: 'ai', aiChecked: true }),
    ];
    const newBlocks = [
      block({ id: 'n1', order: 0, pageNumber: 1, text: '標題文字' }),
      block({ id: 'n2', order: 1, pageNumber: 1, text: '使用者確認的段落。' }),
      block({ id: 'n3', order: 2, pageNumber: 1, text: '新版文字內容。' }),
    ];
    const res = carryAiDecisionsExact(oldBlocks, newBlocks);
    expect(res.carriedCount).toBe(1);
    expect(res.blocks[0].role).toBe('heading');
    expect(res.blocks[0].level).toBe(2);
    expect(res.blocks[0].levelSource).toBe('ai');
    expect(res.blocks[0].flags).toContain('none_answer');
    expect(res.blocks[1].roleSource).toBeUndefined();
    expect(res.blocks[2].aiChecked).toBeUndefined();
  });

  it('合併整組一致：組成序列重新合併攜帶；部分不一致不套', () => {
    const oldMerged = block({
      id: 'o1', order: 0, pageNumber: 1, text: '跨頁段落的前半與後半接續。',
      role: 'body', roleSource: 'ai', aiChecked: true, mergeChecked: true,
    });
    const constituents = [
      block({ id: 'n1', order: 0, pageNumber: 1, text: '跨頁段落的前半' }),
      block({ id: 'n2', order: 1, pageNumber: 2, text: '與後半接續。' }),
      block({ id: 'n3', order: 2, pageNumber: 2, text: '下一段。' }),
    ];
    const res = carryAiDecisionsExact([oldMerged], constituents);
    expect(res.carriedCount).toBe(1);
    expect(res.mergedGroupCount).toBe(1);
    expect(res.blocks).toHaveLength(2);
    expect(res.blocks[0].text).toBe('跨頁段落的前半與後半接續。');
    expect(res.blocks[0].mergeChecked).toBe(true);
    expect(res.blocks[0].aiChecked).toBe(true);

    // 後半文字已變 → 整組不一致，不合併、不攜帶，組成留待補跑
    const changed = [
      constituents[0],
      block({ id: 'n2', order: 1, pageNumber: 2, text: '與改過的後半。' }),
    ];
    const res2 = carryAiDecisionsExact([oldMerged], changed);
    expect(res2.carriedCount).toBe(0);
    expect(res2.droppedCount).toBe(1);
    expect(res2.blocks).toHaveLength(2);
    expect(res2.blocks[0].mergeChecked).toBeUndefined();
  });

  it('合併組成有兩種方式＝歧義不套；組成被完全一致占用不套', () => {
    const oldMerged = block({
      id: 'o1', order: 0, pageNumber: 1, text: '甲乙',
      roleSource: 'ai', aiChecked: true, mergeChecked: true,
    });
    const ambiguous = [
      block({ id: 'n1', order: 0, pageNumber: 1, text: '甲' }),
      block({ id: 'n2', order: 1, pageNumber: 2, text: '乙' }),
      block({ id: 'n3', order: 2, pageNumber: 1, text: '甲' }),
      block({ id: 'n4', order: 3, pageNumber: 2, text: '乙' }),
    ];
    const res = carryAiDecisionsExact([oldMerged], ambiguous);
    expect(res.carriedCount).toBe(0);
    expect(res.blocks).toHaveLength(4);

    // 組成第一塊已被另一舊區塊完全一致占用 → 整組不一致
    const oldSingle = block({ id: 'o0', order: 0, pageNumber: 1, text: '甲', role: 'quote', roleSource: 'ai', aiChecked: true });
    const res2 = carryAiDecisionsExact(
      [oldSingle, oldMerged],
      [ambiguous[0], ambiguous[1]],
    );
    expect(res2.mergedGroupCount).toBe(0);
    expect(res2.blocks).toHaveLength(2);
    expect(res2.blocks[0].role).toBe('quote');
  });

  it('mergeChecked 需配對下一塊亦完全一致才攜帶，否則留待重判', () => {
    const oldBlocks = [
      block({ id: 'o1', order: 0, pageNumber: 1, text: '段落前半未完', aiChecked: true, mergeChecked: true }),
      block({ id: 'o2', order: 1, pageNumber: 2, text: '舊的後半。', aiChecked: true }),
    ];
    const newBlocks = [
      block({ id: 'n1', order: 0, pageNumber: 1, text: '段落前半未完' }),
      block({ id: 'n2', order: 1, pageNumber: 2, text: '新的後半。' }),
    ];
    const res = carryAiDecisionsExact(oldBlocks, newBlocks);
    expect(res.blocks[0].aiChecked).toBe(true);
    expect(res.blocks[0].mergeChecked).toBeUndefined();
  });
});

describe('S6 overrides 未命中全進 unmatched', () => {
  it('role/level/skipped/text 全欄位保留；前綴命中僅未轉移欄位進佇列', () => {
    const newBlocks = [
      block({ id: 'n1', order: 0, pageNumber: 1, text: '這是一段會被前綴命中的正文內容說明。' }),
    ];
    const overrides = [
      // 前綴命中：role/skipped 轉移，text 進佇列
      { anchor: '1|這是一段會被前綴命中的正文內容|0', role: 'quote' as const, skipped: true, text: '手改文字' },
      // 完全未命中：全欄位
      { anchor: '9|消失的段落開頭|0', role: 'heading' as const, level: 3, skipped: true, text: '消失段落的手改' },
      // 完全未命中且只有 role/skipped（舊行為靜默丟失）
      { anchor: '9|另一消失段落|0', role: 'noise' as const, skipped: false },
    ];
    const { blocks, unmatchedOverrides } = applyOverridesToBlocks(newBlocks, overrides);
    expect(blocks[0].role).toBe('quote');
    expect(blocks[0].skipped).toBe(true);
    expect(unmatchedOverrides).toHaveLength(3);
    expect(unmatchedOverrides[0]).toMatchObject({ text: '手改文字' });
    expect(unmatchedOverrides[0].role).toBeUndefined();
    expect(unmatchedOverrides[1]).toMatchObject({ role: 'heading', level: 3, skipped: true, text: '消失段落的手改' });
    expect(unmatchedOverrides[2]).toMatchObject({ role: 'noise', skipped: false });
  });

  it('level 套不進非標題區塊時進 unmatched，不靜默丟失', () => {
    const newBlocks = [block({ id: 'n1', order: 0, pageNumber: 1, text: '一般正文段落。' })];
    const { unmatchedOverrides } = applyOverridesToBlocks(newBlocks, [
      { anchor: '1|一般正文段落。|0', level: 2 },
    ]);
    expect(unmatchedOverrides).toHaveLength(1);
    expect(unmatchedOverrides[0].level).toBe(2);
  });

  it('unmatched UI 提示顯示非文字修正說明', async () => {
    const doc = {
      id: 'd1', title: 't', sourceFormat: 'paste', detectedLayout: 'horizontal',
      category: 'prose', primaryLang: 'zh', blocks: [], sentences: [],
      lastSentenceIndex: 0, totalEstimatedSeconds: 0, aiCleaned: false,
      createdAt: '', updatedAt: '',
      unmatchedOverrides: [
        { anchor: '9|消失段落|0', preview: '消失段落', role: 'heading', level: 3, skipped: true },
      ],
    } as unknown as DocumentRecord;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <ReaderNotices
          doc={doc}
          mode={{ kind: 'read' }}
          ai={{
            enabled: true, busy: false, notice: null,
            onDismissNotice: () => {}, onClean: () => false,
            onRestoreRules: () => {}, onRestorePreviousSnapshot: () => {},
            onDismissUnmatchedOverrides: () => {}, puaBusy: false, puaError: null,
          }}
        />,
      );
    });
    expect(container.textContent).toContain('1 筆手動修正未能自動對應');
    expect(container.textContent).toContain('角色改為 heading');
    expect(container.textContent).toContain('層級改為 3');
    expect(container.textContent).toContain('設為跳過朗讀');
    await act(async () => root.unmount());
    container.remove();
  });
});

describe('S6 full 重新分析資產全保留', () => {
  async function makeFixture() {
    const rawText = [
      `第一段含有造字${PUA}的正文內容，繼續說明。`,
      '第二段是一般正文，將被使用者改為引言。',
      '第三段交給 AI 整理並保留決策。',
    ].join('\n\n');
    const parsed = parsePastedText(rawText, '資產測試', { category: 'prose' });
    const glyphDoc = applyGlyphMapToDocument(parsed, { [PUA]: '龘' }, 'auto_per_sentence');
    const aiBlock = glyphDoc.blocks.find((b) => b.text.includes('第三段'))!;
    const userBlock = glyphDoc.blocks.find((b) => b.text.includes('第二段'))!;
    const blocks = glyphDoc.blocks.map((b) => {
      if (b.id === aiBlock.id) {
        return { ...b, role: 'quote' as const, roleSource: 'ai' as const, roleConfidence: 0.91, aiChecked: true };
      }
      return b;
    });
    // 舊文件另有已消失的 AI 區塊與未進 overrides 的 user 修正（聯集應捕捉）
    blocks.push(
      block({ id: 'gone-ai', order: 90, pageNumber: 99, text: '已消失的 AI 區塊。', role: 'quote', roleSource: 'ai', aiChecked: true, anchor: '99|已消失的AI區塊。|0' }),
      block({ id: 'gone-user', order: 91, pageNumber: 99, text: '已消失的使用者區塊。', role: 'heading', level: 2, roleSource: 'user', levelSource: 'user', anchor: '99|已消失的使用者區塊。|0' }),
    );
    const lastSentenceIndex = glyphDoc.sentences.length - 1;
    const doc: DocumentRecord = {
      ...glyphDoc,
      blocks,
      categorySource: 'specified',
      glyphSuggestions: { [PUA]: { best: '龘', alts: ['龍'] } },
      puaAutoPaused: true,
      puaBannerDismissedKey: 'dismissed-key',
      aiCleaned: true,
      aiAutoRan: true,
      aiAutoPaused: true,
      aiPreviewCache: { 'prose|body|短區塊': { role: 'noise', confidence: 0.95 } },
      sourceSha256: 'old-sha',
      sourceByteLength: 1234,
      sourceTotalUnits: 7,
      sourceRef: 'fixture-ref',
      fingerprintSignature: {
        sourceKind: 'url', name: 'fixture', signature: { hostname: 'example.com', pathPrefix: '/a' },
      },
      overrides: [
        { anchor: userBlock.anchor!, role: 'quote', skipped: false },
        { anchor: '9|消失段落開頭|0', role: 'noise', skipped: true, text: '消失的手改' },
      ],
      lastSentenceIndex,
      progressAnchor: deriveProgressAnchor(glyphDoc, lastSentenceIndex),
      segments: [{ index: 0, label: '段1', parseStatus: 'pending', blockCount: 0, sentenceCount: 0, sentenceStart: 0 }],
    };
    const source = await buildSourceBlobRecord(doc.id, 'paste', rawText, {});
    return { doc: { ...doc, sourceId: source.id }, source, rawText, lastSentenceText: glyphDoc.sentences[lastSentenceIndex].text };
  }

  it('保留清單逐項零差異、AI 完全一致攜帶、unmatched 全進佇列、進度錨點定位', async () => {
    const { doc, source, lastSentenceText } = await makeFixture();
    const classify = vi.fn(async () => ({ category: 'academic' as const, confidence: 0.99 }));
    const { doc: next, mode, assets } = await reanalyzeDocument(doc, source, {
      mixedLangMode: 'auto_per_sentence',
      classify,
    });
    expect(mode).toBe('full');
    // specified 受保護：不重跑分類、不被覆蓋
    expect(classify).not.toHaveBeenCalled();
    expect(next.category).toBe('prose');
    expect(next.categorySource).toBe('specified');

    // §6.3 保留清單逐項
    expect(next.glyphMap).toEqual(doc.glyphMap);
    expect(next.glyphSuggestions).toEqual(doc.glyphSuggestions);
    expect(next.puaAutoPaused).toBe(true);
    expect(next.puaBannerDismissedKey).toBe('dismissed-key');
    expect(next.aiAutoRan).toBe(true);
    expect(next.aiAutoPaused).toBe(true);
    expect(next.aiPreviewCache).toEqual(doc.aiPreviewCache);
    expect(next.sourceSha256).toBe(source.sha256);
    expect(next.sourceByteLength).toBe(source.byteLength);
    expect(next.sourceTotalUnits).toBe(7);
    expect(next.sourceRef).toBe('fixture-ref');
    expect(next.fingerprintSignature).toEqual(doc.fingerprintSignature);
    expect(next.createdAt).toBe(doc.createdAt);
    // full 重解析全文完成，分段 pending 消滅
    expect(next.segments).toBeUndefined();
    expect(next.title).toBe(doc.title);

    // glyph 重新套用且 rawText 可逆、anchor 以 raw 基準不漂移
    const glyphBlock = next.blocks.find((b) => b.text.includes('第一段'))!;
    expect(glyphBlock.text).toContain('龘');
    expect(glyphBlock.rawText).toContain(PUA);
    expect(glyphBlock.anchor).toContain(PUA);

    // AI 完全一致攜帶（第三段 quote/aiChecked/confidence），消失區塊計 dropped
    const aiNext = next.blocks.find((b) => b.text.includes('第三段'))!;
    expect(aiNext.role).toBe('quote');
    expect(aiNext.roleSource).toBe('ai');
    expect(aiNext.roleConfidence).toBe(0.91);
    expect(aiNext.aiChecked).toBe(true);
    expect(next.aiCleaned).toBe(true);
    expect(assets.aiCarriedCount).toBeGreaterThanOrEqual(1);
    expect(assets.aiDroppedCount).toBe(1);

    // user override 精準套回；未命中（含聯集捕捉的 gone-user）全進 unmatched
    const userNext = next.blocks.find((b) => b.text.includes('第二段'))!;
    expect(userNext.role).toBe('quote');
    expect(userNext.roleSource).toBe('user');
    expect(next.unmatchedOverrides).toHaveLength(2);
    expect(next.unmatchedOverrides).toContainEqual(
      expect.objectContaining({ role: 'noise', skipped: true, text: '消失的手改' }),
    );
    expect(next.unmatchedOverrides).toContainEqual(
      expect.objectContaining({ role: 'heading', level: 2 }),
    );
    expect(assets.unmatchedCount).toBe(2);
    // overrides 聯集持久化（gone-user 修正進 overrides，不只靠區塊欄位）
    expect(next.overrides?.some((o) => o.anchor.startsWith('99|'))).toBe(true);

    // 進度錨點保留且 index 定位到同一句
    expect(next.progressAnchor).toEqual(doc.progressAnchor);
    expect(next.sentences[next.lastSentenceIndex].text).toBe(lastSentenceText);

    // previousSnapshot 保留且還原 categorySource
    expect(next.previousSnapshot?.category).toBe('prose');
    expect(next.previousSnapshot?.categorySource).toBe('specified');
    const restored = restorePreviousSnapshot(next, 'auto_per_sentence');
    expect(restored.categorySource).toBe('specified');
    expect(restored.previousSnapshot).toBeUndefined();
  });

  it('categorySource=user 不被重解析覆蓋；明確改類別時 AI 不攜帶但快取/暫停保留', async () => {
    const { doc, source } = await makeFixture();
    const userDoc: DocumentRecord = { ...doc, category: 'academic', categorySource: 'user' };
    const classify = vi.fn(async () => ({ category: 'prose' as const, confidence: 0.9 }));
    const kept = await reanalyzeDocument(userDoc, source, {
      mixedLangMode: 'auto_per_sentence',
      classify,
    });
    expect(classify).not.toHaveBeenCalled();
    expect(kept.doc.category).toBe('academic');
    expect(kept.doc.categorySource).toBe('user');

    const changed = await reanalyzeDocument(doc, source, {
      category: 'academic',
      mixedLangMode: 'auto_per_sentence',
    });
    expect(changed.doc.category).toBe('academic');
    expect(changed.doc.categorySource).toBe('user');
    // 類別改變：AI 決策不攜帶（留待背景補跑），aiCleaned 歸零
    expect(changed.assets.aiCarriedCount).toBe(0);
    expect(changed.doc.aiCleaned).toBe(false);
    expect(changed.doc.blocks.some((b) => b.roleSource === 'ai')).toBe(false);
    // aiPreviewCache 依 category 分鍵保留、aiAutoPaused 使用者偏好保留
    expect(changed.doc.aiPreviewCache).toEqual(doc.aiPreviewCache);
    expect(changed.doc.aiAutoPaused).toBe(true);
    // 不一致區段可被背景補跑偵測（nextAiAction 非 done）
    expect(describeNextAiAction(changed.doc).mode).not.toBe('done');
  });

  it('計算失敗拋錯且原文件不動（先完整計算、最後單一交易寫入的前提）', async () => {
    const { doc } = await makeFixture();
    const before = JSON.stringify(doc);
    const badSource = await buildSourceBlobRecord(doc.id, 'txt', '', { fileName: 'empty.txt' });
    await expect(
      reanalyzeDocument(doc, badSource, { mixedLangMode: 'auto_per_sentence' }),
    ).rejects.toThrow();
    expect(JSON.stringify(doc)).toBe(before);
  });
});

describe('S6 rules_only 資產保留', () => {
  it('類別變更保留 aiPreviewCache/aiAutoPaused，unmatched 不被清除', async () => {
    const parsed = parsePastedText('第一段正文內容。\n\n第二段正文內容。', 't', { category: 'prose' });
    const doc: DocumentRecord = {
      ...parsed,
      aiCleaned: true,
      aiAutoPaused: true,
      aiPreviewCache: { 'prose|body|短': { role: 'noise' } },
      overrides: [{ anchor: '9|消失段落|0', role: 'noise', skipped: true }],
      blocks: parsed.blocks.map((b) => ({ ...b, aiChecked: true })),
    };
    const { doc: next, mode, assets } = await reanalyzeDocument(doc, undefined, {
      category: 'academic',
      mixedLangMode: 'auto_per_sentence',
    });
    expect(mode).toBe('rules_only');
    expect(next.aiPreviewCache).toEqual(doc.aiPreviewCache);
    expect(next.aiAutoPaused).toBe(true);
    expect(next.aiCleaned).toBe(false);
    expect(next.unmatchedOverrides).toHaveLength(1);
    expect(next.unmatchedOverrides?.[0]).toMatchObject({ role: 'noise', skipped: true });
    expect(assets.unmatchedCount).toBe(1);
    expect(next.previousSnapshot?.category).toBe('prose');
  });
});

describe('S6 C-170 speech 重合成原則', () => {
  it('只預跑定位後 N 句，永不含定位前', () => {
    expect(planPrefetchIndices(10, 4, 2)).toEqual([5, 6]);
    expect(planPrefetchIndices(10, 9, 2)).toEqual([]);
    expect(planPrefetchIndices(10, 0, 99)).toEqual([1, 2, 3]);
    expect(planPrefetchIndices(10, 4, 0)).toEqual([]);
  });

  it('文件更新使定位窗改變時中止失效預跑並依錨點重新定位；未改變不中止', async () => {
    class FakeAudio implements PlayerAudioElement {
      preload = 'auto'; playbackRate = 1; src = ''; ended = false;
      async play(): Promise<void> {}
      pause(): void {}
      addEventListener(): void {}
      removeEventListener(): void {}
    }
    const signals: AbortSignal[] = [];
    const adapters: PlayerAdapters = {
      synthesizeFn: async (req, signal) => {
        if (signal) signals.push(signal);
        // 預跑句合成掛起，模擬進行中的預跑（供中止斷言）
        if (req.content.includes('第三') || req.content.includes('第四')) {
          return new Promise(() => {});
        }
        return { blob: new Blob([req.content]), mimeType: 'audio/mpeg', charsCharged: 1, tierRemaining: 1 };
      },
      cacheStore: {
        get: async () => undefined,
        has: async () => false,
        put: async () => true,
      },
      createAudio: () => new FakeAudio(),
      createObjectURL: () => 'blob:x',
      revokeObjectURL: () => {},
      hashKey: async (input) => `k:${input}`,
      now: () => 0,
      setInterval: () => 1,
      clearInterval: () => {},
      mediaSession: null,
    };
    const states: PlayerState[] = [];
    const player = new ReaderPlayer(
      { ...DEFAULT_SETTINGS, ssmlEnabled: false, prefetchCount: 2 },
      (s) => states.push(s),
      () => {},
      undefined,
      adapters,
    );
    const mkDoc = (texts: string[], anchorBlock: string): DocumentRecord => ({
      id: 'd1', title: 't', sourceFormat: 'paste', detectedLayout: 'horizontal',
      category: 'prose', primaryLang: 'zh',
      blocks: texts.map((text, i) => block({ id: `b${i}`, order: i, text, anchor: `0|${text}|0` })),
      sentences: texts.map((text, i) => ({
        id: `s${i}`, blockId: `b${i}`, index: i, text, lang: 'zh' as const,
        role: 'body' as const, isBlockEnd: true, estimatedSeconds: 1,
      })),
      lastSentenceIndex: 1, totalEstimatedSeconds: 3, aiCleaned: false,
      createdAt: '', updatedAt: '',
      progressAnchor: deriveProgressAnchor(
        {
          blocks: texts.map((text, i) => block({ id: `b${i}`, order: i, text, anchor: `0|${text}|0` })),
          sentences: texts.map((text, i) => ({
            id: `s${i}`, blockId: `b${i}`, index: i, text, lang: 'zh' as const,
            role: 'body' as const, isBlockEnd: true, estimatedSeconds: 1,
          })),
        },
        texts.findIndex((t) => t === anchorBlock),
      ),
    });

    const doc1 = mkDoc(['第一句。', '第二句。', '第三句。', '第四句。'], '第二句。');
    player.setDocument(doc1);
    await player.playFrom(1);
    await new Promise((r) => setTimeout(r, 0)); // flush 預跑啟動的 microtask 鏈
    // 播放第二句＋預跑第三、四句（定位後 2 句，不含第一句）
    expect(signals.length).toBeGreaterThanOrEqual(1);
    const beforeSignals = [...signals];

    // 未改變的文件更新（同內容新物件）不中止
    player.setDocument(mkDoc(['第一句。', '第二句。', '第三句。', '第四句。'], '第二句。'));
    expect(beforeSignals.every((s) => !s.aborted)).toBe(true);

    // 播放中重新分析使定位窗改變 → 中止失效預跑合成（不浪費 TTS 額度）
    const docChanged = mkDoc(['第一句。', '第二句。', '改過的第三句。', '第四句。'], '第二句。');
    player.setDocument(docChanged);
    expect(beforeSignals.some((s) => s.aborted)).toBe(true);

    // 暫停後句子位移：錨點句移到 index 2，依語意錨點重新定位（不沿用舊 index）
    player.pause();
    const doc2 = mkDoc(['新增前言。', '第一句。', '第二句。', '改過的第三句。'], '第二句。');
    player.setDocument(doc2);
    expect(states[states.length - 1].currentIndex).toBe(2);

    // 當前句合成進行中（loading）文件更新使定位窗改變：退回 paused 不卡 loading
    void player.playFrom(3); // 改過的第三句合成掛起（fake 不因 abort reject，不 await）
    await new Promise((r) => setTimeout(r, 0));
    expect(states[states.length - 1].status.kind).toBe('loading');
    player.setDocument(mkDoc(['新增前言。', '第一句。', '第二句。', '又改的第三句。'], '第二句。'));
    expect(states[states.length - 1].status.kind).toBe('paused');
    player.destroy();
  });
});
