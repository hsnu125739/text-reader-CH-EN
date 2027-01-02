import type { DocumentRecord } from '@reader/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { synthesizeTts, type TtsRequest } from '../src/api/client';
import { runCleanSteps } from '../src/core/clean';
import {
  collapseRepeatedCjkChars,
  isNotationDensityLine,
} from '../src/core/clean/predicates';
import { ReaderPlayer, type PlayerAdapters, type PlayerAudioElement, type TtsSynthesisResult } from '../src/core/player';
import { detectSimplifiedChinese } from '../src/core/script-convert';
import { escapeXml } from '../src/core/speech/ssml-builder';
import { DEFAULT_SETTINGS } from '../src/types/settings';

const REQ: TtsRequest = {
  inputType: 'text',
  content: '你好世界',
  voiceName: 'cmn-TW-Wavenet-A',
  languageCode: 'cmn-TW',
  tier: 'wavenet',
};

function makeFakeAudio(): PlayerAudioElement & { emit: (ev: 'ended' | 'error' | 'pause' | 'play') => void } {
  const listeners = new Map<string, Set<() => void>>();
  return {
    preload: 'auto',
    playbackRate: 1,
    src: '',
    ended: false,
    play: vi.fn(async () => {}),
    pause: vi.fn(),
    addEventListener(type, fn) {
      let s = listeners.get(type);
      if (!s) { s = new Set(); listeners.set(type, s); }
      s.add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    emit(type) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn();
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('批次 2 回歸測試（C5 / C7 / H4 / H7 / M11 / 已裁決 #3 #4）', () => {
  it('C5：已中止 signal 不送出 fetch 且不產生 unhandled rejection；waiter 取消同步移出表不毒化新請求', async () => {
    let calls = 0;
    let firstReject!: (err: unknown) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: unknown, init?: RequestInit) => {
        calls++;
        if (calls === 1) {
          return new Promise<Response>((_res, rej) => {
            firstReject = rej;
            init?.signal?.addEventListener('abort', () => {
              // 故意延遲 reject，模擬 finally 還沒跑完的空窗期
              setTimeout(() => rej(new DOMException('aborted', 'AbortError')), 10);
            });
          });
        }
        return Promise.resolve(
          new Response(new Blob(['MP3'], { type: 'audio/mpeg' }), {
            headers: {
              'Content-Type': 'audio/mpeg',
              'X-TTS-Chars-Charged': '4',
              'X-TTS-Tier-Remaining': '999',
            },
          }),
        );
      }),
    );

    // 1. 已中止 signal 入口直接拒，不呼叫 fetch
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(synthesizeTts(REQ, preAborted.signal, 'pre-aborted-key')).rejects.toThrow();
    expect(calls).toBe(0);

    // 2. Waiter A 取消後立即由 Waiter B 以同鍵請求，不應 join 到廢棄 entry
    const c1 = new AbortController();
    const p1 = synthesizeTts(REQ, c1.signal, 'race-key');
    c1.abort();
    await expect(p1).rejects.toThrow();
    const res2 = await synthesizeTts(REQ, undefined, 'race-key');
    expect(res2.charsCharged).toBe(4);
    expect(calls).toBe(2);
    // 確保 firstReject 沒問題
    expect(firstReject).toBeDefined();
  });

  it('H7：播放器 loading 時切換語音設定退回 paused 不卡死；handleEnded 非 playing 狀態不擅自跳句', async () => {
    const audio = makeFakeAudio();
    let releaseSynth!: (v: TtsSynthesisResult) => void;
    const adapters: PlayerAdapters = {
      synthesizeFn: vi.fn(
        (_req, signal) =>
          new Promise<TtsSynthesisResult>((res, rej) => {
            releaseSynth = res;
            signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
          }),
      ),
      cacheStore: {
        get: vi.fn(async () => undefined),
        has: vi.fn(async () => false),
        put: vi.fn(async () => {}),
      },
      createAudio: () => audio,
      createObjectURL: () => 'blob:fake',
      revokeObjectURL: vi.fn(),
      hashKey: async (s) => `h:${s.slice(0, 24)}`,
      now: () => Date.now(),
      setInterval: () => 1,
      clearInterval: () => {},
      mediaSession: null,
    };
    const player = new ReaderPlayer(DEFAULT_SETTINGS, null, vi.fn(), undefined, adapters);
    const doc: DocumentRecord = {
      id: 'p-doc',
      title: 'T',
      sourceFormat: 'txt',
      detectedLayout: 'horizontal',
      category: 'prose',
      primaryLang: 'zh',
      blocks: [{ id: 'b1', order: 0, role: 'body', ruleRole: 'body', text: '第一句。第二句。', skipped: false }],
      sentences: [
        { id: 's0', blockId: 'b1', index: 0, text: '第一句。', lang: 'zh', role: 'body', isBlockEnd: false, estimatedSeconds: 1 },
        { id: 's1', blockId: 'b1', index: 1, text: '第二句。', lang: 'zh', role: 'body', isBlockEnd: true, estimatedSeconds: 1 },
      ],
      lastSentenceIndex: 0,
      totalEstimatedSeconds: 2,
      aiCleaned: false,
      createdAt: '2027-01-02T00:00:00.000Z',
      updatedAt: '2027-01-02T00:00:00.000Z',
    };
    player.setDocument(doc);
    const playPromise = player.playFrom(0);
    await vi.waitFor(() => {
      expect(player.getState().status.kind).toBe('loading');
      expect(adapters.synthesizeFn).toHaveBeenCalledTimes(1);
    });

    // 修改語音設定：不應卡死在 loading，應退回 paused
    player.updateSettings({ ...DEFAULT_SETTINGS, zhVoiceName: 'cmn-TW-Neural2-A' });
    await playPromise;
    expect(player.getState().status.kind).toBe('paused');

    // 暫停狀態收到延遲的 ended 事件，不應擅自跳至第 1 句開播
    audio.emit('ended');
    expect(player.getState().currentIndex).toBe(0);
    expect(player.getState().status.kind).toBe('paused');
    expect(releaseSynth).toBeDefined();
  });

  it('C7：sheet_music 對齊空白歌詞與 meta 不被記譜密度誤殺；純記譜行正常略過', () => {
    expect(isNotationDensityLine('| - - - | - - - |')).toBe(true);
    expect(isNotationDensityLine('神   渴   望   —')).toBe(false);
    expect(isNotationDensityLine('主 : 來')).toBe(false);
    expect(isNotationDensityLine('A / B')).toBe(false);

    const out = runCleanSteps(
      [
        { id: 'b1', order: 0, role: 'body', ruleRole: 'body', text: '神   渴   望   —', skipped: false },
        { id: 'b2', order: 1, role: 'body', ruleRole: 'body', text: '詞 ： 王', skipped: false },
        { id: 'b3', order: 2, role: 'body', ruleRole: 'body', text: '| — · — | — — |', skipped: false },
      ],
      [],
      'sheet_music',
    );
    expect(out.blocks[0].role).not.toBe('noise');
    expect(out.blocks[0].text).toBe('神渴望—');
    expect(out.blocks[1].role).toBe('meta');
    expect(out.blocks[2].role).toBe('noise');
    expect(out.blocks[2].skipped).toBe(true);
  });

  it('已裁決 #4：歌譜疊字保護表補詩歌疊字，且保護字 3+ 連字摺疊至 2 字', () => {
    expect(collapseRepeatedCjkChars('永永遠遠讚美主')).toBe('永永遠遠讚美主');
    expect(collapseRepeatedCjkChars('生生世世千千萬萬')).toBe('生生世世千千萬萬');
    expect(collapseRepeatedCjkChars('來來來來心心心心')).toBe('來來心心');
    expect(collapseRepeatedCjkChars('愛愛愛愛主')).toBe('愛主');
  });

  it('已裁決 #3：detectSimplifiedChinese 排除含日文假名的日文文章', () => {
    const jp = detectSimplifiedChinese([
      '日本語の文章では、国や学会、体や声、旧来の点画や数字、断片、礼儀、称賛、単独、医療、劇場など多くの漢字が使われます。',
    ]);
    expect(jp.isSimplified).toBe(false);

    const zhSimplified = detectSimplifiedChinese([
      '这是一段纯粹的简体中文文章，里面包含国家、学会、声音、旧来、点画、数字、断片、礼仪、单独与医疗。',
    ]);
    expect(zhSimplified.isSimplified).toBe(true);
  });

  it('M11：escapeXml 濾除 XML 1.0 非法控制字元並保留換行與跳脫', () => {
    expect(escapeXml('A\u0000B\u000CC&D<E>')).toBe('AB C&amp;D&lt;E&gt;');
  });
});
