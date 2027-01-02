import { afterEach, describe, expect, it, vi } from 'vitest';
import { isApiErrorBody } from '@reader/shared/contract';
import { ApiClientError, synthesizeTts, type TtsRequest } from '../src/api/client';

/**
 * O1 前端防重送（D-16）：synthesizeTts 帶冪等鍵（音訊快取鍵）時
 * 同鍵並發共用 in-flight 並送 X-Idempotency-Key；取消為等待者感知。
 * 504/UPSTREAM_TIMEOUT 錯誤形狀經契約 guard 正確解析。
 */

const REQ: TtsRequest = {
  inputType: 'text',
  content: '你好世界',
  voiceName: 'cmn-TW-Wavenet-A',
  languageCode: 'cmn-TW',
  tier: 'wavenet',
};

function audioResponse(): Response {
  return new Response(new Blob(['FAKE-MP3'], { type: 'audio/mpeg' }), {
    headers: {
      'Content-Type': 'audio/mpeg',
      'X-TTS-Chars-Charged': '4',
      'X-TTS-Tier-Remaining': '999',
    },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('O1: TTS 前端防重送', () => {
  it('同鍵並發只送一次並帶 X-Idempotency-Key；異鍵/無鍵各自送', async () => {
    const seen: Headers[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        seen.push(new Headers(init?.headers));
        await new Promise((r) => setTimeout(r, 10));
        return audioResponse();
      }),
    );

    const [a, b] = await Promise.all([
      synthesizeTts(REQ, undefined, 'cache-key-1'),
      synthesizeTts(REQ, undefined, 'cache-key-1'),
    ]);
    expect(seen).toHaveLength(1);
    expect(seen[0].get('X-Idempotency-Key')).toBe('cache-key-1');
    expect(a.charsCharged).toBe(4);
    expect(b.charsCharged).toBe(4);
    expect(a.blob.size).toBe(b.blob.size);

    await synthesizeTts(REQ, undefined, 'cache-key-2');
    await synthesizeTts(REQ);
    await synthesizeTts(REQ);
    expect(seen).toHaveLength(4);
    expect(seen[2].get('X-Idempotency-Key')).toBeNull();
  });

  it('等待者感知取消：一位退出不中止共用請求，最後一位退出才中止', async () => {
    let fetchSignal: AbortSignal | undefined;
    let resolveFetch: ((res: Response) => void) | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: unknown, init?: RequestInit) => {
        fetchSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve, reject) => {
          resolveFetch = resolve;
          fetchSignal?.addEventListener(
            'abort',
            () => reject(new DOMException('The operation was aborted.', 'AbortError')),
            { once: true },
          );
        });
      }),
    );

    const c1 = new AbortController();
    const p1 = synthesizeTts(REQ, c1.signal, 'cache-key-abort');
    const p2 = synthesizeTts(REQ, undefined, 'cache-key-abort');
    // 等底層 fetch 啟動
    await vi.waitFor(() => expect(fetchSignal).toBeDefined());

    c1.abort();
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchSignal!.aborted).toBe(false);

    resolveFetch!(audioResponse());
    await expect(p2).resolves.toMatchObject({ charsCharged: 4 });

    // 單一等待者中止 → 底層請求中止
    const c2 = new AbortController();
    const p3 = synthesizeTts(REQ, c2.signal, 'cache-key-solo');
    await vi.waitFor(() => expect(fetchSignal).toBeDefined());
    c2.abort();
    await expect(p3).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchSignal!.aborted).toBe(true);
  });

  it('504 UPSTREAM_TIMEOUT 經契約 guard 解析為 ApiClientError', async () => {
    expect(
      isApiErrorBody({ error: { code: 'UPSTREAM_TIMEOUT', message: '逾時' } }),
    ).toBe(true);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            error: { code: 'UPSTREAM_TIMEOUT', message: 'GCP Cloud TTS 合成逾時，請稍後再試。' },
          }),
          { status: 504, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );
    const err = await synthesizeTts(REQ, undefined, 'cache-key-504').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err).toMatchObject({ status: 504, code: 'UPSTREAM_TIMEOUT' });
  });
});
