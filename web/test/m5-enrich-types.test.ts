import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { DocumentRecord } from '@reader/shared';
import type {
  AiCleanDecision,
  AiHierarchyDecision,
  AiMergeDecision,
} from '../src/api/client';
import {
  ENRICH_SUB_STAGE_NAMES,
  enrichCleanStage,
  enrichHierarchyStage,
  enrichMergeStage,
  enrichPuaStage,
  type EnrichAiPorts,
} from '../src/app/enrich-subpipeline';
import { parsePastedText } from '../src/app/orchestrator';
import {
  fromExtractedItem,
  fromFinalBlock,
  toExtractedItem,
  toFinalBlock,
  toStructuredBlock,
} from '../src/domain/block-boundary';
import { selectAiWindow } from '../src/core/ai-decisions';
import type { StageRunContext } from '../src/domain/stage';
import type {
  FinalBlock,
  PersistedBlock,
  RawBlock,
  StructuredBlock,
} from '../src/domain/types';

/**
 * M5 Enrich 子管線＋型別強制測試（設計 §4.6／§6.2 M5／§7.2／D-S4）：
 * - Enrich 內部改呼叫具名子階段（clean／merge／hierarchy／pua），
 *   失敗語意與漸進省額度不變，fake AI 永不真打。
 * - Raw／Structured／Final 全流通；中間層無持久化區塊型別
 *   （grep 證據＋eslint D-S4 規則存在性）。
 * - pipeline.ts 解散：匯入入口歸 orchestrator、殘餘歸 core/rebuild。
 * - AI 決策型別無 text 欄位（原文不可改寫，型別＋runtime 雙鎖）。
 */

// 型別層鎖定：AI 決策不得有 text 欄位（有則編譯失敗）
type AssertNoText<T> = 'text' extends keyof T ? never : true;
const _cleanNoText: AssertNoText<AiCleanDecision> = true;
const _mergeNoText: AssertNoText<AiMergeDecision> = true;
const _hierarchyNoText: AssertNoText<AiHierarchyDecision> = true;
void _cleanNoText;
void _mergeNoText;
void _hierarchyNoText;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '../src');

function ctx(signal = new AbortController().signal): StageRunContext {
  return { signal, now: () => '2027-01-01T00:00:00.000Z', newId: () => 'id-1' };
}

function makeDoc(): DocumentRecord {
  return parsePastedText(
    [
      '真正的文章標題',
      '',
      '這是正文第一段，內容需要 AI 判斷角色是否正確。',
      '',
      '另一段需要判斷的文字內容在這裡，長度足夠。',
    ].join('\n'),
  );
}

function makePorts(doc: DocumentRecord) {
  let active = doc;
  const commits: DocumentRecord[] = [];
  const ports: EnrichAiPorts = {
    getFreshDoc: () => active,
    getSettings: () => ({
      mixedLangMode: 'auto_per_sentence',
      readingOptions: {},
      aiAssistEnabled: true,
    }),
    commitDoc: async (next) => {
      active = next;
      commits.push(next);
      return true;
    },
    statusCb: () => {},
    noteRateLimited: vi.fn(),
  };
  return { ports, commits, getDoc: () => active };
}

describe('M5 Enrich 子管線（§4.6）', () => {
  it('子階段宣告順序：clean → merge → hierarchy，PUA 獨立觸發', () => {
    expect(ENRICH_SUB_STAGE_NAMES).toEqual([
      'enrich-clean',
      'enrich-merge',
      'enrich-hierarchy',
      'enrich-pua',
    ]);
    expect(enrichCleanStage.name).toBe('enrich-clean');
    expect(enrichMergeStage.name).toBe('enrich-merge');
    expect(enrichHierarchyStage.name).toBe('enrich-hierarchy');
    expect(enrichPuaStage.name).toBe('enrich-pua');
  });

  it('enrich-clean：fake AI 決策套用、每批 commit、原文逐字不變', async () => {
    const doc = makeDoc();
    const textById = new Map(doc.blocks.map((b) => [b.id, b.text]));
    const { ports, commits, getDoc } = makePorts(doc);
    const windowPlan = selectAiWindow(doc, 0);
    const sent: number[] = [];
    const outcome = await enrichCleanStage.run(
      {
        ports,
        windowPlan,
        clearAutoPaused: false,
        onSentCount: (n) => sent.push(n),
        aiClean: async (blocks, _s, onBatch) => {
          const decisions = blocks.map((b) => ({
            id: b.id,
            role: 'body' as const,
            confidence: 0.9,
          }));
          for (const d of decisions) expect(d).not.toHaveProperty('text');
          await onBatch(decisions);
          return decisions;
        },
      },
      ctx(),
    );
    expect(outcome.value.aborted).toBe(false);
    expect(outcome.value.sentCount).toBe(windowPlan.candidates.length);
    expect(sent.at(-1)).toBe(windowPlan.candidates.length);
    expect(commits.length).toBeGreaterThan(0);
    for (const b of getDoc().blocks) {
      expect(b.text).toBe(textById.get(b.id));
    }
  });

  it('enrich-clean：AI 失敗 throw 中止（編排層轉提示），已保存數已回報', async () => {
    const doc = makeDoc();
    const { ports } = makePorts(doc);
    const windowPlan = selectAiWindow(doc, 0);
    await expect(
      enrichCleanStage.run(
        {
          ports,
          windowPlan,
          clearAutoPaused: false,
          aiClean: async () => {
            throw new Error('fake ai down');
          },
        },
        ctx(),
      ),
    ).rejects.toThrow('fake ai down');
  });

  it('enrich-merge／hierarchy：失敗回 error 不 throw（保留原分段／規則層級）', async () => {
    const base = makeDoc();
    const style = { fontSize: 12 };
    const doc: DocumentRecord = {
      ...base,
      blocks: [
        {
          id: 'p1', order: 0, role: 'body', ruleRole: 'body', skipped: false,
          text: '跨頁前段文字尚未結束', pageNumber: 1, style,
        },
        {
          id: 'p2', order: 1, role: 'body', ruleRole: 'body', skipped: false,
          text: '後段接續文字在此。', pageNumber: 2, style,
        },
        {
          id: 'h1', order: 2, role: 'heading', ruleRole: 'heading', skipped: false,
          text: '章節標題', level: 1, ruleLevel: 1,
        },
      ],
    };
    const { ports, commits } = makePorts(doc);
    const merge = await enrichMergeStage.run(
      {
        ports,
        aiMergePairs: async () => {
          throw new Error('merge fake down');
        },
      },
      ctx(),
    );
    expect(merge.value).toMatchObject({ mergedCount: 0, aborted: false });
    expect(merge.value.error).toContain('merge fake down');

    const hierarchy = await enrichHierarchyStage.run(
      {
        ports,
        aiHierarchy: async () => {
          throw new Error('hierarchy fake down');
        },
      },
      ctx(),
    );
    expect(hierarchy.value.aborted).toBe(false);
    expect(hierarchy.value.error).toContain('hierarchy fake down');
    expect(hierarchy.value.plan.headingItems.length).toBeGreaterThan(0);
    expect(commits).toEqual([]);
  });

  it('enrich-pua：fake Vision 建議套用並 commit，不覆蓋使用者對映', async () => {
    const base = makeDoc();
    const glyph = '\uE5E3';
    const doc: DocumentRecord = {
      ...base,
      blocks: base.blocks.map((b, i) =>
        i === 0 ? { ...b, text: `造字${glyph}範例`, rawText: `造字${glyph}範例` } : b,
      ),
    };
    let committed: DocumentRecord | null = null;
    const outcome = await enrichPuaStage.run(
      {
        snapshot: doc,
        todo: [{ char: glyph, codePoint: 'U+E5E3', count: 1, samples: [] }],
        getActiveDoc: () => doc,
        getSettings: () => ({
          mixedLangMode: 'auto_per_sentence',
          readingOptions: {},
          aiAssistEnabled: true,
        }),
        commitIfAlive: async (next) => {
          committed = next;
          return true;
        },
        recognizePuaGlyphs: async () => ({
          results: { '1': { best: '著', alts: ['著'], confidence: 0.9 } },
          modelUsed: 'fake-vision',
        }),
        resolveSourceBuffer: async () => new ArrayBuffer(8),
        renderPuaContactSheet: async () => ({ base64: 'AA==', mimeType: 'image/png' }),
      },
      ctx(),
    );
    expect(outcome.value).toEqual({
      collectedCount: 1,
      aborted: false,
      // F3：辨識結果隨 outcome 回傳供編排層寫回對映表
      collected: { [glyph]: { best: '著', alts: ['著'], confidence: 0.9 } },
    });
    expect(committed).not.toBeNull();
    expect(committed!.glyphMap?.[glyph]).toBe('著');
  });
});

describe('M5 型別強制（D-S4）與 pipeline 解散（§7.2）', () => {
  it('Raw → Structured → Final 全流通，邊界還原持久化形狀', () => {
    const persisted: PersistedBlock = {
      id: 'b1', order: 0, role: 'heading', ruleRole: 'heading', skipped: false,
      text: '標題', level: 1, flags: ['heading_too_long'],
      anchor: '0|標題|0', origin: 'user-edit',
    };
    const item = toExtractedItem(persisted);
    const raw: RawBlock = item.block;
    expect(raw).toEqual({ id: 'b1', order: 0, text: '標題' });
    expect(item.seed).not.toHaveProperty('flags');
    const structured: StructuredBlock = fromExtractedItem(item);
    expect(structured.role).toBe('heading');
    expect(structured).not.toHaveProperty('anchor');
    const final: FinalBlock = toFinalBlock({ ...structured, anchor: '0|標題|0' });
    expect(final.flags).toEqual([]);
    expect(fromFinalBlock(final)).toEqual({ ...structured, anchor: '0|標題|0' });
    expect(toStructuredBlock(persisted)).not.toHaveProperty('origin');
  });

  it('中間層檔案零持久化區塊型別（grep 證據）', () => {
    const intermediate = [
      'app/orchestrator/index.ts',
      'app/orchestrator/graph.ts',
      'app/orchestrator/executor.ts',
      'app/orchestrator/routing.ts',
      'app/orchestrator/stages.ts',
      'app/orchestrator/entries.ts',
      'app/orchestrator/segment.ts',
      'app/import-document.ts',
      'app/enrichment.ts',
      'app/enrich-subpipeline.ts',
      'app/segment-loading.ts',
      'app/classification.ts',
      'app/input-boundary.ts',
      'app/persist.ts',
      'core/clean/steps.ts',
      'core/clean/predicates.ts',
      'core/structure/hierarchy.ts',
      'core/structure/numbering.ts',
      'core/rule-registry.ts',
      'core/anchors.ts',
      'core/confidence.ts',
      'core/features.ts',
      'core/sentences.ts',
      'core/pua.ts',
      'domain/stage.ts',
      'core/ai-decisions.ts',
    ];
    // 剝除註解後檢查識別字（註解提及邊界形狀不算流通）
    const codeOf = (rel: string) =>
      readFileSync(path.join(SRC, rel), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
    for (const rel of intermediate) {
      expect(codeOf(rel), rel).not.toMatch(/\bTextBlock\b/);
    }
    // PersistedBlock 僅邊界模組：中間層（ai-decisions 為決策邊界除外）禁用
    for (const rel of intermediate.filter((r) => r !== 'core/ai-decisions.ts')) {
      expect(codeOf(rel), rel).not.toMatch(/\bPersistedBlock\b/);
    }
  });

  it('eslint D-S4 規則存在且涵蓋中間層（獨立 rule 不覆蓋前置 M2／動態 import 護欄）', () => {
    const config = readFileSync(path.join(HERE, '../../eslint.config.mjs'), 'utf8');
    expect(config).toContain("'layering/no-persisted-block'");
    expect(config).toContain("'layering/no-format-branch'");
    expect(config).toContain("node.name === 'TextBlock'");
    expect(config).toContain("node.name === 'PersistedBlock'");
    expect(config).toContain('app/enrich-subpipeline.ts');
    expect(config).toContain('M5 D-S4');
  });

  it('pipeline.ts 已刪除，殘餘歸 Rebuild／orchestrator', () => {
    expect(existsSync(path.join(SRC, 'core/pipeline.ts'))).toBe(false);
    expect(existsSync(path.join(SRC, 'core/rebuild.ts'))).toBe(true);
    const rebuild = readFileSync(path.join(SRC, 'core/rebuild.ts'), 'utf8');
    for (const name of [
      'rebuildDocument',
      'applyGlyphMapToDocument',
      'updateDocumentBlocks',
      'updateDocumentCategory',
      'mergeSegmentIntoDocument',
    ]) {
      expect(rebuild).toContain(`export function ${name}`);
    }
    // A1：orchestrator.ts 拆為目錄深模組，入口歸 entries／segment、門面 index
    expect(existsSync(path.join(SRC, 'app/orchestrator.ts'))).toBe(false);
    expect(existsSync(path.join(SRC, 'app/orchestrator/index.ts'))).toBe(true);
    const entries = readFileSync(path.join(SRC, 'app/orchestrator/entries.ts'), 'utf8');
    for (const name of ['parseLocalFile', 'parsePastedTextAsync']) {
      expect(entries).toContain(`export async function ${name}`);
    }
    expect(entries).toContain('export function parsePastedText');
    const segment = readFileSync(path.join(SRC, 'app/orchestrator/segment.ts'), 'utf8');
    expect(segment).toContain('export async function loadPendingSegment');
  });
});
