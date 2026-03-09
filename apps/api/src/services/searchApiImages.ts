import { getEnv } from '../env.js';
import { fetchWithRetry } from '../lib/http.js';
import { extractDomain, normalizeHttpUrl } from './fast-generation.js';

export type ImageCandidate = {
  originalUrl: string;
  thumbnailUrl?: string;
  sourceTitle?: string;
  sourceLink?: string;
  width?: number;
  height?: number;
  provider: 'searchapi' | 'scrape';
};

const SEARCHAPI_TIMEOUT_MS = 3_500;

export async function fetchSearchApiImagesForWebsite(input: {
  websiteUrl: string;
  companyName?: string;
}): Promise<ImageCandidate[]> {
  const apiKey = getEnv().SEARCHAPI_API_KEY?.trim();
  if (!apiKey) return [];

  const normalized = normalizeHttpUrl(input.websiteUrl);
  const domain = extractDomain(normalized);
  const query = buildBrandQuery({ websiteUrl: normalized, companyName: input.companyName });
  if (!query) return [];

  const requestUrl = new URL('https://www.searchapi.io/api/v1/search');
  requestUrl.searchParams.set('engine', 'google_images');
  requestUrl.searchParams.set('q', query);
  requestUrl.searchParams.set('api_key', apiKey);

  const response = await fetchWithRetry(requestUrl.toString(), {
    timeoutMs: SEARCHAPI_TIMEOUT_MS,
    retries: 0,
  });
  if (!response.ok) {
    throw new Error(`SearchApi HTTP ${response.status}`);
  }

  const json = (await response.json()) as Record<string, unknown>;
  const rawResults = readImageRows(json);
  const candidates: ImageCandidate[] = [];

  for (const item of rawResults) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const originalUrl = pickImageUrl(row);
    if (!originalUrl || !/^https?:\/\//i.test(originalUrl)) continue;
    if (shouldRejectImageRow(originalUrl, row)) continue;
    if (isLikelyUnsafeImageUrl(originalUrl)) continue;

    const candidate: ImageCandidate = {
      originalUrl,
      thumbnailUrl: pickString(row, ['thumbnail', 'thumbnail_url', 'thumbnail_image']) || undefined,
      sourceTitle: pickString(row, ['title', 'source', 'domain']) || undefined,
      sourceLink: pickString(row, ['link', 'source_link', 'source']) || undefined,
      width: pickNumber(row, ['width', 'image_width', 'original_width']),
      height: pickNumber(row, ['height', 'image_height', 'original_height']),
      provider: 'searchapi',
    };
    candidates.push(candidate);
    if (candidates.length >= 6) break;
  }

  // If query was too broad and we only got garbage, give one more constrained attempt.
  if (candidates.length < 4 && domain) {
    const retryUrl = new URL('https://www.searchapi.io/api/v1/search');
    retryUrl.searchParams.set('engine', 'google_images');
    retryUrl.searchParams.set('q', `${query} site:${domain}`);
    retryUrl.searchParams.set('api_key', apiKey);
    const retryRes = await fetchWithRetry(retryUrl.toString(), {
      timeoutMs: SEARCHAPI_TIMEOUT_MS,
      retries: 0,
    }).catch(() => null);
    if (retryRes?.ok) {
      const retryJson = (await retryRes.json()) as Record<string, unknown>;
      const retryRows = readImageRows(retryJson);
      for (const item of retryRows) {
        if (candidates.length >= 6) break;
        if (!item || typeof item !== 'object') continue;
        const row = item as Record<string, unknown>;
        const originalUrl = pickImageUrl(row);
        if (!originalUrl || !/^https?:\/\//i.test(originalUrl)) continue;
        if (shouldRejectImageRow(originalUrl, row)) continue;
        if (isLikelyUnsafeImageUrl(originalUrl)) continue;
        candidates.push({
          originalUrl,
          thumbnailUrl: pickString(row, ['thumbnail', 'thumbnail_url', 'thumbnail_image']) || undefined,
          sourceTitle: pickString(row, ['title', 'source', 'domain']) || undefined,
          sourceLink: pickString(row, ['link', 'source_link', 'source']) || undefined,
          width: pickNumber(row, ['width', 'image_width', 'original_width']),
          height: pickNumber(row, ['height', 'image_height', 'original_height']),
          provider: 'searchapi',
        });
      }
    }
  }

  return candidates.slice(0, 6);
}

export function buildBrandQuery(input: { websiteUrl: string; companyName?: string }): string {
  const fromCompany = cleanBrandText(input.companyName ?? '');
  if (fromCompany) return fromCompany;

  const hostname = extractDomain(input.websiteUrl).replace(/^www\./i, '');
  const root = hostname.split('.')[0] || hostname;
  if (!root) return hostname;
  return cleanBrandText(root.replace(/[-_]+/g, ' ')) || hostname;
}

function cleanBrandText(value: string): string {
  return String(value || '')
    .replace(/https?:\/\//gi, ' ')
    .replace(/[^\p{L}\p{N}\s.-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function shouldRejectImageRow(url: string, row: Record<string, unknown>): boolean {
  const lower = url.toLowerCase();
  if (/(\.svg|\.gif)(\?|$)/i.test(lower)) return true;
  if (/(sprite|pixel|tracking|spacer)/i.test(lower)) return true;

  const width = pickNumber(row, ['width', 'image_width', 'original_width']);
  const height = pickNumber(row, ['height', 'image_height', 'original_height']);
  if (width && height) {
    if (width < 220 || height < 160) return true;
  } else {
    const title = pickString(row, ['title'])?.toLowerCase() ?? '';
    if (/favicon/.test(title)) return true;
  }
  return false;
}

function isLikelyUnsafeImageUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (!/^https?:$/i.test(parsed.protocol)) return true;
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
    // quick IP-literal block for SSRF safety in candidate stage; full checks still happen on download fetch.
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
    if (host.includes(':') && !host.includes('.')) return true;
    return false;
  } catch {
    return true;
  }
}

function readArrayField(
  input: Record<string, unknown>,
  keys: string[],
): Array<Record<string, unknown>> {
  for (const key of keys) {
    const value = input[key];
    if (Array.isArray(value)) return value as Array<Record<string, unknown>>;
  }
  return [];
}

function readImageRows(input: Record<string, unknown>): Array<Record<string, unknown>> {
  const direct = readArrayField(input, ['image_results', 'images_results', 'images', 'results']);
  if (direct.length > 0) return direct;

  const data = input.data;
  if (data && typeof data === 'object') {
    const nested = readArrayField(data as Record<string, unknown>, ['image_results', 'images_results', 'images', 'results']);
    if (nested.length > 0) return nested;
  }

  const visual = input.visual_matches;
  if (Array.isArray(visual)) return visual as Array<Record<string, unknown>>;
  return [];
}

function pickImageUrl(input: Record<string, unknown>): string | null {
  const direct = pickString(input, [
    'original',
    'original_image',
    'image',
    'image_url',
    'url',
    'media',
  ]);
  if (direct) return direct;

  const original = input.original;
  if (original && typeof original === 'object') {
    const fromNested = pickString(original as Record<string, unknown>, ['url', 'link', 'image', 'src']);
    if (fromNested) return fromNested;
  }

  const image = input.image;
  if (image && typeof image === 'object') {
    const fromNested = pickString(image as Record<string, unknown>, ['url', 'link', 'src']);
    if (fromNested) return fromNested;
  }

  return null;
}

function pickString(input: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function pickNumber(input: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value);
    if (typeof value === 'string') {
      const parsed = Number.parseInt(value, 10);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return undefined;
}
