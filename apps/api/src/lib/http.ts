import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const dnsSafetyCache = new Map<string, { expiresAt: number; safe: boolean }>();
const DNS_CACHE_TTL_MS = 5 * 60 * 1000;

export async function sleep(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fetchWithRetry(
  input: RequestInfo | URL,
  init: RequestInit & {
    timeoutMs?: number;
    retries?: number;
    maxRedirects?: number;
    allowPrivateHosts?: boolean;
  } = {},
): Promise<Response> {
  const retries = init.retries ?? 2;
  const timeoutMs = init.timeoutMs ?? 10_000;
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error(`Timeout after ${timeoutMs}ms`)), timeoutMs);
    try {
      const response = await fetchWithSafeRedirects(input, {
        ...init,
        signal: controller.signal,
      });
      if (response.ok) {
        return response;
      }
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        return response;
      }
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    } finally {
      clearTimeout(timeout);
    }
    if (attempt < retries) {
      await sleep(300 * (attempt + 1));
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Request failed');
}

async function fetchWithSafeRedirects(
  input: RequestInfo | URL,
  init: RequestInit & { maxRedirects?: number; allowPrivateHosts?: boolean } = {},
): Promise<Response> {
  const maxRedirects = init.maxRedirects ?? 3;
  const url = toUrl(input);
  await assertSafeOutboundUrl(url, { allowPrivateHosts: init.allowPrivateHosts });

  let currentUrl = url;
  for (let redirects = 0; redirects <= maxRedirects; redirects++) {
    await assertSafeOutboundUrl(currentUrl, { allowPrivateHosts: init.allowPrivateHosts });
    const response = await fetch(currentUrl, { ...init, redirect: 'manual' });
    if (!isRedirectStatus(response.status)) {
      return response;
    }
    const location = response.headers.get('location');
    if (!location) {
      return response;
    }
    currentUrl = new URL(location, currentUrl);
  }

  throw new Error('Too many redirects');
}

function isRedirectStatus(status: number) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function toUrl(input: RequestInfo | URL): URL {
  if (input instanceof URL) return input;
  if (typeof input === 'string') return new URL(input);
  throw new Error('Unsupported request input type');
}

export async function assertSafeOutboundUrl(
  input: string | URL,
  opts: { allowPrivateHosts?: boolean } = {},
): Promise<void> {
  const url = input instanceof URL ? input : new URL(input);
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error(`Unsupported URL protocol: ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new Error('URLs with embedded credentials are not allowed');
  }
  if (!opts.allowPrivateHosts) {
    await assertHostIsPublic(url.hostname);
  }
}

async function assertHostIsPublic(hostname: string): Promise<void> {
  const normalized = hostname.trim().toLowerCase();
  if (!normalized) throw new Error('Invalid URL hostname');
  if (normalized === 'localhost' || normalized.endsWith('.localhost') || normalized.endsWith('.local')) {
    throw new Error('Private/local addresses are not allowed');
  }

  const cached = dnsSafetyCache.get(normalized);
  const now = Date.now();
  if (cached && cached.expiresAt > now) {
    if (!cached.safe) throw new Error('Private/non-public address is not allowed');
    return;
  }

  let safe = true;
  if (isIP(normalized)) {
    safe = !isPrivateOrReservedIp(normalized);
  } else {
    const results = await lookup(normalized, { all: true, verbatim: true });
    if (!results.length) throw new Error('Could not resolve hostname');
    safe = results.every((r) => !isPrivateOrReservedIp(r.address));
  }

  dnsSafetyCache.set(normalized, { safe, expiresAt: now + DNS_CACHE_TTL_MS });
  if (!safe) {
    throw new Error('Private/non-public address is not allowed');
  }
}

function isPrivateOrReservedIp(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return isPrivateOrReservedIPv4(address);
  if (version === 6) return isPrivateOrReservedIPv6(address);
  return true;
}

function isPrivateOrReservedIPv4(address: string): boolean {
  const parts = address.split('.').map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast/reserved
  return false;
}

function isPrivateOrReservedIPv6(address: string): boolean {
  const normalized = address.toLowerCase();
  if (normalized === '::1' || normalized === '::') return true;
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // unique local
  if (normalized.startsWith('fe80:')) return true; // link-local
  if (normalized.startsWith('ff')) return true; // multicast
  return false;
}

export async function readResponseBufferLimited(response: Response, maxBytes: number): Promise<Buffer> {
  const contentLength = response.headers.get('content-length');
  if (contentLength) {
    const parsed = Number.parseInt(contentLength, 10);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      throw new Error(`Remote file too large (${parsed} bytes > ${maxBytes})`);
    }
  }

  const arrayBuffer = await response.arrayBuffer();
  if (arrayBuffer.byteLength > maxBytes) {
    throw new Error(`Remote file too large (${arrayBuffer.byteLength} bytes > ${maxBytes})`);
  }
  return Buffer.from(arrayBuffer);
}

export function guessMimeTypeFromUrl(url: string): string {
  const lower = url.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  return 'application/octet-stream';
}

export function redactUrlSecrets(input: string | null | undefined): string | null | undefined {
  if (!input) return input;
  try {
    const url = new URL(input);
    ['key', 'api_key', 'token', 'access_token', 'signature'].forEach((param) => {
      if (url.searchParams.has(param)) {
        url.searchParams.set(param, 'REDACTED');
      }
    });
    return url.toString();
  } catch {
    return input;
  }
}
