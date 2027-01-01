import { describe, expect, it, vi } from 'vitest';
import {
  isAiClassifyResponse,
  isApiErrorBody,
  isQuotaStatus,
} from '@reader/shared/contract';
import { createClassificationService } from '../src/app/classification';
import {
  capabilitiesOf,
  EXTENSION_FORMATS,
  FORMAT_CAPABILITIES,
} from '../src/adapters/formats/registry';
import { TEMPLATE_MATCHERS } from '../src/core/templates';
import type { TemplateFingerprintRecord } from '@reader/shared';

/** S1 契約測試：分類決策鏈全分支、contract guard、capabilities 宣告（fake，不打真 AI） */

describe('ClassificationService 決策鏈', () => {
  const svc = createClassificationService();
  const sample = { sampleText: '範例文字內容' };

  it('指定優先：specified 且不計入範本學習、不呼叫 AI', async () => {
    const classify = vi.fn(async () => ({ category: 'academic' as const, confidence: 0.9 }));
    const d = await svc.decide({ specifiedCategory: 'slides', sample, classify });
    expect(d).toMatchObject({ category: 'slides', source: 'specified', learnable: false });
    expect(classify).not.toHaveBeenCalled();
  });

  it('範本命中：fingerprint 且可學習、不呼叫 AI', async () => {
    const tpl = { id: 'tpl-1', category: 'academic' } as TemplateFingerprintRecord;
    const classify = vi.fn(async () => ({ category: 'prose' as const, confidence: 0.9 }));
    const d = await svc.decide({
      fingerprint: {
        sourceKind: 'url',
        name: 'example.com/a',
        signature: { hostname: 'example.com', pathPrefix: '/a' },
      },
      matchTemplate: () => tpl,
      sample,
      classify,
    });
    expect(d).toMatchObject({
      category: 'academic',
      source: 'fingerprint',
      templateId: 'tpl-1',
      learnable: true,
    });
    expect(classify).not.toHaveBeenCalled();
  });

  it('AI 命中：ai 且可學習', async () => {
    const d = await svc.decide({
      sample,
      classify: async () => ({ category: 'bible_outline', confidence: 0.87 }),
    });
    expect(d).toMatchObject({ category: 'bible_outline', source: 'ai', learnable: true });
    expect(d.degradations).toEqual([]);
  });

  it('AI 失敗：降級 prose＋degradation 事實', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const d = await svc.decide({
      sample,
      classify: async () => {
        throw new Error('fake 逾時');
      },
    });
    expect(d).toMatchObject({ category: 'prose', source: 'default', learnable: false });
    expect(d.degradations[0]?.code).toBe('CLASSIFY_FAILED');
    warn.mockRestore();
  });

  it('無 classify／空樣本：default 不呼叫', async () => {
    const classify = vi.fn(async () => ({ category: 'academic' as const, confidence: 1 }));
    expect((await svc.decide({ sample })).source).toBe('default');
    expect((await svc.decide({ sample: { sampleText: '  ' }, classify })).source).toBe(
      'default',
    );
    expect(classify).not.toHaveBeenCalled();
  });

  it('信心門檻 policy：低於門檻降級（非 PDF 預設不設門檻）', async () => {
    const d = await svc.decide({
      sample,
      classify: async () => ({ category: 'academic', confidence: 0.5 }),
      policy: { confidenceThreshold: 0.72, allowTemplateOnStagedFirstSegment: false },
    });
    expect(d).toMatchObject({ category: 'prose', source: 'default' });
    expect(d.degradations[0]?.code).toBe('LOW_CONFIDENCE');
  });
});

describe('shared/contract guard', () => {
  it('isApiErrorBody 只接受已知 ErrorCode', () => {
    expect(isApiErrorBody({ error: { code: 'UNAUTHORIZED', message: 'x' } })).toBe(true);
    expect(isApiErrorBody({ error: { code: 'NOPE', message: 'x' } })).toBe(false);
    expect(isApiErrorBody({ error: 'UNAUTHORIZED' })).toBe(false);
  });

  it('isQuotaStatus 驗三 tier 形狀', () => {
    const usage = (tier: string) => ({
      tier,
      usedChars: 0,
      hardLimitChars: 1,
      freeTierChars: 2,
    });
    expect(
      isQuotaStatus({
        monthKey: '2027-01',
        aiRequestsToday: 3,
        tiers: {
          wavenet: usage('wavenet'),
          neural2: usage('neural2'),
          chirp3_hd: usage('chirp3_hd'),
        },
      }),
    ).toBe(true);
    expect(isQuotaStatus({ monthKey: '2027-01', aiRequestsToday: 3, tiers: {} })).toBe(false);
  });

  it('isAiClassifyResponse 驗類別 union', () => {
    expect(isAiClassifyResponse({ category: 'prose', confidence: 0.5 })).toBe(true);
    expect(isAiClassifyResponse({ category: 'unknown', confidence: 0.5 })).toBe(false);
  });
});

describe('FormatCapabilities registry', () => {
  it('八格式齊全，PDF 為唯一 pre-extract／structured／逐頁分類', () => {
    expect(Object.keys(FORMAT_CAPABILITIES)).toHaveLength(8);
    const pdf = capabilitiesOf('pdf');
    expect(pdf).toMatchObject({
      classifyTiming: 'pre-extract',
      structuredOutput: true,
      supportsPerUnitClassify: true,
      supportsTemplate: true,
      supportsGlyphOcr: true,
    });
    for (const [format, cap] of Object.entries(FORMAT_CAPABILITIES)) {
      if (format === 'pdf') continue;
      expect(cap.classifyTiming).toBe('post-extract');
      expect(cap.supportsPerUnitClassify).toBe(false);
    }
    expect(capabilitiesOf('url').supportsTemplate).toBe(true);
    expect(capabilitiesOf('epub').supportsTemplate).toBe(false);
  });

  it('副檔名分派表涵蓋本機格式', () => {
    expect(EXTENSION_FORMATS).toMatchObject({
      txt: 'txt',
      md: 'md',
      markdown: 'md',
      pdf: 'pdf',
      docx: 'docx',
      epub: 'epub',
    });
  });

  it('範本 matcher 註冊表窮舉 pdf/url', () => {
    expect(Object.keys(TEMPLATE_MATCHERS).sort()).toEqual(['pdf', 'url']);
  });
});
