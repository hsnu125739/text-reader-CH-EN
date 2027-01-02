import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { fetchPublicUrl } from '../src/fetch-url.js';
import { GcpTtsClient, type ServiceAccountKey } from '../src/gcp-tts.js';
import { TtsIdempotencyStore } from '../src/idempotency.js';
import { MemoryQuotaStore } from '../src/quota-store.js';

/**
 * O1 後端邊界契約測試：上游逾時/網路錯誤統一 504/502、SSRF userinfo
 * 與 port 限制、結構化 log＋requestId、TTS 冪等記憶體去重。
 * 全部 mock，永不真打 AI/TTS。
 */

const PASSCODE = 'test-passcode-123';
const AUTH = { 'X-App-Passcode': PASSCODE, 'Content-Type': 'application/json' };
const FAKE_MP3_B64 = Buffer.from('FAKE-MP3-BYTES').toString('base64');
const TTS_BODY = {
  inputType: 'text',
  content: '你好世界',
  voiceName: 'cmn-TW-Wavenet-A',
  languageCode: 'cmn-TW',
  tier: 'wavenet',
};

function testSaKey(): ServiceAccountKey {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return {
    client_email: 'tts-test@example.iam.gserviceaccount.com',
    private_key: privateKey,
    token_uri: 'https://oauth2.googleapis.com/token',
  };
}
const SA_KEY = testSaKey();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function timeoutError(): Error {
  const err = new Error('The operation timed out');
  err.name = 'TimeoutError';
  return err;
}

function networkError(): Error {
  return new TypeError('fetch failed');
}

async function errorCode(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

describe('O1: 上游錯誤統一 502/504（Gemini）', () => {
  const aiClean = (fetchFn: typeof fetch) =>
    createApp({
      passcode: PASSCODE,
      quotaStore: new MemoryQuotaStore(),
      ttsClient: new GcpTtsClient(undefined),
      geminiApiKey: 'test-key',
      fetchFn,
    }).request('/api/ai-clean', {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ blocks: [{ id: 'b-1', preview: 'Hi', charCount: 2 }] }),
    });

  it('Decisions 逾時 → 504 UPSTREAM_TIMEOUT，網路錯誤 → 502 UPSTREAM_ERROR', async () => {
    const timedOut = await aiClean(async () => {
      throw timeoutError();
    });
    assert.equal(timedOut.status, 504);
    assert.equal(await errorCode(timedOut), 'UPSTREAM_TIMEOUT');
    assert.ok(timedOut.headers.get('X-Request-Id'));

    const aborted = await aiClean(async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    });
    assert.equal(aborted.status, 504);
    assert.equal(await errorCode(aborted), 'UPSTREAM_TIMEOUT');

    const network = await aiClean(async () => {
      throw networkError();
    });
    assert.equal(network.status, 502);
    assert.equal(await errorCode(network), 'UPSTREAM_ERROR');
  });

  it('Vision 主力逾時仍退備援模型；雙模型網路錯誤 → 502', async () => {
    let calls = 0;
    const fallbackApp = createApp({
      passcode: PASSCODE,
      quotaStore: new MemoryQuotaStore(),
      ttsClient: new GcpTtsClient(undefined),
      geminiApiKey: 'test-key',
      fetchFn: async () => {
        calls++;
        if (calls === 1) throw timeoutError();
        return jsonResponse({
          candidates: [
            { content: { parts: [{ text: JSON.stringify({ '1': { best: '著', alts: [] } }) }] } },
          ],
        });
      },
    });
    const ok = await fallbackApp.request('/api/ai-ocr-glyphs', {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({
        imageBase64: 'AAAA',
        imageMimeType: 'image/png',
        items: [{ num: 1, samples: ['a'] }],
      }),
    });
    assert.equal(ok.status, 200);
    assert.equal(calls, 2, 'timeout must fall back to the secondary model');

    const downApp = createApp({
      passcode: PASSCODE,
      quotaStore: new MemoryQuotaStore(),
      ttsClient: new GcpTtsClient(undefined),
      geminiApiKey: 'test-key',
      fetchFn: async () => {
        throw networkError();
      },
    });
    const down = await downApp.request('/api/ai-ocr-glyphs', {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({
        imageBase64: 'AAAA',
        imageMimeType: 'image/png',
        items: [{ num: 1, samples: ['a'] }],
      }),
    });
    assert.equal(down.status, 502);
    assert.equal(await errorCode(down), 'UPSTREAM_ERROR');
  });
});

describe('O1: 上游錯誤統一 502/504（GCP TTS）', () => {
  function ttsAppWith(quotaStore: MemoryQuotaStore, synthesizeFetch: typeof fetch) {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com')) {
        return jsonResponse({ access_token: 'tok', expires_in: 3600 });
      }
      return synthesizeFetch(input, init);
    };
    return createApp({
      passcode: PASSCODE,
      quotaStore,
      ttsClient: new GcpTtsClient(SA_KEY, mockFetch),
    });
  }

  it('合成逾時 → 504 且配額全額退款；網路錯誤 → 502 且退款', async () => {
    for (const [makeErr, status, code] of [
      [timeoutError, 504, 'UPSTREAM_TIMEOUT'],
      [networkError, 502, 'UPSTREAM_ERROR'],
    ] as const) {
      const quotaStore = new MemoryQuotaStore();
      const app = ttsAppWith(quotaStore, async () => {
        throw makeErr();
      });
      const res = await app.request('/api/tts', {
        method: 'POST',
        headers: AUTH,
        body: JSON.stringify(TTS_BODY),
      });
      assert.equal(res.status, status);
      assert.equal(await errorCode(res), code);
      assert.equal(
        (await quotaStore.getStatus()).tiers.wavenet.usedChars,
        0,
        'upstream failure must refund the reservation'
      );
    }
  });

  it('OAuth 逾時 → 504；聲線清單網路錯誤 → 502', async () => {
    const oauthTimeout = createApp({
      passcode: PASSCODE,
      quotaStore: new MemoryQuotaStore(),
      ttsClient: new GcpTtsClient(SA_KEY, async () => {
        throw timeoutError();
      }),
    });
    const tts = await oauthTimeout.request('/api/tts', {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify(TTS_BODY),
    });
    assert.equal(tts.status, 504);
    assert.equal(await errorCode(tts), 'UPSTREAM_TIMEOUT');

    const voicesDown = createApp({
      passcode: PASSCODE,
      quotaStore: new MemoryQuotaStore(),
      ttsClient: new GcpTtsClient(SA_KEY, async (input) => {
        if (String(input).includes('oauth2.googleapis.com')) {
          return jsonResponse({ access_token: 'tok', expires_in: 3600 });
        }
        throw networkError();
      }),
    });
    const voices = await voicesDown.request('/api/voices', { headers: AUTH });
    assert.equal(voices.status, 502);
    assert.equal(await errorCode(voices), 'UPSTREAM_ERROR');
  });
});

describe('O1: SSRF 拒 userinfo＋port 僅 80/443', () => {
  it('userinfo/非標準 port（含轉址與 gdoc）皆擋，標準 port 放行', async () => {
    let fetchCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      fetchCalls++;
      const url = String(input);
      if (url === 'https://public.example/to-userinfo') {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://expected.example@evil.example/' },
        });
      }
      if (url === 'https://public.example/to-port') {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://public.example:8443/admin' },
        });
      }
      return new Response('<html>ok</html>', { headers: { 'Content-Type': 'text/html' } });
    };
    const blocked = [
      'https://user:pass@public.example/',
      'https://expected.example@evil.example/',
      'https://public.example:8443/',
      'http://public.example:8080/page',
      'https://user@docs.google.com/document/d/abc123/edit',
      'https://docs.google.com:8443/document/d/abc123/edit',
      'https://public.example/to-userinfo',
      'https://public.example/to-port',
    ];
    for (const url of blocked) {
      await assert.rejects(
        () => fetchPublicUrl(url, { fetchFn: mockFetch }),
        (err: unknown) => (err as { code?: string }).code === 'URL_BLOCKED',
        url
      );
    }
    assert.equal(fetchCalls, 2, 'only redirect entry points may fetch');

    for (const url of [
      'https://public.example:443/page',
      'http://public.example:80/page',
      'https://public.example/page',
    ]) {
      const ok = await fetchPublicUrl(url, { fetchFn: mockFetch });
      assert.match(ok.html, /ok/, url);
    }
  });
});

describe('O1: 結構化 log＋requestId', () => {
  it('每請求單行 JSON（level/requestId/route/status/durationMs），header 與 log 對照', async () => {
    const lines: string[] = [];
    const origLog = console.log;
    const origError = console.error;
    console.log = (...args: unknown[]) => lines.push(args.map(String).join(' '));
    console.error = (...args: unknown[]) => lines.push(args.map(String).join(' '));
    try {
      const app = createApp({
        passcode: PASSCODE,
        quotaStore: new MemoryQuotaStore(),
        ttsClient: new GcpTtsClient(undefined),
      });
      const health = await app.request('/api/health');
      assert.equal(health.status, 200);
      const healthId = health.headers.get('X-Request-Id');
      assert.ok(healthId, 'health response carries X-Request-Id');

      const unauthorized = await app.request('/api/quota', {
        headers: { 'CF-Connecting-IP': '10.9.9.9' },
      });
      assert.equal(unauthorized.status, 401);
      assert.ok(unauthorized.headers.get('X-Request-Id'), 'error response carries X-Request-Id');
    } finally {
      console.log = origLog;
      console.error = origError;
    }

    const entries = lines
      .filter((l) => l.startsWith('{'))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(entries.length, 2, 'one structured line per request');
    const [healthEntry, authEntry] = entries;
    assert.deepEqual(Object.keys(healthEntry).sort(), [
      'durationMs',
      'level',
      'requestId',
      'route',
      'status',
    ]);
    assert.equal(healthEntry.level, 'info');
    assert.equal(healthEntry.route, '/api/health');
    assert.equal(healthEntry.status, 200);
    assert.equal(typeof healthEntry.durationMs, 'number');
    assert.equal(authEntry.level, 'warn');
    assert.equal(authEntry.route, '/api/quota');
    assert.equal(authEntry.status, 401);
    assert.notEqual(healthEntry.requestId, authEntry.requestId);
  });
});

describe('O1: TTS 冪等記憶體去重（D-16）', () => {
  function countingTtsApp(quotaStore: MemoryQuotaStore, synthesize: () => Promise<Response>) {
    let synthesizeCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com')) {
        return jsonResponse({ access_token: 'tok', expires_in: 3600 });
      }
      synthesizeCalls++;
      return synthesize();
    };
    const app = createApp({
      passcode: PASSCODE,
      quotaStore,
      ttsClient: new GcpTtsClient(SA_KEY, mockFetch),
      // 測試隔離：注入獨立 store，不共用 isolate 級單例
      ttsIdempotencyStore: new TtsIdempotencyStore(),
    });
    return { app, calls: () => synthesizeCalls };
  }

  const post = (app: ReturnType<typeof createApp>, key?: string) =>
    app.request('/api/tts', {
      method: 'POST',
      headers: key ? { ...AUTH, 'X-Idempotency-Key': key } : AUTH,
      body: JSON.stringify(TTS_BODY),
    });

  it('同鍵並發＋窗口重播只合成/扣額一次；異鍵與無鍵照常各自合成', async () => {
    const quotaStore = new MemoryQuotaStore();
    const { app, calls } = countingTtsApp(quotaStore, async () => {
      await new Promise((r) => setTimeout(r, 20));
      return jsonResponse({ audioContent: FAKE_MP3_B64 });
    });

    const [a, b] = await Promise.all([post(app, 'cache-key-1'), post(app, 'cache-key-1')]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(calls(), 1, 'concurrent same-key requests share one synthesis');
    assert.equal(a.headers.get('X-TTS-Chars-Charged'), b.headers.get('X-TTS-Chars-Charged'));
    const chargedOnce = (await quotaStore.getStatus()).tiers.wavenet.usedChars;
    assert.equal(chargedOnce, [...TTS_BODY.content].length, 'quota charged once');
    assert.deepEqual(
      Buffer.from(await a.arrayBuffer()),
      Buffer.from(await b.arrayBuffer())
    );

    // 窗口內重送：重播完成結果，不重打上游、不重扣
    const replay = await post(app, 'cache-key-1');
    assert.equal(replay.status, 200);
    assert.equal(calls(), 1, 'replay within window must not re-synthesize');
    assert.equal((await quotaStore.getStatus()).tiers.wavenet.usedChars, chargedOnce);

    const otherKey = await post(app, 'cache-key-2');
    assert.equal(otherKey.status, 200);
    assert.equal(calls(), 2, 'different key synthesizes separately');

    await post(app);
    await post(app);
    assert.equal(calls(), 4, 'requests without key keep original behavior');
  });

  it('失敗不保留：同鍵錯誤後可立即重試成功；非法鍵 400 零上游', async () => {
    const quotaStore = new MemoryQuotaStore();
    let attempt = 0;
    const { app, calls } = countingTtsApp(quotaStore, async () => {
      attempt++;
      if (attempt === 1) throw networkError();
      return jsonResponse({ audioContent: FAKE_MP3_B64 });
    });
    const failed = await post(app, 'retry-key');
    assert.equal(failed.status, 502);
    const retried = await post(app, 'retry-key');
    assert.equal(retried.status, 200);
    assert.equal(calls(), 2, 'failed entry must not replay the error');
    assert.equal(
      (await quotaStore.getStatus()).tiers.wavenet.usedChars,
      [...TTS_BODY.content].length,
      'only the successful synthesis is charged'
    );

    for (const badKey of ['bad key with spaces', 'x'.repeat(129), 'bad/key+plus']) {
      const res = await post(app, badKey);
      assert.equal(res.status, 400, badKey);
      assert.equal(await errorCode(res), 'INVALID_INPUT');
    }
    assert.equal(calls(), 2, 'invalid key never reaches upstream');
  });

  it('跨 createApp 實例仍去重（Worker 每請求建 app，isolate 級共用 store）', async () => {
    let synthesizeCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      if (String(input).includes('oauth2.googleapis.com')) {
        return jsonResponse({ access_token: 'tok', expires_in: 3600 });
      }
      synthesizeCalls++;
      return jsonResponse({ audioContent: FAKE_MP3_B64 });
    };
    const makeApp = () =>
      createApp({
        passcode: PASSCODE,
        quotaStore: new MemoryQuotaStore(),
        ttsClient: new GcpTtsClient(SA_KEY, mockFetch),
      });
    const key = 'o1-cross-app-key';
    assert.equal((await post(makeApp(), key)).status, 200);
    assert.equal((await post(makeApp(), key)).status, 200);
    assert.equal(synthesizeCalls, 1, 'shared isolate store dedupes across app instances');
  });

  it('store 窗口過期後同鍵重新執行（60 秒 TTL）', async () => {
    let now = 1_000_000;
    const store = new TtsIdempotencyStore(60_000, () => now);
    let executions = 0;
    const task = async () => {
      executions++;
      return { audio: new Uint8Array([executions]), chargedChars: 1, remainingChars: 9 };
    };
    const first = store.run('k', task);
    assert.equal(first.deduped, false);
    await first.promise;

    now += 59_000;
    const within = store.run('k', task);
    assert.equal(within.deduped, true);
    assert.equal((await within.promise).audio[0], 1);
    assert.equal(executions, 1);

    now += 2_000;
    const expired = store.run('k', task);
    assert.equal(expired.deduped, false);
    assert.equal((await expired.promise).audio[0], 2);
    assert.equal(executions, 2);
  });
});
