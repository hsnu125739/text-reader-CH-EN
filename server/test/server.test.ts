import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import type { SQLInputValue } from 'node:sqlite';
import { createApp } from '../src/app.js';
import { verifyPasscode } from '../src/auth.js';
import { FileQuotaStore } from '../src/file-quota-store.js';
import {
  GcpTtsClient,
  insertSentenceBreaksForRetry,
  sanitizeSsmlForTier,
  type ServiceAccountKey,
} from '../src/gcp-tts.js';
import { getBillingMonthKey, MemoryQuotaStore } from '../src/quota-store.js';
import { D1QuotaStore, type D1DatabaseLike, type D1PreparedStatementLike } from '../src/d1-quota-store.js';
import worker from '../src/worker.js';

const PASSCODE = 'test-passcode-123';
const AUTH_HEADERS = { 'X-App-Passcode': PASSCODE };
const FAKE_MP3_B64 = Buffer.from('FAKE-MP3-BYTES').toString('base64');

function createTestSaKey(): ServiceAccountKey {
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

const TEST_SA_KEY = createTestSaKey();

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

describe('AC-01: portable core', () => {
  it('app.ts and its imported modules do not import node:* modules', async () => {
    const srcRoot = fileURLToPath(new URL('../src', import.meta.url));
    const nodeOnlyFiles = new Set(['index.ts', 'file-quota-store.ts']);
    const portableFiles: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.name.endsWith('.ts')) {
          const rel = relative(srcRoot, full).replace(/\\/g, '/');
          if (!nodeOnlyFiles.has(rel)) portableFiles.push(rel);
        }
      }
    };
    await walk(srcRoot);
    assert.ok(portableFiles.length >= 10, `expected >= 10 portable files, got ${portableFiles.length}`);
    for (const rel of portableFiles) {
      const content = await readFile(join(srcRoot, rel), 'utf-8');
      assert.doesNotMatch(content, /from\s+['"]node:/, `${rel} must not import node:* modules`);
      assert.doesNotMatch(content, /@google-cloud\//, `${rel} must not import @google-cloud/*`);
    }
  });
});

describe('AC-02: passcode gate & SSRF protection', () => {
  it('fails fast when APP_PASSCODE is missing or blank', () => {
    const make = (passcode: string | undefined) =>
      createApp({
        passcode,
        quotaStore: new MemoryQuotaStore(),
        ttsClient: new GcpTtsClient(undefined),
      });

    assert.throws(() => make(undefined), /APP_PASSCODE/);
    assert.throws(() => make(''), /APP_PASSCODE/);
    assert.throws(() => make('   '), /APP_PASSCODE/);
  });

  it('allows /api/health without passcode and protects all other /api/* routes', async () => {
    const app = createApp({
      passcode: PASSCODE,
      quotaStore: new MemoryQuotaStore(),
      ttsClient: new GcpTtsClient(undefined),
    });

    const health = await app.request('/api/health');
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, contractVersion: 3 });
    assert.equal(health.headers.get('X-Contract-Version'), '3');

    const missing = await app.request('/api/quota');
    assert.equal(missing.status, 401);
    assert.equal(((await missing.json()) as { error: { code: string } }).error.code, 'UNAUTHORIZED');

    const wrong = await app.request('/api/auth/verify', {
      method: 'POST',
      headers: { 'X-App-Passcode': 'wrong-passcode' },
    });
    assert.equal(wrong.status, 401);

    const ok = await app.request('/api/auth/verify', {
      method: 'POST',
      headers: AUTH_HEADERS,
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, contractVersion: 3 });

    assert.equal(verifyPasscode(PASSCODE, PASSCODE), true);
    assert.equal(verifyPasscode(PASSCODE, undefined), false);
    assert.equal(verifyPasscode(PASSCODE, PASSCODE.slice(0, -1) + 'x'), false);
    assert.equal(verifyPasscode(PASSCODE, PASSCODE + 'x'), false);
  });

  it('blocks SSRF targets, non-http protocols, DNS private resolution, and internal redirects', async () => {
    let fetchCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      fetchCalls++;
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://evil-redirect.example/start') {
        return new Response(null, {
          status: 302,
          headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
        });
      }
      if (url.startsWith('https://loop.example/')) {
        const next = Number(url.split('/').pop()) + 1;
        return new Response(null, {
          status: 302,
          headers: { Location: `https://loop.example/${next}` },
        });
      }
      return new Response('ok', { headers: { 'Content-Type': 'text/html' } });
    };

    const app = createApp({
      passcode: PASSCODE,
      quotaStore: new MemoryQuotaStore(),
      ttsClient: new GcpTtsClient(undefined),
      fetchFn: mockFetch,
      resolveHostname: async (host) =>
        host === 'rebind.example' ? ['10.0.0.5'] : ['93.184.216.34'],
    });

    const blockedUrls = [
      'http://localhost:8080/',
      'http://127.0.0.1/',
      'http://10.0.0.1/',
      'http://172.16.0.1/',
      'http://192.168.1.10/',
      'http://169.254.169.254/latest/meta-data/',
      'http://0.0.0.0/',
      'http://[::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[fc00::1]/',
      'http://[fe80::1]/',
      'http://metadata.google.internal/',
      'file:///etc/passwd',
      'ftp://example.com/file',
      'data:text/html,<h1>hi</h1>',
      'http://rebind.example/',
    ];

    for (const url of blockedUrls) {
      const res = await app.request('/api/fetch-url', {
        method: 'POST',
        headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      });
      const body = (await res.json()) as { error: { code: string } };
      assert.equal(body.error.code, 'URL_BLOCKED', `expected URL_BLOCKED for ${url}, got ${body.error.code}`);
    }
    assert.equal(fetchCalls, 0, 'blocked direct URLs must never trigger fetch');

    // Redirect to metadata IP must be blocked on hop validation
    const redirectRes = await app.request('/api/fetch-url', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://evil-redirect.example/start' }),
    });
    assert.equal(((await redirectRes.json()) as { error: { code: string } }).error.code, 'URL_BLOCKED');

    // Exceeding 5 redirects fails with URL_FETCH_FAILED
    const loopRes = await app.request('/api/fetch-url', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://loop.example/0' }),
    });
    assert.equal(((await loopRes.json()) as { error: { code: string } }).error.code, 'URL_FETCH_FAILED');
  });

  it('returns 502 URL_FETCH_FAILED when DNS resolution fails', async () => {
    const app = createApp({
      passcode: PASSCODE,
      quotaStore: new MemoryQuotaStore(),
      ttsClient: new GcpTtsClient(undefined),
      resolveHostname: async () => {
        throw Object.assign(new Error('getaddrinfo ENOTFOUND nope.example'), { code: 'ENOTFOUND' });
      },
    });
    const res = await app.request('/api/fetch-url', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://nope.example/' }),
    });
    assert.equal(res.status, 502);
    const body = (await res.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'URL_FETCH_FAILED');
    assert.match(body.error.message, /無法解析目標網域/);
  });
});

describe('AC-03: quota hard lock & atomic persistence', () => {
  it('computes monthKey in America/Los_Angeles timezone (GCP billing reset)', () => {
    // 2027-01-01 07:59:59 UTC === 2026-12-31 23:59:59 PST
    assert.equal(getBillingMonthKey(new Date('2027-01-01T07:59:59Z')), '2026-12');
    // 2027-01-01 08:00:00 UTC === 2027-01-01 00:00:00 PST
    assert.equal(getBillingMonthKey(new Date('2027-01-01T08:00:00Z')), '2027-01');
  });

  it('enforces independent tier limits under concurrent requests with zero upstream calls on exceed', async () => {
    let ttsUpstreamCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com')) {
        return jsonResponse({ access_token: 'tok-1', expires_in: 3600 });
      }
      if (url.includes('text:synthesize')) {
        ttsUpstreamCalls++;
        return jsonResponse({ audioContent: FAKE_MP3_B64 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const quotaStore = new MemoryQuotaStore({ wavenet: 12, neural2: 10, chirp3_hd: 10 });
    const app = createApp({
      passcode: PASSCODE,
      quotaStore,
      ttsClient: new GcpTtsClient(TEST_SA_KEY, mockFetch),
    });

    // 5 concurrent requests each costing 5 chars; hard limit is 12 => at most 2 succeed (10 chars)
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        app.request('/api/tts', {
          method: 'POST',
          headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            inputType: 'text',
            content: '12345',
            voiceName: 'cmn-TW-Wavenet-A',
            languageCode: 'cmn-TW',
            tier: 'wavenet',
          }),
        })
      )
    );

    const okCount = results.filter((r) => r.status === 200).length;
    const blockedCount = results.filter((r) => r.status === 429).length;
    assert.equal(okCount, 2);
    assert.equal(blockedCount, 3);
    assert.equal(ttsUpstreamCalls, 2);

    // Other tier (neural2) stays independent and still works
    const neuralRes = await app.request('/api/tts', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inputType: 'text',
        content: 'hello',
        voiceName: 'en-US-Neural2-C',
        languageCode: 'en-US',
        tier: 'neural2',
      }),
    });
    assert.equal(neuralRes.status, 200);
    assert.equal(neuralRes.headers.get('X-TTS-Chars-Charged'), '5');
    assert.equal(neuralRes.headers.get('X-TTS-Tier-Remaining'), '5');

    // One more wavenet call over limit => 429 and zero extra upstream calls
    const beforeCalls = ttsUpstreamCalls;
    const overRes = await app.request('/api/tts', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inputType: 'text',
        content: '123',
        voiceName: 'cmn-TW-Wavenet-A',
        languageCode: 'cmn-TW',
        tier: 'wavenet',
      }),
    });
    assert.equal(overRes.status, 429);
    assert.equal(((await overRes.json()) as { error: { code: string } }).error.code, 'QUOTA_EXCEEDED');
    assert.equal(ttsUpstreamCalls, beforeCalls);
  });

  it('rolls back quota when upstream TTS fails', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com')) {
        return jsonResponse({ access_token: 'tok-1', expires_in: 3600 });
      }
      return new Response('upstream boom', { status: 500 });
    };

    const quotaStore = new MemoryQuotaStore({ wavenet: 100 });
    const app = createApp({
      passcode: PASSCODE,
      quotaStore,
      ttsClient: new GcpTtsClient(TEST_SA_KEY, mockFetch),
    });

    const res = await app.request('/api/tts', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inputType: 'text',
        content: '你好世界',
        voiceName: 'cmn-TW-Wavenet-A',
        languageCode: 'cmn-TW',
        tier: 'wavenet',
      }),
    });
    assert.equal(res.status, 502);
    const status = await quotaStore.getStatus();
    assert.equal(status.tiers.wavenet.usedChars, 0);
  });

  it('persists FileQuotaStore atomically across instances', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reader-quota-'));
    try {
      const filePath = join(dir, 'quota.json');
      const s1 = new FileQuotaStore(filePath, { wavenet: 50 });
      const r1 = await s1.consumeOrReject('wavenet', 20);
      assert.equal(r1.ok, true);
      await s1.incrementAiRequests();

      const s2 = new FileQuotaStore(filePath, { wavenet: 50 });
      const status = await s2.getStatus();
      assert.equal(status.tiers.wavenet.usedChars, 20);
      assert.equal(status.aiRequestsToday, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('AC-06: Google Docs & URL fetch limits', () => {
  it('rewrites Google Docs links to export HTML and handles private 403 / login redirect', async () => {
    const seenUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes('PUBDOC123')) {
        return new Response('<html><body><h1>Hello</h1></body></html>', {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      if (url.includes('PRIV403')) {
        return new Response('Forbidden', { status: 403 });
      }
      if (url.includes('PRIVLOGIN')) {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://accounts.google.com/ServiceLogin?continue=...' },
        });
      }
      if (url === 'https://example.com/file.pdf') {
        return new Response('%PDF-1.4', { headers: { 'Content-Type': 'application/pdf' } });
      }
      if (url === 'https://example.com/huge.html') {
        const big = new Uint8Array(5 * 1024 * 1024 + 10);
        return new Response(big, { headers: { 'Content-Type': 'text/html' } });
      }
      return new Response('ok', { headers: { 'Content-Type': 'text/plain' } });
    };

    const app = createApp({
      passcode: PASSCODE,
      quotaStore: new MemoryQuotaStore(),
      ttsClient: new GcpTtsClient(undefined),
      fetchFn: mockFetch,
    });

    const pub = await app.request('/api/fetch-url', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://docs.google.com/document/d/PUBDOC123/edit?usp=sharing' }),
    });
    assert.equal(pub.status, 200);
    const pubJson = (await pub.json()) as { sourceFormat: string; finalUrl: string; html: string };
    assert.equal(pubJson.sourceFormat, 'gdoc');
    assert.equal(pubJson.finalUrl, 'https://docs.google.com/document/d/PUBDOC123/export?format=html');
    assert.match(pubJson.html, /Hello/);

    for (const privUrl of [
      'https://docs.google.com/document/d/PRIV403/edit',
      'https://docs.google.com/document/d/PRIVLOGIN/edit',
    ]) {
      const privRes = await app.request('/api/fetch-url', {
        method: 'POST',
        headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: privUrl }),
      });
      assert.equal(privRes.status, 403);
      const privErr = (await privRes.json()) as { error: { code: string; message: string } };
      assert.equal(privErr.error.code, 'URL_FETCH_FAILED');
      assert.match(privErr.error.message, /知道連結的任何人可檢視/);
    }

    const pdfRes = await app.request('/api/fetch-url', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/file.pdf' }),
    });
    assert.equal(((await pdfRes.json()) as { error: { code: string } }).error.code, 'URL_FETCH_FAILED');

    const hugeRes = await app.request('/api/fetch-url', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/huge.html' }),
    });
    assert.equal(hugeRes.status, 400);
    assert.equal(((await hugeRes.json()) as { error: { code: string } }).error.code, 'URL_FETCH_FAILED');
    assert.ok(seenUrls[0].endsWith('/export?format=html'));
  });
});

describe('AC-07: Gemini AI clean proxy', () => {
  it('calls Decisions API with gemini-decision-2, choice questions, and filters invalid answers', async () => {
    let capturedUrl = '';
    let capturedBody: {
      model?: string;
      input?: unknown;
      questions?: Record<string, { type?: string; criteria?: Record<string, string> }>;
    } | null = null;
    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedBody = JSON.parse(String(init?.body)) as typeof capturedBody;
      return jsonResponse({
        answers: {
          q_0: { type: 'choice', choice: 'heading', confidence: 0.99 },
          q_1: { type: 'choice', choice: 'noise', confidence: 0.97 },
          q_2: { type: 'choice', choice: 'none', confidence: 0.9 },
          q_3: { type: 'choice', choice: 'invalid-role' },
          q_4: { type: 'choice', choice: 'body' },
          unknown_key: { type: 'choice', choice: 'numbered' },
        },
        usage: { total_input_tokens: 120, total_output_tokens: 0, total_tokens: 120 },
      });
    };

    const quotaStore = new MemoryQuotaStore();
    const app = createApp({
      passcode: PASSCODE,
      quotaStore,
      ttsClient: new GcpTtsClient(undefined),
      geminiApiKey: 'test-gemini-key',
      fetchFn: mockFetch,
    });

    const res = await app.request('/api/ai-clean', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        blocks: [
          { id: 'b-1', preview: '第一章', charCount: 3, pageNumber: 1 },
          { id: 'b-2', preview: '- 1 -', charCount: 5, pageNumber: 2, prevTail: '…上一段末尾。' },
          { id: 'b-3', preview: '混合區塊', charCount: 4, pageNumber: 2 },
          { id: 'b-4', preview: '保留段落', charCount: 4 },
          { id: 'b-5', preview: '缺信心度', charCount: 4 },
        ],
      }),
    });

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      decisions: [
        { id: 'b-1', role: 'heading', confidence: 0.99 },
        { id: 'b-2', role: 'noise', confidence: 0.97 },
        { id: 'b-3', role: 'none', confidence: 0.9 },
        { id: 'b-5', role: 'body', confidence: 0 },
      ],
    });
    assert.equal(capturedUrl, 'https://generativelanguage.googleapis.com/v1beta/decisions');
    assert.equal(capturedBody!.model, 'gemini-decision-2');
    assert.equal(typeof capturedBody!.input, 'string');
    const sentInput = capturedBody!.input as string;
    // 明定格式與自然語言鍵值、不含舊 currentRole 縮寫括號
    assert.ok(sentInput.includes('角色定義：'));
    assert.ok(sentInput.includes('每筆格式：'));
    assert.ok(sentInput.includes('第1頁 全段3字 | 本段開頭：第一章'));
    assert.ok(sentInput.includes('第2頁 全段5字 | 前段末尾：…上一段末尾。 | 本段開頭：- 1 -'));
    assert.ok(!sentInput.includes('(body,'));
    assert.equal(capturedBody!.questions?.q_0?.type, 'choice');
    assert.equal(capturedBody!.questions?.q_1?.type, 'choice');
    assert.deepEqual(
      Object.keys(capturedBody!.questions?.q_0?.criteria ?? {}).sort(),
      ['body', 'heading', 'noise', 'none', 'numbered', 'quote']
    );
    assert.equal(capturedBody!.questions?.q_0?.criteria?.noise, '雜訊');
    assert.equal(capturedBody!.questions?.q_0?.criteria?.none, '無法判別或混合角色');
    assert.equal((await quotaStore.getStatus()).aiRequestsToday, 1);
  });

  it('rejects non-decision GEMINI_MODEL with CONFIG_MISSING without calling upstream', async () => {
    let calls = 0;
    const app = createApp({
      passcode: PASSCODE,
      quotaStore: new MemoryQuotaStore(),
      ttsClient: new GcpTtsClient(undefined),
      geminiApiKey: 'test-gemini-key',
      geminiModel: 'gemini-2.5-flash',
      fetchFn: async () => {
        calls++;
        return jsonResponse({});
      },
    });
    const res = await app.request('/api/ai-clean', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        blocks: [{ id: 'b-1', preview: 'Hi', charCount: 2 }],
      }),
    });
    assert.equal(res.status, 500);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'CONFIG_MISSING');
    assert.equal(calls, 0);
  });

  it('maps HTTP 429 to RATE_LIMITED with Retry-After header and reports CONFIG_MISSING without API key', async () => {
    const rateApp = createApp({
      passcode: PASSCODE,
      quotaStore: new MemoryQuotaStore(),
      ttsClient: new GcpTtsClient(undefined),
      geminiApiKey: 'test-gemini-key',
      fetchFn: async () =>
        new Response('quota exceeded', { status: 429, headers: { 'Retry-After': '18' } }),
    });
    const rateRes = await rateApp.request('/api/ai-clean', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        blocks: [{ id: 'b-1', preview: 'Hi', charCount: 2 }],
      }),
    });
    assert.equal(rateRes.status, 429);
    assert.equal(rateRes.headers.get('Retry-After'), '18');
    assert.equal(((await rateRes.json()) as { error: { code: string } }).error.code, 'RATE_LIMITED');

    const missingApp = createApp({
      passcode: PASSCODE,
      quotaStore: new MemoryQuotaStore(),
      ttsClient: new GcpTtsClient(undefined),
    });
    const missingRes = await missingApp.request('/api/ai-clean', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        blocks: [{ id: 'b-1', preview: 'Hi', charCount: 2 }],
      }),
    });
    assert.equal(missingRes.status, 500);
    assert.equal(((await missingRes.json()) as { error: { code: string } }).error.code, 'CONFIG_MISSING');
  });

  it('classifies document category via POST /api/ai-classify with multimodal input and DOC_CATEGORIES criteria', async () => {
    let capturedBody: {
      model?: string;
      input?: unknown;
      questions?: { doc_category?: { type?: string; criteria?: Record<string, string> } };
    } | null = null;
    const quotaStore = new MemoryQuotaStore();
    const app = createApp({
      passcode: PASSCODE,
      quotaStore,
      ttsClient: new GcpTtsClient(undefined),
      geminiApiKey: 'test-gemini-key',
      fetchFn: async (_input, init) => {
        capturedBody = JSON.parse(String(init?.body)) as typeof capturedBody;
        return jsonResponse({
          answers: {
            doc_category: { type: 'choice', choice: 'sheet_music', confidence: 0.96 },
          },
        });
      },
    });

    const res = await app.request('/api/ai-classify', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sampleText: '合一進美地 G 大調 3/4 G D Em Bm',
        imageBase64: 'ZmFrZS1qcGVn',
        imageMimeType: 'image/jpeg',
      }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { category: 'sheet_music', confidence: 0.96 });
    assert.equal(capturedBody!.model, 'gemini-decision-2');
    assert.deepEqual(capturedBody!.input, [
      { type: 'image', data: 'ZmFrZS1qcGVn', mime_type: 'image/jpeg' },
      { type: 'text', text: '合一進美地 G 大調 3/4 G D Em Bm' },
    ]);
    assert.equal(capturedBody!.questions?.doc_category?.type, 'choice');
    assert.deepEqual(
      Object.keys(capturedBody!.questions?.doc_category?.criteria ?? {}).sort(),
      ['academic', 'bible_outline', 'prose', 'sheet_music', 'slides']
    );
    assert.equal((await quotaStore.getStatus()).aiRequestsToday, 1);
  });

  it('classifies heading/numbered hierarchy via POST /api/ai-hierarchy and validates input', async () => {
    let capturedBody: {
      model?: string;
      input?: string;
      questions?: Record<string, { type?: string; criteria?: Record<string, string> }>;
    } | null = null;
    const quotaStore = new MemoryQuotaStore();
    const app = createApp({
      passcode: PASSCODE,
      quotaStore,
      ttsClient: new GcpTtsClient(undefined),
      geminiApiKey: 'test-gemini-key',
      fetchFn: async (_input, init) => {
        capturedBody = JSON.parse(String(init?.body)) as typeof capturedBody;
        return jsonResponse({
          answers: {
            q_0: { type: 'choice', choice: '1', confidence: 0.95 },
            q_1: { type: 'choice', choice: '4', confidence: 0.88 },
            q_2: { type: 'choice', choice: 'none', confidence: 0.3 },
            q_3: { type: 'choice', choice: '9', confidence: 0.99 },
          },
        });
      },
    });

    const badKind = await app.request('/api/ai-hierarchy', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'body', items: [{ id: 'b-1', text: '標題' }] }),
    });
    assert.equal(badKind.status, 400);

    const res = await app.request('/api/ai-hierarchy', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'numbered',
        items: [
          { id: 'b-1', text: '壹 大點', prefix: '壹', pageNumber: 1, styleHint: 'CJK_UPPER 規則L1', groupId: 'g1', groupCount: 10 },
          { id: 'b-2', text: 'a. 次小點', prefix: 'a.', pageNumber: 2 },
          { id: 'b-3', text: '未知項' },
          { id: 'b-4', text: '無效層級項' },
        ],
      }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      decisions: [
        { id: 'b-1', level: 1, confidence: 0.95 },
        { id: 'b-2', level: 4, confidence: 0.88 },
        { id: 'b-3', level: 'none', confidence: 0.3 },
      ],
    });
    assert.equal(capturedBody!.model, 'gemini-decision-2');
    assert.ok((capturedBody!.input ?? '').includes('群組g1(共10筆)'));
    assert.ok((capturedBody!.input ?? '').includes('前綴：壹'));
    assert.deepEqual(
      Object.keys(capturedBody!.questions?.q_0?.criteria ?? {}).sort(),
      ['1', '2', '3', '4', '5', '6', 'none']
    );
    assert.equal((await quotaStore.getStatus()).aiRequestsToday, 1);
  });

  it('batch-classifies pages via POST /api/ai-classify-pages with parallel choice questions', async () => {
    let capturedBody: {
      model?: string;
      input?: string;
      questions?: Record<string, { type?: string; criteria?: Record<string, string> }>;
    } | null = null;
    const quotaStore = new MemoryQuotaStore();
    const app = createApp({
      passcode: PASSCODE,
      quotaStore,
      ttsClient: new GcpTtsClient(undefined),
      geminiApiKey: 'test-gemini-key',
      fetchFn: async (_input, init) => {
        capturedBody = JSON.parse(String(init?.body)) as typeof capturedBody;
        return jsonResponse({
          answers: {
            page_1: { type: 'choice', choice: 'sheet_music', confidence: 0.98 },
            page_2: { type: 'choice', choice: 'slides', confidence: 0.85 },
            page_3: { type: 'choice', choice: 'bible_outline', confidence: 0.97 },
          },
        });
      },
    });

    const res = await app.request('/api/ai-classify-pages', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pages: [
          { pageNumber: 1, sampleText: 'G 大調 3/4 G D Em Bm' },
          { pageNumber: 2, sampleText: '• Milestone one • Milestone two' },
          { pageNumber: 3, sampleText: '讀經：帖前二 1 壹 牧養人' },
        ],
      }),
    });

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      pages: [
        { pageNumber: 1, category: 'sheet_music', confidence: 0.98 },
        { pageNumber: 2, category: 'slides', confidence: 0.85 },
        { pageNumber: 3, category: 'bible_outline', confidence: 0.97 },
      ],
    });
    assert.equal(capturedBody!.model, 'gemini-decision-2');
    assert.deepEqual(Object.keys(capturedBody!.questions ?? {}).sort(), [
      'page_1',
      'page_2',
      'page_3',
    ]);
    assert.equal(capturedBody!.questions?.page_2?.type, 'choice');
    assert.equal((await quotaStore.getStatus()).aiRequestsToday, 1);

    const invalidRes = await app.request('/api/ai-classify-pages', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pages: [] }),
    });
    assert.equal(invalidRes.status, 400);
  });

  it('classifies cross-page merge pairs via POST /api/ai-merge-pairs and validates input', async () => {
    let capturedBody: {
      model?: string;
      input?: string;
      questions?: Record<string, { type?: string; criteria?: Record<string, string> }>;
    } | null = null;
    const quotaStore = new MemoryQuotaStore();
    const app = createApp({
      passcode: PASSCODE,
      quotaStore,
      ttsClient: new GcpTtsClient(undefined),
      geminiApiKey: 'test-gemini-key',
      fetchFn: async (_input, init) => {
        capturedBody = JSON.parse(String(init?.body)) as typeof capturedBody;
        return jsonResponse({
          answers: {
            q_0: { type: 'choice', choice: 'merge', confidence: 0.94 },
            q_1: { type: 'choice', choice: 'split', confidence: 0.88 },
            q_2: { type: 'choice', choice: 'invalid', confidence: 0.9 },
          },
        });
      },
    });

    const bad = await app.request('/api/ai-merge-pairs', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pairs: [] }),
    });
    assert.equal(bad.status, 400);

    const res = await app.request('/api/ai-merge-pairs', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pairs: [
          { id: 'b-1|b-2', prevTail: '我們還沒有', nextHead: '開始實行神命定的路。', pageNumber: 2 },
          { id: 'b-3|b-4', prevTail: '第一章 結論', nextHead: '這是新的一段。', pageNumber: 3 },
          { id: 'b-5|b-6', prevTail: '無效回覆測試', nextHead: '後段內容。' },
        ],
      }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      decisions: [
        { id: 'b-1|b-2', merge: true, confidence: 0.94 },
        { id: 'b-3|b-4', merge: false, confidence: 0.88 },
      ],
    });
    assert.equal(capturedBody!.model, 'gemini-decision-2');
    assert.ok((capturedBody!.input ?? '').includes('前段尾：我們還沒有 | 後段頭：開始實行神命定的路。'));
    assert.deepEqual(Object.keys(capturedBody!.questions?.q_0?.criteria ?? {}).sort(), ['merge', 'split']);
    assert.equal((await quotaStore.getStatus()).aiRequestsToday, 1);
  });

  it('recognizes PUA glyphs via POST /api/ai-ocr-glyphs with Prompt V2 and 503 fallback', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const quotaStore = new MemoryQuotaStore();
    const app = createApp({
      passcode: PASSCODE,
      quotaStore,
      ttsClient: new GcpTtsClient(undefined),
      geminiApiKey: 'test-gemini-key',
      fetchFn: async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        calls.push({ url, body });
        if (calls.length === 1) {
          return jsonResponse({ error: { code: 503, message: 'busy' } }, 503);
        }
        return jsonResponse({
          candidates: [
            {
              content: {
                parts: [
                  { thought: true, text: 'internal thought' },
                  {
                    text: JSON.stringify({
                      '1': { best: '著', alts: ['着', '著', '着', 'x', 'y'] },
                      '2': { best: '』', alts: ['」', '﹄'] },
                    }),
                  },
                ],
              },
            },
          ],
        });
      },
    });

    const bad = await app.request('/api/ai-ocr-glyphs', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        imageBase64: 'AAAA',
        imageMimeType: 'image/png',
        items: [
          { num: 1, samples: ['a'] },
          { num: 1, samples: ['b'] },
        ],
      }),
    });
    assert.equal(bad.status, 400);

    const res = await app.request('/api/ai-ocr-glyphs', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        imageBase64: 'iVBORw0KGgo=',
        imageMimeType: 'image/png',
        items: [
          { num: 1, samples: ['為【#1】主的定旨'] },
          { num: 2, samples: ['強調【#3】生命【#2】這個辭'] },
        ],
      }),
    });

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      results: {
        '1': { best: '著', alts: ['着', 'x', 'y'] },
        '2': { best: '』', alts: ['」', '﹄'] },
      },
      modelUsed: 'gemini-3.6-flash',
    });
    assert.equal(calls.length, 2);
    assert.ok(calls[0].url.includes('/gemini-helium:generateContent'));
    assert.deepEqual(
      (calls[0].body.generationConfig as Record<string, unknown>).thinkingConfig,
      { thinkingLevel: 'minimal' }
    );
    assert.ok(calls[1].url.includes('/gemini-3.6-flash:generateContent'));
    assert.equal(
      (calls[1].body.generationConfig as Record<string, unknown>).thinkingConfig,
      undefined
    );
    const promptText = String(
      ((calls[0].body.contents as Array<{ parts: Array<{ text?: string }> }>)[0].parts[0].text)
    );
    assert.ok(promptText.includes('【#1】'));
    assert.ok(promptText.includes('【#3】生命【#2】'));
    assert.ok(!promptText.includes('着/著'));
    assert.equal((await quotaStore.getStatus()).aiRequestsToday, 1);
  });
});

describe('AC-08: GCP TTS JWT signing, Chirp 3: HD pitch stripping & voices', () => {
  it('strips pitch attribute for chirp3_hd and preserves rate/break', () => {
    const ssml =
      '<speak><break time="400ms"/><prosody rate="92%" pitch="-1st">標題</prosody><prosody pitch="+2st">內文</prosody></speak>';
    assert.equal(
      sanitizeSsmlForTier(ssml, 'chirp3_hd'),
      '<speak><break time="400ms"/><prosody rate="92%">標題</prosody>內文</speak>'
    );
    assert.equal(sanitizeSsmlForTier(ssml, 'wavenet'), ssml);
  });

  it('signs RS256 JWT, caches OAuth token, sends MP3 24kHz payload, and caches voices', async () => {
    let tokenCalls = 0;
    let voiceCalls = 0;
    const ttsBodies: Array<Record<string, unknown>> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com')) {
        tokenCalls++;
        return jsonResponse({ access_token: 'oauth-token-xyz', expires_in: 3600 });
      }
      if (url.includes('/v1/text:synthesize')) {
        ttsBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return jsonResponse({ audioContent: FAKE_MP3_B64 });
      }
      if (url.includes('/v1/voices')) {
        voiceCalls++;
        return jsonResponse({
          voices: [
            { name: 'cmn-CN-Neural2-A', languageCodes: ['cmn-CN'], ssmlGender: 'FEMALE' },
            { name: 'cmn-CN-Wavenet-A', languageCodes: ['cmn-CN'], ssmlGender: 'FEMALE' },
            { name: 'cmn-TW-Wavenet-A', languageCodes: ['cmn-TW'], ssmlGender: 'FEMALE' },
            { name: 'cmn-TW-Chirp3-HD-Aoede', languageCodes: ['cmn-TW'], ssmlGender: 'FEMALE' },
            { name: 'ja-JP-Wavenet-A', languageCodes: ['ja-JP'], ssmlGender: 'FEMALE' },
            { name: 'en-US-Standard-A', languageCodes: ['en-US'], ssmlGender: 'MALE' },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const app = createApp({
      passcode: PASSCODE,
      quotaStore: new MemoryQuotaStore(),
      ttsClient: new GcpTtsClient(TEST_SA_KEY, mockFetch),
    });

    const ssml = '<speak><prosody rate="92%" pitch="-1st">你好</prosody></speak>';
    const res = await app.request('/api/tts', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inputType: 'ssml',
        content: ssml,
        voiceName: 'cmn-TW-Chirp3-HD-Aoede',
        languageCode: 'cmn-TW',
        tier: 'chirp3_hd',
      }),
    });

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Content-Type'), 'audio/mpeg');
    assert.equal(Buffer.from(await res.arrayBuffer()).toString(), 'FAKE-MP3-BYTES');

    const sent = ttsBodies[0] as {
      input: { ssml: string };
      audioConfig: { audioEncoding: string; sampleRateHertz: number };
    };
    assert.equal(sent.input.ssml, '<speak><prosody rate="92%">你好</prosody></speak>');
    assert.equal(sent.audioConfig.audioEncoding, 'MP3');
    assert.equal(sent.audioConfig.sampleRateHertz, 24000);
    assert.equal(res.headers.get('X-TTS-Chars-Charged'), String([...sent.input.ssml].length));

    // Voices cached for 24h and filtered to cmn-TW/cmn-CN/en-US supported tiers (cmn-TW before cmn-CN)
    const v1 = await app.request('/api/voices', { headers: AUTH_HEADERS });
    const v2 = await app.request('/api/voices', { headers: AUTH_HEADERS });
    assert.equal(v1.status, 200);
    assert.equal(v2.status, 200);
    const vData = (await v1.json()) as { source: string; voices: Array<{ name: string }> };
    assert.equal(vData.source, 'gcp');
    assert.deepEqual(
      vData.voices.map((v) => v.name),
      ['cmn-TW-Chirp3-HD-Aoede', 'cmn-TW-Wavenet-A', 'cmn-CN-Neural2-A', 'cmn-CN-Wavenet-A']
    );
    assert.equal(tokenCalls, 1, 'OAuth token must be cached');
    assert.equal(voiceCalls, 1, 'Voices list must be cached');
  });

  it('returns fallback voices when GCP credentials are not configured', async () => {
    const app = createApp({
      passcode: PASSCODE,
      quotaStore: new MemoryQuotaStore(),
      ttsClient: new GcpTtsClient(undefined),
    });
    const res = await app.request('/api/voices', { headers: AUTH_HEADERS });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { source: string; voices: unknown[] };
    assert.equal(body.source, 'fallback');
    assert.ok(body.voices.length > 0);
  });

  it('inserts break tags at safe boundaries without corrupting inline tags or entities', () => {
    const bibleLine =
      '<speak>本篇讀經：創世記二章九至十二節，約翰福音十四章六節上，約翰一書五章十二節，歌羅西書三章四節上，加拉太書二章二十節上，啟示錄二十一章二節，十八至十九節上，二十一節，二十二章一至二節上。<break time="320ms"/></speak>';
    const splitSsml = insertSentenceBreaksForRetry({
      inputType: 'ssml',
      content: bibleLine,
      voiceName: 'cmn-CN-Chirp3-HD-Achernar',
      languageCode: 'cmn-CN',
      tier: 'chirp3_hd',
    });
    assert.ok(splitSsml !== null);
    assert.ok(splitSsml.includes('，<break time="1ms"/>'));
    assert.ok(splitSsml.endsWith('<break time="320ms"/></speak>'));

    // 純文字模式會自動跳脫並包成 <speak>
    const fromText = insertSentenceBreaksForRetry({
      inputType: 'text',
      content: `A&B ${'這'.repeat(90)}。`,
      voiceName: 'cmn-CN-Chirp3-HD-Achernar',
      languageCode: 'cmn-CN',
      tier: 'chirp3_hd',
    });
    assert.ok(fromText !== null);
    assert.ok(fromText.startsWith('<speak>A&amp;B '));
    assert.ok(fromText.includes('<break time="1ms"/>'));

    // 不切入 <phoneme> / <sub> 內部，也不會對短句回傳重試 SSML
    const withPhoneme = insertSentenceBreaksForRetry({
      inputType: 'ssml',
      content: `<speak>${'甲'.repeat(45)}<phoneme alphabet="pinyin" ph="hang2">行</phoneme>${'乙'.repeat(45)}。</speak>`,
      voiceName: 'cmn-CN-Chirp3-HD-Achernar',
      languageCode: 'cmn-CN',
      tier: 'chirp3_hd',
    });
    assert.ok(withPhoneme !== null);
    assert.ok(withPhoneme.includes('<phoneme alphabet="pinyin" ph="hang2">行</phoneme>'));
    assert.ok(withPhoneme.includes('<break time="1ms"/>'));

    assert.equal(
      insertSentenceBreaksForRetry({
        inputType: 'ssml',
        content: '<speak>短句。</speak>',
        voiceName: 'cmn-CN-Chirp3-HD-Achernar',
        languageCode: 'cmn-CN',
        tier: 'chirp3_hd',
      }),
      null
    );
  });

  it('retries once with inserted break tags on HTTP 400 sentences too long and sanitizes upstream errors', async () => {
    const sentInputs: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com')) {
        return jsonResponse({ access_token: 'tok', expires_in: 3600 });
      }
      if (url.includes('/v1/text:synthesize')) {
        const body = JSON.parse(String(init?.body)) as { input: Record<string, unknown> };
        sentInputs.push(body.input);
        if (sentInputs.length === 1) {
          return jsonResponse(
            {
              error: {
                code: 400,
                message:
                  'This request contains sentences that are too long. Consider splitting up long sentences with sentence ending punctuation e.g. periods. Sentence starting with: 本篇讀經',
              },
            },
            400
          );
        }
        return jsonResponse({ audioContent: FAKE_MP3_B64 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const client = new GcpTtsClient(TEST_SA_KEY, mockFetch);
    const content =
      '<speak>本篇讀經：創世記二章九至十二節，約翰福音十四章六節上，約翰一書五章十二節，歌羅西書三章四節上，加拉太書二章二十節上，啟示錄二十一章二節，十八至十九節上，二十一節，二十二章一至二節上。<break time="320ms"/></speak>';
    const { audio, retryExtraChars } = await client.synthesize({
      inputType: 'ssml',
      content,
      voiceName: 'cmn-CN-Chirp3-HD-Achernar',
      languageCode: 'cmn-CN',
      tier: 'chirp3_hd',
    });

    assert.equal(Buffer.from(audio).toString(), 'FAKE-MP3-BYTES');
    assert.ok(retryExtraChars > 0, 'retry break tags must report extra chars for top-up charge');
    assert.equal(sentInputs.length, 2);
    assert.equal(sentInputs[0].ssml, content);
    assert.ok(String(sentInputs[1].ssml).includes('<break time="1ms"/>'));

    // 若重試仍失敗（或非句長錯誤），上游錯誤消毒（S9）：不外洩 error.message 片段
    const failFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com')) {
        return jsonResponse({ access_token: 'tok', expires_in: 3600 });
      }
      return jsonResponse(
        {
          error: {
            code: 400,
            message:
              'This request contains sentences that are too long. Consider splitting up long sentences with sentence ending punctuation e.g. periods. Sentence starting with: 測試起頭文字',
          },
        },
        400
      );
    };
    const failClient = new GcpTtsClient(TEST_SA_KEY, failFetch);
    await assert.rejects(
      () =>
        failClient.synthesize({
          inputType: 'ssml',
          content: '<speak>短句。</speak>',
          voiceName: 'cmn-CN-Chirp3-HD-Achernar',
          languageCode: 'cmn-CN',
          tier: 'chirp3_hd',
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /GCP Cloud TTS 合成失敗（HTTP 400）/);
        assert.doesNotMatch(err.message, /Sentence starting with/);
        return true;
      }
    );
  });
});

function createSqliteD1(sqlSchema: string): Promise<{ db: D1DatabaseLike; close: () => void }> {
  return (async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(sqlSchema);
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
            const row = sqlite.prepare(query).get(...params) as T | undefined;
            return row ?? null;
          },
          async all<T>() {
            const rows = sqlite.prepare(query).all(...params) as T[];
            return { results: rows };
          },
        };
        return stmt;
      },
    };
    return { db, close: () => sqlite.close() };
  })();
}

describe('Cloudflare Workers & D1QuotaStore', () => {
  it('enforces atomic quota updates, refund, aiRequestsToday, and handles worker.fetch', async () => {
    const schema =
      (await readFile(new URL('../migrations/0001_quota.sql', import.meta.url), 'utf-8')) +
      (await readFile(
        new URL('../migrations/0002_auth_throttle_anomalies.sql', import.meta.url),
        'utf-8'
      ));
    const { db, close } = await createSqliteD1(schema);
    try {
      const store = new D1QuotaStore(db, { wavenet: 10, neural2: 10, chirp3_hd: 10 });
      const fixedNow = new Date();
      const expectedMonth = getBillingMonthKey(fixedNow);

      const r1 = await store.consumeOrReject('wavenet', 6, fixedNow);
      assert.deepEqual(r1, { ok: true, monthKey: expectedMonth, remainingChars: 4 });

      const r2 = await store.consumeOrReject('wavenet', 6, fixedNow);
      assert.deepEqual(r2, { ok: false, monthKey: expectedMonth, usedChars: 6, hardLimitChars: 10 });

      await store.refund(expectedMonth, 'wavenet', 2);
      const r3 = await store.consumeOrReject('wavenet', 6, fixedNow);
      assert.deepEqual(r3, { ok: true, monthKey: expectedMonth, remainingChars: 0 });

      assert.equal(await store.incrementAiRequests(fixedNow), 1);
      assert.equal(await store.incrementAiRequests(fixedNow), 2);

      const env = {
        DB: db,
        APP_PASSCODE: PASSCODE,
        ALLOWED_ORIGIN: 'https://example.github.io',
        TTS_LIMIT_WAVENET: '10',
        TTS_LIMIT_NEURAL2: '10',
        TTS_LIMIT_CHIRP3_HD: '10',
      };

      const healthRes = await worker.fetch(new Request('https://api.example/api/health'), env);
      assert.equal(healthRes.status, 200);
      assert.deepEqual(await healthRes.json(), { ok: true, contractVersion: 3 });

      const quotaRes = await worker.fetch(
        new Request('https://api.example/api/quota', { headers: AUTH_HEADERS }),
        env
      );
      assert.equal(quotaRes.status, 200);
      const quotaJson = (await quotaRes.json()) as {
        tiers: { wavenet: { usedChars: number; hardLimitChars: number } };
        aiRequestsToday: number;
      };
      assert.equal(quotaJson.tiers.wavenet.usedChars, 10);
      assert.equal(quotaJson.tiers.wavenet.hardLimitChars, 10);

      // Worker 缺 APP_PASSCODE 時回結構化 500 JSON＋X-Request-Id，不拋未攔截例外
      const badRes = await worker.fetch(new Request('https://api.example/api/health'), {
        DB: db,
        ALLOWED_ORIGIN: 'https://example.github.io',
      });
      assert.equal(badRes.status, 500);
      assert.ok(badRes.headers.get('X-Request-Id'));
      const badJson = (await badRes.json()) as { error: { code: string } };
      assert.equal(badJson.error.code, 'CONFIG_MISSING');
      assert.equal(quotaJson.aiRequestsToday, 2);
    } finally {
      close();
    }
  });
});
