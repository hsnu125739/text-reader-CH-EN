import type { ImportProgress, TextBlock } from '@reader/shared';
import { describe, expect, it, vi } from 'vitest';
import { runStageChainImport } from '../src/app/orchestrator';
import {
  fromFinalBlock,
  toExtractedItem,
  toFinalBlock,
  toStructuredBlock,
} from '../src/domain/block-boundary';
import type { PipelineNotice } from '../src/app/notices';
import { txtAdapter } from '../src/adapters/formats/non-pdf';
import { FORMAT_CAPABILITIES } from '../src/domain/capabilities';
import {
  parseLocalFile,
} from '../src/app/orchestrator';
import { PipelineError } from '../src/domain/errors';
import { stageOutcome } from '../src/domain/stage';

/**
 * M1 階段契約測試（主流程階段契約設計 §6.2）：
 * 邊界轉換無損、txt 完整階段鏈行為、降級／取消／進度統一語意。
 * 與舊路徑的逐字等價由 corpus baseline 零差異護航（非 PDF 案例經
 * parseLocalFile 分派至 orchestrator，baseline 為舊路徑產出）。
 * fake classify，不真打 AI。
 */

const TXT = [
  '第一章 山間小徑',
  '',
  '清晨的霧氣還沒有散去，我們沿著小徑慢慢往上走。',
  '',
  '──────────',
  '',
  '第二節 溪邊休息',
  '',
  '溪水很清，我們在石頭上坐下來吃早餐。',
].join('\n');

function txtFile(text = TXT, name = 'notes.txt'): File {
  return new File([text], name, { type: 'text/plain' });
}

describe('邊界轉換無損（§4.2）', () => {
  const full: TextBlock = {
    id: 'b-001',
    order: 0,
    role: 'heading',
    ruleRole: 'numbered',
    text: '第一章 導論',
    rawText: '第一章 導論',
    pageNumber: 3,
    subPage: 1,
    skipped: false,
    roleSource: 'rule',
    roleConfidence: 0.8,
    level: 1,
    ruleLevel: 2,
    levelSource: 'rule',
    levelConfidence: 0.7,
    numbering: { sig: 'chapter', tokenType: 'chapter', value: 1, interval: 1, prefixLen: 3, rawToken: '第一章', isBullet: false },
    flags: ['heading_too_long'],
    aiChecked: true,
    style: { fontSize: 16 },
    mergeChecked: true,
    anchor: '3|第一章導論|0',
    origin: 'user-edit',
  };

  it('TextBlock → RawBlock＋seed 分離：M5 seed 明示排除 flags／anchor／origin，其餘逐欄位相等', () => {
    const item = toExtractedItem(full, { indentSlot: 2 });
    expect(item.block).toEqual({
      id: 'b-001',
      order: 0,
      text: '第一章 導論',
      rawText: '第一章 導論',
      pageNumber: 3,
      subPage: 1,
    });
    expect(item.hint).toEqual({ indentSlot: 2 });
    const { flags: _f, anchor: _a, origin: _o, ...expected } = full;
    expect({ ...item.block, ...item.seed }).toEqual(expected);
    expect(item.seed).not.toHaveProperty('flags');
    expect(item.seed).not.toHaveProperty('anchor');
    expect(item.seed).not.toHaveProperty('origin');
  });

  it('TextBlock → StructuredBlock 僅不帶 flags／anchor／origin（Finalize／使用者編輯負責）', () => {
    const structured = toStructuredBlock(full);
    const { flags: _f, anchor: _a, origin: _o, ...expected } = full;
    expect(structured).toEqual(expected);
  });

  it('FinalBlock 往返：空 flags 正規化後還原為缺省，持久化形狀不變', () => {
    const noFlags: TextBlock = { ...full };
    delete noFlags.flags;
    delete noFlags.origin;
    const final = toFinalBlock(noFlags);
    expect(final.flags).toEqual([]);
    expect(final.anchor).toBe(full.anchor);
    const restored = fromFinalBlock(final);
    expect(restored).toEqual(noFlags);
    expect('flags' in restored).toBe(false);

    const withFlags = fromFinalBlock(toFinalBlock({ ...full, origin: undefined }));
    expect(withFlags.flags).toEqual(['heading_too_long']);
  });

  it('stageOutcome kind 依 degradations 推導', () => {
    expect(stageOutcome(1)).toEqual({ kind: 'ok', value: 1, degradations: [] });
    const d = { stage: 'classify' as const, code: 'X', message: '降級' };
    expect(stageOutcome(1, [d]).kind).toBe('degraded');
  });
});

describe('txt 完整階段鏈（Acquire→Finalize）', () => {
  it('capabilities 宣告：M2 非 PDF 全接階段鏈，路由只讀 classifyTiming', () => {
    const chained = Object.entries(FORMAT_CAPABILITIES)
      .filter(([, cap]) => cap.classifyTiming === 'post-extract')
      .map(([format]) => format)
      .sort();
    expect(chained).toEqual(['docx', 'epub', 'gdoc', 'md', 'paste', 'txt', 'url']);
    // usesStageChain 鷹架已刪（M2 全接後不再需要逐格式旗標）
    for (const cap of Object.values(FORMAT_CAPABILITIES)) {
      expect('usesStageChain' in cap).toBe(false);
    }
  });

  it('產出文件：類別／標題／區塊角色／錨點／句子與舊路徑形狀一致', async () => {
    const doc = await runStageChainImport(txtFile(), txtAdapter, {
      newId: () => 'doc-fixed',
      now: () => '2027-01-01T00:00:00.000Z',
    });
    expect(doc.id).toBe('doc-fixed');
    expect(doc.createdAt).toBe('2027-01-01T00:00:00.000Z');
    expect(doc.title).toBe('notes');
    expect(doc.sourceFormat).toBe('txt');
    expect(doc.sourceRef).toBe('notes.txt');
    expect(doc.category).toBe('prose');
    expect(doc.categorySource).toBe('default');
    expect(doc.aiCleaned).toBe(false);
    const roles = doc.blocks.map((b) => b.role);
    expect(roles).toContain('noise');
    expect(doc.blocks.every((b) => typeof b.anchor === 'string')).toBe(true);
    expect(doc.blocks.some((b) => 'flags' in b && b.flags?.length === 0)).toBe(false);
    expect(doc.sentences.length).toBeGreaterThan(0);
    expect(doc.sentences.map((s) => s.text).join('')).not.toContain('──────────');
  });

  it('冪等：同一輸入重跑結果一致（§2.2，注入 id／時間）', async () => {
    const ports = { newId: () => 'doc-fixed', now: () => '2027-01-01T00:00:00.000Z' };
    const a = await runStageChainImport(txtFile(), txtAdapter, ports);
    const b = await runStageChainImport(txtFile(), txtAdapter, ports);
    expect(b).toEqual(a);
  });

  it('進度序列與文案與舊路徑逐字一致（parseLocalFile 分派）', async () => {
    const progress: ImportProgress[] = [];
    await parseLocalFile(txtFile(), (p) => progress.push(p));
    expect(progress).toEqual([
      { stage: 'reading', message: '正在讀取 notes.txt…' },
      { stage: 'parsing', message: '正在解析 notes.txt…' },
      { stage: 'analyzing', message: '正在進行分句與語系分析…' },
      { stage: 'done', message: '匯入完成' },
    ]);
  });

  it('分類命中與指定類別：決策流入文件與 analysis', async () => {
    const hit = await runStageChainImport(txtFile(), txtAdapter, {
      classify: async () => ({ category: 'slides', confidence: 0.72 }),
    });
    expect(hit.category).toBe('slides');
    expect(hit.categorySource).toBe('ai');
    expect(hit.categoryConfidence).toBe(0.72);
    expect(hit.analysis?.categoryConfidence).toBe(0.72);

    const classify = vi.fn(async () => ({ category: 'academic' as const, confidence: 0.99 }));
    const specified = await runStageChainImport(txtFile(), txtAdapter, {
      category: 'sheet_music',
      classify,
    });
    expect(classify).not.toHaveBeenCalled();
    expect(specified.category).toBe('sheet_music');
    expect(specified.categorySource).toBe('specified');
  });

  it('分類失敗降級：回 prose＋非阻斷 notice，不 throw（Q-04）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const notices: PipelineNotice[] = [];
    const doc = await runStageChainImport(txtFile(), txtAdapter, {
      classify: async () => {
        throw new Error('fake AI 斷線');
      },
      onNotice: (n) => notices.push(n),
    });
    warn.mockRestore();
    expect(doc.category).toBe('prose');
    expect(doc.categorySource).toBe('default');
    expect(notices).toEqual([
      { kind: 'classify', code: 'CLASSIFY_FAILED', message: 'AI 分類失敗，已降級為一般文章規則' },
    ]);
  });

  it('取消：分類途中 abort 後不產出文件；預先 abort 不進 Extract', async () => {
    const controller = new AbortController();
    await expect(
      runStageChainImport(txtFile(), txtAdapter, {
        signal: controller.signal,
        classify: async () => {
          controller.abort();
          return { category: 'slides', confidence: 0.9 };
        },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    const classify = vi.fn(async () => ({ category: 'slides' as const, confidence: 0.9 }));
    const pre = new AbortController();
    pre.abort();
    await expect(
      runStageChainImport(txtFile(), txtAdapter, { signal: pre.signal, classify }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(classify).not.toHaveBeenCalled();
  });

  it('契約不變量：structured／pre-extract 格式誤入階段鏈大聲失敗', async () => {
    const wrongAdapter = {
      ...txtAdapter,
      capabilities: { ...txtAdapter.capabilities, structuredOutput: true },
    };
    const err = await runStageChainImport(txtFile(), wrongAdapter).catch((e) => e);
    expect(err).toBeInstanceOf(PipelineError);
    expect(err).toMatchObject({ code: 'UNKNOWN', stage: 'probe' });
  });

  it('空內容於 Probe 報 PipelineError，不建文件（C-171）', async () => {
    const err = await runStageChainImport(txtFile('  \n\n ', 'empty.txt'), txtAdapter).catch((e) => e);
    expect(err).toBeInstanceOf(PipelineError);
    expect(err).toMatchObject({ code: 'EMPTY_CONTENT' });
  });
});
