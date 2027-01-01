import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import type { SQLInputValue } from 'node:sqlite';
import { resolveVoiceTier } from '@reader/shared/contract';
import { createApp } from '../src/app.js';
import { D1QuotaStore, type D1DatabaseLike, type D1PreparedStatementLike } from '../src/d1-quota-store.js';
import { fetchPublicUrl } from '../src/fetch-url.js';
import { DEFAULT_VOICES, GcpTtsClient, type ServiceAccountKey } from '../src/gcp-tts.js';
import { MemoryQuotaStore, resolveHardLimits } from '../src/quota-store.js';

/**
 * S9 後端補強契約測試：tier 後端權威核對、錯誤形狀全端點、SSRF 迴歸、
 * JSON body 串流上限、通行碼失敗節流、Vision 429 降級（D-01）、
 * 配額夾限、重試補扣/退款異常、上游錯誤消毒。全部 mock，永不真打 AI/TTS。
 */

const PASSCODE = 'test-passcode-123';
const AUTH = { 'X-App-Passcode': PASSCODE, 'Content-Type': 'application/json' };
const FAKE_MP3_B64 = Buffer.from('FAKE-MP3-BYTES').toString('base64');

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

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function ttsApp(quotaStore: MemoryQuotaStore, mockFetch: typeof fetch) {
  return createApp({
    passcode: PASSCODE,
    quotaStore,
    ttsClient: new GcpTtsClient(SA_KEY, mockFetch),
  });
}

function ttsRequest(app: ReturnType<typeof createApp>, body: Record<string, unknown>) {
  return app.request('/api/tts', { method: 'POST', headers: AUTH, body: JSON.stringify(body) });
}

describe('S9: TTS tier 後端權威核對', () => {
  it('tier 不符/未知聲線拒絕（零扣額零上游），現行 client 請求形狀不誤拒', async () => {
    let upstream = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com')) return jsonResponse({ access_token: 'tok', expires_in: 3600 });
      upstream++;
      return jsonResponse({ audioContent: FAKE_MP3_B64 });
    };
    const quotaStore = new MemoryQuotaStore();
    const app = ttsApp(quotaStore, mockFetch);

    // Chirp 聲線宣告 wavenet 繞過配額 → 拒絕
    const mismatch = await ttsRequest(app, {
      inputType: 'text', content: '你好', voiceName: 'cmn-TW-Chirp3-HD-Aoede',
      languageCode: 'cmn-TW', tier: 'wavenet',
    });
    assert.equal(mismatch.status, 400);
    assert.equal(((await mismatch.json()) as { error: { code: string } }).error.code, 'TIER_MISMATCH');

    // 未納入配額等級的高價聲線（Studio）宣告低 tier → 拒絕
    const studio = await ttsRequest(app, {
      inputType: 'text', content: 'hello', voiceName: 'en-US-Studio-O',
      languageCode: 'en-US', tier: 'wavenet',
    });
    assert.equal(studio.status, 400);
    assert.equal(((await studio.json()) as { error: { code: string } }).error.code, 'TIER_MISMATCH');
    assert.equal(upstream, 0);
    const status = await quotaStore.getStatus();
    assert.equal(status.tiers.wavenet.usedChars + status.tiers.chirp3_hd.usedChars, 0);

    // 現行 client 形狀迴歸：三 tier＋generic Chirp 命名＋fallback 清單全數可判定
    for (const voice of DEFAULT_VOICES) {
      assert.equal(resolveVoiceTier(voice.name), voice.tier, voice.name);
    }
    const normalShapes = [
      { voiceName: 'cmn-TW-Wavenet-A', languageCode: 'cmn-TW', tier: 'wavenet' },
      { voiceName: 'en-US-Neural2-C', languageCode: 'en-US', tier: 'neural2' },
      { voiceName: 'cmn-CN-Chirp3-HD-Achernar', languageCode: 'cmn-CN', tier: 'chirp3_hd' },
      { voiceName: 'cmn-TW-Chirp-HD-Aoede', languageCode: 'cmn-TW', tier: 'chirp3_hd' },
    ];
    for (const shape of normalShapes) {
      const res = await ttsRequest(app, { inputType: 'text', content: '你好', ...shape });
      assert.equal(res.status, 200, JSON.stringify(shape));
    }
  });
});

describe('S9: 錯誤格式全端點統一＋契約 handshake', () => {
  it('401/404/400 皆為 {error:{code,message}}，回應帶契約版本', async () => {
    const app = createApp({
      passcode: PASSCODE,
      quotaStore: new MemoryQuotaStore(),
      ttsClient: new GcpTtsClient(undefined),
    });
    const protectedRoutes: Array<[string, RequestInit]> = [
      ['/api/quota', {}],
      ['/api/voices', {}],
      ['/api/auth/verify', { method: 'POST' }],
      ['/api/fetch-url', { method: 'POST', body: '{}' }],
      ['/api/tts', { method: 'POST', body: '{}' }],
      ['/api/ai-clean', { method: 'POST', body: '{}' }],
      ['/api/ai-merge-pairs', { method: 'POST', body: '{}' }],
      ['/api/ai-hierarchy', { method: 'POST', body: '{}' }],
      ['/api/ai-classify', { method: 'POST', body: '{}' }],
      ['/api/ai-classify-pages', { method: 'POST', body: '{}' }],
      ['/api/ai-ocr-glyphs', { method: 'POST', body: '{}' }],
    ];
    for (const [index, [path, init]] of protectedRoutes.entries()) {
      // 每路由不同來源 IP，避免通行碼節流（10 次失敗鎖定）在本測試中先觸發
      const res = await app.request(path, {
        ...init,
        headers: { 'CF-Connecting-IP': `10.0.0.${index + 1}` },
      });
      assert.equal(res.status, 401, path);
      const body = (await res.json()) as { error: { code: string; message: string } };
      assert.equal(body.error.code, 'UNAUTHORIZED', path);
      assert.equal(typeof body.error.message, 'string', path);
      assert.equal(res.headers.get('X-Contract-Version'), '2', path);
    }

    const notFound = await app.request('/api/nope', { headers: AUTH });
    assert.equal(notFound.status, 404);
    assert.equal(notFound.headers.get('X-Contract-Version'), '2');
    assert.equal(((await notFound.json()) as { error: { code: string } }).error.code, 'NOT_FOUND');

    const badBody = await app.request('/api/tts', { method: 'POST', headers: AUTH, body: 'not-json' });
    assert.equal(badBody.status, 400);
    const badJson = (await badBody.json()) as { error: { code: string; message: string } };
    assert.equal(badJson.error.code, 'INVALID_INPUT');
    assert.ok(badJson.error.message.length > 0);
  });
});

describe('S9: SSRF 共用邏輯迴歸（無 resolver 的 Worker 路徑）', () => {
  it('literal/保留網段/metadata/轉址逐跳皆擋，公開網址放行', async () => {
    let fetchCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      fetchCalls++;
      const url = String(input);
      if (url === 'https://public.example/redirect') {
        return new Response(null, { status: 302, headers: { Location: 'http://192.168.0.1/admin' } });
      }
      return new Response('<html>ok</html>', { headers: { 'Content-Type': 'text/html' } });
    };
    const blocked = [
      'http://127.0.0.1/',
      'http://192.0.2.1/',
      'http://198.51.100.1/',
      'http://203.0.113.1/',
      'http://[fec0::1]/',
      'http://[2001:db8::1]/',
      'https://metadata.google.internal./',
      'https://public.example/redirect',
    ];
    for (const url of blocked) {
      await assert.rejects(
        () => fetchPublicUrl(url, { fetchFn: mockFetch }),
        (err: unknown) => (err as { code?: string }).code === 'URL_BLOCKED',
        url
      );
    }
    assert.equal(fetchCalls, 1, 'only the redirect entry point may fetch');
    const ok = await fetchPublicUrl('https://public.example/page', { fetchFn: mockFetch });
    assert.match(ok.html, /ok/);
  });
});

describe('S9: JSON body 串流上限', () => {
  it('無 Content-Length 的串流超限即中斷，合法串流照常解析', async () => {
    const app = createApp({
      passcode: PASSCODE,
      quotaStore: new MemoryQuotaStore(),
      ttsClient: new GcpTtsClient(undefined),
      fetchFn: async () => new Response('<html>ok</html>', { headers: { 'Content-Type': 'text/html' } }),
    });

    let cancelled = false;
    const bigStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(32 * 1024).fill(97));
      },
      cancel() {
        cancelled = true;
      },
    });
    const bigReq = new Request('http://localhost/api/fetch-url', {
      method: 'POST',
      headers: AUTH,
      body: bigStream,
      // @ts-expect-error Node fetch 串流 body 需 duplex
      duplex: 'half',
    });
    const bigRes = await app.request(bigReq);
    assert.equal(bigRes.status, 400);
    assert.equal(((await bigRes.json()) as { error: { code: string } }).error.code, 'INVALID_INPUT');
    assert.equal(cancelled, true, 'oversized stream must be cancelled, not fully read');

    const payload = JSON.stringify({ url: 'https://public.example/' });
    const smallStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = new TextEncoder().encode(payload);
        controller.enqueue(bytes.slice(0, 5));
        controller.enqueue(bytes.slice(5));
        controller.close();
      },
    });
    const smallReq = new Request('http://localhost/api/fetch-url', {
      method: 'POST',
      headers: AUTH,
      body: smallStream,
      // @ts-expect-error Node fetch 串流 body 需 duplex
      duplex: 'half',
    });
    assert.equal((await app.request(smallReq)).status, 200);
  });
});

describe('S9: 通行碼失敗節流', () => {
  it('同 IP 失敗達上限鎖定（正確碼亦 429）、他 IP 不受影響、成功清除、窗口過期解鎖', async () => {
    let now = new Date('2027-01-01T00:00:00Z');
    const app = createApp({
      passcode: PASSCODE,
      quotaStore: new MemoryQuotaStore(),
      ttsClient: new GcpTtsClient(undefined),
      now: () => now,
    });
    const attempt = (passcode: string, ip: string) =>
      app.request('/api/auth/verify', {
        method: 'POST',
        headers: { 'X-App-Passcode': passcode, 'CF-Connecting-IP': ip },
      });

    // 9 次失敗後成功 → 計數清除，再 9 次失敗仍可成功
    for (let i = 0; i < 9; i++) assert.equal((await attempt('wrong', '1.2.3.4')).status, 401);
    assert.equal((await attempt(PASSCODE, '1.2.3.4')).status, 200);
    for (let i = 0; i < 9; i++) assert.equal((await attempt('wrong', '1.2.3.4')).status, 401);
    assert.equal((await attempt(PASSCODE, '1.2.3.4')).status, 200);

    // 連續 10 次失敗 → 鎖定，正確通行碼亦 429＋Retry-After
    for (let i = 0; i < 10; i++) assert.equal((await attempt('wrong', '1.2.3.4')).status, 401);
    const locked = await attempt(PASSCODE, '1.2.3.4');
    assert.equal(locked.status, 429);
    assert.equal(((await locked.json()) as { error: { code: string } }).error.code, 'RATE_LIMITED');
    assert.ok(Number(locked.headers.get('Retry-After')) > 0);
    assert.equal((await attempt(PASSCODE, '5.6.7.8')).status, 200, 'other IP unaffected');

    // 窗口過期後解鎖
    now = new Date(now.getTime() + 10 * 60 * 1000 + 1000);
    assert.equal((await attempt(PASSCODE, '1.2.3.4')).status, 200);
  });
});

describe('S9: AI 429 降級（D-01，不設每日硬上限）', () => {
  it('附圖分類 429 改純文字成功並標 degraded；純文字仍 429 回 RATE_LIMITED', async () => {
    const inputs: unknown[] = [];
    let calls = 0;
    const app = createApp({
      passcode: PASSCODE,
      quotaStore: new MemoryQuotaStore(),
      ttsClient: new GcpTtsClient(undefined),
      geminiApiKey: 'test-key',
      fetchFn: async (_input, init) => {
        calls++;
        inputs.push((JSON.parse(String(init?.body)) as { input: unknown }).input);
        if (calls === 1) return new Response('quota', { status: 429, headers: { 'Retry-After': '30' } });
        return jsonResponse({ answers: { doc_category: { choice: 'prose', confidence: 0.8 } } });
      },
    });
    const res = await app.request('/api/ai-classify', {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({
        sampleText: '範例文字',
        imageBase64: 'ZmFrZQ==',
        imageMimeType: 'image/jpeg',
      }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { category: 'prose', confidence: 0.8, degraded: 'text-only' });
    assert.ok(Array.isArray(inputs[0]), 'first attempt multimodal');
    assert.equal(inputs[1], '範例文字', 'retry must be text-only');

    const alwaysLimited = createApp({
      passcode: PASSCODE,
      quotaStore: new MemoryQuotaStore(),
      ttsClient: new GcpTtsClient(undefined),
      geminiApiKey: 'test-key',
      fetchFn: async () => new Response('quota', { status: 429, headers: { 'Retry-After': '30' } }),
    });
    const limited = await alwaysLimited.request('/api/ai-classify', {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({
        sampleText: '範例文字',
        imageBase64: 'ZmFrZQ==',
        imageMimeType: 'image/jpeg',
      }),
    });
    assert.equal(limited.status, 429);
    assert.equal(((await limited.json()) as { error: { code: string } }).error.code, 'RATE_LIMITED');
  });

  it('PUA 雙模型皆 429 回 RATE_LIMITED（前端延後＋冷卻）；AI 計數失敗不使成功變 500', async () => {
    const puaApp = createApp({
      passcode: PASSCODE,
      quotaStore: new MemoryQuotaStore(),
      ttsClient: new GcpTtsClient(undefined),
      geminiApiKey: 'test-key',
      fetchFn: async () => new Response('quota', { status: 429, headers: { 'Retry-After': '60' } }),
    });
    const pua = await puaApp.request('/api/ai-ocr-glyphs', {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({
        imageBase64: 'AAAA',
        imageMimeType: 'image/png',
        items: [{ num: 1, samples: ['a'] }],
      }),
    });
    assert.equal(pua.status, 429);
    assert.equal(((await pua.json()) as { error: { code: string } }).error.code, 'RATE_LIMITED');

    class BrokenCountStore extends MemoryQuotaStore {
      override async incrementAiRequests(): Promise<number> {
        throw new Error('count store down');
      }
    }
    const countApp = createApp({
      passcode: PASSCODE,
      quotaStore: new BrokenCountStore(),
      ttsClient: new GcpTtsClient(undefined),
      geminiApiKey: 'test-key',
      fetchFn: async () =>
        jsonResponse({ answers: { q_0: { choice: 'body', confidence: 0.9 } } }),
    });
    const clean = await countApp.request('/api/ai-clean', {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ blocks: [{ id: 'b-1', preview: 'Hi', charCount: 2 }] }),
    });
    assert.equal(clean.status, 200);
  });
});

describe('S9: 配額夾限＋重試補扣/退款異常＋上游消毒', () => {
  it('環境覆寫不得放寬免費額度硬上限，調低照常', () => {
    assert.equal(resolveHardLimits({ wavenet: 99_000_000 }).wavenet, 3_600_000);
    assert.equal(resolveHardLimits({ neural2: 5_000_000 }).neural2, 900_000);
    assert.equal(resolveHardLimits({ chirp3_hd: 123 }).chirp3_hd, 123);
  });

  const longSsml =
    '<speak>本篇讀經：創世記二章九至十二節，約翰福音十四章六節上，約翰一書五章十二節，歌羅西書三章四節上，加拉太書二章二十節上，啟示錄二十一章二節，十八至十九節上，二十一節，二十二章一至二節上。<break time="320ms"/></speak>';
  const retryFetch = (): typeof fetch => {
    let synthCalls = 0;
    return async (input) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com')) return jsonResponse({ access_token: 'tok', expires_in: 3600 });
      synthCalls++;
      if (synthCalls === 1) {
        return jsonResponse(
          { error: { code: 400, message: 'sentences that are too long SECRET-UPSTREAM-DETAIL' } },
          400
        );
      }
      return jsonResponse({ audioContent: FAKE_MP3_B64 });
    };
  };

  it('重試 break 標籤補扣差額並反映於 header 與用量', async () => {
    const quotaStore = new MemoryQuotaStore();
    const app = ttsApp(quotaStore, retryFetch());
    const res = await ttsRequest(app, {
      inputType: 'ssml', content: longSsml, voiceName: 'cmn-CN-Chirp3-HD-Achernar',
      languageCode: 'cmn-CN', tier: 'chirp3_hd',
    });
    assert.equal(res.status, 200);
    const charged = Number(res.headers.get('X-TTS-Chars-Charged'));
    assert.ok(charged > [...longSsml].length, 'charged must include retry break tags');
    assert.equal((await quotaStore.getStatus()).tiers.chirp3_hd.usedChars, charged);
  });

  it('補扣不成記錄異常並於配額查詢呈現，音訊照常回傳', async () => {
    const quotaStore = new MemoryQuotaStore({ chirp3_hd: [...longSsml].length });
    const app = ttsApp(quotaStore, retryFetch());
    const res = await ttsRequest(app, {
      inputType: 'ssml', content: longSsml, voiceName: 'cmn-CN-Chirp3-HD-Achernar',
      languageCode: 'cmn-CN', tier: 'chirp3_hd',
    });
    assert.equal(res.status, 200);
    const status = await quotaStore.getStatus();
    assert.equal(status.anomalies?.length, 1);
    assert.equal(status.anomalies?.[0].kind, 'retry-extra-unpaid');
    assert.ok((status.anomalies?.[0].chars ?? 0) > 0);
  });

  it('退款失敗記錄異常；上游錯誤細節不外洩', async () => {
    class BrokenRefundStore extends MemoryQuotaStore {
      override async refund(): Promise<void> {
        throw new Error('refund store down');
      }
    }
    const quotaStore = new BrokenRefundStore();
    const app = ttsApp(quotaStore, async (input) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com')) return jsonResponse({ access_token: 'tok', expires_in: 3600 });
      return new Response('SECRET-UPSTREAM-DETAIL', { status: 500 });
    });
    const res = await ttsRequest(app, {
      inputType: 'text', content: '你好', voiceName: 'cmn-TW-Wavenet-A',
      languageCode: 'cmn-TW', tier: 'wavenet',
    });
    assert.equal(res.status, 502);
    const body = (await res.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'UPSTREAM_ERROR');
    assert.doesNotMatch(body.error.message, /SECRET-UPSTREAM-DETAIL/);
    const status = await quotaStore.getStatus();
    assert.equal(status.anomalies?.[0]?.kind, 'refund-failed');
    assert.equal(status.anomalies?.[0]?.chars, 2);
  });
});

describe('S9: D1 節流/異常持久化（migration 0002）', () => {
  it('recordAuthFailure 原子計數、窗口重置、異常可查', async () => {
    const schema =
      (await readFile(new URL('../migrations/0001_quota.sql', import.meta.url), 'utf-8')) +
      (await readFile(new URL('../migrations/0002_auth_throttle_anomalies.sql', import.meta.url), 'utf-8'));
    const { DatabaseSync } = await import('node:sqlite');
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(schema);
    const db: D1DatabaseLike = {
      prepare(query: string): D1PreparedStatementLike {
        let params: SQLInputValue[] = [];
        const stmt: D1PreparedStatementLike = {
          bind(...values: unknown[]) {
            params = values as SQLInputValue[];
            return stmt;
          },
          async run() {
            const info = sqlite.prepare(query).run(...params) as { changes?: number };
            return { meta: { changes: Number(info.changes ?? 0) } };
          },
          async first<T>() {
            return (sqlite.prepare(query).get(...params) as T | undefined) ?? null;
          },
          async all<T>() {
            return { results: sqlite.prepare(query).all(...params) as T[] };
          },
        };
        return stmt;
      },
    };
    try {
      const store = new D1QuotaStore(db, { wavenet: 99_000_000 });
      assert.equal((await store.getStatus()).tiers.wavenet.hardLimitChars, 3_600_000, 'D1 limits clamped');
      const t0 = new Date('2027-01-01T00:00:00Z');
      for (let i = 0; i < 10; i++) await store.recordAuthFailure('1.2.3.4', t0);
      assert.equal((await store.getAuthThrottle('1.2.3.4', t0)).locked, true);
      const afterWindow = new Date(t0.getTime() + 10 * 60 * 1000 + 1000);
      assert.equal((await store.getAuthThrottle('1.2.3.4', afterWindow)).locked, false);
      await store.recordAuthFailure('1.2.3.4', afterWindow);
      assert.equal((await store.getAuthThrottle('1.2.3.4', afterWindow)).locked, false, 'window reset count=1');
      await store.clearAuthFailures('1.2.3.4');
      await store.recordAnomaly({
        at: t0.toISOString(), kind: 'refund-failed', tier: 'wavenet', chars: 5, monthKey: '2027-01',
      });
      const status = await store.getStatus(t0);
      assert.deepEqual(status.anomalies, [
        { at: t0.toISOString(), kind: 'refund-failed', tier: 'wavenet', chars: 5, monthKey: '2027-01' },
      ]);
    } finally {
      sqlite.close();
    }
  });
});
