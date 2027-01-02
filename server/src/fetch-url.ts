import type { FetchUrlResponse } from '@reader/shared/contract';
import { HttpError } from './errors.js';

/**
 * SSRF 防護單一實作（S9）：Node 本機入口注入 DNS resolver（解析後驗 IP），
 * Worker 入口無 resolver、只驗 hostname/literal IP＋每一跳轉址重驗。
 * 殘餘風險（D-03 明示維持）：Worker 版 DNS rebinding 防護弱於本機版，
 * DoH 預解析不做（收益小且 TOCTOU 空窗仍存）；本機版亦有解析→fetch 的
 * TOCTOU 空窗。兩入口共用本檔邏輯，不得各自複製一份。
 */

export type HostResolver = (hostname: string) => Promise<string[]>;

export type FetchUrlResult = FetchUrlResponse;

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

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [nums[0], nums[1], nums[2], nums[3]];
}

function parseIpv6(raw: string): Uint16Array | null {
  const stripped = raw.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!stripped.includes(':')) return null;

  let working = stripped;
  const lastColon = working.lastIndexOf(':');
  const tail = working.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dblIdx = working.indexOf('::');
  if (dblIdx !== -1 && working.indexOf('::', dblIdx + 2) !== -1) return null;

  let left: string[];
  let right: string[];
  if (dblIdx === -1) {
    left = working.split(':');
    right = [];
    if (left.length !== 8) return null;
  } else {
    const leftRaw = working.slice(0, dblIdx);
    const rightRaw = working.slice(dblIdx + 2);
    left = leftRaw ? leftRaw.split(':') : [];
    right = rightRaw ? rightRaw.split(':') : [];
    if (left.length + right.length >= 8) return null;
  }

  const out = new Uint16Array(8);
  for (let i = 0; i < left.length; i++) {
    if (!/^[0-9a-f]{1,4}$/.test(left[i])) return null;
    out[i] = parseInt(left[i], 16);
  }
  const rightStart = 8 - right.length;
  for (let i = 0; i < right.length; i++) {
    if (!/^[0-9a-f]{1,4}$/.test(right[i])) return null;
    out[rightStart + i] = parseInt(right[i], 16);
  }
  return out;
}

function isBlockedIpv6(raw: string): boolean {
  const h = parseIpv6(raw);
  if (!h) return false;
  const zeroPrefix = (count: number): boolean => {
    for (let i = 0; i < count; i++) if (h[i] !== 0) return false;
    return true;
  };
  const embeddedIpv4 = (hiIdx: number, loIdx: number): string =>
    `${h[hiIdx] >> 8}.${h[hiIdx] & 0xff}.${h[loIdx] >> 8}.${h[loIdx] & 0xff}`;

  if (zeroPrefix(6)) return true; // ::/96（含 ::、::1、已棄用 IPv4-compatible）
  if (zeroPrefix(5) && h[5] === 0xffff) return isBlockedIpv4(embeddedIpv4(6, 7)); // ::ffff:0:0/96
  if (zeroPrefix(4) && h[4] === 0xffff && h[5] === 0) return isBlockedIpv4(embeddedIpv4(6, 7)); // ::ffff:0:0:0/96
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return true; // 64:ff9b::/96 NAT64 well-known
  }
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return true; // 64:ff9b:1::/48 NAT64 local-use
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true; // 100::/64 discard
  if (h[0] === 0x2001 && h[1] === 0x0000) return true; // 2001::/32 Teredo
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true; // 2001:db8::/32 documentation
  if (h[0] === 0x2002) return isBlockedIpv4(embeddedIpv4(1, 2)); // 2002::/16 6to4
  if ((h[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((h[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((h[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
  if ((h[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

export function isBlockedHostOrIp(host: string): boolean {
  const h = host.toLowerCase().replace(/\.+$/, '');
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h === 'home.arpa' ||
    h.endsWith('.home.arpa') ||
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
    if (addrs.length === 0) {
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
  // O1：協定與 userinfo/port 皆先於 gdoc 正規化驗證，避免非 http(s) 或異常欄位被洗掉
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, 'URL_BLOCKED', '僅允許 http:// 或 https:// 協定。');
  }
  assertNoUserinfoOrBadPort(parsed);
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

function formatSizeLimit(maxBytes: number): string {
  const mb = maxBytes / (1024 * 1024);
  if (mb >= 1 && Number.isInteger(mb)) return `${mb} MB`;
  return `${maxBytes} bytes`;
}

async function readBodyWithLimit(res: Response, maxBytes: number): Promise<Uint8Array> {
  const limitLabel = formatSizeLimit(maxBytes);
  const contentLengthHeader = res.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel();
      throw new HttpError(400, 'URL_FETCH_FAILED', `網頁回應大小超過 ${limitLabel} 上限。`);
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
        throw new HttpError(400, 'URL_FETCH_FAILED', `網頁回應大小超過 ${limitLabel} 上限。`);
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

      let bytes: Uint8Array;
      try {
        bytes = await readBodyWithLimit(res, maxBytes);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        if (controller.signal.aborted) {
          throw new HttpError(502, 'URL_FETCH_FAILED', '抓取網頁逾時（超過 10 秒）。');
        }
        console.error('[fetch-url.body]', err instanceof Error ? err.message : String(err));
        throw new HttpError(502, 'URL_FETCH_FAILED', '讀取網頁回應失敗，請稍後重試。');
      }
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
