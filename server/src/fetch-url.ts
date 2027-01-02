import { HttpError } from './errors.js';

/**
 * SSRF 防護單一實作（S9）：Node 本機入口注入 DNS resolver（解析後驗 IP），
 * Worker 入口無 resolver、只驗 hostname/literal IP＋每一跳轉址重驗。
 * 殘餘風險（D-03 明示維持）：Worker 版 DNS rebinding 防護弱於本機版，
 * DoH 預解析不做（收益小且 TOCTOU 空窗仍存）；本機版亦有解析→fetch 的
 * TOCTOU 空窗。兩入口共用本檔邏輯，不得各自複製一份。
 */

export type HostResolver = (hostname: string) => Promise<string[]>;

export interface FetchUrlResult {
  finalUrl: string;
  sourceFormat: 'gdoc' | 'url';
  contentType: string;
  html: string;
}

export interface FetchUrlOptions {
  fetchFn?: typeof fetch;
  resolveHostname?: HostResolver;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 5;
const ALLOWED_CONTENT_TYPES = new Set(['text/html', 'application/xhtml+xml', 'text/plain']);
const GDOC_PERMISSION_MESSAGE =
  '無法存取此 Google Docs，請將分享權限設為『知道連結的任何人可檢視』後重試。';

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c] = nums;
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // 192.0.0.0/24 特殊用途＋192.0.2.0/24 TEST-NET-1
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 // multicast＋保留（含 240/4、255.255.255.255）
  );
}

function isBlockedIpv6(raw: string): boolean {
  const ip = raw.toLowerCase().replace(/^\[|\]$/g, '');
  if (!ip.includes(':')) return false;
  if (ip === '::' || ip === '::1') return true;
  if (/^0*:0*:0*:0*:0*:0*:0*:[01]$/.test(ip)) return true;

  // IPv4-mapped IPv6: ::ffff:127.0.0.1 or normalized ::ffff:7f00:1
  const mappedDotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mappedDotted) return isBlockedIpv4(mappedDotted[1]);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return isBlockedIpv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }

  if (ip.startsWith('64:ff9b:')) return true; // NAT64 well-known＋local-use prefix
  if (ip.startsWith('2001:db8:') || ip === '2001:db8::') return true; // documentation
  const firstHextet = ip.split(':')[0];
  if (firstHextet.length > 0 && /^[0-9a-f]{1,4}$/.test(firstHextet)) {
    const val = parseInt(firstHextet, 16);
    if ((val & 0xfe00) === 0xfc00) return true; // fc00::/7
    if ((val & 0xffc0) === 0xfe80) return true; // fe80::/10
    if ((val & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local（已棄用）
    if ((val & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  }
  return false;
}

export function isBlockedHostOrIp(host: string): boolean {
  const h = host.toLowerCase().replace(/\.+$/, '');
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === 'metadata.google.internal' ||
    h === 'metadata.goog' ||
    h.endsWith('.internal')
  ) {
    return true;
  }
  return isBlockedIpv4(h) || isBlockedIpv6(h);
}

/**
 * SSRF 防禦縱深（O1）：拒絕 URL userinfo（`https://expected@evil/` 型
 * 混淆與憑證外送）與非標準 port（僅 80/443；URL 解析器已將預設 port
 * 正規化為空字串，故明示 :80/:443 與未明示同等放行）。每一跳轉址
 * 經 assertSafeUrl 重驗時同樣適用。
 */
function assertNoUserinfoOrBadPort(url: URL): void {
  if (url.username !== '' || url.password !== '') {
    throw new HttpError(400, 'URL_BLOCKED', '網址不可包含使用者資訊（userinfo）。');
  }
  if (url.port !== '' && url.port !== '80' && url.port !== '443') {
    throw new HttpError(400, 'URL_BLOCKED', '僅允許標準 port（80/443）的網址。');
  }
}

export async function assertSafeUrl(url: URL, resolveHostname?: HostResolver): Promise<void> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HttpError(400, 'URL_BLOCKED', '僅允許 http:// 或 https:// 協定。');
  }
  assertNoUserinfoOrBadPort(url);
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (isBlockedHostOrIp(host)) {
    throw new HttpError(403, 'URL_BLOCKED', '禁止存取本機、內網或雲端中繼資料位址。');
  }
  // DNS rebinding guard (injected in Node runtime; keeps core portable)
  if (resolveHostname && !/^\d+\.\d+\.\d+\.\d+$/.test(host) && !host.includes(':')) {
    let addrs: string[];
    try {
      addrs = await resolveHostname(host);
    } catch {
      throw new HttpError(502, 'URL_FETCH_FAILED', `無法解析目標網域（${host}），請確認網址是否正確。`);
    }
    if (addrs.some((addr) => isBlockedHostOrIp(addr))) {
      throw new HttpError(403, 'URL_BLOCKED', '目標網域解析至受阻擋的內網位址。');
    }
  }
}

export function normalizeTargetUrl(rawUrl: string): { url: URL; sourceFormat: 'gdoc' | 'url' } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new HttpError(400, 'INVALID_INPUT', '網址格式無效。');
  }
  // O1：gdoc 正規化會重組 URL，先在原始 URL 驗 userinfo/port，避免被洗掉
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    assertNoUserinfoOrBadPort(parsed);
  }
  if (parsed.hostname === 'docs.google.com') {
    const match = /^\/document\/d\/([a-zA-Z0-9_-]+)/.exec(parsed.pathname);
    if (match) {
      return {
        url: new URL(`https://docs.google.com/document/d/${match[1]}/export?format=html`),
        sourceFormat: 'gdoc',
      };
    }
  }
  return { url: parsed, sourceFormat: 'url' };
}

async function readBodyWithLimit(res: Response, maxBytes: number): Promise<Uint8Array> {
  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel();
      throw new HttpError(400, 'URL_FETCH_FAILED', '網頁回應大小超過 5 MB 上限。');
    }
  }
  if (!res.body) return new Uint8Array(0);

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new HttpError(400, 'URL_FETCH_FAILED', '網頁回應大小超過 5 MB 上限。');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function decodeHtml(bytes: Uint8Array, contentType: string): string {
  const headerMatch = /charset\s*=\s*["']?([a-zA-Z0-9_-]+)/i.exec(contentType);
  let label = headerMatch?.[1]?.toLowerCase();
  if (!label) {
    const head = new TextDecoder('latin1').decode(bytes.subarray(0, 2048));
    const metaMatch = /<meta[^>]+charset\s*=\s*["']?([a-zA-Z0-9_-]+)/i.exec(head);
    label = metaMatch?.[1]?.toLowerCase() ?? 'utf-8';
  }
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

export async function fetchPublicUrl(
  rawUrl: string,
  options: FetchUrlOptions = {}
): Promise<FetchUrlResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

  const { url: initialUrl, sourceFormat } = normalizeTargetUrl(rawUrl);
  let currentUrl = initialUrl;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    for (let redirects = 0; redirects <= maxRedirects; redirects++) {
      await assertSafeUrl(currentUrl, options.resolveHostname);

      let res: Response;
      try {
        res = await fetchFn(currentUrl.toString(), {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9',
            'User-Agent': 'TextReaderPWA/1.0',
          },
        });
      } catch (err) {
        if (controller.signal.aborted) {
          throw new HttpError(502, 'URL_FETCH_FAILED', '抓取網頁逾時（超過 10 秒）。');
        }
        // 上游錯誤消毒（S9）：細節只進 server log
        console.error('[fetch-url]', err instanceof Error ? err.message : String(err));
        throw new HttpError(502, 'URL_FETCH_FAILED', '抓取網頁失敗，請確認網址後重試。');
      }

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await res.body?.cancel();
        if (!location) {
          throw new HttpError(502, 'URL_FETCH_FAILED', '遠端轉址缺少 Location 標頭。');
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw new HttpError(400, 'URL_BLOCKED', '遠端轉址網址格式無效。');
        }
        if (sourceFormat === 'gdoc' && nextUrl.hostname === 'accounts.google.com') {
          throw new HttpError(403, 'URL_FETCH_FAILED', GDOC_PERMISSION_MESSAGE);
        }
        if (redirects === maxRedirects) {
          throw new HttpError(502, 'URL_FETCH_FAILED', '轉址次數超過上限（5 次）。');
        }
        currentUrl = nextUrl;
        continue;
      }

      if (sourceFormat === 'gdoc' && (res.status === 401 || res.status === 403)) {
        await res.body?.cancel();
        throw new HttpError(403, 'URL_FETCH_FAILED', GDOC_PERMISSION_MESSAGE);
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new HttpError(502, 'URL_FETCH_FAILED', `遠端網頁回應異常（HTTP ${res.status}）。`);
      }

      const contentType = res.headers.get('content-type') ?? '';
      const mimeType = contentType.split(';')[0].trim().toLowerCase();
      if (!ALLOWED_CONTENT_TYPES.has(mimeType)) {
        await res.body?.cancel();
        throw new HttpError(
          400,
          'URL_FETCH_FAILED',
          `不支援的內容類型：${mimeType || '未知'}（僅接受 text/html、application/xhtml+xml、text/plain）。`
        );
      }

      const bytes = await readBodyWithLimit(res, maxBytes);
      return {
        finalUrl: currentUrl.toString(),
        sourceFormat,
        contentType,
        html: decodeHtml(bytes, contentType),
      };
    }

    throw new HttpError(502, 'URL_FETCH_FAILED', '轉址次數超過上限（5 次）。');
  } finally {
    clearTimeout(timer);
  }
}
