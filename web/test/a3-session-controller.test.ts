/**
 * A3 session controller 驗證：門面清單、內部直引封鎖、App/ReaderView
 * 收斂、controller 狀態機（開啟/離開/模式/commit 進度同步/編輯守衛/
 * 還原與重新分析待確認/自動觸發去重）、F1/F2 定位接口形狀。
 * 行為等價由 corpus baseline 與 s5 characterization 護航；
 * AI/TTS/儲存全用 fake ports，不真打、不碰 IDB。
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { DocumentRecord, TextBlock } from '@reader/shared';
import * as sessionFacade from '../src/app/session';
import {
  ReaderSessionController,
  type ReaderSessionPorts,
  type SessionLocatePort,
  type SessionLocateTarget,
} from '../src/app/session';
import { DEFAULT_SETTINGS } from '../src/types/settings';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '../src');

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

function block(partial: Partial<TextBlock> & Pick<TextBlock, 'id' | 'text'>): TextBlock {
  return { order: 0, role: 'body', ruleRole: 'body', skipped: false, ...partial };
}

function makeDoc(overrides: Partial<DocumentRecord> = {}): DocumentRecord {
  return {
    id: 'doc-1',
    title: '測試文件',
    sourceFormat: 'paste',
    detectedLayout: 'horizontal',
    category: 'prose',
    primaryLang: 'zh',
    blocks: [
      block({ id: 'b1', order: 0, role: 'heading', ruleRole: 'heading', level: 1, text: '第一章' }),
      block({ id: 'b2', order: 1, text: '正文第一句。正文第二句。' }),
    ],
    sentences: [
      { id: 's1', blockId: 'b1', index: 0, text: '第一章', lang: 'zh', role: 'heading', level: 1, isBlockEnd: true, estimatedSeconds: 2 },
      { id: 's2', blockId: 'b2', index: 1, text: '正文第一句。', lang: 'zh', role: 'body', isBlockEnd: false, estimatedSeconds: 3 },
      { id: 's3', blockId: 'b2', index: 2, text: '正文第二句。', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 2 },
    ],
    lastSentenceIndex: 0,
    totalEstimatedSeconds: 7,
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
    ...overrides,
  } as DocumentRecord;
}

function makeSession(doc: DocumentRecord = makeDoc()) {
  const ports = {
    getSettings: vi.fn(() => DEFAULT_SETTINGS),
    getTemplates: vi.fn(() => []),
    getLexicon: vi.fn(() => []),
    upsertSummary: vi.fn(),
    removeSummary: vi.fn(),
    applyProgressToSummary: vi.fn(),
    upsertTemplate: vi.fn(),
    upsertLexiconEntry: vi.fn(),
    onAppNotice: vi.fn(),
    patchSettings: vi.fn(),
    openSettings: vi.fn(),
    refreshCacheStats: vi.fn(async () => {}),
    cancelBackgroundExcept: vi.fn(),
    cancelBackgroundDocument: vi.fn(),
    triggerAi: vi.fn(() => true),
    triggerPua: vi.fn(),
    loadNextSegment: vi.fn(() => true),
    reuploadSource: vi.fn(async () => {}),
    pausePlayback: vi.fn(),
    playSentence: vi.fn(),
    positionSentence: vi.fn(),
    togglePlay: vi.fn(),
    prevSentence: vi.fn(),
    nextSentence: vi.fn(),
    setPlaybackRate: vi.fn(),
    setSleepTimer: vi.fn(),
    clearPlaybackError: vi.fn(),
    stores: {
      document: {
        get: vi.fn(async () => doc),
        save: vi.fn(async () => true),
        update: vi.fn(async (d: DocumentRecord) => ({
          status: 'saved' as const,
          doc: d,
          rev: (d.rev ?? 0) + 1,
          merged: false,
        })),
        delete: vi.fn(async () => {}),
        isTombstoned: vi.fn(async () => false),
        updateProgress: vi.fn(async () => {}),
      },
      source: { getByDocumentId: vi.fn(async () => undefined) },
      template: { save: vi.fn(async () => {}) },
      lexicon: { save: vi.fn(async () => {}) },
    },
  };
  const controller = new ReaderSessionController(ports as unknown as ReaderSessionPorts);
  return { controller, ports, doc };
}

async function openDoc(
  controller: ReaderSessionController,
  doc: DocumentRecord,
  ports?: ReturnType<typeof makeSession>['ports'],
) {
  await controller.openDocument({ id: doc.id });
  // 開書若句子重建有變會落盤一次（既有行為），後續斷言只計意圖落盤
  ports?.stores.document.update.mockClear();
}

describe('A3 session 門面（app/session）', () => {
  it('runtime export 只有 controller＋衍生純函數', () => {
    expect(Object.keys(sessionFacade).sort()).toEqual([
      'ReaderSessionController',
      'deriveCurrentBlockIndex',
      'derivePuaGlyphs',
      'derivePuaSummary',
      'deriveReviewQueues',
      'deriveSegmentProgress',
      'deriveSentencesByBlock',
    ]);
  });

  it('session 內部模組無外部直引，eslint 禁令涵蓋', () => {
    const offenders = walk(SRC)
      .filter((f) => !f.includes(`${path.sep}app${path.sep}session${path.sep}`))
      .filter((f) =>
        /from\s+['"][^'"]*session\/(controller|types|derive|locate)['"]/.test(
          readFileSync(f, 'utf8'),
        ),
      );
    expect(offenders).toEqual([]);
    const config = readFileSync(path.join(HERE, '../../eslint.config.mjs'), 'utf8');
    expect(config).toContain('sessionInternalPatterns');
    expect(config).toContain('app/session facade (A3)');
  });

  it('App 只組裝、ReaderView 只呈現（行數與 callback 收斂）', () => {
    const app = readFileSync(path.join(SRC, 'App.tsx'), 'utf8');
    const reader = readFileSync(path.join(SRC, 'components/ReaderView.tsx'), 'utf8');
    expect(app.split('\n').length).toBeLessThan(800); // 原 1166
    expect(reader.split('\n').length).toBeLessThan(1000); // 原 1036
    expect(app.match(/useState\(/g)?.length).toBeLessThanOrEqual(6); // 原 18
    // ReaderView props 不再逐項 callback，單一 intents 介面
    expect(reader).toContain('intents: ReaderSessionIntents');
    expect(reader).not.toContain('onPlaySentence:');
    expect(reader).not.toContain('onUpdateBlocks');
  });

  it('F1/F2 定位接口型別（A3 定型別、F1 落地實作 locate）', () => {
    const targets: SessionLocateTarget[] = [
      { kind: 'sentence', sentenceIndex: 2 },
      { kind: 'block', blockId: 'b2' },
      { kind: 'anchor', anchor: { blockAnchor: 'b2', sentenceOrdinal: 1, sentenceHash: 'x' } },
    ];
    expect(targets.map((t) => t.kind)).toEqual(['sentence', 'block', 'anchor']);
    const { controller } = makeSession();
    // F1 已實作：controller implements SessionLocatePort（行為見 f1-search 測試）
    expect(typeof (controller as SessionLocatePort).locate).toBe('function');
  });
});

describe('A3 controller 狀態機', () => {
  it('開啟文件：hydrate＋取消他書背景＋模式重置；離開：暫停＋取消＋清除', async () => {
    const { controller, ports, doc } = makeSession();
    controller.intents.toggleEditMode();
    await openDoc(controller, doc, ports);
    expect(controller.getState().doc?.id).toBe('doc-1');
    expect(controller.getState().mode).toEqual({ kind: 'read' });
    expect(ports.cancelBackgroundExcept).toHaveBeenCalledWith('doc-1');
    expect(ports.upsertSummary).toHaveBeenCalled();

    controller.intents.back();
    expect(ports.pausePlayback).toHaveBeenCalledTimes(1);
    expect(ports.cancelBackgroundExcept).toHaveBeenCalledWith(null);
    expect(controller.getState().doc).toBeNull();
    expect(controller.getActiveDoc()).toBeNull();
  });

  it('模式切換 read↔edit、read↔script', async () => {
    const { controller, ports, doc } = makeSession();
    await openDoc(controller, doc, ports);
    controller.intents.toggleEditMode();
    expect(controller.getState().mode.kind).toBe('edit');
    controller.intents.toggleEditMode();
    expect(controller.getState().mode.kind).toBe('read');
    controller.intents.toggleScriptMode();
    expect(controller.getState().mode.kind).toBe('script');
    controller.intents.toggleScriptMode();
    expect(controller.getState().mode.kind).toBe('read');
  });

  it('播放進度只寫摘要層，快照 doc identity 不變、latest 同步', async () => {
    const { controller, ports, doc } = makeSession();
    await openDoc(controller, doc, ports);
    const snapshotDoc = controller.getState().doc;
    controller.handlePlaybackProgress('doc-1', 2);
    expect(controller.getState().doc).toBe(snapshotDoc);
    expect(controller.getActiveDoc()?.lastSentenceIndex).toBe(2);
    expect(ports.applyProgressToSummary).toHaveBeenCalledWith(
      'doc-1',
      expect.objectContaining({ sentenceOrdinal: 1 }),
      2,
      expect.any(String),
    );
    expect(ports.stores.document.updateProgress).toHaveBeenCalled();
    expect(ports.stores.document.update).not.toHaveBeenCalled();
  });

  it('commit 進度同步：背景 commit 落後不倒退進度', async () => {
    const { controller, ports, doc } = makeSession();
    await openDoc(controller, doc, ports);
    controller.handlePlaybackProgress('doc-1', 2);
    await controller.commitDocument({ ...doc, lastSentenceIndex: 0 }, { persist: true });
    expect(controller.getState().doc?.lastSentenceIndex).toBe(2);
  });

  it('單區塊編輯：角色連動＋override 記錄＋落盤；原文不被 AI 改寫路徑觸碰', async () => {
    const { controller, ports, doc } = makeSession();
    await openDoc(controller, doc, ports);
    controller.intents.updateBlock('doc-1', 'b2', { role: 'heading' });
    await vi.waitFor(() => expect(ports.stores.document.update).toHaveBeenCalledTimes(1));
    const saved = (ports.stores.document.update.mock.calls as unknown[][])[0][0] as DocumentRecord;
    const b2 = saved.blocks.find((b) => b.id === 'b2');
    expect(b2?.role).toBe('heading');
    expect(b2?.level).toBe(1);
    expect(b2?.text).toBe('正文第一句。正文第二句。');
    expect(saved.overrides?.length).toBeGreaterThan(0);
  });

  it('區塊編輯守衛：刪至最後一區塊被拒並提示', async () => {
    const single = makeDoc({
      blocks: [block({ id: 'b1', text: '唯一區塊。' })],
      sentences: [
        { id: 's1', blockId: 'b1', index: 0, text: '唯一區塊。', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 2 },
      ],
    });
    const { controller, ports } = makeSession(single);
    await openDoc(controller, single, ports);
    controller.intents.blockEdit(single.id, { kind: 'delete', blockId: 'b1' });
    await vi.waitFor(() =>
      expect(controller.getState().ai.notice?.message).toContain('至少一個區塊'),
    );
    expect(ports.stores.document.update).not.toHaveBeenCalled();
  });

  it('還原二選一：有手動修正先待確認，確認後還原並提示', async () => {
    const doc = makeDoc({
      overrides: [{ anchor: 'b2', role: 'heading' }] as DocumentRecord['overrides'],
    });
    const { controller, ports } = makeSession(doc);
    await openDoc(controller, doc, ports);
    controller.intents.requestRestore('rules');
    expect(controller.getState().pendingRestore).not.toBeNull();
    expect(ports.stores.document.update).not.toHaveBeenCalled();
    controller.confirmRestore('keep-user');
    await vi.waitFor(() => expect(ports.stores.document.update).toHaveBeenCalled());
    expect(controller.getState().pendingRestore).toBeNull();
    await vi.waitFor(() =>
      expect(controller.getState().ai.notice?.message).toContain('已還原規則引擎原始判斷'),
    );
  });

  it('重新分析二次確認：full 重解析且有區塊編輯時待確認，取消不異動', async () => {
    const doc = makeDoc({
      blocks: [
        block({ id: 'b1', order: 0, text: '使用者新增。', origin: 'user-edit' as TextBlock['origin'] }),
        block({ id: 'b2', order: 1, text: '正文。' }),
      ],
    });
    const { controller, ports } = makeSession(doc);
    ports.stores.source.getByDocumentId.mockResolvedValue({} as never);
    await openDoc(controller, doc, ports);
    await controller.reanalyzeDocument(doc);
    expect(controller.getState().pendingReanalyze).not.toBeNull();
    controller.cancelReanalyze();
    expect(controller.getState().pendingReanalyze).toBeNull();
    expect(ports.stores.document.update).not.toHaveBeenCalled();
  });

  it('倍速意圖同時轉發播放器與落設定', async () => {
    const { controller, ports, doc } = makeSession();
    await openDoc(controller, doc, ports);
    controller.intents.changeRate(1.5);
    expect(ports.setPlaybackRate).toHaveBeenCalledWith(1.5);
    expect(ports.patchSettings).toHaveBeenCalledWith({ playbackRate: 1.5 });
  });

  it('刪除目前文件：取消背景＋清除 session＋摘要移除', async () => {
    const { controller, ports, doc } = makeSession();
    await openDoc(controller, doc, ports);
    await controller.deleteDocument('doc-1');
    expect(ports.cancelBackgroundDocument).toHaveBeenCalledWith('doc-1');
    expect(controller.getState().doc).toBeNull();
    expect(ports.removeSummary).toHaveBeenCalledWith('doc-1');
  });
});

describe('A3 自動觸發政策（去重與門檻）', () => {
  const nextAi = { mode: 'section', label: '', remainingCount: 3, startBlockIndex: 5 } as const;

  it('on-open AI 每文件只嘗試一次，離開後重置', async () => {
    const { controller, ports, doc } = makeSession();
    await openDoc(controller, doc, ports);
    const obs = {
      docId: 'doc-1', enabled: true, busy: false, aiAutoPaused: false,
      currentBlockIndex: 0, nextAiAction: { ...nextAi },
    };
    controller.intents.observeAutoAiOnOpen(obs);
    controller.intents.observeAutoAiOnOpen(obs);
    expect(ports.triggerAi).toHaveBeenCalledTimes(1);
    expect(ports.triggerAi).toHaveBeenCalledWith({ trigger: 'on-open', fromBlockIndex: 5 });
    controller.intents.back();
    await openDoc(controller, doc, ports);
    controller.intents.observeAutoAiOnOpen(obs);
    expect(ports.triggerAi).toHaveBeenCalledTimes(2);
  });

  it('near-playback AI：播放靠近觸發、未前進不重打、done 不打', async () => {
    const { controller, ports, doc } = makeSession();
    await openDoc(controller, doc, ports);
    const base = {
      docId: 'doc-1', enabled: true, busy: false, aiAutoPaused: false,
      nextAiAction: { ...nextAi }, nearBottom: false, visibleEnd: 1,
    };
    controller.intents.observeAutoAiNear({ ...base, currentBlockIndex: 0 });
    expect(ports.triggerAi).toHaveBeenCalledTimes(1);
    controller.intents.observeAutoAiNear({ ...base, currentBlockIndex: 0 });
    expect(ports.triggerAi).toHaveBeenCalledTimes(1);
    controller.intents.observeAutoAiNear({
      ...base, currentBlockIndex: 1,
      nextAiAction: { mode: 'done', label: '', remainingCount: 0, startBlockIndex: 5 },
    });
    expect(ports.triggerAi).toHaveBeenCalledTimes(1);
  });

  it('自動續載：每段只請求一次，busy/缺原始檔/錯誤不打，近尾門檻', async () => {
    const { controller, ports, doc } = makeSession();
    await openDoc(controller, doc, ports);
    const obs = {
      docId: 'doc-1', nextPendingIndex: 1, busy: false,
      missingSource: false, error: null,
    };
    controller.intents.observeAutoSegmentNearBottom(obs);
    controller.intents.observeAutoSegmentNearBottom(obs);
    expect(ports.loadNextSegment).toHaveBeenCalledTimes(1);
    controller.intents.observeAutoSegmentNearBottom({ ...obs, nextPendingIndex: 2, busy: true });
    controller.intents.observeAutoSegmentNearPlayback({
      ...obs, nextPendingIndex: 2, currentIndex: 0, isPlaying: false, sentenceCount: 100,
    });
    expect(ports.loadNextSegment).toHaveBeenCalledTimes(1);
    controller.intents.observeAutoSegmentNearPlayback({
      ...obs, nextPendingIndex: 2, currentIndex: 90, isPlaying: true, sentenceCount: 100,
    });
    expect(ports.loadNextSegment).toHaveBeenCalledTimes(2);
  });
});
