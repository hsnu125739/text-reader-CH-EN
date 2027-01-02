import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { DocumentRecord } from '@reader/shared';
import { ApiClientError, type TtsResponse } from '../src/api/client';
import * as playerFacade from '../src/core/player';
import {
  ReaderPlayer,
  type PlayerFacade,
  type PlayerPreloadPort,
  type PlayerState,
} from '../src/core/player';
import type {
  PlayerAdapters,
  PlayerAudioElement,
} from '../src/core/player/synthesis';
import * as speechFacade from '../src/core/speech';
import { renderDocumentScript, resolveActiveVoiceTier } from '../src/core/speech';
import { inferVoiceTier } from '../src/core/speech/ssml-builder';
import { DEFAULT_SETTINGS } from '../src/types/settings';
import type { AudioCacheEntry } from '../src/types/storage';

/**
 * A2 speech barrel 收窄驗證：門面介面清單、UI 不接觸 SSML/快取鍵、
 * 播放器門面（seek/狀態訂閱）、合成/快取/額度錯誤封裝、F3 預載
 * 接口形狀。行為等價由 corpus baseline 與既有 player/speech 測試
 * 護航；TTS 全用 fake，不真打。
 */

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

describe('A2 speech 門面收窄（core/speech）', () => {
  it('runtime export 只有政策/呈現面 14 個（原 barrel 含型別 59 符號）', () => {
    expect(Object.keys(speechFacade).sort()).toEqual([
      'BUILTIN_LEXICON',
      'SPAN_TYPE_LABELS',
      'getApplicableReadingOptions',
      'getDefaultReadingOptionValue',
      'getDisplayHeadingLevel',
      'getDocOptionContext',
      'getReadingOption',
      'getSettingsReadingOptions',
      'isBlockIncludedByPolicy',
      'isNavigableHeading',
      'isPolicyOverridableSkippedRole',
      'renderDocumentScript',
      'resolveActiveVoiceTier',
      'resolveRolePolicy',
    ]);
  });

  it('合成內部符號不出門面', () => {
    for (const name of [
      'prepareSentenceSpeech',
      'buildSpeakingPayload',
      'serializeSsml',
      'buildRoleSsmlNodes',
      'inferVoiceTier',
      'annotateText',
      'renderSentenceScript',
      'scanLexiconSpans',
      'scanNormalizerSpans',
      'resolveReadingProfile',
    ]) {
      expect(speechFacade).not.toHaveProperty(name);
    }
  });

  it('resolveActiveVoiceTier 與內部 inferVoiceTier 等價（額度層級判定不變）', () => {
    for (const voice of [
      'cmn-TW-Wavenet-A',
      'en-US-Neural2-D',
      'cmn-TW-Chirp3-HD-Aoede',
      'unknown-voice',
    ]) {
      expect(resolveActiveVoiceTier(voice, 'wavenet')).toBe(
        inferVoiceTier(voice, 'wavenet'),
      );
    }
  });

  it('朗讀稿預覽不帶 SSML 節點樹，文字/計費字元不變', () => {
    const doc = makeDoc();
    const script = renderDocumentScript(doc, {
      ...DEFAULT_SETTINGS,
      ssmlEnabled: true,
    });
    expect(script.sentences.length).toBe(3);
    for (const s of script.sentences) {
      expect(s).not.toHaveProperty('ssmlNodes');
      expect(s.spoken.length).toBeGreaterThan(0);
    }
    expect(script.totalBillableChars).toBeGreaterThan(0);
    expect(script.plainText).toContain('第一句');
  });
});

describe('A2 播放器門面（core/player）', () => {
  it('runtime export 只有 ReaderPlayer 與狀態判讀 helper（adapters 已內部化）', () => {
    expect(Object.keys(playerFacade).sort()).toEqual([
      'ReaderPlayer',
      'playerErrorMessage',
      'playerIsLoading',
      'playerIsPlaying',
    ]);
  });

  it('src 內無檔案直引 speech/player 內部（合法消費者 player 本身與 sentences 除外）', () => {
    const offenders: string[] = [];
    for (const file of walk(SRC)) {
      const rel = path.relative(SRC, file);
      if (rel.startsWith(`core${path.sep}player${path.sep}`)) continue;
      if (rel.startsWith(`core${path.sep}speech${path.sep}`)) continue;
      if (rel === `core${path.sep}sentences.ts`) continue;
      const src = readFileSync(file, 'utf8');
      if (
        /from\s+['"][^'"]*(speech\/(lexicon|lexicon-data|normalizer|options|prepare|script|ssml-builder)|player\/(facade|ports|reader-player|synthesis|preload))['"]/.test(
          src,
        )
      ) {
        offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('UI（components/hooks/App）不接觸 SSML/快取鍵/合成符號', () => {
    const uiFiles = walk(SRC).filter((f) => {
      const rel = path.relative(SRC, f);
      return (
        rel.startsWith(`components${path.sep}`) ||
        rel.startsWith(`hooks${path.sep}`) ||
        rel === 'App.tsx'
      );
    });
    const banned =
      /\b(prepareSentenceSpeech|buildSpeakingPayload|serializeSsml|inferVoiceTier|cacheKeyInput|ssmlNodes|synthesizeTts)\b/;
    const offenders = uiFiles
      .filter((f) => banned.test(readFileSync(f, 'utf8')))
      .map((f) => path.relative(SRC, f));
    expect(offenders).toEqual([]);
  });

  it('eslint 內部 import 禁令涵蓋 speech/player', () => {
    const config = readFileSync(path.join(HERE, '../../eslint.config.mjs'), 'utf8');
    expect(config).toContain('speech internals are not importable');
    expect(config).toContain('player internals are not importable');
  });
});

// --- 門面行為（fake adapters，不真打 TTS） ---

class FakeAudio implements PlayerAudioElement {
  preload = 'auto';
  playbackRate = 1;
  src = '';
  ended = false;
  private listeners = new Map<string, Set<() => void>>();
  async play(): Promise<void> {
    this.ended = false;
    this.emit('play');
  }
  pause(): void {
    this.emit('pause');
  }
  triggerEnded(): void {
    this.ended = true;
    this.emit('ended');
  }
  addEventListener(type: string, listener: () => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }
  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  private emit(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn();
  }
}

function makeDoc(): DocumentRecord {
  return {
    id: 'd-a2',
    title: '測試文件',
    sourceFormat: 'paste',
    detectedLayout: 'horizontal',
    category: 'prose',
    primaryLang: 'zh',
    lastSentenceIndex: 0,
    totalEstimatedSeconds: 10,
    aiCleaned: false,
    createdAt: '2027-01-01T00:00:00Z',
    updatedAt: '2027-01-01T00:00:00Z',
    blocks: [
      { id: 'b-1', order: 0, role: 'body', ruleRole: 'body', text: '第一句。第二句。第三句。', skipped: false },
    ],
    sentences: [
      { id: 's-0', blockId: 'b-1', index: 0, text: '第一句。', lang: 'zh', role: 'body', isBlockEnd: false, estimatedSeconds: 1 },
      { id: 's-1', blockId: 'b-1', index: 1, text: '第二句。', lang: 'zh', role: 'body', isBlockEnd: false, estimatedSeconds: 1 },
      { id: 's-2', blockId: 'b-1', index: 2, text: '第三句。', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 1 },
    ],
  };
}

function createFacadeHarness(
  synthesize?: PlayerAdapters['synthesizeFn'],
): { player: PlayerFacade & PlayerPreloadPort; audio: FakeAudio; ttsContents: string[] } {
  const audio = new FakeAudio();
  const cache = new Map<string, AudioCacheEntry>();
  const ttsContents: string[] = [];
  let urlSeq = 0;
  const adapters: PlayerAdapters = {
    synthesizeFn: async (req, signal) => {
      ttsContents.push(req.content);
      if (synthesize) return synthesize(req, signal);
      const res: TtsResponse = {
        blob: new Blob([req.content]),
        mimeType: 'audio/mpeg',
        charsCharged: req.content.length,
        tierRemaining: 10_000,
      };
      return res;
    },
    cacheStore: {
      get: async (key) => cache.get(key),
      has: async (key) => cache.has(key),
      put: async (entry) => {
      cache.set(entry.key, entry);
      },
    },
    createAudio: () => audio,
    createObjectURL: () => `blob:a2-${++urlSeq}`,
    revokeObjectURL: () => {},
    hashKey: async (input) => `k:${input}`,
    now: () => 1_000_000,
    setInterval: () => 1,
    clearInterval: () => {},
    mediaSession: null,
  };
  const player: PlayerFacade & PlayerPreloadPort = new ReaderPlayer(
    { ...DEFAULT_SETTINGS, ssmlEnabled: false, prefetchCount: 0 },
    null,
    () => {},
    undefined,
    adapters,
  );
  return { player, audio, ttsContents };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

describe('A2 播放器門面行為（seek/訂閱/快取/額度）', () => {
  it('getState/subscribe：訂閱收到狀態變化，取消訂閱後不再收到', async () => {
    const { player } = createFacadeHarness();
    const seen: PlayerState[] = [];
    const unsubscribe = player.subscribe((s) => seen.push(s));
    expect(player.getState().status.kind).toBe('idle');
    player.setDocument(makeDoc());
    await player.seek(1);
    expect(player.getState()).toMatchObject({ currentIndex: 1, status: { kind: 'playing' } });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[seen.length - 1]).toBe(player.getState());
    unsubscribe();
    const count = seen.length;
    player.pause();
    expect(player.getState().status.kind).toBe('paused');
    expect(seen.length).toBe(count);
    player.destroy();
  });

  it('seek 定位播放與句序推進、播畢回 idle（行為不變）', async () => {
    const { player, audio } = createFacadeHarness();
    player.setDocument(makeDoc());
    await player.seek(2);
    expect(player.getState().currentIndex).toBe(2);
    audio.triggerEnded();
    await flush();
    expect(player.getState().status.kind).toBe('idle');
    player.destroy();
  });

  it('快取語意不變：seek 回已合成句不重打 TTS', async () => {
    const { player, ttsContents } = createFacadeHarness();
    player.setDocument(makeDoc());
    await player.seek(0);
    await player.seek(1);
    await player.seek(0);
    expect(ttsContents).toEqual(['第一句。', '第二句。']);
    player.destroy();
  });

  it('額度保護不變：QUOTA_EXCEEDED 經門面呈現為 error 狀態訊息', async () => {
    const { player } = createFacadeHarness(async () => {
      throw new ApiClientError(429, { code: 'QUOTA_EXCEEDED', message: '本月免費額度已用完。' });
    });
    player.setDocument(makeDoc());
    await player.seek(0);
    expect(player.getState().status).toEqual({
      kind: 'error',
      message: '本月免費額度已用完。',
    });
    player.destroy();
  });

  it('F3 預載接口已落地（A2 預留形狀＋估算；ReaderPlayer implements PlayerPreloadPort）', async () => {
    const { player, ttsContents } = createFacadeHarness();
    const port: PlayerPreloadPort = player;
    player.setDocument(makeDoc());
    const estimate = await port.estimatePreload({ fromIndex: 0, toIndex: 2 });
    expect(estimate.total).toBe(3);
    expect(estimate.pending).toBe(3);
    expect(estimate.pendingChars).toBeGreaterThan(0);
    expect(ttsContents).toEqual([]);
    const progress = await port.preload({ fromIndex: 0, toIndex: 2 }).done;
    expect(progress).toMatchObject({
      total: 3, completed: 3, cached: 0, synthesized: 3, failed: 0,
      cancelled: false, fatalError: null,
    });
    expect(ttsContents.length).toBe(3);
    player.destroy();
  });
});
