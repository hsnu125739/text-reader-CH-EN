import type { DocumentRecord, TextBlock } from '@reader/shared';
import { describe, expect, it } from 'vitest';
import {
  buildBaseline,
  diffBaseline,
  isPrivateCase,
  renderDiffReport,
  type CorpusBaseline,
} from './baseline';

function makeBlock(id: string, order: number, role: TextBlock['role'], text: string): TextBlock {
  return {
    id,
    order,
    role,
    ruleRole: role,
    text,
    skipped: role === 'noise',
    ...(role === 'heading' ? { level: 1 } : {}),
  };
}

function makeDoc(blocks: TextBlock[]): DocumentRecord {
  return {
    id: 'doc-baseline-test',
    title: '基準測試文件',
    sourceFormat: 'txt',
    detectedLayout: 'horizontal',
    category: 'prose',
    primaryLang: 'zh',
    blocks,
    sentences: blocks
      .filter((b) => !b.skipped)
      .map((b, i) => ({
        id: `s-${i}`,
        blockId: b.id,
        index: i,
        text: b.text,
        lang: 'zh' as const,
        role: b.role,
        ...(b.level !== undefined ? { level: b.level } : {}),
        isBlockEnd: true,
        estimatedSeconds: 1,
      })),
    lastSentenceIndex: 0,
    totalEstimatedSeconds: blocks.length,
    aiCleaned: false,
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
  };
}

const baseDoc = makeDoc([
  makeBlock('b-1', 0, 'heading', '第一章 啟程'),
  makeBlock('b-2', 1, 'body', '這是第一段正文，內容完整。'),
  makeBlock('b-3', 2, 'body', '這是第二段正文，繼續說明。'),
]);

describe('corpus baseline v2 與差異報告', () => {
  it('v2 保留 v1 彙總欄位並附 blocks/sentences/spoken 明細', () => {
    const { baseline } = buildBaseline(baseDoc, { includeText: true });
    expect(baseline.version).toBe(2);
    expect(baseline.blockCount).toBe(3);
    expect(baseline.roleCounts).toEqual({ body: 2, heading: 1 });
    expect(baseline.sentenceCount).toBe(3);
    expect(baseline.sentenceHashes).toHaveLength(3);
    expect(baseline.blocks.map((b) => [b.role, b.textPreview])).toEqual([
      ['heading', '第一章 啟程'],
      ['body', '這是第一段正文，內容完整。'],
      ['body', '這是第二段正文，繼續說明。'],
    ]);
    expect(baseline.blocks[0].level).toBe(1);
    expect(baseline.sentences.map((s) => [s.block, s.lang])).toEqual([
      [0, 'zh'],
      [1, 'zh'],
      [2, 'zh'],
    ]);
    expect(baseline.spoken.map((s) => s?.hash)).toEqual(baseline.sentenceHashes);
    expect(baseline.spoken[1]?.preview).toContain('這是第一段正文');
  });

  it('private 案例明細只存 hash、不存原文預覽', () => {
    expect(isPrivateCase('private', 'synthetic')).toBe(true);
    expect(isPrivateCase('public', 'private')).toBe(true);
    expect(isPrivateCase('public', 'synthetic')).toBe(false);

    const { baseline } = buildBaseline(baseDoc, { includeText: false });
    const serialized = JSON.stringify(baseline);
    expect(serialized).not.toContain('第一章 啟程');
    expect(serialized).not.toContain('這是第一段正文');
    expect(baseline.blocks.every((b) => b.textPreview === undefined)).toBe(true);
    expect(baseline.sentences.every((s) => s.textPreview === undefined)).toBe(true);
    expect(baseline.spoken.every((s) => s === null || s.preview === undefined)).toBe(true);
    expect(baseline.blocks[0].textHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('相同 baseline 無差異；v1 舊格式被標記需更新至 v2', () => {
    const { baseline } = buildBaseline(baseDoc, { includeText: true });
    expect(diffBaseline(baseline, baseline).hasDiff).toBe(false);

    const v1 = {
      blockCount: baseline.blockCount,
      roleCounts: baseline.roleCounts,
      sentenceCount: baseline.sentenceCount,
      totalBillableChars: baseline.totalBillableChars,
      sentenceHashes: baseline.sentenceHashes,
    };
    const diff = diffBaseline(baseline, v1);
    expect(diff.hasDiff).toBe(true);
    expect(diff.summary.join('\n')).toContain('version: 1 -> 2');
  });

  it('逐項差異：block 角色改變、sentence 增刪、spoken 增刪分開列出', () => {
    const { baseline: expected } = buildBaseline(baseDoc, { includeText: true });
    const changedDoc = makeDoc([
      makeBlock('b-1', 0, 'body', '第一章 啟程'), // 同文、role heading -> body
      makeBlock('b-2', 1, 'body', '這是第一段正文，內容完整。'),
      makeBlock('b-4', 2, 'body', '這是新增的第三段正文。'), // 取代原第二段
    ]);
    const { baseline: actual } = buildBaseline(changedDoc, { includeText: true });
    const diff = diffBaseline(actual, expected);

    expect(diff.hasDiff).toBe(true);
    const detail = diff.detailLines.join('\n');
    expect(detail).toContain('改 block[0] role heading -> body');
    expect(detail).toContain('刪 block[2]');
    expect(detail).toContain('增 block[2]');
    expect(detail).toContain('刪 sentence[2]');
    expect(detail).toContain('增 sentence[2]');
    expect(detail).toContain('spoken（+');
    expect(diff.summary.join('\n')).toContain('blocks 明細');
  });

  it('renderDiffReport 產出含 Q-18 人審提醒與逐案例段落的 Markdown', () => {
    const { baseline: expected } = buildBaseline(baseDoc, { includeText: true });
    const actual: CorpusBaseline = { ...expected, blockCount: expected.blockCount + 1 };
    const report = renderDiffReport(
      [{ caseId: 'demo-case', scope: 'public', diff: diffBaseline(actual, expected) }],
      'check'
    );
    expect(report).toContain('# Corpus baseline 差異報告');
    expect(report).toContain('Q-18');
    expect(report).toContain('未分類差異＝失敗');
    expect(report).toContain('## [public] demo-case');
    expect(report).toContain('blockCount: 3 -> 4');
  });
});
