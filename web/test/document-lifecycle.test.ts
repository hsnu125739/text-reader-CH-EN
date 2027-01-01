// S10 測試依模組拆分（P27）：原 core.test.ts 之「文件生命週期（reanalyze / staged-loader / pua / 兩層模型）」部分，
// it 內容逐字搬移、未改斷言。
import { describe, expect, it } from 'vitest';
import {
  CURRENT_PIPELINE_VERSION,
} from '@reader/shared';
import {
  DEFAULT_SETTINGS,
} from '../src/types/settings';
import {
  deriveSummary,
  fillSettingsDefaults,
} from '../src/adapters/db';
import {
  buildSegmentMetasFromRanges,
  buildStagedSegmentMetas,
  computeSha256Hex,
  evictRawBuffer,
  getCachedRawBuffer,
  planEpubRanges,
  verifyAndCacheReupload,
} from '../src/core/staged-loader';
import { buildPdfBytes } from './pdf-builder';
import {
  loadPendingSegment,
  parseLocalFile,
  parsePastedText,
} from '../src/app/orchestrator';
import {
  applyGlyphMapToDocument,
} from '../src/core/rebuild';
import {
  applyOverridesToBlocks,
  assignBlockAnchors,
  buildSourceBlobRecord,
  reanalyzeDocument,
  recordUserOverride,
  restorePreviousSnapshot,
} from '../src/core/reanalyze';
import { renderSentenceScript } from '../src/core/speech/script';
import { resolveReadingProfile } from '../src/core/speech/options';
import {
  applyGlyphMapToBlocks,
  buildNumberedPuaContexts,
  collectPuaGlyphs,
  PUA_CHAR_RE,
} from '../src/core/pua';
import { buildSpeakingPayload } from '../src/core/speech/prepare';

describe('文件生命週期（reanalyze / staged-loader / pua / 兩層模型）', () => {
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

    // 4. fillSettingsDefaults 缺省 saveSourceLocally → 預設 true，已存 false 保留
    expect(fillSettingsDefaults({ skipBibleCitations: false }).saveSourceLocally).toBe(true);
    expect(fillSettingsDefaults({ saveSourceLocally: false }).saveSourceLocally).toBe(false);
  });

  it('S2 兩層模型：deriveSummary 剝離 blocks/sentences 與重資產，保留書架欄位', () => {
    const base = parsePastedText('短文。', '測試');
    const summary = deriveSummary(base);
    expect(summary).not.toHaveProperty('blocks');
    expect(summary).not.toHaveProperty('sentences');
    expect(summary.schemaVersion).toBe(2);
    expect(summary.totalSentencesCount).toBe(base.sentences.length);
    expect(summary.sentenceEstimatedSeconds).toEqual(
      base.sentences.map((sent) => sent.estimatedSeconds),
    );
    expect(summary.completeness).toBe('complete');
    expect(summary.title).toBe(base.title);

    // 長文件（150 blocks）摘要同樣輕量，不再有儲存分塊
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
    const pdfSummary = deriveSummary(pdfDoc);
    expect(pdfSummary).not.toHaveProperty('blocks');
    expect(pdfSummary.totalSentencesCount).toBe(150);
    expect(pdfSummary.sentenceEstimatedSeconds).toHaveLength(150);

    // 有 pending segment 時 completeness=partial，segments 中繼保留於摘要
    const partial = deriveSummary({
      ...pdfDoc,
      segments: [
        { index: 0, label: '第 1–100 頁', pageStart: 1, pageEnd: 100, parseStatus: 'parsed' as const, blockCount: 150, sentenceCount: 150, sentenceStart: 0 },
        { index: 1, label: '第 101–105 頁', pageStart: 101, pageEnd: 105, parseStatus: 'pending' as const, blockCount: 0, sentenceCount: 0, sentenceStart: 150 },
      ],
    });
    expect(partial.completeness).toBe('partial');
    expect(partial.segments?.map((seg) => seg.parseStatus)).toEqual(['parsed', 'pending']);
  });

  it('Phase 3 分段解析：PDF 固定 100 頁、EPUB 動態字數預算切段與 SHA-256 重傳核對', async () => {
    // buildStagedSegmentMetas (PDF 100 頁/段)
    const pdfMetas = buildStagedSegmentMetas('pdf', 208, { blockCount: 300, sentenceCount: 1900 });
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
    const epubMetas = buildSegmentMetasFromRanges('epub', epubRanges, { blockCount: 50, sentenceCount: 100 });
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

    expect(doc.segments?.length).toBe(2);
    expect(doc.segments?.map((c) => c.parseStatus)).toEqual(['parsed', 'pending']);
    expect(doc.sourceSha256).toBe(await computeSha256Hex(bytes));
    expect(doc.sourceTotalUnits).toBe(105);
    expect(doc.blocks.every((b) => (b.pageNumber ?? 0) <= 100)).toBe(true);
    expect(getCachedRawBuffer(doc.id)).toBeDefined();

    // 續載第 2 段（第 101–105 頁）：保留舊區塊 ID / 進度，新區塊前綴不撞 ID，句子 index 連續
    const withProgress = { ...doc, lastSentenceIndex: 2 };
    const cachedBuf = getCachedRawBuffer(doc.id)!;
    const { doc: afterChunk1, segmentPayload } = await loadPendingSegment(
      withProgress,
      cachedBuf,
      1,
      'auto_per_sentence'
    );
    expect(afterChunk1.lastSentenceIndex).toBe(2);
    expect(afterChunk1.segments?.map((c) => c.parseStatus)).toEqual(['parsed', 'parsed']);
    expect(segmentPayload.blocks.every((b) => b.id.startsWith('c1-'))).toBe(true);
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
    const rendered = renderSentenceScript(baseDoc.sentences[0], profile, { tier: 'wavenet', ssmlEnabled: true });
    expect(rendered.display).toBe('他說：\uE609我們\uE5E3實看見光。');
    expect(PUA_CHAR_RE.test(rendered.spoken)).toBe(false);
    expect(rendered.spoken).toBe('他說： 我們 實看見光。');

    const puaOnlyRendered = renderSentenceScript(baseDoc.sentences[1], profile, { tier: 'wavenet', ssmlEnabled: true });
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
});
