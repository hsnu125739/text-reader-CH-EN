import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type {
  DocumentRecord,
  FingerprintSignature,
  ImportProgress,
  TextBlock,
} from '@reader/shared';
import * as dbFacade from '../src/adapters/db';
import { pdfAdapter } from '../src/adapters/formats/pdf';
import { toStructuredDoc } from '../src/domain/block-boundary';
import {
  runPersistStage,
  type PersistStore,
} from '../src/app/persist';
import type { PipelineNotice } from '../src/app/notices';
import {
  parseLocalFile,
} from '../src/app/orchestrator';
import type { WebParseResult } from '../src/core/structure/hierarchy';
import { getPdfLayoutPolicy } from '../src/parsers/pdf/layout-policy';
import { isAcademicMetadataNoise } from '../src/core/clean/predicates';
import { buildPdfBytes } from './pdf-builder';

/**
 * M4 PDF 複合化＋Persist 測試（主流程階段契約設計 §4.4／§4.7／§7.1／§6.2）：
 * - PDF Extract 複合階段邊界型別化：主流程經 ExtractParams 注入分類
 *   政策與窄介面，產出 StructuredDoc 直通 Finalize，分類時機（解析前）
 *   與樣本不變；DoD 為 pdf corpus＋快照零差異（corpus 套件護航）。
 * - Persist 階段化＋repository 門面：App 不再含 Persist 編排、
 *   不再直 import 23 函數；儲存失敗降級語意（Q-04）不變。
 * - rule-registry PDF 政策隨複合化收窄至 parsers/pdf 內部。
 * fake 分類／fake 儲存 port，永不真打 AI/TTS/IDB。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));

function makeFile(buffer: ArrayBuffer, name: string): File {
  return new File([buffer], name, { type: 'application/pdf' });
}

function textPdf(pages: number): ArrayBuffer {
  return buildPdfBytes(
    Array.from({ length: pages }, (_, i) => ({
      ops: [
        {
          text: `Page ${i + 1} composite stage paragraph for boundary testing purposes.`,
          x: 72,
          y: 720,
          fontSize: 12,
        },
        {
          text: `Additional narrative sentence number ${i + 1} ensures enough text.`,
          x: 72,
          y: 690,
          fontSize: 12,
        },
      ],
    })),
  );
}

describe('M4 PDF 複合階段邊界', () => {
  it('parseLocalFile PDF 走階段鏈：分類決策收斂、進度文案、Finalize 產出', async () => {
    const classify = vi.fn(async () => ({ category: 'academic' as const, confidence: 0.91 }));
    const progress: ImportProgress[] = [];
    const doc = await parseLocalFile(
      makeFile(textPdf(2), 'composite.pdf'),
      (p) => progress.push(p),
      { classify },
    );
    expect(classify).toHaveBeenCalledTimes(1);
    expect(doc.sourceFormat).toBe('pdf');
    expect(doc.category).toBe('academic');
    expect(doc.categorySource).toBe('ai');
    expect(doc.categoryConfidence).toBe(0.91);
    expect(doc.analysis?.categorySource).toBe('ai');
    expect(doc.blocks.length).toBeGreaterThan(0);
    expect(doc.blocks.every((b) => typeof b.anchor === 'string')).toBe(true);
    expect(doc.sentences.length).toBeGreaterThan(0);
    // reading→parsing（含複合階段內部頁進度）→analyzing→done
    expect(progress[0].stage).toBe('reading');
    expect(progress.at(-1)?.stage).toBe('done');
    expect(progress.some((p) => p.stage === 'analyzing')).toBe(true);
    expect(
      progress.some(
        (p) => p.stage === 'parsing' && p.message.includes('composite.pdf'),
      ),
    ).toBe(true);
  }, 30_000);

  it('指定類別經 ExtractParams 注入複合階段：不打 AI、source=specified', async () => {
    const classify = vi.fn(async () => ({ category: 'prose' as const, confidence: 0.9 }));
    const doc = await parseLocalFile(makeFile(textPdf(1), 'specified.pdf'), undefined, {
      category: 'slides',
      classify,
    });
    expect(classify).not.toHaveBeenCalled();
    expect(doc.category).toBe('slides');
    expect(doc.categorySource).toBe('specified');
  }, 30_000);

  it('adapter 邊界：params 優先於 input 同名欄位（續載形狀相容）', async () => {
    const bytes = textPdf(3);
    const viaParams = await pdfAdapter.extract(
      { buffer: bytes, fileName: 'a.pdf' },
      { range: { start: 2, end: 2 }, category: 'academic' },
    );
    expect(viaParams.category).toBe('academic');
    expect(viaParams.categorySource).toBe('specified');
    expect(viaParams.blocks.every((b) => b.pageNumber === 2)).toBe(true);
    const viaInput = await pdfAdapter.extract({
      buffer: bytes,
      fileName: 'a.pdf',
      range: { start: 3, end: 3 },
      category: 'prose',
    });
    expect(viaInput.blocks.every((b) => b.pageNumber === 3)).toBe(true);
  }, 30_000);

  it('toStructuredDoc 邊界轉換無損：只丟 anchor/flags/origin，決策收斂', () => {
    const block: TextBlock = {
      id: 'b-001',
      order: 0,
      role: 'heading',
      ruleRole: 'heading',
      text: '第一章',
      rawText: '第一章',
      pageNumber: 1,
      skipped: false,
      roleSource: 'rule',
      level: 1,
      ruleLevel: 1,
      anchor: '1|第一章|0',
      flags: ['none_answer'],
      origin: 'user-edit',
    };
    const parsed: WebParseResult = {
      title: 't',
      sourceFormat: 'pdf',
      detectedLayout: 'horizontal',
      category: 'academic',
      categorySource: 'fingerprint',
      categoryConfidence: 0.8,
      templateId: 'tpl-1',
      blocks: [block],
    };
    const structured = toStructuredDoc(parsed);
    expect(structured.decision).toEqual({
      category: 'academic',
      source: 'fingerprint',
      confidence: 0.8,
      templateId: 'tpl-1',
      learnable: true,
      degradations: [],
    });
    expect(structured.blocks[0]).toEqual({
      id: 'b-001',
      order: 0,
      text: '第一章',
      rawText: '第一章',
      pageNumber: 1,
      role: 'heading',
      ruleRole: 'heading',
      skipped: false,
      roleSource: 'rule',
      level: 1,
      ruleLevel: 1,
    });
    // category 缺省 fallback 指定類別／default（舊編排語意）
    const fallback = toStructuredDoc(
      { ...parsed, category: undefined, categorySource: undefined, templateId: undefined },
      'slides',
    );
    expect(fallback.decision.category).toBe('slides');
    expect(fallback.decision.source).toBe('default');
    expect(fallback.decision.learnable).toBe(false);
  });

  it('PDF 版面政策已收窄至 parsers/pdf 內部，數值與謂詞不變', () => {
    const registry = readFileSync(
      path.join(HERE, '../src/core/rule-registry.ts'),
      'utf8',
    );
    expect(registry).not.toContain('PdfLayoutPolicy');
    expect(registry).not.toContain('getPdfLayoutPolicy');
    expect(getPdfLayoutPolicy('prose')).toMatchObject({
      enableTwoColumnSplit: true,
      mergeAcrossNoise: true,
      splitOnSectionMarkers: false,
      preserveShortLines: false,
    });
    expect(getPdfLayoutPolicy('academic').isExtraNoiseLine).toBe(
      isAcademicMetadataNoise,
    );
    expect(getPdfLayoutPolicy()).toBe(getPdfLayoutPolicy('prose'));
  });
});

function fakeRecord(partial: Partial<DocumentRecord> = {}): DocumentRecord {
  return {
    id: 'doc-1',
    title: '測試文件',
    sourceFormat: 'pdf',
    detectedLayout: 'horizontal',
    category: 'academic',
    categorySource: 'ai',
    blocks: [],
    sentences: [],
    lastSentenceIndex: 0,
    totalEstimatedSeconds: 0,
    aiCleaned: false,
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
    ...partial,
  } as DocumentRecord;
}

function fakeStore(overrides: Partial<PersistStore> = {}): PersistStore & {
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    saveDocument: vi.fn(async (doc: DocumentRecord) => {
      calls.push('saveDocument');
      return { ...doc, rev: (doc.rev ?? 0) + 1 };
    }),
    saveSource: vi.fn(async () => {
      calls.push('saveSource');
      return true;
    }),
    requestPersistentStorage: vi.fn(async () => {
      calls.push('requestPersistentStorage');
      return true;
    }),
    saveTemplate: vi.fn(async () => {
      calls.push('saveTemplate');
    }),
    ...overrides,
  };
}

const fingerprint = {
  sourceKind: 'pdf',
  name: '測試範本',
} as unknown as FingerprintSignature;

describe('M4 Persist 階段＋repository 門面', () => {
  it('編排順序：原始檔→文件→範本學習，sourceId 與 learnedTemplate 回傳', async () => {
    const store = fakeStore();
    const record = fakeRecord({ fingerprintSignature: fingerprint });
    const out = await runPersistStage(
      {
        record,
        rawSource: { format: 'pdf', data: new Blob(['%PDF']), fileName: 'a.pdf' },
        saveSourceLocally: true,
        templateFingerprintEnabled: true,
        templates: [],
      },
      { store },
    );
    expect(store.calls).toEqual([
      'requestPersistentStorage',
      'saveSource',
      'saveDocument',
      'saveTemplate',
    ]);
    expect(out.saved).toBe(true);
    expect(out.record.sourceId).toBe('src-doc-1');
    expect(out.learnedTemplate?.category).toBe('academic');
    expect(store.saveDocument).toHaveBeenCalledWith(
      expect.objectContaining({ sourceId: 'src-doc-1' }),
    );
  });

  it('不存原始檔／specified 來源：不呼叫 source、不學習範本', async () => {
    const store = fakeStore();
    const out = await runPersistStage(
      {
        record: fakeRecord({
          categorySource: 'specified',
          fingerprintSignature: fingerprint,
        }),
        rawSource: { format: 'pdf', data: new Blob(['%PDF']) },
        saveSourceLocally: false,
        templateFingerprintEnabled: true,
        templates: [],
      },
      { store },
    );
    expect(store.calls).toEqual(['saveDocument']);
    expect(out.record.sourceId).toBeUndefined();
    expect(out.learnedTemplate).toBeUndefined();
  });

  it('儲存失敗降級不 throw：notice 可見、文件照常回傳（Q-04）', async () => {
    const notices: PipelineNotice[] = [];
    const store = fakeStore({
      saveSource: vi.fn(async () => {
        throw new Error('quota exceeded');
      }),
      saveDocument: vi.fn(async () => {
        throw new Error('idb closed');
      }),
    });
    const out = await runPersistStage(
      {
        record: fakeRecord(),
        rawSource: { format: 'pdf', data: new Blob(['%PDF']) },
        saveSourceLocally: true,
        templateFingerprintEnabled: false,
        templates: [],
      },
      { store, onNotice: (n) => notices.push(n) },
    );
    expect(out.saved).toBe(false);
    expect(out.record.sourceId).toBeUndefined();
    expect(notices).toHaveLength(2);
    expect(notices.every((n) => n.kind === 'storage' && n.code === 'STORAGE_FAILED')).toBe(true);
    expect(notices[0].message).toContain('quota exceeded');
    expect(notices[1].message).toContain('idb closed');
  });

  it('範本儲存失敗降級不 throw：文件照常落盤、無 learnedTemplate', async () => {
    const notices: PipelineNotice[] = [];
    const store = fakeStore({
      saveTemplate: vi.fn(async () => {
        throw new Error('template store closed');
      }),
    });
    const out = await runPersistStage(
      {
        record: fakeRecord({ fingerprintSignature: fingerprint }),
        saveSourceLocally: false,
        templateFingerprintEnabled: true,
        templates: [],
      },
      { store, onNotice: (n) => notices.push(n) },
    );
    expect(out.saved).toBe(true);
    expect(out.learnedTemplate).toBeUndefined();
    expect(notices).toHaveLength(1);
    expect(notices[0].message).toContain('template store closed');
  });

  it('repository 門面：分組 store 暴露、扁平函數不再直通', () => {
    for (const store of [
      'documentStore',
      'sourceStore',
      'templateStore',
      'lexiconStore',
      'audioCacheStore',
      'settingsStore',
      'libraryStore',
    ] as const) {
      expect(dbFacade[store]).toBeTypeOf('object');
    }
    expect(Object.keys(dbFacade.documentStore).sort()).toEqual([
      'delete',
      'get',
      'isTombstoned',
      'listSummaries',
      'save',
      'update',
      'updateProgress',
    ]);
    for (const flat of ['saveDocument', 'getDocument', 'saveSource', 'listSummaries']) {
      expect(dbFacade).not.toHaveProperty(flat);
    }
  });

  it('DoD：App 不再含 Persist 編排、不直 import repository 扁平函數', () => {
    const app = readFileSync(path.join(HERE, '../src/App.tsx'), 'utf8');
    expect(app).toContain('runPersistStage');
    for (const gone of [
      'buildSourceBlobRecord',
      'recordTemplateObservation',
      'assertStorageQuotaForBytes',
      'requestPersistentStorage',
      'saveSource',
    ]) {
      expect(app).not.toMatch(new RegExp(`\\b${gone}\\b`));
    }
    expect(app).not.toMatch(/from '\.\/adapters\/db\/repository'/);
  });
});
