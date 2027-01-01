import { describe, expect, it, vi } from 'vitest';
import {
  parseLocalFile,
  parsePastedTextAsync,
  type DocumentClassifier,
} from '../src/app/orchestrator';

/**
 * 分類決策鏈測試：以注入的 fake classify 驗證 parsePastedTextAsync / parseLocalFile
 * 的類別決策（AI 命中、失敗降級 prose、指定類別優先），不打真 AI。
 */

const PASTED = [
  '研究摘要',
  '',
  '本研究探討本地優先架構對閱讀工具的影響，並以合成段落驗證分類決策鏈。受試者在兩週內完成指定閱讀任務，研究者記錄其專注度與疲勞感。',
].join('\n');

describe('fake classifier 分類決策鏈', () => {
  it('AI 命中：採用 classify 回傳類別並記錄來源與信心度', async () => {
    const classify = vi.fn<DocumentClassifier>(async (sample) => {
      expect(sample.sampleText).toContain('本地優先架構');
      return { category: 'academic', confidence: 0.87 };
    });

    const doc = await parsePastedTextAsync(PASTED, '貼上測試', { classify });

    expect(classify).toHaveBeenCalledTimes(1);
    expect(doc.category).toBe('academic');
    expect(doc.categorySource).toBe('ai');
    expect(doc.categoryConfidence).toBe(0.87);
    expect(doc.analysis?.categorySource).toBe('ai');
  });

  it('AI 失敗：降級為 prose 且不拋錯', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const classify = vi.fn<DocumentClassifier>(async () => {
      throw new Error('fake AI 逾時');
    });

    const doc = await parsePastedTextAsync(PASTED, '貼上測試', { classify });

    expect(classify).toHaveBeenCalledTimes(1);
    expect(doc.category).toBe('prose');
    expect(doc.categorySource).toBe('default');
    expect(doc.categoryConfidence).toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('指定類別優先：同時給 category 與 classify 時不呼叫 classify', async () => {
    const classify = vi.fn<DocumentClassifier>(async () => ({
      category: 'academic',
      confidence: 0.99,
    }));

    const doc = await parsePastedTextAsync(PASTED, '貼上測試', {
      category: 'bible_outline',
      classify,
    });

    expect(classify).not.toHaveBeenCalled();
    expect(doc.category).toBe('bible_outline');
    // Q-09：使用者指定標 specified，與系統降級 default 區分
    expect(doc.categorySource).toBe('specified');
    expect(doc.analysis?.categorySource).toBe('specified');
  });

  it('未提供 classify：預設 prose', async () => {
    const doc = await parsePastedTextAsync(PASTED, '貼上測試');
    expect(doc.category).toBe('prose');
    expect(doc.categorySource).toBe('default');
  });

  it('parseLocalFile（txt）：fake classify 命中與失敗降級走同一決策鏈', async () => {
    const file = () => new File([PASTED], 'notes.txt', { type: 'text/plain' });

    const hit = await parseLocalFile(file(), undefined, {
      stagedLoading: false,
      classify: async () => ({ category: 'slides', confidence: 0.72 }),
    });
    expect(hit.category).toBe('slides');
    expect(hit.categorySource).toBe('ai');
    expect(hit.categoryConfidence).toBe(0.72);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const degraded = await parseLocalFile(file(), undefined, {
      stagedLoading: false,
      classify: async () => {
        throw new Error('fake AI 斷線');
      },
    });
    expect(degraded.category).toBe('prose');
    expect(degraded.categorySource).toBe('default');
    warn.mockRestore();

    const classify = vi.fn<DocumentClassifier>(async () => ({
      category: 'academic',
      confidence: 0.99,
    }));
    const specified = await parseLocalFile(file(), undefined, {
      stagedLoading: false,
      category: 'sheet_music',
      classify,
    });
    expect(classify).not.toHaveBeenCalled();
    expect(specified.category).toBe('sheet_music');
  });
});
