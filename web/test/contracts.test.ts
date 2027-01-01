import { describe, expect, it, vi } from 'vitest';
import {
  isAiClassifyResponse,
  isApiErrorBody,
  isQuotaStatus,
  resolveVoiceTier,
} from '@reader/shared/contract';
import { configureApiClient, getQuota } from '../src/api/client';
import { createClassificationService } from '../src/app/classification';
import { EXTENSION_FORMATS } from '../src/adapters/formats/registry';
import {
  capabilitiesOf,
  FORMAT_CAPABILITIES,
} from '../src/domain/capabilities';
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
    const d = await createClassificationService().decide({
      sample: { sampleText: '範例文字內容' },
      classify: async () => ({ category: 'bible_outline', confidence: 0.87 }),
    });
    expect(d).toMatchObject({ category: 'bible_outline', source: 'ai', learnable: true });
    expect(d.degradations).toEqual([]);
  });

  it('AI 失敗：降級 prose＋degradation 事實', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const d = await createClassificationService().decide({
      sample: { sampleText: '範例文字內容' },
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
    const d = await createClassificationService().decide({
      sample: { sampleText: '範例文字內容' },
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

  it('S9 新錯誤碼/降級/異常形狀與聲線 tier 權威判定', () => {
    expect(isApiErrorBody({ error: { code: 'TIER_MISMATCH', message: 'x' } })).toBe(true);
    expect(isApiErrorBody({ error: { code: 'NOT_FOUND', message: 'x' } })).toBe(true);
    expect(
      isAiClassifyResponse({ category: 'prose', confidence: 0.5, degraded: 'text-only' }),
    ).toBe(true);
    expect(
      isAiClassifyResponse({ category: 'prose', confidence: 0.5, degraded: 'nope' }),
    ).toBe(false);
    const usage = (tier: string) => ({
      tier, usedChars: 0, hardLimitChars: 1, freeTierChars: 2,
    });
    const base = {
      monthKey: '2027-01',
      aiRequestsToday: 0,
      tiers: {
        wavenet: usage('wavenet'),
        neural2: usage('neural2'),
        chirp3_hd: usage('chirp3_hd'),
      },
    };
    expect(
      isQuotaStatus({
        ...base,
        anomalies: [
          { at: '2027-01-01T00:00:00Z', kind: 'refund-failed', tier: 'wavenet', chars: 2, monthKey: '2027-01' },
        ],
      }),
    ).toBe(true);
    expect(isQuotaStatus({ ...base, anomalies: [{ kind: 'nope' }] })).toBe(false);
    expect(resolveVoiceTier('cmn-TW-Chirp3-HD-Aoede')).toBe('chirp3_hd');
    expect(resolveVoiceTier('cmn-TW-Chirp-HD-Aoede')).toBe('chirp3_hd');
    expect(resolveVoiceTier('en-US-Neural2-C')).toBe('neural2');
    expect(resolveVoiceTier('cmn-TW-Wavenet-A')).toBe('wavenet');
    expect(resolveVoiceTier('en-US-Studio-O')).toBeNull();
  });

  it('S9 handshake：版本不符提示一次、送出 client 版本 header', async () => {
    const onMismatch = vi.fn();
    const dispose = configureApiClient({ onContractMismatch: onMismatch });
    const seenHeaders: Headers[] = [];
    const usage = (tier: string) => ({
      tier, usedChars: 0, hardLimitChars: 1, freeTierChars: 2,
    });
    const quotaBody = {
      monthKey: '2027-01',
      aiRequestsToday: 0,
      tiers: {
        wavenet: usage('wavenet'),
        neural2: usage('neural2'),
        chirp3_hd: usage('chirp3_hd'),
      },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        seenHeaders.push(new Headers(init?.headers));
        return new Response(JSON.stringify(quotaBody), {
          headers: { 'Content-Type': 'application/json', 'X-Contract-Version': '99' },
        });
      }),
    );
    try {
      await getQuota();
      await getQuota();
      expect(onMismatch).toHaveBeenCalledTimes(1);
      expect(onMismatch).toHaveBeenCalledWith(99);
      expect(seenHeaders[0].get('X-Contract-Version')).toBe('2');
    } finally {
      vi.unstubAllGlobals();
      dispose();
    }
  });

  it('S9 分類降級事實進 degradation（notice 可見化）', async () => {
    const d = await createClassificationService().decide({
      sample: { sampleText: '範例文字內容' },
      classify: async () => ({ category: 'academic' as const, confidence: 0.9, degraded: 'text-only' as const }),
    });
    expect(d).toMatchObject({ category: 'academic', source: 'ai' });
    expect(d.degradations[0]?.code).toBe('CLASSIFY_TEXT_ONLY');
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
