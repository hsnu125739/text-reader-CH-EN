/**
 * S8 新能力測試（C-160…C-164/Q-10/Q-16/D-07）：
 * - 區塊新增/刪除/拆分（edit-document 用例＋origin 標記＋Rebuild 路徑）
 * - AI 合併拆分：merge 未保留接縫，拆分點由使用者指定
 * - 重新分析消失二次確認計畫；full 消失、rules_only 保留；overrides 不持久化
 * - 匯出/匯入 round-trip、勾選選書、按書覆蓋/tombstone 復活、損毀/版本不符零寫入
 * - EditBlock/LibraryTransfer UI 意圖與明示文字
 * fake IDB，不真打 AI/TTS、不用通行碼。
 */
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentRecord, TextBlock } from '@reader/shared';
import {
  addBlock,
  applyBlockEdit,
  countUserBlockEdits,
  deleteBlock,
  planReanalyze,
  splitBlock,
  type EditSettings,
} from '../src/app/edit-document';
import {
  buildLibraryExport,
  buildLibraryImportPreview,
  LibraryTransferError,
  parseLibraryExport,
  prepareLibraryImport,
  type LibraryImportSelection,
} from '../src/app/library-transfer';
import {
  documentStore,
  lexiconStore,
  libraryStore,
  settingsStore,
  templateStore,
} from '../src/adapters/db';
import { EditBlock } from '../src/components/reader/EditBlock';
import { LibraryTransferDialog } from '../src/components/LibraryTransfer';
import {
  parsePastedText,
} from '../src/app/orchestrator';
import {
  buildSourceBlobRecord,
  collectUserCorrections,
  reanalyzeDocument,
  recordUserOverride,
  restorePreviousSnapshot,
} from '../src/core/reanalyze';
import { restoreRuleRoles } from '../src/core/ai-decisions';
import { deriveProgressAnchor } from '../src/domain/progress-anchor';
import { DEFAULT_SETTINGS } from '../src/types/settings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SETTINGS: EditSettings = {
  mixedLangMode: 'auto_per_sentence',
  readingOptions: { ...DEFAULT_SETTINGS.readingOptions },
};

let seq = 0;
function newId(): string {
  seq += 1;
  return `s8-id-${seq}`;
}

function makeDoc(): DocumentRecord {
  const doc = parsePastedText(
    '第一段正文內容，談論主題背景。\n\n第二段正文內容，展開論述細節。\n\n第三段正文內容，作出結論。',
    'S8 測試文件',
    { category: 'prose' },
  );
  return { ...doc, id: `s8-doc-${++seq}` };
}

function block(partial: Partial<TextBlock> & Pick<TextBlock, 'id' | 'text'>): TextBlock {
  return { order: 0, role: 'body', ruleRole: 'body', skipped: false, ...partial };
}

describe('S8 C-160 區塊新增', () => {
  it('任意位置新增：origin/roleSource 標記、句子重建、order 重編、計數累計', () => {
    const doc = makeDoc();
    const first = doc.blocks[0];
    const next = addBlock(
      doc,
      first.id,
      { text: '使用者新增的補充段落。', role: 'body' },
      SETTINGS,
      newId,
    );
    expect(next).not.toBeNull();
    expect(next!.blocks).toHaveLength(doc.blocks.length + 1);
    const added = next!.blocks[1];
    expect(added.text).toBe('使用者新增的補充段落。');
    expect(added.origin).toBe('user-edit');
    expect(added.roleSource).toBe('user');
    expect(added.anchor).toBeTruthy();
    expect(next!.blocks.map((b) => b.order)).toEqual(next!.blocks.map((_, i) => i));
    expect(next!.sentences.some((s) => s.blockId === added.id)).toBe(true);
    expect(countUserBlockEdits(next!)).toBe(1);
    // 原文件不異動（純函數）
    expect(doc.blocks.some((b) => b.origin === 'user-edit')).toBe(false);
  });

  it('開頭新增標題區塊：level 預設 1；重複文字 anchor 不衝突、既有 anchor 不漂移', () => {
    const doc = makeDoc();
    const anchorsBefore = doc.blocks.map((b) => b.anchor);
    const dupText = doc.blocks[0].text;
    const withDup = addBlock(doc, null, { text: dupText, role: 'body' }, SETTINGS, newId)!;
    const anchors = withDup.blocks.map((b) => b.anchor);
    expect(new Set(anchors).size).toBe(anchors.length);
    expect(withDup.blocks.slice(1).map((b) => b.anchor)).toEqual(anchorsBefore);

    const withHeading = addBlock(
      doc,
      null,
      { text: '手動標題', role: 'heading' },
      SETTINGS,
      newId,
    )!;
    expect(withHeading.blocks[0].role).toBe('heading');
    expect(withHeading.blocks[0].level).toBe(1);
    expect(withHeading.blocks[0].skipped).toBe(false);
  });

  it('空白文字或目標不存在回傳 null 不異動', () => {
    const doc = makeDoc();
    expect(addBlock(doc, null, { text: '   ', role: 'body' }, SETTINGS, newId)).toBeNull();
    expect(
      addBlock(doc, 'missing', { text: '文字', role: 'body' }, SETTINGS, newId),
    ).toBeNull();
  });
});

describe('S8 C-161 區塊刪除', () => {
  it('刪除即移除（與跳過並存）：句子同步移除、計數累計', () => {
    const doc = makeDoc();
    const target = doc.blocks[1];
    const next = deleteBlock(doc, target.id, SETTINGS)!;
    expect(next.blocks.some((b) => b.id === target.id)).toBe(false);
    expect(next.sentences.some((s) => s.blockId === target.id)).toBe(false);
    expect(countUserBlockEdits(next)).toBe(1);
    // 刪除後再新增計數繼續累計（刪除不留痕跡靠計數）
    const again = addBlock(next, null, { text: '補回一段。', role: 'body' }, SETTINGS, newId)!;
    expect(countUserBlockEdits(again)).toBe(2);
  });

  it('最後一個區塊不可刪、目標不存在回傳 null', () => {
    const doc = makeDoc();
    const single: DocumentRecord = { ...doc, blocks: [doc.blocks[0]] };
    expect(deleteBlock(single, doc.blocks[0].id, SETTINGS)).toBeNull();
    expect(deleteBlock(doc, 'missing', SETTINGS)).toBeNull();
  });
});

describe('S8 C-162 區塊拆分（含 AI 合併拆回）', () => {
  it('使用者指定拆分點：兩半 origin 標記、文字守恆、句子重建', () => {
    const doc = makeDoc();
    const target = doc.blocks[1];
    const offset = target.text.indexOf('展開');
    const next = splitBlock(doc, target.id, offset, target.text, SETTINGS, newId)!;
    expect(next.blocks).toHaveLength(doc.blocks.length + 1);
    const [first, second] = [next.blocks[1], next.blocks[2]];
    expect(first.id).toBe(target.id);
    expect(first.text + second.text).toBe(target.text);
    expect(first.origin).toBe('user-edit');
    expect(second.origin).toBe('user-edit');
    expect(second.id).not.toBe(target.id);
    expect(second.anchor).not.toBe(first.anchor);
    expect(next.sentences.some((s) => s.blockId === second.id)).toBe(true);
    expect(countUserBlockEdits(next)).toBe(1);
  });

  it('AI 合併區塊拆回：接縫未保留，依使用者位置拆分；第二半清 merge/ai 標記', () => {
    const doc = makeDoc();
    // 模擬 applyAiMergeDecisions 產出：prev 吸收 next、僅留拼接文字與 mergeChecked
    const merged: TextBlock = {
      ...doc.blocks[0],
      text: '跨頁段落的前半未完與後半接續完成。',
      mergeChecked: true,
      aiChecked: true,
      pageNumber: 1,
    };
    const mergedDoc: DocumentRecord = { ...doc, blocks: [merged, ...doc.blocks.slice(1)] };
    const offset = merged.text.indexOf('與後半');
    const next = splitBlock(mergedDoc, merged.id, offset, merged.text, SETTINGS, newId)!;
    expect(next.blocks[0].text).toBe('跨頁段落的前半未完');
    expect(next.blocks[1].text).toBe('與後半接續完成。');
    expect(next.blocks[1].mergeChecked).toBeUndefined();
    expect(next.blocks[1].aiChecked).toBeUndefined();
  });

  it('拆分含未 commit 草稿文字；頭尾/空白側/越界回傳 null', () => {
    const doc = makeDoc();
    const target = doc.blocks[0];
    const draft = '草稿前半。草稿後半。';
    const next = splitBlock(doc, target.id, 5, draft, SETTINGS, newId)!;
    expect(next.blocks[0].text).toBe('草稿前半。');
    expect(next.blocks[1].text).toBe('草稿後半。');

    expect(splitBlock(doc, target.id, 0, target.text, SETTINGS, newId)).toBeNull();
    expect(
      splitBlock(doc, target.id, target.text.length, target.text, SETTINGS, newId),
    ).toBeNull();
    expect(splitBlock(doc, target.id, 2, '  後半文字', SETTINGS, newId)).toBeNull();
    expect(splitBlock(doc, 'missing', 2, '前半後半', SETTINGS, newId)).toBeNull();
  });

  it('applyBlockEdit 意圖分派', () => {
    const doc = makeDoc();
    const added = applyBlockEdit(
      doc,
      { kind: 'add', afterBlockId: null, text: '開頭新增。', role: 'quote' },
      SETTINGS,
      newId,
    )!;
    expect(added.blocks[0].role).toBe('quote');
    const deleted = applyBlockEdit(
      added,
      { kind: 'delete', blockId: added.blocks[0].id },
      SETTINGS,
      newId,
    )!;
    expect(deleted.blocks).toHaveLength(doc.blocks.length);
    expect(countUserBlockEdits(deleted)).toBe(2);
  });
});

describe('S8 Q-10 重新分析消失二次確認與 overrides 不持久化', () => {
  it('user-edit 區塊不進 overrides 聯集、recordUserOverride 不記錄', () => {
    const doc = makeDoc();
    const edited = addBlock(doc, null, { text: '手動新增段落。', role: 'body' }, SETTINGS, newId)!;
    expect(collectUserCorrections(edited)).toEqual([]);
    const overrides = recordUserOverride(edited, edited.blocks[0].id, {
      role: 'quote',
      text: '改過的文字',
    });
    expect(overrides).toEqual([]);
  });

  it('planReanalyze：full 且有編輯才需確認；rules_only 保留不確認；無編輯不確認', () => {
    const doc = makeDoc();
    const edited = deleteBlock(doc, doc.blocks[1].id, SETTINGS)!;
    expect(planReanalyze(edited, true)).toEqual({
      userBlockEditCount: 1,
      requiresConfirmation: true,
    });
    expect(planReanalyze(edited, false).requiresConfirmation).toBe(false);
    expect(planReanalyze(doc, true).requiresConfirmation).toBe(false);
  });

  it('full 重新分析：區塊編輯消失、計數清除、快照保留計數且還原帶回編輯', async () => {
    const rawText = '第一段正文內容，談論主題背景。\n\n第二段正文內容，展開論述細節。';
    const parsed = parsePastedText(rawText, 'full 測試', { category: 'prose' });
    const doc: DocumentRecord = { ...parsed, id: `s8-full-${++seq}` };
    const edited = addBlock(doc, null, { text: '手動新增段落。', role: 'body' }, SETTINGS, newId)!;
    const source = await buildSourceBlobRecord(doc.id, 'paste', rawText);
    const { doc: reanalyzed, mode } = await reanalyzeDocument(edited, source, {
      mixedLangMode: SETTINGS.mixedLangMode,
      readingOptions: SETTINGS.readingOptions,
    });
    expect(mode).toBe('full');
    expect(reanalyzed.blocks.some((b) => b.origin === 'user-edit')).toBe(false);
    expect(reanalyzed.blocks.some((b) => b.text.includes('手動新增'))).toBe(false);
    expect(reanalyzed.userBlockEditCount).toBeUndefined();
    expect(reanalyzed.previousSnapshot?.userBlockEditCount).toBe(1);

    const restored = restorePreviousSnapshot(
      reanalyzed,
      SETTINGS.mixedLangMode,
      SETTINGS.readingOptions,
    );
    expect(restored.blocks.some((b) => b.text.includes('手動新增'))).toBe(true);
    expect(countUserBlockEdits(restored)).toBe(1);
    expect(planReanalyze(restored, true).requiresConfirmation).toBe(true);
  });

  it('rules_only 重新分析：區塊編輯保留（角色/文字不被規則改判）、計數不清除', async () => {
    const doc = makeDoc();
    const edited = addBlock(
      doc,
      null,
      { text: '手動新增的引言段落，內容完整。', role: 'quote' },
      SETTINGS,
      newId,
    )!;
    const { doc: reanalyzed, mode } = await reanalyzeDocument(edited, undefined, {
      mixedLangMode: SETTINGS.mixedLangMode,
      readingOptions: SETTINGS.readingOptions,
    });
    expect(mode).toBe('rules_only');
    const kept = reanalyzed.blocks.find((b) => b.origin === 'user-edit');
    expect(kept?.text).toBe('手動新增的引言段落，內容完整。');
    expect(kept?.role).toBe('quote');
    expect(countUserBlockEdits(reanalyzed)).toBe(1);
  });

  it('還原規則判斷保留 user-edit 區塊原樣', () => {
    const doc = makeDoc();
    const edited = addBlock(
      doc,
      null,
      { text: '手動新增段落。', role: 'quote' },
      SETTINGS,
      newId,
    )!;
    const restored = restoreRuleRoles(edited, SETTINGS.mixedLangMode);
    const kept = restored.blocks.find((b) => b.origin === 'user-edit');
    expect(kept?.role).toBe('quote');
    expect(kept?.text).toBe('手動新增段落。');
  });

  it('編輯 round-trip：存入 IDB 後讀回 origin/計數/文字不遺失', async () => {
    const doc = makeDoc();
    const edited = splitBlock(
      doc,
      doc.blocks[0].id,
      6,
      doc.blocks[0].text,
      SETTINGS,
      newId,
    )!;
    await documentStore.save(edited);
    const loaded = await documentStore.get(edited.id);
    expect(loaded?.blocks.filter((b) => b.origin === 'user-edit')).toHaveLength(2);
    expect(loaded?.userBlockEditCount).toBe(1);
    const summary = (await documentStore.listSummaries()).find((s) => s.id === edited.id);
    expect(summary?.userBlockEditCount).toBe(1);
  });
});

const ALL_SELECTED = (ids: string[]): LibraryImportSelection => ({
  documentIds: new Set(ids),
  includeSettings: true,
  includeLexicon: true,
  includeTemplates: true,
});

describe('S8 C-163/C-164 匯出/匯入 round-trip（勾選選書＋按書覆蓋）', () => {
  it('匯出快照：進度以摘要錨點為權威併入、已刪文件不匯出、sourceId 剝除', async () => {
    const doc = makeDoc();
    const withSource: DocumentRecord = { ...doc, sourceId: `src-${doc.id}` };
    await documentStore.save(withSource);
    // 進度只寫摘要層（C-165），匯出須讀到最新進度
    const anchor = deriveProgressAnchor(withSource, 1);
    await documentStore.updateProgress(doc.id, anchor, 1);

    const deleted = makeDoc();
    await documentStore.save(deleted);
    await documentStore.delete(deleted.id);

    const snapshot = await libraryStore.readForExport();
    const exported = snapshot.documents.find((d) => d.id === doc.id);
    expect(exported?.lastSentenceIndex).toBe(1);
    expect(exported?.progressAnchor).toEqual(anchor);
    expect(snapshot.documents.some((d) => d.id === deleted.id)).toBe(false);

    const file = buildLibraryExport(snapshot, new Date('2027-01-01T00:00:00Z'));
    const mine = file.documents.find((d) => d.id === doc.id);
    expect(mine?.sourceId).toBeUndefined();
    expect(file.format).toBe('text-reader-library');
    expect(file.version).toBe(1);
  });

  it('round-trip：同 id 按書覆蓋，設定套用，句子重建，摘要衍生', async () => {
    const doc = makeDoc();
    const edited = addBlock(doc, null, { text: '備份中的手動段落。', role: 'body' }, SETTINGS, newId)!;
    await documentStore.save(edited);
    await lexiconStore.save({
      id: 's8-lex-1', match: '測試詞', action: 'replace', value: '原值', source: 'user',
    });
    await templateStore.save({
      id: 's8-tpl-1', name: '範本', category: 'prose', hitCount: 2,
      autoCreated: true, confirmed: true,
      createdAt: '2027-01-01T00:00:00.000Z', updatedAt: '2027-01-01T00:00:00.000Z',
      sourceKind: 'url', signature: { hostname: 'example.com', pathPrefix: '/a' },
    });
    await settingsStore.save({ ...DEFAULT_SETTINGS, fontSizePx: 20 });

    const snapshot = await libraryStore.readForExport();
    const exportedSettings = { ...snapshot.settings, fontSizePx: 22 };
    const file = buildLibraryExport(
      { ...snapshot, settings: exportedSettings },
      new Date('2027-01-01T00:00:00Z'),
    );
    // 只取本測試文件/詞典/範本，避免同 DB 其他測試資料干擾計數
    const scoped = {
      ...file,
      documents: file.documents.filter((d) => d.id === edited.id),
      lexicon: file.lexicon.filter((e) => e.id === 's8-lex-1'),
      templates: file.templates.filter((t) => t.id === 's8-tpl-1'),
    };
    // 竄改檔案內句子：匯入應由 blocks 重建，不信任衍生資料
    scoped.documents[0] = { ...scoped.documents[0], sentences: [] };

    const parsed = parseLibraryExport(JSON.stringify(scoped));
    const prepared = prepareLibraryImport(parsed, ALL_SELECTED([edited.id]));
    expect(prepared.documents[0].sentences.length).toBeGreaterThan(0);
    expect(
      prepared.documents[0].sentences.some((s) => s.text.includes('備份中的手動段落')),
    ).toBe(true);

    const result = await libraryStore.importData(prepared);
    expect(result.overwrittenDocumentCount).toBe(1);
    expect(result.revivedDocumentCount).toBe(0);
    expect(result.overwrittenLexiconCount).toBe(1);
    expect(result.overwrittenTemplateCount).toBe(1);
    const imported = result.documents[0];
    expect(imported.id).toBe(edited.id);
    expect(imported.blocks.some((b) => b.origin === 'user-edit')).toBe(true);
    expect(imported.userBlockEditCount).toBe(1);

    // 按書覆蓋：同 id 文件以備份為準，摘要已衍生
    const original = await documentStore.get(edited.id);
    expect(original?.title).toBe(edited.title);
    const loadedImported = await documentStore.get(imported.id);
    expect(loadedImported?.blocks).toHaveLength(edited.blocks.length);
    const summaries = await documentStore.listSummaries();
    expect(summaries.some((s) => s.id === imported.id)).toBe(true);
    expect(summaries.find((s) => s.id === imported.id)?.totalSentencesCount).toBe(
      imported.sentences.length,
    );
    // 設定以備份檔取代
    expect((await settingsStore.get()).fontSizePx).toBe(22);
    expect(result.settings.fontSizePx).toBe(22);
    // 詞典/範本同 id 覆蓋，不新增重複筆
    expect((await lexiconStore.list()).filter((e) => e.match === '測試詞')).toHaveLength(1);
    expect((await templateStore.list()).filter((t) => t.name === '範本')).toHaveLength(1);
  });

  it('tombstone 同 id 被勾選匯入視為意圖復活', async () => {
    const doc = makeDoc();
    await documentStore.save(doc);
    await documentStore.delete(doc.id);
    const file = buildLibraryExport(
      { documents: [doc], settings: DEFAULT_SETTINGS, lexicon: [], templates: [], bookmarks: [] },
      new Date(),
    );
    const result = await libraryStore.importData(
      prepareLibraryImport(
        parseLibraryExport(JSON.stringify(file)),
        ALL_SELECTED([doc.id]),
      ),
    );
    expect(result.revivedDocumentCount).toBe(1);
    expect(result.documents[0].id).toBe(doc.id);
    expect(await documentStore.get(doc.id)).toBeDefined();
  });

  it('同批重複文件 id：全檔拒絕（勾選以 id 為單位不可歧義）', () => {
    const doc = makeDoc();
    const file = buildLibraryExport(
      { documents: [doc, doc], settings: DEFAULT_SETTINGS, lexicon: [], templates: [], bookmarks: [] },
      new Date(),
    );
    expect(() => parseLibraryExport(JSON.stringify(file))).toThrowError(/重複/);
  });

  it('勾選子集：未勾選書不動、設定/詞典/範本未勾選不取代', async () => {
    const keep = makeDoc();
    const overwrite = makeDoc();
    await documentStore.save(keep);
    await documentStore.save({ ...overwrite, title: '現有標題' });
    await settingsStore.save({ ...DEFAULT_SETTINGS, fontSizePx: 20 });
    await lexiconStore.save({
      id: 's8-lex-keep', match: '保留詞', action: 'replace', value: '現值', source: 'user',
    });
    const file = buildLibraryExport(
      {
        documents: [
          { ...keep, title: '備份標題不應套用' },
          { ...overwrite, title: '備份覆蓋標題' },
        ],
        settings: { ...DEFAULT_SETTINGS, fontSizePx: 26 },
        lexicon: [
          { id: 's8-lex-keep', match: '保留詞', action: 'replace', value: '備份值', source: 'user' },
        ],
        templates: [],
        bookmarks: [],
      },
      new Date(),
    );
    const parsed = parseLibraryExport(JSON.stringify(file));
    const preview = buildLibraryImportPreview(parsed, {
      existingDocumentIds: [keep.id, overwrite.id],
      tombstonedDocumentIds: [],
    });
    expect(preview.books).toHaveLength(2);
    expect(preview.books.every((b) => b.overwritesExisting)).toBe(true);
    expect(preview.books[0].sentenceCount).toBe(keep.sentences.length);

    const result = await libraryStore.importData(
      prepareLibraryImport(parsed, {
        documentIds: new Set([overwrite.id]),
        includeSettings: false,
        includeLexicon: false,
        includeTemplates: false,
      }),
    );
    expect(result.documents).toHaveLength(1);
    expect(result.overwrittenDocumentCount).toBe(1);
    expect((await documentStore.get(keep.id))?.title).toBe(keep.title);
    expect((await documentStore.get(overwrite.id))?.title).toBe('備份覆蓋標題');
    expect((await settingsStore.get()).fontSizePx).toBe(20);
    expect(
      (await lexiconStore.list()).find((e) => e.id === 's8-lex-keep')?.value,
    ).toBe('現值');
  });
});

describe('S8 匯入損毀檔/版本不符錯誤路徑（零寫入）', () => {
  function validFileJson(): string {
    const doc = makeDoc();
    return JSON.stringify(
      buildLibraryExport(
        { documents: [doc], settings: DEFAULT_SETTINGS, lexicon: [], templates: [], bookmarks: [] },
        new Date(),
      ),
    );
  }

  it('非 JSON／格式標記不符／版本不符各有明確錯誤', () => {
    expect(() => parseLibraryExport('{not json')).toThrowError(LibraryTransferError);
    try {
      parseLibraryExport('{not json');
    } catch (err) {
      expect((err as LibraryTransferError).code).toBe('invalid_json');
    }
    const wrongFormat = JSON.parse(validFileJson()) as Record<string, unknown>;
    wrongFormat.format = 'other-app';
    expect(() => parseLibraryExport(JSON.stringify(wrongFormat))).toThrowError(
      /形狀異常/,
    );
    const future = JSON.parse(validFileJson()) as Record<string, unknown>;
    future.version = 2;
    try {
      parseLibraryExport(JSON.stringify(future));
      expect.unreachable();
    } catch (err) {
      expect((err as LibraryTransferError).code).toBe('unsupported_version');
      expect((err as Error).message).toContain('版本不符');
    }
  });

  it('文件形狀損毀（缺 blocks/壞 role/重複 block id）全檔拒絕', () => {
    const base = JSON.parse(validFileJson()) as {
      documents: Array<Record<string, unknown>>;
    };
    const noBlocks = structuredClone(base);
    delete noBlocks.documents[0].blocks;
    expect(() => parseLibraryExport(JSON.stringify(noBlocks))).toThrowError(/blocks/);

    const badRole = structuredClone(base);
    (badRole.documents[0].blocks as Array<Record<string, unknown>>)[0].role = 'bogus';
    expect(() => parseLibraryExport(JSON.stringify(badRole))).toThrowError(/role/);

    const dupBlock = structuredClone(base);
    const blocks = dupBlock.documents[0].blocks as Array<Record<string, unknown>>;
    blocks[1].id = blocks[0].id;
    expect(() => parseLibraryExport(JSON.stringify(dupBlock))).toThrowError(/重複/);

    const badOverrides = structuredClone(base);
    badOverrides.documents[0].overrides = 'not-an-array';
    expect(() => parseLibraryExport(JSON.stringify(badOverrides))).toThrowError(
      /overrides/,
    );

    const badSettings = JSON.parse(validFileJson()) as {
      settings: Record<string, unknown>;
    };
    badSettings.settings.mixedLangMode = 'bogus';
    expect(() => parseLibraryExport(JSON.stringify(badSettings))).toThrowError(
      /mixedLangMode/,
    );
  });

  it('驗證失敗零寫入：書架與設定不變', async () => {
    const before = await documentStore.listSummaries();
    const settingsBefore = await settingsStore.get();
    const corrupt = JSON.parse(validFileJson()) as Record<string, unknown>;
    corrupt.version = 99;
    // 比照 App 流程：parse 先行，throw 即不進 libraryStore.importData
    expect(() => parseLibraryExport(JSON.stringify(corrupt))).toThrowError(
      LibraryTransferError,
    );
    expect(await documentStore.listSummaries()).toHaveLength(before.length);
    expect((await settingsStore.get()).fontSizePx).toBe(settingsBefore.fontSizePx);
  });
});

describe('S8 UI：EditBlock 區塊編輯意圖', () => {
  let container: HTMLDivElement;
  let root: Root;

  function mount(node: React.ReactNode) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root.render(node));
  }

  function buttonByText(text: string): HTMLButtonElement {
    const btn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes(text),
    );
    if (!btn) throw new Error(`button not found: ${text}`);
    return btn;
  }

  function click(el: HTMLElement) {
    act(() => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  }

  beforeEach(() => {
    HTMLDialogElement.prototype.showModal =
      HTMLDialogElement.prototype.showModal ??
      function (this: HTMLDialogElement) {
        this.open = true;
      };
    HTMLDialogElement.prototype.close =
      HTMLDialogElement.prototype.close ??
      function (this: HTMLDialogElement) {
        this.open = false;
      };
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function mountEditBlock(onBlockEdit = vi.fn()) {
    const target = block({ id: 'b1', text: '前半文字內容。後半文字內容。', anchor: '0|前半|0' });
    mount(
      <EditBlock
        block={target}
        isCurrentBlock={false}
        needsReview={false}
        isFocusedReview={false}
        canDelete
        onUpdateBlock={vi.fn()}
        onConfirmReview={vi.fn()}
        onBlockEdit={onBlockEdit}
        registerBlockRef={vi.fn()}
      />,
    );
    return { target, onBlockEdit };
  }

  it('在此後新增：表單提交轉發 add 意圖（角色/文字）', () => {
    const { onBlockEdit } = mountEditBlock();
    click(buttonByText('在此後新增'));
    const textarea = container.querySelector(
      'textarea[aria-label="新區塊文字"]',
    ) as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!;
    act(() => {
      setter.call(textarea, '新增的段落文字。');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    click(buttonByText('確認新增'));
    expect(onBlockEdit).toHaveBeenCalledWith({
      kind: 'add',
      afterBlockId: 'b1',
      text: '新增的段落文字。',
      role: 'body',
    });
  });

  it('在游標處拆分：未定位游標時停用，定位後轉發 split 意圖', () => {
    const { onBlockEdit } = mountEditBlock();
    const splitBtn = buttonByText('在游標處拆分');
    expect(splitBtn.disabled).toBe(true);
    const textarea = container.querySelector(
      'textarea[aria-label^="編輯區塊文字"]',
    ) as HTMLTextAreaElement;
    act(() => {
      textarea.focus();
      textarea.setSelectionRange(7, 7);
      textarea.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(buttonByText('在游標處拆分').disabled).toBe(false);
    click(buttonByText('在游標處拆分'));
    expect(onBlockEdit).toHaveBeenCalledWith({
      kind: 'split',
      blockId: 'b1',
      offset: 7,
      currentText: '前半文字內容。後半文字內容。',
    });
  });

  it('刪除兩段確認：先確認態、取消可退回、確認轉發 delete 意圖', () => {
    const { onBlockEdit } = mountEditBlock();
    click(buttonByText('刪除區塊'));
    expect(onBlockEdit).not.toHaveBeenCalled();
    click(buttonByText('取消'));
    expect(onBlockEdit).not.toHaveBeenCalled();
    click(buttonByText('刪除區塊'));
    click(buttonByText('確認刪除'));
    expect(onBlockEdit).toHaveBeenCalledWith({ kind: 'delete', blockId: 'b1' });
  });

  it('user-edit 區塊顯示手動編輯標記', () => {
    mount(
      <EditBlock
        block={block({ id: 'b2', text: '手動段落。', origin: 'user-edit' })}
        isCurrentBlock={false}
        needsReview={false}
        isFocusedReview={false}
        canDelete={false}
        onUpdateBlock={vi.fn()}
        onConfirmReview={vi.fn()}
        onBlockEdit={vi.fn()}
        registerBlockRef={vi.fn()}
      />,
    );
    expect(container.textContent).toContain('手動編輯區塊');
    expect(buttonByText('刪除區塊').disabled).toBe(true);
  });
});

describe('S8 UI：書架備份對話框明示與錯誤路徑', () => {
  let container: HTMLDivElement;
  let root: Root;

  function mount(node: React.ReactNode) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root.render(node));
  }

  beforeEach(() => {
    HTMLDialogElement.prototype.showModal =
      HTMLDialogElement.prototype.showModal ??
      function (this: HTMLDialogElement) {
        this.open = true;
      };
    HTMLDialogElement.prototype.close =
      HTMLDialogElement.prototype.close ??
      function (this: HTMLDialogElement) {
        this.open = false;
      };
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('明示不含原始檔/音訊與重合成額度、勾選選書、按書覆蓋', () => {
    mount(
      <LibraryTransferDialog
        open
        onClose={vi.fn()}
        actions={{ onExportLibrary: vi.fn(), onInspectLibraryImport: vi.fn(), onImportLibrary: vi.fn() }}
      />,
    );
    const text = container.textContent ?? '';
    expect(text).toContain('不含原始檔');
    expect(text).toContain('音訊快取');
    expect(text).toContain('TTS 額度');
    expect(text).toContain('勾選要匯入的書');
    expect(text).toContain('按書覆蓋');
    expect(text).toContain('未勾選不取代目前資料');
  });

  it('匯入失敗顯示錯誤訊息（損毀/版本不符）', async () => {
    const onInspectLibraryImport = vi.fn(async () => {
      throw new LibraryTransferError(
        'unsupported_version',
        '匯入檔案版本不符（檔案版本 2，本版支援版本 1），未匯入任何資料。',
      );
    });
    mount(
      <LibraryTransferDialog
        open
        onClose={vi.fn()}
        actions={{ onExportLibrary: vi.fn(), onInspectLibraryImport, onImportLibrary: vi.fn() }}
      />,
    );
    const input = container.querySelector(
      'input[aria-label="選擇書架備份檔"]',
    ) as HTMLInputElement;
    const file = new File(['{}'], 'backup.json', { type: 'application/json' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(onInspectLibraryImport).toHaveBeenCalledWith(file);
    expect(container.textContent).toContain('版本不符');
    expect(container.textContent).toContain('未匯入任何資料');
  });

  it('選書清單：預設全選、取消勾選後只匯入勾選書並明示覆蓋數', async () => {
    const onInspectLibraryImport = vi.fn(async () => ({
      exportedAt: '2027-01-01T00:00:00.000Z',
      books: [
        {
          id: 'book-a', title: '甲書', sentenceCount: 10, bookmarkCount: 2,
          updatedAt: '2027-01-01T00:00:00.000Z',
          overwritesExisting: true, revivesDeleted: false,
        },
        {
          id: 'book-b', title: '乙書', sentenceCount: 5, bookmarkCount: 0,
          updatedAt: '2027-01-01T00:00:00.000Z',
          overwritesExisting: false, revivesDeleted: true,
        },
      ],
      lexiconCount: 2,
      templateCount: 1,
      glyphMapCount: 0,
    }));
    const onImportLibrary = vi.fn(async () => ({
      documentCount: 1,
      overwrittenDocumentCount: 1,
      revivedDocumentCount: 0,
      lexiconCount: 2,
      templateCount: 1,
      bookmarkCount: 2,
      glyphMapCount: 0,
      glyphMapContestedCount: 0,
      settingsApplied: true,
    }));
    mount(
      <LibraryTransferDialog
        open
        onClose={vi.fn()}
        actions={{ onExportLibrary: vi.fn(), onInspectLibraryImport, onImportLibrary }}
      />,
    );
    const input = container.querySelector(
      'input[aria-label="選擇書架備份檔"]',
    ) as HTMLInputElement;
    const file = new File(['{}'], 'backup.json', { type: 'application/json' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.textContent).toContain('甲書');
    expect(container.textContent).toContain('將覆蓋現有書');
    expect(container.textContent).toContain('將覆蓋 1 本現有書');
    expect(container.textContent).toContain('將復活 1 本已刪除的書');
    const boxes = Array.from(
      container.querySelectorAll('input[type="checkbox"]'),
    ) as HTMLInputElement[];
    expect(boxes.slice(0, 2).every((b) => b.checked)).toBe(true);
    // 取消勾選乙書
    await act(async () => {
      boxes[1].click();
    });
    expect(container.textContent).not.toContain('將復活 1 本');
    const confirm = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('匯入勾選的 1 本書'),
    )!;
    await act(async () => {
      confirm.click();
    });
    expect(onImportLibrary).toHaveBeenCalledWith(file, {
      documentIds: new Set(['book-a']),
      includeSettings: true,
      includeLexicon: true,
      includeTemplates: true,
      includeGlyphMap: true,
    });
    expect(container.textContent).toContain('已匯入 1 本文件');
    expect(container.textContent).toContain('覆蓋既有 1 本');
  });
});
