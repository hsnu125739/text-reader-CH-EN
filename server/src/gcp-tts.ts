import type { TtsLanguageCode, VoiceTier } from '@reader/shared';
import { resolveVoiceTier } from '@reader/shared/contract';
import { HttpError, upstreamFetchError } from './errors.js';

export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export interface VoiceInfo {
  name: string;
  languageCode: TtsLanguageCode;
  tier: VoiceTier;
  ssmlGender: string;
}

export interface VoicesResponse {
  voices: VoiceInfo[];
  source: 'gcp' | 'fallback';
}

export interface TtsSynthesizeRequest {
  inputType: 'ssml' | 'text';
  content: string;
  voiceName: string;
  languageCode: string;
  tier: VoiceTier;
}

const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const TTS_ENDPOINT = 'https://texttospeech.googleapis.com/v1/text:synthesize';
const VOICES_ENDPOINT = 'https://texttospeech.googleapis.com/v1/voices';
const VOICES_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_RETRY_SSML_BYTES = 5000;
const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;
const NO_SPLIT_TAGS = new Set(['phoneme', 'sub', 'say-as']);
const RETRY_BREAK_TAG = '<break time="1ms"/>';
const encoder = new TextEncoder();

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function extractGcpErrorMessage(detail: string): string {
  try {
    const parsed = JSON.parse(detail) as { error?: { message?: unknown } };
    if (typeof parsed?.error?.message === 'string' && parsed.error.message.trim().length > 0) {
      return parsed.error.message.trim().slice(0, 500);
    }
  } catch {
    // 非 JSON 回應時直接回傳原始片段
  }
  return detail.trim().slice(0, 300);
}

/**
 * 上游錯誤消毒（S9）：細節只進 server log，對外只回通用訊息＋HTTP 狀態，
 * 不洩漏 Gemini/GCP 回應片段。
 */
function upstreamError(context: string, status: number, detail: string): HttpError {
  console.error(`[upstream] ${context} HTTP ${status}: ${detail.slice(0, 500)}`);
  return new HttpError(502, 'UPSTREAM_ERROR', `${context}失敗（HTTP ${status}），請稍後再試。`);
}

function isSentenceTooLongError(status: number, message: string): boolean {
  return status === 400 && message.includes('sentences that are too long');
}

/** 避開 XML 實體與 surrogate pair 找出安全的切分上限（字元索引）。 */
function findSafeCutLimit(text: string, maxBytes: number): number {
  let bytes = 0;
  let cut = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const charBytes = encoder.encode(text.slice(i, i + step)).byteLength;
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    cut = i + step;
    i += step;
  }
  if (cut === 0) {
    const cp = text.codePointAt(0)!;
    cut = cp > 0xffff ? 2 : 1;
  }
  // 不切在 XML 實體（如 &amp;）中間
  const amp = text.lastIndexOf('&', cut - 1);
  if (amp !== -1) {
    const semi = text.indexOf(';', amp);
    if (semi >= cut) return amp > 0 ? amp : semi + 1;
  }
  return cut;
}

function chooseBreakPoint(text: string, maxBytes: number): number {
  const limit = findSafeCutLimit(text, maxBytes);
  if (limit >= text.length) return text.length;
  const minPos = Math.floor(limit * 0.4);
  for (let i = limit; i >= minPos; i--) {
    const ch = text[i - 1];
    if (ch === '，' || ch === '、' || ch === '；' || ch === '：' || ch === ',' || ch === ';' || ch === ':') {
      return i;
    }
  }
  for (let i = limit; i >= minPos; i--) {
    if (/\s/.test(text[i - 1])) return i;
  }
  return limit;
}

function isBoundaryResetChar(ch: string): boolean {
  return ch === '。' || ch === '！' || ch === '？' || ch === '!' || ch === '?' || ch === '.';
}

/**
 * 僅於 GCP 回報 sentences that are too long 時呼叫：
 * 在長子句邊界插入 `<break time="1ms"/>` 重置 Chirp 3: HD 等聲線的內部句長計數，
 * 避開 `<phoneme>` / `<sub>` / `<say-as>` 內部與 XML 實體。
 */
export function insertSentenceBreaksForRetry(req: TtsSynthesizeRequest): string | null {
  const ssml =
    req.inputType === 'ssml'
      ? req.content
      : `<speak>${escapeXml(req.content)}</speak>`;
  const isCjk = req.languageCode.startsWith('cmn-') || CJK_RE.test(ssml);
  // 實測 cmn-CN-Chirp3-HD 上限 201 bytes（67 中文字）、en-US-Chirp3-HD ~500-700 bytes，留安全餘裕。
  const maxBytes = isCjk ? 160 : 350;

  const tokens = ssml.split(/(<[^>]+>)/g);
  const out: string[] = [];
  let protectedDepth = 0;
  let runningBytes = 0;
  let inserted = 0;

  for (const token of tokens) {
    if (!token) continue;
    if (token.startsWith('<')) {
      const match = token.match(/^<\s*(\/?)\s*([a-zA-Z0-9_-]+)/);
      if (match) {
        const isClosing = match[1] === '/';
        const tag = match[2].toLowerCase();
        if (NO_SPLIT_TAGS.has(tag)) {
          if (isClosing) {
            protectedDepth = Math.max(0, protectedDepth - 1);
          } else if (!token.endsWith('/>')) {
            protectedDepth++;
          }
        } else if (tag === 'break') {
          runningBytes = 0;
        }
      }
      out.push(token);
      continue;
    }

    if (protectedDepth > 0) {
      runningBytes += encoder.encode(token).byteLength;
      out.push(token);
      continue;
    }

    let remaining = token;
    while (remaining.length > 0) {
      // 以最後一個可視句末標點重設計數（注意 ； 不會重置 Chirp 3: HD）
      const remBytes = encoder.encode(remaining).byteLength;
      if (runningBytes + remBytes <= maxBytes) {
        let lastReset = -1;
        for (let i = 0; i < remaining.length; i++) {
          if (isBoundaryResetChar(remaining[i])) lastReset = i;
        }
        runningBytes =
          lastReset >= 0
            ? encoder.encode(remaining.slice(lastReset + 1)).byteLength
            : runningBytes + remBytes;
        out.push(remaining);
        break;
      }

      const budget = Math.max(1, maxBytes - runningBytes);
      // 若前段已有內容且剩餘預算過少，先在當前邊界插 break，避免硬切在開頭
      if (runningBytes > 0 && budget < Math.floor(maxBytes * 0.25)) {
        out.push(RETRY_BREAK_TAG);
        inserted++;
        runningBytes = 0;
        continue;
      }

      const cut = chooseBreakPoint(remaining, budget);
      const head = remaining.slice(0, cut);
      const tail = remaining.slice(cut);

      let lastReset = -1;
      for (let i = 0; i < head.length; i++) {
        if (isBoundaryResetChar(head[i])) lastReset = i;
      }
      if (lastReset >= 0) {
        const afterReset = encoder.encode(head.slice(lastReset + 1)).byteLength;
        const tailBytes = encoder.encode(tail).byteLength;
        if (afterReset + tailBytes <= maxBytes) {
          out.push(remaining);
          runningBytes = afterReset + tailBytes;
          break;
        }
      }

      out.push(head);
      remaining = tail;
      if (remaining.length > 0) {
        out.push(RETRY_BREAK_TAG);
        inserted++;
        runningBytes = 0;
      } else {
        runningBytes = lastReset >= 0 ? encoder.encode(head.slice(lastReset + 1)).byteLength : runningBytes + encoder.encode(head).byteLength;
      }
    }
  }

  if (inserted === 0) return null;
  const result = out.join('');
  return encoder.encode(result).byteLength <= MAX_RETRY_SSML_BYTES ? result : null;
}

const LANG_ORDER: Record<TtsLanguageCode, number> = {
  'cmn-TW': 0,
  'cmn-CN': 1,
  'en-US': 2,
};

export const DEFAULT_VOICES: readonly VoiceInfo[] = [
  { name: 'cmn-TW-Wavenet-A', languageCode: 'cmn-TW', tier: 'wavenet', ssmlGender: 'FEMALE' },
  { name: 'cmn-TW-Wavenet-B', languageCode: 'cmn-TW', tier: 'wavenet', ssmlGender: 'MALE' },
  { name: 'cmn-TW-Wavenet-C', languageCode: 'cmn-TW', tier: 'wavenet', ssmlGender: 'MALE' },
  { name: 'cmn-CN-Wavenet-A', languageCode: 'cmn-CN', tier: 'wavenet', ssmlGender: 'FEMALE' },
  { name: 'cmn-CN-Wavenet-B', languageCode: 'cmn-CN', tier: 'wavenet', ssmlGender: 'MALE' },
  { name: 'cmn-CN-Wavenet-C', languageCode: 'cmn-CN', tier: 'wavenet', ssmlGender: 'MALE' },
  { name: 'cmn-CN-Wavenet-D', languageCode: 'cmn-CN', tier: 'wavenet', ssmlGender: 'FEMALE' },
  { name: 'en-US-Wavenet-D', languageCode: 'en-US', tier: 'wavenet', ssmlGender: 'MALE' },
  { name: 'en-US-Wavenet-F', languageCode: 'en-US', tier: 'wavenet', ssmlGender: 'FEMALE' },
  { name: 'en-US-Neural2-C', languageCode: 'en-US', tier: 'neural2', ssmlGender: 'FEMALE' },
  { name: 'en-US-Neural2-D', languageCode: 'en-US', tier: 'neural2', ssmlGender: 'MALE' },
];

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function pemToDer(pem: string): ArrayBuffer {
  const stripped = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');
  const bytes = base64ToBytes(stripped);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/**
 * Strip unsupported SSML pitch attributes for Chirp 3: HD voices.
 * Unwraps empty <prosody> tags so Google TTS never rejects leftover attributes.
 */
export function sanitizeSsmlForTier(content: string, tier: VoiceTier): string {
  if (tier !== 'chirp3_hd') return content;
  const cleaned = content.replace(
    /<prosody\b([^>]*)>([\s\S]*?)<\/prosody>/gi,
    (_full, attrs: string, inner: string) => {
      const nextAttrs = attrs.replace(/\s+pitch\s*=\s*(?:"[^"]*"|'[^']*')/gi, '').trim();
      return nextAttrs.length > 0 ? `<prosody ${nextAttrs}>${inner}</prosody>` : inner;
    }
  );
  return cleaned;
}

// 聲線→tier 判定與前端共用 shared/contract 的 resolveVoiceTier（S9 單一真相）

export function parseServiceAccountKey(jsonStr: string | undefined): ServiceAccountKey | undefined {
  if (!jsonStr || jsonStr.trim() === '') return undefined;
  const parsed = JSON.parse(jsonStr) as Partial<ServiceAccountKey>;
  if (!parsed.client_email || !parsed.private_key) {
    throw new Error('GCP_SA_KEY_JSON 缺少必要的 client_email 或 private_key 欄位。');
  }
  return {
    client_email: parsed.client_email,
    private_key: parsed.private_key,
    token_uri: parsed.token_uri || DEFAULT_TOKEN_URI,
  };
}

export class GcpTtsClient {
  private cachedToken: { value: string; expiresAtMs: number } | null = null;
  private tokenInFlight: Promise<string> | null = null;
  private cachedVoices: { value: VoiceInfo[]; expiresAtMs: number } | null = null;
  private importedKey: Promise<CryptoKey> | null = null;

  constructor(
    private readonly saKey: ServiceAccountKey | undefined,
    private readonly fetchFn: typeof fetch = (...args) => fetch(...args),
    private readonly nowMs: () => number = () => Date.now()
  ) {}

  isConfigured(): boolean {
    return this.saKey !== undefined;
  }

  private getSigningKey(): Promise<CryptoKey> {
    if (!this.importedKey) {
      if (!this.saKey) throw new HttpError(500, 'CONFIG_MISSING', '尚未設定 GCP Service Account 金鑰。');
      const der = pemToDer(this.saKey.private_key);
      this.importedKey = crypto.subtle.importKey(
        'pkcs8',
        der,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['sign']
      );
    }
    return this.importedKey;
  }

  private async getAccessToken(): Promise<string> {
    if (!this.saKey) {
      throw new HttpError(500, 'CONFIG_MISSING', '尚未設定 GCP Cloud TTS 憑證（GCP_SA_KEY_PATH / GCP_SA_KEY_JSON）。');
    }
    const now = this.nowMs();
    if (this.cachedToken && now < this.cachedToken.expiresAtMs - 60_000) {
      return this.cachedToken.value;
    }
    if (this.tokenInFlight) return this.tokenInFlight;

    this.tokenInFlight = (async () => {
      const iat = Math.floor(now / 1000);
      const tokenUri = this.saKey!.token_uri ?? DEFAULT_TOKEN_URI;
      const header = base64UrlEncode(encoder.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
      const claim = base64UrlEncode(
        encoder.encode(
          JSON.stringify({
            iss: this.saKey!.client_email,
            scope: 'https://www.googleapis.com/auth/cloud-platform',
            aud: tokenUri,
            iat,
            exp: iat + 3600,
          })
        )
      );
      const unsigned = `${header}.${claim}`;
      const key = await this.getSigningKey();
      const sigBuf = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(unsigned));
      const jwt = `${unsigned}.${base64UrlEncode(new Uint8Array(sigBuf))}`;

      const doFetch = this.fetchFn;
      let res: Response;
      try {
        res = await doFetch(tokenUri, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${encodeURIComponent(jwt)}`,
          signal: AbortSignal.timeout(10_000),
        });
      } catch (err) {
        // O1：逾時 504、網路錯誤 502
        throw upstreamFetchError('GCP OAuth 換發權杖', err);
      }
      if (!res.ok) {
        throw upstreamError('GCP OAuth 換發權杖', res.status, await res.text());
      }
      const data = (await res.json().catch(() => {
        throw new HttpError(502, 'UPSTREAM_ERROR', 'GCP OAuth 回應格式無效。');
      })) as { access_token?: string; expires_in?: number };
      if (!data.access_token) {
        throw new HttpError(502, 'UPSTREAM_ERROR', 'GCP OAuth 回應缺少 access_token。');
      }
      this.cachedToken = {
        value: data.access_token,
        expiresAtMs: this.nowMs() + (data.expires_in ?? 3600) * 1000,
      };
      return data.access_token;
    })().finally(() => {
      this.tokenInFlight = null;
    });

    return this.tokenInFlight;
  }

  private async callSynthesize(
    token: string,
    inputType: 'ssml' | 'text',
    content: string,
    voiceName: string,
    languageCode: string
  ): Promise<{ ok: true; audio: Uint8Array } | { ok: false; status: number; message: string }> {
    const body = {
      input: inputType === 'ssml' ? { ssml: content } : { text: content },
      voice: {
        languageCode,
        name: voiceName,
      },
      audioConfig: {
        audioEncoding: 'MP3',
        sampleRateHertz: 24000,
      },
    };

    const doFetch = this.fetchFn;
    let res: Response;
    try {
      res = await doFetch(TTS_ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      // O1：逾時 504、網路錯誤 502（呼叫端退款路徑照常觸發）
      throw upstreamFetchError('GCP Cloud TTS 合成', err);
    }

    if (!res.ok) {
      const detail = await res.text();
      return { ok: false, status: res.status, message: extractGcpErrorMessage(detail) };
    }

    const data = (await res.json().catch(() => {
      throw new HttpError(502, 'UPSTREAM_ERROR', 'GCP Cloud TTS 回應格式無效。');
    })) as { audioContent?: string };
    if (!data.audioContent) {
      throw new HttpError(502, 'UPSTREAM_ERROR', 'GCP Cloud TTS 回應缺少 audioContent。');
    }
    return { ok: true, audio: base64ToBytes(data.audioContent) };
  }

  /**
   * 回傳音訊與重試額外字數：句長重試插入的 break 標籤（及 text→SSML 包裝）
   * 使實際送出內容變長，呼叫端須補扣差額（S9），不得默默吸收。
   */
  async synthesize(
    req: TtsSynthesizeRequest
  ): Promise<{ audio: Uint8Array; retryExtraChars: number }> {
    const token = await this.getAccessToken();
    const first = await this.callSynthesize(
      token,
      req.inputType,
      req.content,
      req.voiceName,
      req.languageCode
    );
    if (first.ok) return { audio: first.audio, retryExtraChars: 0 };

    if (isSentenceTooLongError(first.status, first.message)) {
      const retrySsml = insertSentenceBreaksForRetry(req);
      if (retrySsml !== null) {
        const retried = await this.callSynthesize(
          token,
          'ssml',
          retrySsml,
          req.voiceName,
          req.languageCode
        );
        if (retried.ok) {
          return {
            audio: retried.audio,
            retryExtraChars: Math.max(0, [...retrySsml].length - [...req.content].length),
          };
        }
        throw upstreamError('GCP Cloud TTS 合成', retried.status, retried.message);
      }
    }

    throw upstreamError('GCP Cloud TTS 合成', first.status, first.message);
  }

  async listVoices(): Promise<VoicesResponse> {
    if (!this.isConfigured()) {
      return { voices: [...DEFAULT_VOICES], source: 'fallback' };
    }
    const now = this.nowMs();
    if (this.cachedVoices && now < this.cachedVoices.expiresAtMs) {
      return { voices: this.cachedVoices.value, source: 'gcp' };
    }

    const token = await this.getAccessToken();
    const doFetch = this.fetchFn;
    let res: Response;
    try {
      res = await doFetch(VOICES_ENDPOINT, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      // O1：逾時 504、網路錯誤 502
      throw upstreamFetchError('取得 GCP 聲線清單', err);
    }
    if (!res.ok) {
      throw upstreamError('取得 GCP 聲線清單', res.status, await res.text());
    }

    const data = (await res.json().catch(() => {
      throw new HttpError(502, 'UPSTREAM_ERROR', 'GCP 聲線清單回應格式無效。');
    })) as {
      voices?: Array<{ name: string; languageCodes?: string[]; ssmlGender?: string }>;
    };
    const filtered: VoiceInfo[] = [];
    for (const v of data.voices ?? []) {
      const tier = resolveVoiceTier(v.name);
      if (!tier) continue;
      const lang = v.languageCodes?.find(
        (l) => l === 'cmn-TW' || l === 'cmn-CN' || l === 'en-US'
      ) as TtsLanguageCode | undefined;
      if (!lang) continue;
      filtered.push({
        name: v.name,
        languageCode: lang,
        tier,
        ssmlGender: v.ssmlGender ?? 'NEUTRAL',
      });
    }
    filtered.sort(
      (a, b) =>
        LANG_ORDER[a.languageCode] - LANG_ORDER[b.languageCode] ||
        a.name.localeCompare(b.name)
    );
    this.cachedVoices = { value: filtered, expiresAtMs: now + VOICES_CACHE_TTL_MS };
    return { voices: filtered, source: 'gcp' };
  }
}
