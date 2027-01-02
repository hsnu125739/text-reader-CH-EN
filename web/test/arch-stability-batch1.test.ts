import 'fake-indexeddb/auto';
import type { DocumentRecord, SentenceItem, TextBlock } from '@reader/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { documentStore, libraryStore } from '../src/adapters/db';
import { BackgroundTaskRunner } from '../src/app/background-tasks';
import { ReaderSessionController } from '../src/app/session';
import { applyAiMergeDecisions, carryAiDecisionsExact } from '../src/core/ai-decisions';
import { makeGlyphMapEntry, resolveGlyphMapUpsert } from '../src/core/glyph-map';
import { reanalyzeDocument } from '../src/core/reanalyze';
import { mergeSegmentIntoDocument } from '../src/core/rebuild';
import { DEFAULT_SETTINGS } from '../src/types/settings';
import type { SourceBlobRecord } from '../src/types/storage';

let seq = 0;
const createdIds: string[] = [];

function makeDoc(blocks: TextBlock[], extra: Partial<DocumentRecord> = {}): DocumentRecord {
  seq += 1;
  const id = `batch1-doc-${Date.now()}-${seq}`;
  createdIds.push(id);
  const sentences: SentenceItem[] = blocks.map((b, i) => ({
    id: `s-${b.id}`,
    blockId: b.id,
    index: i,
    text: b.text,
    lang: 'zh',
    role: b.role,
    isBlockEnd: true,
    estimatedSeconds: 2,
  }));
  return {
    id,
    title: `Batch1 測試 ${seq}`,
    sourceFormat: 'txt',
    detectedLayout: 'horizontal',
    category: 'prose',
    primaryLang: 'zh',
    blocks,
    sentences,
    lastSentenceIndex: 0,
    totalEstimatedSeconds: sentences.length * 2,
    aiCleaned: false,
    createdAt: '2027-01-02T00:00:00.000Z',
    updatedAt: '2027-01-02T00:00:00.000Z',
    ...extra,
  };
}

afterEach(async () => {
  for (const id of createdIds.splice(0)) {
    await documentStore.delete(id);
  }
});

describe('批次 1 回歸測試（C1–C4 / H1 / H2 / H5 / H8 / H9）', () => {
  it('C1-A：ai-structure（origin: ai, aiOp: role）衝突不回滾已套用 PUA 的文字與 rawText', async () => {
    const base = makeDoc([
      { id: 'b1', order: 0, role: 'body', ruleRole: 'body', text: '\uE001好世界', skipped: false, anchor: '0|好世界|0' },
    ]);
    await documentStore.update(base, { origin: 'system' }); // rev 1
    // PUA 查表先寫入（rev 1→2）
    const puaDone: DocumentRecord = {
      ...base,
      rev: 1,
      glyphMap: { '\uE001': '你' },
      blocks: [{ ...base.blocks[0], text: '你好世界', rawText: '\uE001好世界' }],
    };
    await documentStore.update(puaDone, { origin: 'ai', aiOp: 'pua' });

    // ai-structure 以舊 rev 1 寫回（未含 PUA 替換）
    const aiRole: DocumentRecord = {
      ...base,
      rev: 1,
      aiCleaned: true,
      blocks: [{ ...base.blocks[0], role: 'heading', roleSource: 'ai', aiChecked: true }],
    };
    const res = await documentStore.update(aiRole, { origin: 'ai', aiOp: 'role' });
    expect(res).toMatchObject({ status: 'saved', merged: true, rev: 3 });
    const loaded = await documentStore.get(base.id);
    expect(loaded?.blocks[0].text).toBe('你好世界');
    expect(loaded?.blocks[0].rawText).toBe('\uE001好世界');
    expect(loaded?.blocks[0].role).toBe('heading');
    expect(loaded?.glyphMap).toEqual({ '\uE001': '你' });
  });

  it('C1-B：origin: ai（非 merge）衝突不刪除分段續載新增的區塊', async () => {
    const base = makeDoc(
      [{ id: 'b1', order: 0, role: 'body', ruleRole: 'body', text: '第一段。', skipped: false, anchor: '0|第一段|0' }],
      {
        segments: [
          { index: 0, label: 'p1', parseStatus: 'parsed', blockCount: 1, sentenceCount: 1, sentenceStart: 0 },
          { index: 1, label: 'p2', parseStatus: 'pending', blockCount: 0, sentenceCount: 0, sentenceStart: 1 },
        ],
      },
    );
    await documentStore.update(base, { origin: 'system' }); // rev 1
    // 分段續載寫入第 2 段（rev 1→2）
    const seg2Block: TextBlock = {
      id: 'c1-b1', order: 1, role: 'body', ruleRole: 'body', text: '第二段新內容。', skipped: false, anchor: '1|第二段|0',
    };
    await documentStore.update(
      {
        ...base,
        rev: 1,
        blocks: [...base.blocks, seg2Block],
        segments: [
          base.segments![0],
          { index: 1, label: 'p2', parseStatus: 'parsed', blockCount: 1, sentenceCount: 1, sentenceStart: 1 },
        ],
      },
      { origin: 'system' },
    );
    // AI 以舊 rev 1（僅含 b1）寫回
    await documentStore.update(
      { ...base, rev: 1, aiCleaned: true, blocks: [{ ...base.blocks[0], aiChecked: true }] },
      { origin: 'ai', aiOp: 'role' },
    );
    const loaded = await documentStore.get(base.id);
    expect(loaded?.blocks.map((b) => b.id)).toEqual(['b1', 'c1-b1']);
  });

  it('C2：mergeSegmentIntoDocument 合併續載段 puaFonts 並過濾重複區塊的句子', () => {
    const base = makeDoc(
      [{ id: 'b1', order: 0, role: 'body', ruleRole: 'body', text: '首段', skipped: false }],
      {
        puaFonts: { '\uE001': ['FontA'] },
        segments: [
          { index: 0, label: 'p1', parseStatus: 'parsed', blockCount: 1, sentenceCount: 1, sentenceStart: 0 },
          { index: 1, label: 'p2', parseStatus: 'pending', blockCount: 0, sentenceCount: 0, sentenceStart: 1 },
        ],
      },
    );
    const { doc: merged } = mergeSegmentIntoDocument(
      base,
      {
        index: 1,
        blocks: [
          { id: 'b1', order: 0, role: 'body', ruleRole: 'body', text: '重複塊', skipped: false },
          { id: 'c1-b1', order: 1, role: 'body', ruleRole: 'body', text: '新段', skipped: false },
        ],
        sentences: [
          { id: 'dup-s', blockId: 'b1', index: 0, text: '重複塊', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 1 },
          { id: 'new-s', blockId: 'c1-b1', index: 1, text: '新段', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 1 },
        ],
      },
      base.segments![1],
      [],
      [],
      { '\uE001': ['FontB'], '\uE002': ['FontC'] },
      true,
    );
    expect(merged.puaFonts).toEqual({ '\uE001': ['fonta', 'fontb'], '\uE002': ['fontc'] });
    expect(merged.convertedFromSimplified).toBe(true);
    expect(merged.sentences.map((s) => s.blockId)).toEqual(['b1', 'c1-b1']);
  });

  it('C3：full 重新分析保留 doc.rev 且 replaceDocument 不復活已捨棄 user-edit 區塊', async () => {
    const base = makeDoc([
      { id: 'b1', order: 0, role: 'body', ruleRole: 'body', text: '原始段落內容。', skipped: false, anchor: '0|原始段落|0' },
      { id: 'u1', order: 1, role: 'body', ruleRole: 'body', text: '使用者手動新增。', skipped: false, origin: 'user-edit', roleSource: 'user', anchor: '0|使用者手動|0' },
    ], { userBlockEditCount: 1 });
    const s1 = await documentStore.update(base, { origin: 'system' });
    expect(s1.status).toBe('saved');
    const saved = (await documentStore.get(base.id))!;
    const source: SourceBlobRecord = {
      id: 'src-1',
      documentId: saved.id,
      format: 'paste',
      mimeType: 'text/plain',
      sha256: 'batch1-sha',
      data: '原始段落內容。',
      byteLength: 21,
      createdAt: Date.now(),
    };
    const { doc: reparsed, mode } = await reanalyzeDocument(saved, source, {
      mixedLangMode: 'auto_per_sentence',
    });
    expect(mode).toBe('full');
    expect(reparsed.rev).toBe(saved.rev);
    const res = await documentStore.update(reparsed, { origin: 'user', replaceDocument: true });
    expect(res).toMatchObject({ status: 'saved', merged: false });
    const loaded = await documentStore.get(saved.id);
    expect(loaded?.blocks.some((b) => b.origin === 'user-edit')).toBe(false);
    expect(loaded?.userBlockEditCount).toBeUndefined();
  });

  it('C4：ReaderSessionController 連續快速編輯串行落盤、不鎖死 rev、不 mutate 舊快照', async () => {
    const base = makeDoc([
      { id: 'b1', order: 0, role: 'body', ruleRole: 'body', text: '第一段。', skipped: false, anchor: '0|第一段|0' },
    ]);
    await documentStore.update(base, { origin: 'system' }); // rev 1
    const hydrated = (await documentStore.get(base.id))!;
    const ports = {
      getSettings: () => DEFAULT_SETTINGS,
      getTemplates: () => [],
      getLexicon: () => [],
      upsertSummary: vi.fn(),
      removeSummary: vi.fn(),
      applyProgressToSummary: vi.fn(),
      upsertTemplate: vi.fn(),
      upsertLexiconEntry: vi.fn(),
      onAppNotice: vi.fn(),
      patchSettings: vi.fn(),
      openSettings: vi.fn(),
      refreshCacheStats: vi.fn(),
      cancelBackgroundExcept: vi.fn(),
      cancelBackgroundDocument: vi.fn(),
      triggerAi: vi.fn(() => true),
      triggerPua: vi.fn(),
      loadNextSegment: vi.fn(() => true),
      reuploadSource: vi.fn(async () => {}),
      pausePlayback: vi.fn(),
      playSentence: vi.fn(),
      positionSentence: vi.fn(),
      togglePlay: vi.fn(),
      prevSentence: vi.fn(),
      nextSentence: vi.fn(),
      setPlaybackRate: vi.fn(),
      setSleepTimer: vi.fn(),
      clearPlaybackError: vi.fn(),
      estimatePreload: vi.fn(),
      preload: vi.fn(),
      refreshQuota: vi.fn(),
    };
    const controller = new ReaderSessionController(ports as never);
    await controller.commitDocument(hydrated, { forceActivate: true });
    const snapBefore = controller.getState().doc!;
    expect(snapBefore.rev).toBe(1);

    // 連續快速改兩次：不應自撞假性 merge 且 snapBefore.rev 不被原地 mutate
    controller.intents.updateBlock(hydrated.id, 'b1', { text: '第一次修改。' });
    controller.intents.updateBlock(hydrated.id, 'b1', { text: '第二次修改。' });
    await vi.waitFor(async () => {
      const dbDoc = await documentStore.get(hydrated.id);
      expect(dbDoc?.rev).toBe(3);
      expect(controller.getState().doc?.rev).toBe(3);
    });
    expect(snapBefore.rev).toBe(1);
    expect(controller.getState().doc?.blocks[0].text).toBe('第二次修改。');
  });

  it('H1 + H8：跨頁合併保留單半 rawText/sourceText；carryAiDecisionsExact 跳過頁間 noise', () => {
    const doc = makeDoc([
      { id: 'b1', order: 0, pageNumber: 1, role: 'body', ruleRole: 'body', text: '前半你好', rawText: '前半\uE001好', sourceText: '前半你好', skipped: false },
      { id: 'n1', order: 1, pageNumber: 1, role: 'noise', ruleRole: 'noise', text: '1', skipped: true },
      { id: 'b2', order: 2, pageNumber: 2, role: 'body', ruleRole: 'body', text: '後半世界。', skipped: false },
    ]);
    const { doc: merged, absorbedIds } = applyAiMergeDecisions(
      doc,
      [{ id: 'b1|b2', merge: true, confidence: 0.95 }],
      'auto_per_sentence',
    );
    expect(absorbedIds).toEqual(['b2']);
    expect(merged.blocks[0].rawText).toBe('前半\uE001好後半世界。');

    // 重新分析後 carryAiDecisionsExact 須跨過頁間 noise 攜帶該合併決策
    const carry = carryAiDecisionsExact(merged.blocks, doc.blocks);
    expect(carry.mergedGroupCount).toBe(1);
    expect(carry.blocks.some((b) => b.text === '前半你好後半世界。')).toBe(true);
  });

  it('H2：resolveGlyphMapUpsert merge 模式不覆蓋本機 user 確認，改標 contested', () => {
    const local = makeGlyphMapEntry({ fontName: 'eudc', char: '\uE001', value: '甲', source: 'user' })!;
    const imported = makeGlyphMapEntry({ fontName: 'eudc', char: '\uE001', value: '乙', source: 'user' })!;
    const merged = resolveGlyphMapUpsert(local, imported, 'merge');
    expect(merged.outcome).toBe('contested');
    expect(merged.entry.value).toBe('甲');
    expect(merged.entry.contested?.value).toBe('乙');
  });

  it('H5：兩分頁各改不同區塊透過 dirtyBlockIds 合併皆保留；clearAllSources 後 sourceId 不復活', async () => {
    const base = makeDoc(
      [
        { id: 'b1', order: 0, role: 'body', ruleRole: 'body', text: '原一', skipped: false, anchor: '0|原一|0' },
        { id: 'b2', order: 1, role: 'body', ruleRole: 'body', text: '原二', skipped: false, anchor: '0|原二|0' },
      ],
      { sourceId: 'src-old' },
    );
    await documentStore.update(base, { origin: 'system', allowSourceIdChange: true }); // rev 1
    // 分頁 A 改 b1（rev 1→2）
    await documentStore.update(
      { ...base, rev: 1, blocks: [{ ...base.blocks[0], text: '分頁A改一' }, base.blocks[1]] },
      { origin: 'user', dirtyBlockIds: ['b1'] },
    );
    // 分頁 B 以舊 rev 1 改 b2（rev 2→3）
    await documentStore.update(
      { ...base, rev: 1, blocks: [base.blocks[0], { ...base.blocks[1], text: '分頁B改二' }] },
      { origin: 'user', dirtyBlockIds: ['b2'] },
    );
    const loaded = await documentStore.get(base.id);
    expect(loaded?.blocks[0].text).toBe('分頁A改一');
    expect(loaded?.blocks[1].text).toBe('分頁B改二');

    // 匯出再清空模擬 clearAllSources 後舊快照不復活 sourceId
    const withoutSource = { ...loaded!, rev: loaded!.rev };
    delete withoutSource.sourceId;
    await documentStore.update(withoutSource, { origin: 'system', replaceDocument: true });
    // 舊快照帶著 sourceId='src-old' 寫回
    await documentStore.update(
      { ...base, rev: 1, sourceId: 'src-old' },
      { origin: 'system' },
    );
    expect((await documentStore.get(base.id))?.sourceId).toBeUndefined();
    // 確認匯入仍可覆蓋（不破壞 libraryStore）
    expect(libraryStore).toBeDefined();
  });

  it('H9：BackgroundTaskRunner.cancel 同步釋放槽位，同 id 可立即重啟', () => {
    const runner = new BackgroundTaskRunner();
    let releaseFirst!: () => void;
    const ok1 = runner.tryRun({
      id: 'same:1',
      kind: 'pua-glyph',
      documentId: '1',
      run: () => new Promise<void>((r) => { releaseFirst = r; }),
    });
    expect(ok1).toBe(true);
    runner.cancel({ documentId: '1' });
    // 舊任務尚未 resolve，但槽位已同步釋放可立即重啟
    const ok2 = runner.tryRun({
      id: 'same:1',
      kind: 'pua-glyph',
      documentId: '1',
      run: async () => {},
    });
    expect(ok2).toBe(true);
    releaseFirst();
  });
});
