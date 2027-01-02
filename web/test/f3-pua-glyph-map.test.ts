/**
 * F3 PUA 客戶端對映驗證：字體名＋碼點鍵、信心門檻與衝突裁決、字體
 * 缺失／歧義降級、IDB v2→v3 增量 upgrade（既有書架保留）、匯入先查表
 * 命中還原／未命中 Vision／結果寫回（fake Vision，永不真打）、
 * 匯出/匯入可選攜帶對映表與舊備份相容、PDF 抽取層逐字字體傳遞。
 */
import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { describe, expect, it, vi } from 'vitest';
import type { DocumentRecord, TextBlock } from '@reader/shared';
import {
  buildLibraryExport,
  buildLibraryImportPreview,
  parseLibraryExport,
  prepareLibraryImport,
} from '../src/app/library-transfer';
import { BackgroundTaskRunner } from '../src/app/background-tasks';
import {
  EnrichmentOrchestrator,
  type EnrichmentPorts,
} from '../src/app/enrichment';
import {
  ReaderSessionController,
  type ReaderSessionPorts,
} from '../src/app/session';
import {
  documentStore,
  glyphMapStore,
  libraryStore,
  DB_NAME,
} from '../src/adapters/db';
import {
  glyphMapKey,
  isDegradedGlyphFontName,
  makeGlyphMapEntry,
  mergeGlyphMapEntries,
  mergePuaFonts,
  normalizeGlyphFontName,
  planGlyphTableRestore,
  resolveGlyphMapUpsert,
  usablePuaFont,
} from '../src/core/glyph-map';
import { parsePdfFile } from '../src/parsers/pdf';
import { DEFAULT_SETTINGS } from '../src/types/settings';
import type { GlyphMapEntry } from '../src/types/storage';
import { buildPdfBytes } from './pdf-builder';

const PUA = '\uE001';
const flush = () => new Promise((r) => setTimeout(r, 0));
async function flushUntil(cond: () => boolean, tries = 100): Promise<void> {
  for (let i = 0; i < tries && !cond(); i++) await flush();
  expect(cond()).toBe(true);
}

let seq = 0;
function makeDoc(partial: Partial<DocumentRecord> = {}): DocumentRecord {
  seq += 1;
  const blocks: TextBlock[] = [
    {
      id: 'b-001',
      order: 0,
      role: 'body',
      ruleRole: 'body',
      text: `造字${PUA}測試正文。`,
      rawText: `造字${PUA}測試正文。`,
      skipped: false,
      pageNumber: 1,
      anchor: '1|造字|0',
    },
  ];
  return {
    id: `f3-doc-${seq}`,
    title: `F3 測試文件 ${seq}`,
    sourceFormat: 'pdf',
    detectedLayout: 'horizontal',
    category: 'prose',
    primaryLang: 'zh',
    blocks,
    sentences: [
      {
        id: 's-0',
        blockId: 'b-001',
        index: 0,
        text: blocks[0].text,
        lang: 'zh',
        role: 'body',
        isBlockEnd: true,
        estimatedSeconds: 2,
      },
    ],
    lastSentenceIndex: 0,
    totalEstimatedSeconds: 2,
    aiCleaned: false,
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
    ...partial,
  };
}

function entry(
  fontName: string,
  value: string,
  source: GlyphMapEntry['source'],
  confidence?: number,
): GlyphMapEntry {
  const made = makeGlyphMapEntry({
    fontName,
    char: PUA,
    value,
    source,
    confidence,
    nowIso: '2027-01-02T00:00:00.000Z',
  });
  if (!made) throw new Error('entry fixture invalid');
  return made;
}

describe('F3 對映核心（正規化／門檻／衝突／降級）', () => {
  it('字體名正規化：subset 前綴、字重後綴、分隔符收斂；通用字族與缺失降級', () => {
    expect(normalizeGlyphFontName('ABCDEE+DFKai-SB')).toBe('dfkaisb');
    expect(normalizeGlyphFontName('DFKaiSB')).toBe('dfkaisb');
    expect(normalizeGlyphFontName('MingLiU-Bold')).toBe('mingliu');
    expect(normalizeGlyphFontName('mingliu')).toBe('mingliu');
    expect(normalizeGlyphFontName('Times-Roman')).toBe('times');
    expect(normalizeGlyphFontName('sans-serif')).toBeUndefined();
    expect(normalizeGlyphFontName('serif')).toBeUndefined();
    expect(normalizeGlyphFontName('')).toBeUndefined();
    expect(normalizeGlyphFontName(undefined)).toBeUndefined();
    // 同碼點不同字體不同鍵；同字體不同字重同鍵
    expect(glyphMapKey('mingliu', 0xe001)).not.toBe(glyphMapKey('dfkaisb', 0xe001));
    expect(entry('MingLiU-Bold', '龘', 'user').key).toBe(
      entry('mingliu', '龘', 'user').key,
    );
    // 不可用字體／非 PUA／空白值不建紀錄
    expect(makeGlyphMapEntry({ fontName: 'serif', char: PUA, value: '龘', source: 'user' })).toBeUndefined();
    expect(makeGlyphMapEntry({ fontName: 'mingliu', char: '字', value: '龘', source: 'user' })).toBeUndefined();
    expect(makeGlyphMapEntry({ fontName: 'mingliu', char: PUA, value: ' ', source: 'user' })).toBeUndefined();
    expect(makeGlyphMapEntry({ fontName: 'mingliu', char: PUA, value: '字'.repeat(17), source: 'vision' })).toBeUndefined();
    expect(normalizeGlyphFontName('Font|A')).toBe('fonta');
  });

  it('衝突裁決：user 勝出清除、強證據異值 contested、弱證據不挑戰', () => {
    const vision = entry('fonta', '龘', 'vision');
    const user = entry('fonta', '靐', 'user');
    expect(resolveGlyphMapUpsert(vision, user).outcome).toBe('replaced');
    // 既有 user 被 vision 異值挑戰：主值保留但標記 contested 停自動套用
    const challenged = resolveGlyphMapUpsert(user, vision);
    expect(challenged.outcome).toBe('contested');
    expect(challenged.entry.value).toBe('靐');
    expect(challenged.entry.contested?.value).toBe('龘');
    const imported = entry('fonta', '齉', 'import', 0.6);
    expect(resolveGlyphMapUpsert(imported, vision).outcome).toBe('replaced');
    expect(resolveGlyphMapUpsert(vision, imported).outcome).toBe('conflict-kept');
    // 同優先同信心異值：標記 contested（取代 first-wins 靜默保留）
    const vision2 = entry('fonta', '靐', 'vision');
    const contested = resolveGlyphMapUpsert(vision, vision2);
    expect(contested.outcome).toBe('contested');
    expect(contested.entry.value).toBe('龘');
    expect(contested.entry.contested?.value).toBe('靐');
    // 使用者確認任一值清除 contested
    const resolved = resolveGlyphMapUpsert(contested.entry, entry('fonta', '靐', 'user'));
    expect(resolved.outcome).toBe('replaced');
    expect(resolved.entry.value).toBe('靐');
    expect(resolved.entry.contested).toBeUndefined();
    // 同值證據升級：vision 條目被 user 同值確認後來源升級
    const upgraded = resolveGlyphMapUpsert(vision, entry('fonta', '龘', 'user'));
    expect(upgraded.outcome).toBe('replaced');
    expect(upgraded.entry.source).toBe('user');
    expect(resolveGlyphMapUpsert(undefined, vision).outcome).toBe('inserted');
    // user 修正自己先前的 user 確認：最新意圖勝出
    expect(
      resolveGlyphMapUpsert(entry('fonta', '龘', 'user'), entry('fonta', '靐', 'user'))
        .outcome,
    ).toBe('replaced');
  });

  it('查表規劃：命中達門檻還原、低信心不套用、未命中送 Vision、字體歧義/缺失降級', () => {
    const entries = [
      entry('fonthit', '龘', 'vision'),
      entry('fontlow', '靐', 'import', 0.6),
    ];
    const plan = planGlyphTableRestore(
      [PUA, '\uE002', '\uE003', '\uE004', '\uE005'],
      {
        [PUA]: ['fonthit'],
        '\uE002': ['fontlow'],
        '\uE003': ['fontmiss'],
        '\uE004': ['fonthit', 'fontother'],
        '\uE005': [''],
      },
      entries,
    );
    // E002/E003 之鍵碼點不同於條目 E001，故皆未命中；低信心以同碼點驗證如下
    expect(plan.hits).toEqual({ [PUA]: '龘' });
    expect(plan.misses).toEqual(['\uE002', '\uE003']);
    expect(plan.degraded).toEqual(['\uE004', '\uE005']);
    const lowPlan = planGlyphTableRestore([PUA], { [PUA]: ['fontlow'] }, entries);
    expect(lowPlan.hits).toEqual({});
    expect(lowPlan.lowConfidence).toEqual([PUA]);
    // 舊文件無 puaFonts：全部降級（既有 Vision 行為不變）
    expect(planGlyphTableRestore([PUA], undefined, entries).degraded).toEqual([PUA]);
    expect(usablePuaFont({ [PUA]: ['FontHit'] }, PUA)).toBe('fonthit');
  });

  it('puaFonts 聯集：跨段同字元多字體成歧義、哨兵保留', () => {
    const merged = mergePuaFonts(
      { [PUA]: ['fonta'] },
      { [PUA]: ['fontb'], '\uE002': [''] },
    );
    expect(merged).toEqual({ [PUA]: ['fonta', 'fontb'], '\uE002': [''] });
    expect(usablePuaFont(merged, PUA)).toBeUndefined();
    expect(mergePuaFonts(undefined, undefined)).toBeUndefined();
  });
});

describe('F3 IDB glyphMap store（fake-indexeddb）', () => {
  it('v2→v3 增量 upgrade：既有書架保留、glyphMap store 新增可用', async () => {
    // 先以 v2 形狀建 DB 並寫入文件（模擬 F3 前使用者書架）
    const legacy = makeDoc();
    const db2 = await openDB(DB_NAME, 2, {
      upgrade(db) {
        db.createObjectStore('summaries', { keyPath: 'id' });
        db.createObjectStore('documents', { keyPath: 'id' });
        const sources = db.createObjectStore('sources', { keyPath: 'id' });
        sources.createIndex('by-documentId', 'documentId');
        const cache = db.createObjectStore('audioCache', { keyPath: 'key' });
        cache.createIndex('by-lastAccessedAt', ['lastAccessedAt', 'byteLength']);
        cache.createIndex('by-documentId', 'documentId');
        db.createObjectStore('settings');
        db.createObjectStore('templates', { keyPath: 'id' });
        db.createObjectStore('lexicon', { keyPath: 'id' });
        db.createObjectStore('tombstones', { keyPath: 'documentId' });
        const bookmarks = db.createObjectStore('bookmarks', { keyPath: 'id' });
        bookmarks.createIndex('by-documentId', 'documentId');
      },
    });
    await db2.put('documents', legacy);
    db2.close();

    // repository 以 v3 開啟：文件原地保留、對映表可寫讀
    const loaded = await documentStore.get(legacy.id);
    expect(loaded?.id).toBe(legacy.id);
    const results = await glyphMapStore.upsert([entry('fontupgrade', '龘', 'user')]);
    expect(results[0].outcome).toBe('inserted');
    expect(
      (await glyphMapStore.list()).some((e) => e.fontName === 'fontupgrade'),
    ).toBe(true);
    await documentStore.delete(legacy.id);
  });

  it('upsert 衝突裁決落盤：vision 異值標記 contested、user 修正勝出清除', async () => {
    await glyphMapStore.upsert([entry('fontstore', '龘', 'user')]);
    const kept = await glyphMapStore.upsert([entry('fontstore', '靐', 'vision')]);
    expect(kept[0].outcome).toBe('contested');
    expect(
      (await glyphMapStore.list()).find((e) => e.fontName === 'fontstore')
        ?.contested?.value,
    ).toBe('靐');
    const replaced = await glyphMapStore.upsert([entry('fontstore', '靐', 'user')]);
    expect(replaced[0].outcome).toBe('replaced');
    const stored = (await glyphMapStore.list()).find(
      (e) => e.fontName === 'fontstore',
    );
    expect(stored?.value).toBe('靐');
    expect(stored?.source).toBe('user');
  });
});

interface Harness {
  orchestrator: EnrichmentOrchestrator;
  getDoc: () => DocumentRecord;
}
function makeHarness(
  initial: DocumentRecord,
  ports: Partial<EnrichmentPorts> = {},
): Harness {
  let active: DocumentRecord | null = initial;
  const orchestrator = new EnrichmentOrchestrator(
    {
      getActiveDoc: () => active,
      getSettings: () => ({
        mixedLangMode: 'auto_per_sentence',
        readingOptions: {},
        aiAssistEnabled: true,
      }),
      getPlayerIndex: () => 0,
      commitDoc: async (doc) => {
        active = doc;
        return true;
      },
      glyphMapTable: glyphMapStore,
      ...ports,
    },
    new BackgroundTaskRunner(),
  );
  return { orchestrator, getDoc: () => active! };
}

describe('F3 匯入流程整合（查表→Vision→寫回，fake Vision）', () => {
  it('查表命中直接還原：零 Vision、不需解鎖', async () => {
    await glyphMapStore.upsert([entry('fonthitflow', '龘', 'vision')]);
    let visionCalls = 0;
    const doc = makeDoc({ puaFonts: { [PUA]: ['fonthitflow'] } });
    const h = makeHarness(doc, {
      recognizePuaGlyphs: async () => {
        visionCalls += 1;
        return { results: {}, modelUsed: 'fake' };
      },
    });
    h.orchestrator.triggerPua(doc, false);
    await flushUntil(() => h.getDoc().glyphMap?.[PUA] === '龘');
    expect(visionCalls).toBe(0);
    expect(h.getDoc().blocks[0].text).toContain('龘');
    expect(h.getDoc().blocks[0].rawText).toContain(PUA);
  });

  it('未命中送 Vision、結果寫回表；同字體新文件查表命中', async () => {
    let visionCalls = 0;
    const doc = makeDoc({ puaFonts: { [PUA]: ['fontvisionflow'] } });
    const h = makeHarness(doc, {
      resolveSourceBuffer: async () => new ArrayBuffer(8),
      renderPuaContactSheet: async () => ({
        base64: 'AA==',
        mimeType: 'image/png' as const,
      }),
      recognizePuaGlyphs: async () => {
        visionCalls += 1;
        return { results: { '1': { best: '靐', alts: [] } }, modelUsed: 'fake' };
      },
    });
    h.orchestrator.triggerPua(doc, true);
    await flushUntil(() => h.getDoc().glyphMap?.[PUA] === '靐');
    expect(visionCalls).toBe(1);
    const stored = (await glyphMapStore.list()).find(
      (e) => e.fontName === 'fontvisionflow',
    );
    expect(stored).toMatchObject({ value: '靐', source: 'vision', confidence: 0.8 });

    // 新文件同字體同碼點：查表還原、零 Vision
    const doc2 = makeDoc({ puaFonts: { [PUA]: ['fontvisionflow'] } });
    const h2 = makeHarness(doc2, {
      recognizePuaGlyphs: async () => {
        visionCalls += 1;
        return { results: {}, modelUsed: 'fake' };
      },
    });
    h2.orchestrator.triggerPua(doc2, false);
    await flushUntil(() => h2.getDoc().glyphMap?.[PUA] === '靐');
    expect(visionCalls).toBe(1);
  });

  it('字體缺失/歧義降級：Vision 照跑但結果不寫表、不誤還原', async () => {
    let visionCalls = 0;
    const ports: Partial<EnrichmentPorts> = {
      resolveSourceBuffer: async () => new ArrayBuffer(8),
      renderPuaContactSheet: async () => ({
        base64: 'AA==',
        mimeType: 'image/png' as const,
      }),
      recognizePuaGlyphs: async () => {
        visionCalls += 1;
        return { results: { '1': { best: '龘', alts: [] } }, modelUsed: 'fake' };
      },
    };
    // 無 puaFonts（舊文件）
    const legacy = makeDoc();
    const h1 = makeHarness(legacy, ports);
    h1.orchestrator.triggerPua(legacy, true);
    await flushUntil(() => h1.getDoc().glyphMap?.[PUA] === '龘');
    expect(visionCalls).toBe(1);
    // 歧義字體
    const ambiguous = makeDoc({ puaFonts: { [PUA]: ['fontamb1', 'fontamb2'] } });
    const h2 = makeHarness(ambiguous, ports);
    h2.orchestrator.triggerPua(ambiguous, true);
    await flushUntil(() => h2.getDoc().glyphMap?.[PUA] === '龘');
    expect(visionCalls).toBe(2);
    const fonts = (await glyphMapStore.list()).map((e) => e.fontName);
    expect(fonts).not.toContain('fontamb1');
    expect(fonts).not.toContain('fontamb2');
  });

  it('低信心條目不自動還原、不阻擋 Vision；puaAutoPaused 查表不跑', async () => {
    await glyphMapStore.upsert([entry('fontlowflow', '齉', 'import', 0.6)]);
    let visionCalls = 0;
    const doc = makeDoc({ puaFonts: { [PUA]: ['fontlowflow'] } });
    const h = makeHarness(doc, {
      resolveSourceBuffer: async () => new ArrayBuffer(8),
      renderPuaContactSheet: async () => ({
        base64: 'AA==',
        mimeType: 'image/png' as const,
      }),
      recognizePuaGlyphs: async () => {
        visionCalls += 1;
        return { results: { '1': { best: '龘', alts: [] } }, modelUsed: 'fake' };
      },
    });
    h.orchestrator.triggerPua(doc, true);
    await flushUntil(() => h.getDoc().glyphMap?.[PUA] === '龘');
    expect(visionCalls).toBe(1);

    await glyphMapStore.upsert([entry('fontpaused', '龘', 'user')]);
    const paused = makeDoc({
      puaFonts: { [PUA]: ['fontpaused'] },
      puaAutoPaused: true,
    });
    const h2 = makeHarness(paused);
    h2.orchestrator.triggerPua(paused, false);
    await flush();
    await flush();
    expect(h2.getDoc().glyphMap?.[PUA]).toBeUndefined();
  });

  it('既有資產回填：glyphMap 與建議同值→vision、使用者改值→user', async () => {
    const doc = makeDoc({
      puaFonts: { [PUA]: ['fontbackfill'] },
      glyphMap: { [PUA]: '靐' },
      glyphSuggestions: { [PUA]: { best: '龘', alts: [] } },
    });
    const h = makeHarness(doc);
    h.orchestrator.triggerPua(doc, false);
    await flush();
    await flush();
    await flush();
    const stored = (await glyphMapStore.list()).find(
      (e) => e.fontName === 'fontbackfill',
    );
    expect(stored).toMatchObject({ value: '靐', source: 'user', confidence: 1 });
  });
});

describe('F3 匯出/匯入對映表（可選攜帶、舊備份相容）', () => {
  const ALL = (ids: string[], includeGlyphMap = true) => ({
    documentIds: new Set(ids),
    includeSettings: true,
    includeLexicon: true,
    includeTemplates: true,
    includeGlyphMap,
  });

  it('匯出含對映、勾選匯入合併裁決、未勾選不動、預覽明示筆數', async () => {
    const doc = makeDoc();
    await documentStore.save(doc);
    await glyphMapStore.upsert([entry('fonttransfer', '龘', 'user')]);
    const snapshot = await libraryStore.readForExport();
    expect(
      snapshot.glyphMapEntries.some((e) => e.fontName === 'fonttransfer'),
    ).toBe(true);

    const file = buildLibraryExport(
      {
        documents: [doc],
        settings: DEFAULT_SETTINGS,
        lexicon: [],
        templates: [],
        bookmarks: [],
        // 備份中同鍵 vision 異值（不應覆寫既有 user）＋新鍵
        glyphMapEntries: [
          entry('fonttransfer', '靐', 'vision'),
          entry('fonttransfernew', '齉', 'vision'),
        ],
      },
      new Date(),
    );
    const parsed = parseLibraryExport(JSON.stringify(file));
    const preview = buildLibraryImportPreview(parsed, {
      existingDocumentIds: [doc.id],
      tombstonedDocumentIds: [],
    });
    expect(preview.glyphMapCount).toBe(2);

    const result = await libraryStore.importData(
      prepareLibraryImport(parsed, ALL([doc.id])),
    );
    expect(result.glyphMapWrittenCount).toBe(1);
    // 備份 vision 異值挑戰既有 user：標記 contested 待手動確認
    expect(result.glyphMapContestedCount).toBe(1);
    expect(result.glyphMapConflictKeptCount).toBe(0);
    const entries = await glyphMapStore.list();
    expect(entries.find((e) => e.fontName === 'fonttransfer')?.value).toBe('龘');
    expect(entries.find((e) => e.fontName === 'fonttransfernew')?.value).toBe('齉');

    // 未勾選：不匯入
    const unchecked = prepareLibraryImport(parsed, ALL([doc.id], false));
    expect(unchecked.glyphMapEntries).toEqual([]);
    await documentStore.delete(doc.id);
  });

  it('舊備份無對映欄位可匯入且不動既有；條目正規化重算鍵、來源缺省封頂、損毀拒絕', async () => {
    const doc = makeDoc();
    await documentStore.save(doc);
    const legacy = buildLibraryExport(
      {
        documents: [doc],
        settings: DEFAULT_SETTINGS,
        lexicon: [],
        templates: [],
        bookmarks: [],
      },
      new Date(),
    ) as unknown as Record<string, unknown>;
    expect(legacy.glyphMapEntries).toBeUndefined();
    const parsedLegacy = parseLibraryExport(JSON.stringify(legacy));
    expect(
      buildLibraryImportPreview(parsedLegacy, {
        existingDocumentIds: [doc.id],
        tombstonedDocumentIds: [],
      }).glyphMapCount,
    ).toBeNull();
    const before = (await glyphMapStore.list()).length;
    const legacyResult = await libraryStore.importData(
      prepareLibraryImport(parsedLegacy, ALL([doc.id])),
    );
    expect(legacyResult.glyphMapWrittenCount).toBe(0);
    expect((await glyphMapStore.list()).length).toBe(before);

    // 手改備份：key 造假、字體未正規化、來源缺省 → 重算鍵＋信心封頂 0.6
    const tampered = JSON.parse(JSON.stringify(legacy)) as Record<string, unknown>;
    tampered.glyphMapEntries = [
      {
        key: 'fake|key',
        fontName: 'ABCDEE+Font-Tampered-Bold',
        codePoint: 0xe001,
        value: '龘',
        confidence: 1,
        updatedAt: '2027-01-02T00:00:00.000Z',
      },
    ];
    const parsedTampered = parseLibraryExport(JSON.stringify(tampered));
    expect(parsedTampered.glyphMapEntries?.[0]).toMatchObject({
      fontName: 'fonttampered',
      key: 'fonttampered|U+E001',
      source: 'import',
      confidence: 0.6,
    });

    // 通用字族／非 PUA 碼點／重複鍵：全檔拒絕零寫入
    for (const bad of [
      [{ ...entry('fontx', '龘', 'user'), fontName: 'serif' }],
      [{ ...entry('fontx', '龘', 'user'), codePoint: 0x4e2d }],
      [entry('fontdup', '龘', 'user'), entry('fontdup', '靐', 'user')],
    ]) {
      const badFile = JSON.parse(JSON.stringify(legacy)) as Record<string, unknown>;
      badFile.glyphMapEntries = bad;
      expect(() => parseLibraryExport(JSON.stringify(badFile))).toThrowError(
        /形狀異常/,
      );
    }
    await documentStore.delete(doc.id);
  });
});

describe('F3 PDF 抽取層字體傳遞', () => {
  it('PUA 字元記錄實際字體；同字元兩字體成歧義清單', async () => {
    const body = '這是足夠長的正文內容用來通過掃描偵測門檻並且包含造字';
    const single = buildPdfBytes([
      {
        ops: [
          { text: `${body}${PUA}。`, x: 72, y: 700, fontSize: 12, font: 'cjk' },
          { text: `${body}第二行。`, x: 72, y: 680, fontSize: 12, font: 'cjk' },
        ],
      },
    ]);
    const parsedSingle = await parsePdfFile(single, 'pua-single.pdf', undefined, {
      category: 'prose',
    });
    expect(parsedSingle.puaFonts?.[PUA]).toEqual(['helvetica']);
    expect(parsedSingle.blocks.some((b) => b.text.includes(PUA))).toBe(true);

    const dual = buildPdfBytes([
      {
        ops: [
          { text: `${body}${PUA}。`, x: 72, y: 700, fontSize: 12, font: 'cjk' },
          { text: `${body}${PUA}。`, x: 72, y: 680, fontSize: 12, font: 'cjk-serif' },
        ],
      },
    ]);
    const parsedDual = await parsePdfFile(dual, 'pua-dual.pdf', undefined, {
      category: 'prose',
    });
    expect(parsedDual.puaFonts?.[PUA]).toEqual(['helvetica', 'times']);
    expect(usablePuaFont(parsedDual.puaFonts, PUA)).toBeUndefined();
  });
});

describe('F3 手動確認寫表（session controller）', () => {
  async function openSession(doc: DocumentRecord) {
    const upsert = vi.fn(async (_entries: readonly GlyphMapEntry[]) => []);
    const ports = {
      getSettings: vi.fn(() => DEFAULT_SETTINGS),
      getTemplates: vi.fn(() => []),
      getLexicon: vi.fn(() => []),
      upsertSummary: vi.fn(),
      removeSummary: vi.fn(),
      applyProgressToSummary: vi.fn(),
      upsertTemplate: vi.fn(),
      upsertLexiconEntry: vi.fn(),
      onAppNotice: vi.fn(),
      patchSettings: vi.fn(),
      openSettings: vi.fn(),
      refreshCacheStats: vi.fn(async () => {}),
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
      stores: {
        document: {
          get: vi.fn(async () => doc),
          save: vi.fn(async () => true),
          update: vi.fn(async (d: DocumentRecord) => ({
            status: 'saved' as const,
            doc: d,
            rev: (d.rev ?? 0) + 1,
            merged: false,
          })),
          delete: vi.fn(async () => {}),
          isTombstoned: vi.fn(async () => false),
          updateProgress: vi.fn(async () => {}),
        },
        source: { getByDocumentId: vi.fn(async () => undefined) },
        template: { save: vi.fn(async () => {}) },
        lexicon: { save: vi.fn(async () => {}) },
        glyphMap: { upsert },
      },
    };
    const controller = new ReaderSessionController(
      ports as unknown as ReaderSessionPorts,
    );
    await controller.openDocument({ id: doc.id });
    return { controller, upsert };
  }

  it('對話框套用寫入 user 條目；字體缺失降級不寫', async () => {
    const doc = makeDoc({ puaFonts: { [PUA]: ['fontmanual'] } });
    const { controller, upsert } = await openSession(doc);
    controller.intents.applyGlyphMap({ [PUA]: '龘' });
    await flushUntil(() => upsert.mock.calls.length > 0);
    expect(upsert.mock.calls[0][0][0]).toMatchObject({
      fontName: 'fontmanual',
      value: '龘',
      source: 'user',
      confidence: 1,
    });

    const legacy = makeDoc();
    const second = await openSession(legacy);
    second.controller.intents.applyGlyphMap({ [PUA]: '龘' });
    await flush();
    await flush();
    expect(second.upsert).not.toHaveBeenCalled();
  });
});


describe('PUA 建議 1+2+3（EUDC 合併／contested／降級清單）', () => {
  it('EUDC 家族正規化合併；降級清單不建紀錄', () => {
    expect(normalizeGlyphFontName('TTE34BEA1Ft00CID')).toBe('eudc');
    expect(normalizeGlyphFontName('tte0123abct00cid')).toBe('eudc');
    expect(normalizeGlyphFontName('EUDC')).toBe('eudc');
    expect(normalizeGlyphFontName('ABCDEE+EUDC')).toBe('eudc');
    // 非 7 位 hex 的 tte 名不誤合併
    expect(normalizeGlyphFontName('TTE123t00CID')).toBe('tte123t00cid');
    expect(normalizeGlyphFontName('X1234ABCD')).toBeUndefined();
    expect(normalizeGlyphFontName('CIDFont+F1')).toBeUndefined();
    expect(normalizeGlyphFontName('ABCDEE+CIDFont+F12')).toBeUndefined();
    expect(isDegradedGlyphFontName('X1234ABCD')).toBe(true);
    expect(isDegradedGlyphFontName('mingliu')).toBe(false);
    expect(
      makeGlyphMapEntry({ fontName: 'X1234ABCD', char: PUA, value: '龘', source: 'vision' }),
    ).toBeUndefined();
    expect(
      makeGlyphMapEntry({ fontName: 'CIDFont+F2', char: PUA, value: '龘', source: 'user' }),
    ).toBeUndefined();
    // tte 與 eudc 同碼點同鍵（跨書複用）
    expect(entry('TTE34BEA1Ft00CID', '著', 'vision').key).toBe('eudc|U+E001');
    expect(entry('EUDC', '著', 'vision').key).toBe('eudc|U+E001');
  });

  it('多 tte 字體紀錄合併後唯一可用（著不歧義降級）；混哨兵/降級仍降級', () => {
    const fonts = {
      [PUA]: ['tte34bea1ft00cid', 'tte0123abct00cid', 'eudc'],
    };
    expect(usablePuaFont(fonts, PUA)).toBe('eudc');
    expect(usablePuaFont({ [PUA]: ['eudc', ''] }, PUA)).toBeUndefined();
    expect(usablePuaFont({ [PUA]: ['x1234abcd'] }, PUA)).toBeUndefined();
    expect(usablePuaFont({ [PUA]: ['eudc', 'mingliu'] }, PUA)).toBeUndefined();
    const merged = mergePuaFonts(
      { [PUA]: ['tte34bea1ft00cid'] },
      { [PUA]: ['tte0123abct00cid'] },
    );
    expect(merged).toEqual({ [PUA]: ['eudc'] });
  });

  it('查表跨書命中：tte 舊條目命中 eudc 文件；contested 不自動套用', () => {
    const oldEntry: GlyphMapEntry = {
      key: 'tte34bea1ft00cid|U+E001',
      fontName: 'tte34bea1ft00cid',
      codePoint: 0xe001,
      value: '著',
      confidence: 0.8,
      source: 'vision',
      updatedAt: '2027-01-02T00:00:00.000Z',
    };
    const plan = planGlyphTableRestore([PUA], { [PUA]: ['eudc'] }, [oldEntry]);
    expect(plan.hits).toEqual({ [PUA]: '著' });
    // 同碼點異值合併成 contested：不命中、列入 contested 分流
    const conflict = planGlyphTableRestore(
      [PUA],
      { [PUA]: ['tte34bea1ft00cid'] },
      [oldEntry, entry('EUDC', '者', 'vision')],
    );
    expect(conflict.hits).toEqual({});
    expect(conflict.contested).toEqual([
      { char: PUA, value: '著', challengerValue: '者' },
    ]);
    // 降級條目合併時丟棄
    expect(
      mergeGlyphMapEntries([
        { ...oldEntry, key: 'x1234abcd|U+E001', fontName: 'x1234abcd' },
      ]),
    ).toEqual([]);
  });

  it('舊鍵遷移落盤：store 內 tte 鍵讀取時合併為 eudc、降級條目移除', async () => {
    const db = await openDB(DB_NAME);
    await db.put('glyphMap', {
      key: 'tte34bea1ft00cid|U+E5E3',
      fontName: 'tte34bea1ft00cid',
      codePoint: 0xe5e3,
      value: '著',
      confidence: 0.8,
      source: 'vision',
      updatedAt: '2027-01-02T00:00:00.000Z',
    });
    await db.put('glyphMap', {
      key: 'x1234abcd|U+E5E3',
      fontName: 'x1234abcd',
      codePoint: 0xe5e3,
      value: '者',
      confidence: 0.8,
      source: 'vision',
      updatedAt: '2027-01-02T00:00:00.000Z',
    });
    db.close();
    const listed = await glyphMapStore.list();
    expect(listed.find((e) => e.codePoint === 0xe5e3)?.key).toBe('eudc|U+E5E3');
    expect(listed.some((e) => e.fontName === 'x1234abcd')).toBe(false);
    // 落盤確認：原始 store 已無舊鍵
    const db2 = await openDB(DB_NAME);
    expect(await db2.get('glyphMap', 'tte34bea1ft00cid|U+E5E3')).toBeUndefined();
    expect(await db2.get('glyphMap', 'eudc|U+E5E3')).toBeDefined();
    db2.close();
  });

  it('匯入備份：tte+eudc 同碼點合併、降級條目略過不全檔拒絕', async () => {
    const doc = makeDoc();
    const legacy = buildLibraryExport(
      {
        documents: [doc],
        settings: DEFAULT_SETTINGS,
        lexicon: [],
        templates: [],
        bookmarks: [],
      },
      new Date(),
    ) as unknown as Record<string, unknown>;
    legacy.glyphMapEntries = [
      { ...entry('fontkeep', '著', 'vision'), fontName: 'TTE34BEA1Ft00CID', codePoint: 0xe5e3, key: 'tte34bea1ft00cid|U+E5E3' },
      { ...entry('fontkeep', '著', 'vision'), fontName: 'EUDC', codePoint: 0xe5e3, key: 'eudc|U+E5E3' },
      { ...entry('fontkeep', '龘', 'vision'), fontName: 'X1234ABCD' },
    ];
    const parsed = parseLibraryExport(JSON.stringify(legacy));
    expect(parsed.glyphMapEntries).toHaveLength(1);
    expect(parsed.glyphMapEntries?.[0]).toMatchObject({
      key: 'eudc|U+E5E3',
      value: '著',
    });
  });

  it('contested 文件：不自動套用、不送 Vision、提示手動確認', async () => {
    await glyphMapStore.upsert([entry('fontcontested', '龘', 'vision')]);
    const challenged = await glyphMapStore.upsert([
      entry('fontcontested', '靐', 'vision'),
    ]);
    expect(challenged[0].outcome).toBe('contested');
    let visionCalls = 0;
    const errors: string[] = [];
    const doc = makeDoc({ puaFonts: { [PUA]: ['fontcontested'] } });
    const h = makeHarness(doc, {
      recognizePuaGlyphs: async () => {
        visionCalls += 1;
        return { results: {}, modelUsed: 'fake' };
      },
      onPuaError: (error) => {
        if (error) errors.push(error.message);
      },
    });
    h.orchestrator.triggerPua(doc, true);
    await flushUntil(() => errors.length > 0);
    await flush();
    expect(errors[0]).toContain('造字對映衝突');
    expect(errors[0]).toContain('龘');
    expect(errors[0]).toContain('靐');
    expect(visionCalls).toBe(0);
    expect(h.getDoc().glyphMap?.[PUA]).toBeUndefined();
  });
});
