import { describe, expect, it, vi } from 'vitest';
import type { TemplateFingerprintRecord } from '@reader/shared';
import { pdfAdapter } from '../src/adapters/formats/pdf';
import { LOW_CONFIDENCE_THRESHOLD } from '../src/core/confidence';
import { parsePdfFile } from '../src/parsers/pdf';
import { buildPdfBytes } from './pdf-builder';

/**
 * pdf.ts 解構階段 0 T5：分類決策矩陣 characterization。
 * 涵蓋規劃 §3 T5：matchTemplate 拋錯（D-P4 後改降級：跳過範本走 AI＋
 * degradation notice，不再 fatal）、逐頁升級低信心門檻邊界、
 * range 範本閘門（首段 rangeStart=1 比對、rangeStart≠1 不比對）。
 * 全部使用 fake 分類，永不真打 AI。
 */

function textPdf(pages: number): ArrayBuffer {
  return buildPdfBytes(
    Array.from({ length: pages }, (_, i) => ({
      ops: [
        {
          text: `Page ${i + 1} narrative paragraph for classification matrix testing.`,
          x: 72,
          y: 720,
          fontSize: 12,
        },
        {
          text: `Additional sentence number ${i + 1} ensures enough text on this page.`,
          x: 72,
          y: 690,
          fontSize: 12,
        },
      ],
    }))
  );
}

const fakeTemplate = {
  id: 'tpl-matrix',
  category: 'academic',
} as TemplateFingerprintRecord;

function perPageResult(pages: number) {
  return {
    categories: Object.fromEntries(
      Array.from({ length: pages }, (_, i) => [i + 1, 'slides' as const])
    ),
    confidences: Object.fromEntries(
      Array.from({ length: pages }, (_, i) => [i + 1, 0.9])
    ),
  };
}

describe('T5 分類決策矩陣：matchTemplate 拋錯降級（D-P4）', () => {
  it('parsePdfFile：matchTemplate 拋錯跳過範本走 AI 分類＋degradation，不 reject', async () => {
    const classify = vi.fn(async () => ({ category: 'academic' as const, confidence: 0.99 }));
    const classifyPages = vi.fn(async () => perPageResult(2));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await parsePdfFile(textPdf(2), 'template-fail.pdf', undefined, {
      matchTemplate: () => {
        throw new Error('template store exploded');
      },
      classify,
      classifyPages,
    });
    warn.mockRestore();

    expect(classify).toHaveBeenCalledTimes(1);
    expect(classifyPages).not.toHaveBeenCalled();
    expect(result.category).toBe('academic');
    expect(result.categorySource).toBe('ai');
    expect(result.templateId).toBeUndefined();
    expect(result.degradations).toHaveLength(1);
    expect(result.degradations?.[0]).toMatchObject({
      stage: 'classify',
      code: 'TEMPLATE_MATCH_FAILED',
    });
    expect(result.blocks.length).toBeGreaterThan(0);
  });

  it('封裝層：matchTemplate 拋錯降級走 AI，degradation 隨結果回傳供 notice', async () => {
    const classify = vi.fn(async () => ({ category: 'academic' as const, confidence: 0.99 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const outcome = await pdfAdapter.extract({
      buffer: textPdf(2),
      fileName: 'template-fail-adapter.pdf',
      matchTemplate: () => {
        throw new Error('template store exploded');
      },
      classify,
    });
    warn.mockRestore();

    expect(classify).toHaveBeenCalledTimes(1);
    expect(outcome.category).toBe('academic');
    expect(outcome.categorySource).toBe('ai');
    expect(outcome.degradations).toHaveLength(1);
    expect(outcome.degradations?.[0]).toMatchObject({
      stage: 'classify',
      code: 'TEMPLATE_MATCH_FAILED',
    });
  });

  it('範本與 AI 皆失敗：兩筆 degradation 依序記錄，降級 prose 不阻斷', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const outcome = await pdfAdapter.extract({
      buffer: textPdf(2),
      fileName: 'both-fail.pdf',
      matchTemplate: () => {
        throw new Error('template store exploded');
      },
      classify: async () => {
        throw new Error('ai down');
      },
    });
    warn.mockRestore();

    expect(outcome.category).toBe('prose');
    expect(outcome.categorySource).toBe('default');
    expect(outcome.degradations?.map((d) => d.code)).toEqual([
      'TEMPLATE_MATCH_FAILED',
      'CLASSIFY_FAILED',
    ]);
  });

  it('範本命中：跳過 AI、categorySource=fingerprint、templateId 帶出', async () => {
    const classify = vi.fn(async () => ({ category: 'prose' as const, confidence: 0.99 }));
    const result = await parsePdfFile(textPdf(2), 'hit.pdf', undefined, {
      matchTemplate: () => fakeTemplate,
      classify,
    });
    expect(result.category).toBe('academic');
    expect(result.categorySource).toBe('fingerprint');
    expect(result.templateId).toBe('tpl-matrix');
    expect(classify).not.toHaveBeenCalled();
  });

  it('指定類別 / 指定逐頁類別：皆不比對範本、不呼叫 AI', async () => {
    const matchTemplate = vi.fn(() => fakeTemplate);
    const classify = vi.fn(async () => ({ category: 'prose' as const, confidence: 0.99 }));

    const specified = await parsePdfFile(textPdf(2), 'specified.pdf', undefined, {
      category: 'slides',
      matchTemplate,
      classify,
    });
    expect(specified.category).toBe('slides');
    // D-P4：PDF 路徑直接標記 specified（型別補齊，不靠封裝層補正）
    expect(specified.categorySource).toBe('specified');

    const perPage = await parsePdfFile(textPdf(2), 'specified-pages.pdf', undefined, {
      pageCategories: { 1: 'slides', 2: 'slides' },
      matchTemplate,
      classify,
    });
    expect(perPage.pageCategories).toEqual({ 1: 'slides', 2: 'slides' });

    expect(matchTemplate).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();
  });
});

describe('T5 分類決策矩陣：低信心逐頁升級門檻邊界', () => {
  // 現況條件：confidence < LOW_CONFIDENCE_THRESHOLD（嚴格小於）且非空頁 >= 2 且有 classifyPages
  it.each([
    { label: '門檻下（threshold - 0.001）升級逐頁', confidence: LOW_CONFIDENCE_THRESHOLD - 0.001, upgrades: true },
    { label: '恰等於門檻不升級', confidence: LOW_CONFIDENCE_THRESHOLD, upgrades: false },
    { label: '門檻上（threshold + 0.001）不升級', confidence: LOW_CONFIDENCE_THRESHOLD + 0.001, upgrades: false },
  ])('$label', async ({ confidence, upgrades }) => {
    const classifyPages = vi.fn(async () => perPageResult(2));
    const result = await parsePdfFile(textPdf(2), 'boundary.pdf', undefined, {
      matchTemplate: () => null,
      classify: async () => ({ category: 'academic' as const, confidence }),
      classifyPages,
    });

    expect(classifyPages).toHaveBeenCalledTimes(upgrades ? 1 : 0);
    if (upgrades) {
      expect(result.pageCategories).toEqual({ 1: 'slides', 2: 'slides' });
    } else {
      expect(result.pageCategories).toBeUndefined();
      expect(result.category).toBe('academic');
      expect(result.categoryConfidence).toBe(confidence);
    }
  });

  it('低信心但單頁：不升級逐頁（非空頁 >= 2 閘門）', async () => {
    const classifyPages = vi.fn(async () => perPageResult(1));
    const result = await parsePdfFile(textPdf(1), 'single.pdf', undefined, {
      classify: async () => ({ category: 'academic' as const, confidence: 0.1 }),
      classifyPages,
    });
    expect(classifyPages).not.toHaveBeenCalled();
    expect(result.category).toBe('academic');
    expect(result.pageCategories).toBeUndefined();
  });

  it('低信心但未提供 classifyPages：保留整份 AI 類別，不拋錯', async () => {
    const result = await parsePdfFile(textPdf(2), 'no-pages-fn.pdf', undefined, {
      classify: async () => ({ category: 'academic' as const, confidence: 0.1 }),
    });
    expect(result.category).toBe('academic');
    expect(result.categorySource).toBe('ai');
    expect(result.pageCategories).toBeUndefined();
  });

  it('perPageClassify=true：直接逐頁分類，不呼叫整份 classify', async () => {
    const classify = vi.fn(async () => ({ category: 'academic' as const, confidence: 0.99 }));
    const classifyPages = vi.fn(async () => perPageResult(2));
    const result = await parsePdfFile(textPdf(2), 'direct-pages.pdf', undefined, {
      perPageClassify: true,
      matchTemplate: () => null,
      classify,
      classifyPages,
    });
    expect(classify).not.toHaveBeenCalled();
    expect(classifyPages).toHaveBeenCalledTimes(1);
    expect(result.pageCategories).toEqual({ 1: 'slides', 2: 'slides' });
  });
});

describe('T5 分類決策矩陣：range 範本閘門', () => {
  it('range 首段（start=1）：比對範本，命中跳過 AI', async () => {
    const matchTemplate = vi.fn(() => fakeTemplate);
    const classify = vi.fn(async () => ({ category: 'prose' as const, confidence: 0.99 }));
    const result = await parsePdfFile(textPdf(3), 'range-first.pdf', undefined, {
      pageRange: { start: 1, end: 2 },
      matchTemplate,
      classify,
    });
    expect(matchTemplate).toHaveBeenCalledTimes(1);
    expect(classify).not.toHaveBeenCalled();
    expect(result.category).toBe('academic');
    expect(result.blocks.every((b) => (b.pageNumber ?? 0) <= 2)).toBe(true);
  });

  it('range 非首段（start≠1）：不比對範本，改走整份 AI 分類', async () => {
    const matchTemplate = vi.fn(() => fakeTemplate);
    const classify = vi.fn(async () => ({ category: 'slides' as const, confidence: 0.95 }));
    const result = await parsePdfFile(textPdf(3), 'range-rest.pdf', undefined, {
      pageRange: { start: 2, end: 3 },
      matchTemplate,
      classify,
    });
    expect(matchTemplate).not.toHaveBeenCalled();
    expect(classify).toHaveBeenCalledTimes(1);
    expect(result.category).toBe('slides');
    expect(result.categorySource).toBe('ai');
    expect(result.blocks.every((b) => (b.pageNumber ?? 0) >= 2)).toBe(true);
  });

  it('range 非首段 + 指定類別：沿用指定類別，不比對範本、不呼叫 AI', async () => {
    const matchTemplate = vi.fn(() => fakeTemplate);
    const classify = vi.fn(async () => ({ category: 'prose' as const, confidence: 0.99 }));
    const result = await parsePdfFile(textPdf(3), 'range-specified.pdf', undefined, {
      pageRange: { start: 2, end: 3 },
      category: 'academic',
      matchTemplate,
      classify,
    });
    expect(matchTemplate).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();
    expect(result.category).toBe('academic');
    expect(result.categorySource).toBe('specified');
  });
});
