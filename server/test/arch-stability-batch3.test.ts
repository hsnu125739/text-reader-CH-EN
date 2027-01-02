import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { fetchPublicUrl, isBlockedHostOrIp } from '../src/fetch-url.js';
import { GcpTtsClient, type ServiceAccountKey } from '../src/gcp-tts.js';
import { TtsIdempotencyStore } from '../src/idempotency.js';
import { getBillingMonthKey, MemoryQuotaStore } from '../src/quota-store.js';

const PASSCODE = 'test-passcode-123';
const AUTH = { 'X-App-Passcode': PASSCODE, 'Content-Type': 'application/json' };
const FAKE_MP3_B64 = Buffer.from('FAKE-MP3-BYTES').toString('base64');

function makeSaKey(): ServiceAccountKey {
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
const SA_KEY = makeSaKey();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('批次 3 後端回歸測試（H11 / 已裁決 #5 / M14 / M15）', () => {
  it('H11：TTS 冪等鍵綁定請求指紋（異內容 409）、inFlight 不被 TTL 淘汰、總位元組上限防 OOM', async () => {
    let now = 1_000_000;
    const store = new TtsIdempotencyStore(60_000, () => now, 100);
    let resolveSlow!: () => void;
    const slow = store.run(
      'k-slow',
      () =>
        new Promise((res) => {
          resolveSlow = () =>
            res({ audio: new Uint8Array(60), chargedChars: 4, remainingChars: 100 });
        }),
      'fp-A'
    );
    assert.equal(slow.deduped, false);

    // 執行超過 TTL 仍在 inFlight：同指紋仍併入、異指紋 409
    now += 120_000;
    const joined = store.run('k-slow', async () => {
      throw new Error('should not execute');
    }, 'fp-A');
    assert.equal(joined.deduped, true);
    assert.throws(
      () => store.run('k-slow', async () => { throw new Error('nope'); }, 'fp-B'),
      (err: unknown) => (err as { status?: number; code?: string }).status === 409 &&
        (err as { code?: string }).code === 'INVALID_INPUT'
    );

    resolveSlow();
    await slow.promise;

    // 總位元組上限 100：再寫入 60 bytes 時淘汰最舊的 k-slow
    const second = store.run(
      'k-2',
      async () => ({ audio: new Uint8Array(60), chargedChars: 4, remainingChars: 96 }),
      'fp-2'
    );
    await second.promise;
    assert.equal(store.size, 1);

    // HTTP 層驗證：同 X-Idempotency-Key 改內容回 409
    const mockFetch: typeof fetch = async (input) => {
      if (String(input).includes('oauth2.googleapis.com')) {
        return jsonResponse({ access_token: 'tok', expires_in: 3600 });
      }
      return jsonResponse({ audioContent: FAKE_MP3_B64 });
    };
    const app = createApp({
      passcode: PASSCODE,
      quotaStore: new MemoryQuotaStore(),
      ttsClient: new GcpTtsClient(SA_KEY, mockFetch),
      ttsIdempotencyStore: new TtsIdempotencyStore(),
    });
    const res1 = await app.request('/api/tts', {
      method: 'POST',
      headers: { ...AUTH, 'X-Idempotency-Key': 'same-key' },
      body: JSON.stringify({
        inputType: 'text', content: '第一句', voiceName: 'cmn-TW-Wavenet-A',
        languageCode: 'cmn-TW', tier: 'wavenet',
      }),
    });
    assert.equal(res1.status, 200);
    const res2 = await app.request('/api/tts', {
      method: 'POST',
      headers: { ...AUTH, 'X-Idempotency-Key': 'same-key' },
      body: JSON.stringify({
        inputType: 'text', content: '完全不同句子', voiceName: 'cmn-TW-Wavenet-A',
        languageCode: 'cmn-TW', tier: 'wavenet',
      }),
    });
    assert.equal(res2.status, 409);
  });

  it('SSRF 強化：完整 IPv6 CIDR／zone ID／*.local／*.home.arpa／空 DNS／非 http gdoc 皆阻擋', async () => {
    const blockedHosts = [
      '0:0:0:0:0:ffff:7f00:1',
      '::ffff:0:127.0.0.1',
      '0064:ff9b::127.0.0.1',
      '64:ff9b:1::1',
      '100::1',
      '2001::1',
      '2002:7f00:0001::1',
      'fe80::1%eth0',
      'printer.local',
      'router.home.arpa',
    ];
    for (const host of blockedHosts) {
      assert.equal(isBlockedHostOrIp(host), true, `expected blocked: ${host}`);
    }
    assert.equal(isBlockedHostOrIp('2606:2800:220:1:248:1893:25c8:1946'), false);

    // ftp://docs.google.com 不得被重寫成 https://
    await assert.rejects(
      () => fetchPublicUrl('ftp://docs.google.com/document/d/abc123/edit'),
      (err: unknown) => (err as { code?: string }).code === 'URL_BLOCKED'
    );

    // DNS 空結果應回 502 URL_FETCH_FAILED
    await assert.rejects(
      () => fetchPublicUrl('https://empty-dns.example/', { resolveHostname: async () => [] }),
      (err: unknown) => (err as { code?: string; status?: number }).code === 'URL_FETCH_FAILED' &&
        (err as { status?: number }).status === 502
    );

    // 串流讀取中斷應轉為 502 URL_FETCH_FAILED
    await assert.rejects(
      () =>
        fetchPublicUrl('https://broken-body.example/', {
          fetchFn: async () =>
            new Response(
              new ReadableStream({
                pull() {
                  throw new Error('stream reset');
                },
              }),
              { headers: { 'Content-Type': 'text/html' } }
            ),
        }),
      (err: unknown) => (err as { code?: string; status?: number }).code === 'URL_FETCH_FAILED' &&
        (err as { status?: number }).status === 502
    );
  });

  it('已裁決 #5 + M15：月度配額採 America/Los_Angeles；persist 失敗回滾記憶體狀態', async () => {
    assert.equal(getBillingMonthKey(new Date('2027-01-01T07:59:59Z')), '2026-12');
    assert.equal(getBillingMonthKey(new Date('2027-01-01T08:00:00Z')), '2027-01');

    class FailingPersistStore extends MemoryQuotaStore {
      override async persist(): Promise<void> {
        throw new Error('disk full');
      }
    }
    const store = new FailingPersistStore({ wavenet: 100 });
    await assert.rejects(() => store.consumeOrReject('wavenet', 30), /disk full/);
    assert.equal((await store.getStatus()).tiers.wavenet.usedChars, 0);
  });

  it('M14：輸入驗證（languageCode／浮點 charCount／空 imageBase64／重複 pageNumber）與 getClientIp 防偽造', async () => {
    const app = createApp({
      passcode: PASSCODE,
      quotaStore: new MemoryQuotaStore(),
      ttsClient: new GcpTtsClient(SA_KEY),
      geminiApiKey: 'test-key',
      getClientIp: () => '127.0.0.1',
    });

    const badLang = await app.request('/api/tts', {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({
        inputType: 'text', content: 'hi', voiceName: 'cmn-TW-Wavenet-A',
        languageCode: 'not-a-valid-lang-code', tier: 'wavenet',
      }),
    });
    assert.equal(badLang.status, 400);

    const floatCount = await app.request('/api/ai-clean', {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ blocks: [{ id: 'b1', preview: 'hi', charCount: 1.5 }] }),
    });
    assert.equal(floatCount.status, 400);

    const emptyImg = await app.request('/api/ai-classify', {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({ sampleText: 'hi', imageBase64: '', imageMimeType: 'image/jpeg' }),
    });
    assert.equal(emptyImg.status, 400);

    const dupPages = await app.request('/api/ai-classify-pages', {
      method: 'POST',
      headers: AUTH,
      body: JSON.stringify({
        pages: [
          { pageNumber: 1, sampleText: 'a' },
          { pageNumber: 1, sampleText: 'b' },
        ],
      }),
    });
    assert.equal(dupPages.status, 400);

    // 即使攻擊者每請求換 CF-Connecting-IP，自訂 getClientIp 仍固定同桶並觸發 429
    for (let i = 0; i < 10; i++) {
      const r = await app.request('/api/auth/verify', {
        method: 'POST',
        headers: { 'X-App-Passcode': 'wrong', 'CF-Connecting-IP': `1.1.1.${i}` },
      });
      assert.equal(r.status, 401);
    }
    const locked = await app.request('/api/auth/verify', {
      method: 'POST',
      headers: { 'X-App-Passcode': PASSCODE, 'CF-Connecting-IP': '9.9.9.9' },
    });
    assert.equal(locked.status, 429);
  });
});
