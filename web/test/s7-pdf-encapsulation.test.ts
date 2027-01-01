import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { FingerprintSignature, TemplateFingerprintRecord } from '@reader/shared';
import { LOCAL_FILE_ADAPTERS, pdfAdapter } from '../src/adapters/formats';
import { toPdfPipelineError } from '../src/adapters/formats/pdf';
import { capabilitiesOf } from '../src/domain/capabilities';
import { createClassificationService } from '../src/app/classification';
import type { PipelineNotice } from '../src/app/notices';
import {
  parseLocalFile,
} from '../src/app/orchestrator';
import { computeSha256Hex, verifyAndCacheReupload } from '../src/core/staged-loader';
import { PipelineError } from '../src/domain/errors';
import { buildPdfBytes } from './pdf-builder';

/**
 * S7 PDF 封裝驗證（fake 分類，永不真打 AI）：
 * - Q-03 長 PDF 首段範本比對為唯一行為改變（reason code: Q-03）；
 *   corpus 四類 PDF 強制指定類別＋停用分段＋無範本比對器，故零差異、無需白名單更新。
 * - 分類時機（解析前）與樣本（glyph 原文）不變；降級 notice（Q-04）；
 *   PipelineError 收尾；軟警告／配額接軌（C-171）；編排層無格式名分支。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));

function makeFile(buffer: ArrayBuffer, name: string): File {
  return new File([buffer], name, { type: 'application/pdf' });
}

function textPdf(pages: number, label = 'content'): ArrayBuffer {
  return buildPdfBytes(
    Array.from({ length: pages }, (_, i) => ({
      ops: [
        {
          text: `Page ${i + 1} ${label} paragraph for encapsulation testing purposes.`,
          x: 72,
          y: 720,
          fontSize: 12,
        },
        {
          text: `Additional narrative sentence number ${i + 1} ensures enough text per page.`,
          x: 72,
          y: 690,
          fontSize: 12,
        },
      ],
    })),
  );
}

const fakeTemplate = {
  id: 'tpl-long-pdf',
  category: 'academic',
} as TemplateFingerprintRecord;

describe('S7 PDF 封裝：registry 與編排層', () => {
  it('pdf adapter 與其他 adapter 同形狀，capabilities 與 registry 一致', () => {
    expect(pdfAdapter.format).toBe('pdf');
    expect(pdfAdapter.capabilities).toBe(capabilitiesOf('pdf'));
    expect(pdfAdapter.capabilities.classifyTiming).toBe('pre-extract');
    expect(Object.keys(LOCAL_FILE_ADAPTERS).sort()).toEqual([
      'docx',
      'epub',
      'md',
      'pdf',
      'txt',
    ]);
    for (const adapter of Object.values(LOCAL_FILE_ADAPTERS)) {
      expect(adapter!.capabilities).toBe(capabilitiesOf(adapter!.format));
    }
  });

  it('編排層（orchestrator 目錄，A1 拆分後住所）無格式名分支、無 specified 補正碼', () => {
    const dir = path.join(HERE, '../src/app/orchestrator');
    const src = readdirSync(dir)
      .filter((f) => f.endsWith('.ts'))
      .map((f) => readFileSync(path.join(dir, f), 'utf8'))
      .join('\n');
    expect(src).not.toMatch(/=== '(pdf|epub|txt|md|docx)'/);
    expect(src).not.toMatch(/sourceFormat ===/);
    expect(src).not.toContain('編排層補正');
    expect(src).not.toContain("from '../parsers/pdf'");
  });

  it('分類服務同步段：指定＞範本＞未命中 null；逐頁失敗回 degradation 不 throw', async () => {
    const svc = createClassificationService();
    const matchTemplate = () => fakeTemplate;
    const fingerprint = {
      sourceKind: 'url',
      name: 'example.com/a',
      signature: { hostname: 'example.com', pathPrefix: '/a' },
    } as const;

    expect(
      svc.decideHead({ specifiedCategory: 'slides', fingerprint, matchTemplate }).decision,
    ).toMatchObject({ category: 'slides', source: 'specified', learnable: false });
    const hit = svc.decideHead({ fingerprint, matchTemplate });
    expect(hit.decision).toMatchObject({
      category: 'academic',
      source: 'fingerprint',
      templateId: 'tpl-long-pdf',
    });
    expect(hit.template).toBe(fakeTemplate);
    expect(svc.decideHead({ fingerprint, matchTemplate: () => null }).decision).toBeNull();
    expect(svc.decideHead({}).decision).toBeNull();

    // D-P4：範本比對拋錯降級——decision null＋degradation，不 throw
    const warn2 = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const degradedHead = svc.decideHead({
      fingerprint,
      matchTemplate: () => {
        throw new Error('template store exploded');
      },
    });
    expect(degradedHead.decision).toBeNull();
    expect(degradedHead.degradations[0]).toMatchObject({
      stage: 'classify',
      code: 'TEMPLATE_MATCH_FAILED',
    });
    // decide() 後段走 AI，降級事實併入決策
    const degradedDecision = await svc.decide({
      fingerprint,
      matchTemplate: () => {
        throw new Error('template store exploded');
      },
      sample: { sampleText: 'hello' },
      classify: async () => ({ category: 'academic' as const, confidence: 0.9 }),
    });
    expect(degradedDecision).toMatchObject({ category: 'academic', source: 'ai' });
    expect(degradedDecision.degradations.map((d) => d.code)).toEqual([
      'TEMPLATE_MATCH_FAILED',
    ]);
    warn2.mockRestore();

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failed = await svc.decidePages({
      pages: [{ pageNumber: 1, sampleText: 'x' }],
      classifyPages: async () => {
        throw new Error('fake down');
      },
    });
    expect(failed.categories).toEqual({});
    expect(failed.degradations[0]).toMatchObject({
      stage: 'classify',
      code: 'CLASSIFY_PAGES_FAILED',
    });
    warn.mockRestore();
  });
});

describe('S7 PDF 封裝：Q-03 長 PDF 首段範本比對', () => {
  it('長 PDF（105 頁）首段命中範本：跳過 AI、fingerprint 來源、首段 100 頁', async () => {
    const bytes = textPdf(105, 'long book');
    const matchTemplate = vi.fn((_candidate: FingerprintSignature) => fakeTemplate);
    const classify = vi.fn(async () => ({ category: 'prose' as const, confidence: 0.99 }));

    const doc = await parseLocalFile(makeFile(bytes, 'long-book.pdf'), undefined, {
      matchTemplate,
      classify,
    });

    expect(matchTemplate).toHaveBeenCalledTimes(1);
    expect(matchTemplate.mock.calls[0][0].sourceKind).toBe('pdf');
    expect(classify).not.toHaveBeenCalled();
    expect(doc.category).toBe('academic');
    expect(doc.categorySource).toBe('fingerprint');
    expect(doc.analysis?.templateId).toBe('tpl-long-pdf');
    expect(doc.segments?.map((c) => c.parseStatus)).toEqual(['parsed', 'pending']);
    expect(doc.sourceTotalUnits).toBe(105);
    expect(doc.blocks.every((b) => (b.pageNumber ?? 0) <= 100)).toBe(true);
  }, 30_000);

  it('續載段（101–105 頁）不比對範本：matchTemplate 不被呼叫', async () => {
    const bytes = textPdf(105, 'long book');
    const matchTemplate = vi.fn(() => fakeTemplate);
    const classify = vi.fn(async () => ({ category: 'prose' as const, confidence: 0.9 }));

    const parsed = await pdfAdapter.extract({
      buffer: bytes,
      fileName: 'long-book.pdf',
      range: { start: 101, end: 105 },
      matchTemplate,
      classify,
    });

    expect(matchTemplate).not.toHaveBeenCalled();
    expect(classify).toHaveBeenCalledTimes(1);
    expect(parsed.categorySource).toBe('ai');
    expect(parsed.blocks.every((b) => (b.pageNumber ?? 0) >= 101)).toBe(true);
  }, 30_000);

  it('長 PDF 首段範本未命中：照舊整份 AI 分類一次（樣本為 glyph 原文）', async () => {
    const bytes = textPdf(105, 'long book');
    const samples: string[] = [];
    const classify = vi.fn(async (sample: { sampleText: string }) => {
      samples.push(sample.sampleText);
      return { category: 'academic' as const, confidence: 0.92 };
    });

    const doc = await parseLocalFile(makeFile(bytes, 'long-book.pdf'), undefined, {
      matchTemplate: () => null,
      classify,
    });

    expect(classify).toHaveBeenCalledTimes(1);
    expect(samples[0]).toContain('Page 1 long book paragraph');
    expect(doc.category).toBe('academic');
    expect(doc.categorySource).toBe('ai');
    expect(doc.categoryConfidence).toBe(0.92);
  }, 30_000);
});

describe('S7 PDF 封裝：specified 與降級 notice（Q-04/Q-09）', () => {
  it('指定類別：source=specified（分類服務決策）、不呼叫 AI／範本', async () => {
    const classify = vi.fn(async () => ({ category: 'prose' as const, confidence: 1 }));
    const matchTemplate = vi.fn(() => fakeTemplate);
    const doc = await parseLocalFile(makeFile(textPdf(2), 'specified.pdf'), undefined, {
      category: 'slides',
      classify,
      matchTemplate,
    });
    expect(doc.category).toBe('slides');
    expect(doc.categorySource).toBe('specified');
    expect(classify).not.toHaveBeenCalled();
    expect(matchTemplate).not.toHaveBeenCalled();
  });

  it('整份 AI 分類失敗：降級 prose＋非阻斷 notice，不阻斷匯入', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const notices: PipelineNotice[] = [];
    const doc = await parseLocalFile(makeFile(textPdf(2), 'classify-fail.pdf'), undefined, {
      classify: async () => {
        throw new Error('ai down');
      },
      onNotice: (n) => notices.push(n),
    });
    expect(doc.category).toBe('prose');
    expect(doc.categorySource).toBe('default');
    expect(doc.blocks.length).toBeGreaterThan(0);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ kind: 'classify', code: 'CLASSIFY_FAILED' });
    warn.mockRestore();
  });

  it('直接逐頁分類失敗：降級＋notice，pageCategories 不殘留', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const notices: PipelineNotice[] = [];
    const doc = await parseLocalFile(makeFile(textPdf(2), 'pages-fail.pdf'), undefined, {
      perPageClassify: true,
      classify: async () => ({ category: 'academic' as const, confidence: 0.99 }),
      classifyPages: async () => {
        throw new Error('pages down');
      },
      onNotice: (n) => notices.push(n),
    });
    expect(doc.category).toBe('prose');
    expect(doc.pageCategories).toBeUndefined();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ kind: 'classify', code: 'CLASSIFY_PAGES_FAILED' });
    warn.mockRestore();
  });

  it('低信心自適應升級逐頁失敗：保留整份 AI 類別＋notice', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const notices: PipelineNotice[] = [];
    const doc = await parseLocalFile(makeFile(textPdf(2), 'adaptive-fail.pdf'), undefined, {
      classify: async () => ({ category: 'academic' as const, confidence: 0.5 }),
      classifyPages: async () => {
        throw new Error('pages down');
      },
      onNotice: (n) => notices.push(n),
    });
    expect(doc.category).toBe('academic');
    expect(doc.categorySource).toBe('ai');
    expect(doc.pageCategories).toBeUndefined();
    expect(notices).toHaveLength(1);
    expect(notices[0].code).toBe('CLASSIFY_PAGES_FAILED');
    warn.mockRestore();
  });
});

describe('S7 PDF 封裝：PipelineError 收尾與輸入邊界（C-171）', () => {
  it('掃描版 PDF：PipelineError EMPTY_CONTENT，保留 OCR 友善訊息', async () => {
    const scanned = buildPdfBytes([{ ops: [] }, { ops: [] }]);
    const err = await parseLocalFile(makeFile(scanned, 'scanned.pdf')).catch((e) => e);
    expect(err).toBeInstanceOf(PipelineError);
    expect(err).toMatchObject({ code: 'EMPTY_CONTENT', stage: 'extract' });
    expect(err.message).toMatch(/掃描|OCR/);
  });

  it('空 PDF／損毀 PDF：PipelineError 友善訊息，不外洩 pdfjs 內部錯誤', async () => {
    await expect(parseLocalFile(makeFile(new ArrayBuffer(0), 'empty.pdf'))).rejects.toMatchObject({
      name: 'PipelineError',
      code: 'EMPTY_CONTENT',
    });
    const corrupt = new TextEncoder().encode('not a pdf at all, just text').buffer as ArrayBuffer;
    const err = await parseLocalFile(makeFile(corrupt, 'corrupt.pdf')).catch((e) => e);
    expect(err).toBeInstanceOf(PipelineError);
    expect(err.code).toBe('EXTRACT_FAILED');
    expect(err.message).toContain('無法讀取此 PDF');
    expect(err.message).not.toMatch(/InvalidPDF|pdfjs|Missing PDF header/i);
  });

  it('錯誤轉換：加密 PDF 專屬訊息、未知錯誤包裝、PipelineError 透傳', () => {
    const password = new Error('No password given');
    password.name = 'PasswordException';
    expect(toPdfPipelineError(password)).toMatchObject({ code: 'INVALID_FILE' });
    expect(toPdfPipelineError(password).message).toContain('加密');

    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const wrapped = toPdfPipelineError(new Error('internal stack detail'));
    expect(wrapped).toMatchObject({ code: 'EXTRACT_FAILED' });
    expect(wrapped.message).not.toContain('internal stack');
    spy.mockRestore();

    const already = new PipelineError('EMPTY_CONTENT', 'probe', 'x');
    expect(toPdfPipelineError(already)).toBe(already);
  });

  it('軟警告 probe：>100MB 回非阻斷 degradation、未超為空（不硬擋）', async () => {
    // probe 在 probeStaged=false 時只讀 byteLength，以假 buffer 避免配置 100MB
    const over = { byteLength: 100 * 1024 * 1024 + 1 } as ArrayBuffer;
    const probe = await pdfAdapter.probe({ buffer: over, fileName: 'big.pdf' });
    expect(probe.degradations).toEqual([
      expect.objectContaining({ stage: 'probe', code: 'SOFT_SIZE_WARNING' }),
    ]);

    const small = await pdfAdapter.probe({
      buffer: textPdf(1),
      fileName: 'small.pdf',
      probeStaged: true,
    });
    expect(small.degradations).toEqual([]);
    expect(small.staged).toBeUndefined();
  });

  it('配額接軌：重傳存原始檔前查 IDB 配額，不足明確報錯', async () => {
    const bytes = textPdf(1);
    const sha = await computeSha256Hex(bytes);
    const doc = {
      id: 'doc-quota',
      title: 'quota',
      sourceFormat: 'pdf',
      sourceSha256: sha,
    } as Parameters<typeof verifyAndCacheReupload>[0];
    const file = makeFile(bytes, 'quota.pdf');

    const original = Object.getOwnPropertyDescriptor(navigator, 'storage');
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { estimate: async () => ({ usage: 999, quota: 1000 }) },
    });
    try {
      await expect(verifyAndCacheReupload(doc, file, true)).rejects.toMatchObject({
        name: 'PipelineError',
        code: 'STORAGE_FAILED',
      });
    } finally {
      if (original) Object.defineProperty(navigator, 'storage', original);
      else delete (navigator as { storage?: unknown }).storage;
    }
  });
});
