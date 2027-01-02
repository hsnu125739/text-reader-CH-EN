import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { TextBlock } from '@reader/shared';
import { CLEAN_STEP_NAMES, runCleanSteps } from '../src/core/clean';
import type { BlockLayoutHint } from '../src/core/structure/numbering';

/**
 * M3 Clean 收攏測試（主流程階段契約設計 §4.3／§五／§6.2）：
 * cleaner 36 export 內部化（檔案刪除、門面 ≤3）、宣告式步驟清單
 * 順序鎖定、Clean 本體行為（id 補齊／規則除噪／提示對齊／經文補空白）
 * 與拆分前 cleanBlocks 等價。規則行為不變僅搬移由 corpus baseline
 * 零差異護航；不真打 AI/TTS。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));

function block(partial: Partial<TextBlock> & { text: string }): TextBlock {
  return {
    id: '',
    order: 0,
    role: 'body',
    ruleRole: 'body',
    skipped: false,
    ...partial,
  };
}

describe('M3 Clean 收攏', () => {
  it('DoD：cleaner.ts 已刪、core/clean 門面 export ≤3', () => {
    expect(existsSync(path.join(HERE, '../src/core/cleaner.ts'))).toBe(false);
    const facade = readFileSync(
      path.join(HERE, '../src/core/clean/index.ts'),
      'utf8',
    );
    const exported = [...facade.matchAll(/^export \{([^}]*)\}/gm)].flatMap((m) =>
      m[1].split(',').map((x) => x.trim()).filter(Boolean),
    );
    expect(exported.length).toBeLessThanOrEqual(3);
    expect(exported).toEqual(
      expect.arrayContaining(['runCleanSteps', 'CLEAN_STEP_NAMES']),
    );
  });

  it('宣告式步驟清單順序鎖定（順序即行為）', () => {
    expect(CLEAN_STEP_NAMES).toEqual([
      'normalize-block-identity',
      'rehome-standalone-labels',
      'detect-features',
      'bible-heading-spacing',
      'rule-registry',
      'align-hints',
    ]);
  });

  it('Clean 本體：id 補齊、規則除噪定案 role/skipped、空區塊濾除、提示對齊', () => {
    const hint: BlockLayoutHint = { fontSize: 12 };
    const { blocks, alignedHints } = runCleanSteps(
      [
        block({ text: '第一章 緒論', role: 'heading', ruleRole: 'heading' }),
        block({ text: '----------' }),
        block({ text: '上一篇 回目錄 下一篇' }),
        block({ text: '圖1：架構示意' }),
        block({ text: '   ' }),
        block({ id: 'keep-me', text: '這是正文內容，保留完整語意結構。' }),
      ],
      [hint, undefined, undefined, undefined, undefined, undefined],
      'prose',
    );
    // 空區塊由規則引擎濾除，其餘順序不變、order 重編
    expect(blocks.map((b) => b.text)).toEqual([
      '第一章 緒論',
      '----------',
      '上一篇 回目錄 下一篇',
      '圖1：架構示意',
      '這是正文內容，保留完整語意結構。',
    ]);
    expect(blocks.map((b) => b.order)).toEqual([0, 1, 2, 3, 4]);
    // id 補齊（暫態穩定 id），既有 id 不動
    expect(blocks[0].id).toBe('b-001');
    expect(blocks[4].id).toBe('keep-me');
    // 除噪定案：裝飾線／導覽列 → noise＋skipped；圖表說明 → caption
    expect(blocks[1]).toMatchObject({ role: 'noise', skipped: true });
    expect(blocks[2]).toMatchObject({ role: 'noise', skipped: true });
    expect(blocks[3]).toMatchObject({ role: 'caption', skipped: false });
    // 原文不改寫：正文逐字保留
    expect(blocks[4].text).toBe('這是正文內容，保留完整語意結構。');
    // 提示依 id 對齊（濾除後仍對齊首區塊）
    expect(alignedHints[0]).toBe(hint);
    expect(alignedHints).toHaveLength(blocks.length);
  });

  it('經文綱目補空白在規則之前（bible_outline 步驟順序證據）', () => {
    const { blocks } = runCleanSteps(
      [
        block({
          id: 'b-h1',
          role: 'numbered',
          ruleRole: 'numbered',
          level: 1,
          ruleLevel: 1,
          text: '壹聖經裏面所說的奧祕。',
          numbering: {
            sig: 'u',
            tokenType: 'CJK_UPPER',
            value: 1,
            interval: 1,
            prefixLen: 1,
            rawToken: '壹',
            isBullet: false,
          },
        }),
      ],
      undefined,
      'bible_outline',
    );
    expect(blocks[0].text).toBe('壹 聖經裏面所說的奧祕。');
    expect(blocks[0].numbering?.prefixLen).toBe(2);
  });

  it('逐頁類別規則經 Clean 步驟套用（pageCategories 參數流通）', () => {
    const { blocks } = runCleanSteps(
      [
        block({ id: 'p1', pageNumber: 1, text: 'DOI: 10.1234/example.2027' }),
        block({ id: 'p2', pageNumber: 2, text: 'DOI: 10.1234/example.2027' }),
      ],
      undefined,
      'prose',
      { 1: 'academic' },
    );
    // academic 頁的 DOI 行被 academic.metadata-noise 濾除，prose 頁保留
    expect(blocks[0]).toMatchObject({ role: 'noise', skipped: true });
    expect(blocks[1]).toMatchObject({ role: 'body', skipped: false });
  });
});
