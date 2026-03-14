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
  const queries = buildSearchQueries({ websiteUrl: normalized, companyName: input.companyName });
  if (queries.length === 0) return [];

  const startedAt = Date.now();
  const env = getEnv();
  const queryJobs = queries.map(async (query) => {
    const requestUrl = new URL('https://www.searchapi.io/api/v1/search');
    requestUrl.searchParams.set('engine', 'google_images');
    requestUrl.searchParams.set('q', query);
    requestUrl.searchParams.set('api_key', apiKey);
    requestUrl.searchParams.set('device', 'desktop');
    if (env.SEARCHAPI_GL?.trim()) requestUrl.searchParams.set('gl', env.SEARCHAPI_GL.trim());
    if (env.SEARCHAPI_HL?.trim()) requestUrl.searchParams.set('hl', env.SEARCHAPI_HL.trim());
    if (env.SEARCHAPI_SAFE?.trim()) requestUrl.searchParams.set('safe', env.SEARCHAPI_SAFE.trim());

    const response = await fetchWithRetry(requestUrl.toString(), {
      timeoutMs: SEARCHAPI_TIMEOUT_MS,
      retries: 0,
    }).catch(() => null);
    if (!response?.ok) {
      return {
        query,
        candidates: [] as ImageCandidate[],
        error: response ? `http_${response.status}` : 'network_error',
      };
    }
    const json = (await response.json()) as Record<string, unknown>;
    const rows = readImageRows(json);
    const parsed = rows
      .map((item) => toCandidate(item, domain))
      .filter((item): item is ImageCandidate => Boolean(item))
      .slice(0, 12);
    return {
      query,
      candidates: parsed,
      error: parsed.length === 0 ? String((json.search_metadata as Record<string, unknown> | undefined)?.status || 'empty') : undefined,
    };
  });

  const batches = await Promise.all(queryJobs);
  const pooled = batches.flatMap((batch) => batch.candidates);
  const deduped = dedupeAndRankCandidates(pooled, domain).slice(0, 30);
  // eslint-disable-next-line no-console
  console.info('[searchapi] url candidates', {
    domain,
    searchQueries: queries,
    candidatesByQuery: batches.map((b) => ({ query: b.query, count: b.candidates.length, error: b.error })),
    selected: deduped.slice(0, 12).map((d) => ({ url: d.originalUrl, width: d.width, height: d.height })),
    totalAcquisitionMs: Date.now() - startedAt,
  });
  return deduped.slice(0, 24);
}

export function buildBrandQuery(input: { websiteUrl: string; companyName?: string }): string {
  const fromCompany = cleanBrandText(deriveBrandFromUrl(input.companyName ?? ''));
  if (fromCompany) return fromCompany;

  const hostname = extractDomain(input.websiteUrl).replace(/^www\./i, '');
  const root = hostname.split('.')[0] || hostname;
  if (!root) return hostname;
  return cleanBrandText(root.replace(/[-_]+/g, ' ')) || hostname;
}

export function deriveBrandFromUrl(websiteUrl: string): string {
  const normalized = normalizeHttpUrl(websiteUrl);
  const hostname = extractDomain(normalized).replace(/^www\./i, '');
  const root = hostname.split('.')[0] || hostname;
  return cleanBrandText(root.replace(/[-_]+/g, ' ')) || hostname;
}

export function buildSearchQueries(input: { websiteUrl: string; companyName?: string }): string[] {
  const normalized = normalizeHttpUrl(input.websiteUrl);
  const domain = extractDomain(normalized).replace(/^www\./i, '');
  const brand = buildBrandQuery(input) || deriveBrandFromUrl(normalized) || domain;
  const raw = [
    `${brand} products`,
    `${brand} store OR showroom OR products`,
    `${brand} facility OR headquarters OR campus`,
    `site:${domain} ${brand}`,
  ];
  const unique = new Set<string>();
  for (const query of raw) {
    const q = query.replace(/\s+/g, ' ').trim();
    if (q) unique.add(q);
  }
  return [...unique];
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
  const title = pickString(row, ['title'])?.toLowerCase() ?? '';
  const sourceName = pickString((row.source as Record<string, unknown>) ?? {}, ['name'])?.toLowerCase() ?? '';
  if (/(\.svg|\.gif)(\?|$)/i.test(lower)) return true;
  if (/(sprite|pixel|tracking|spacer)/i.test(lower)) return true;
  if (/(open_graph_logo|apple-touch-icon|mask-icon|logo|icon|favicon|app icon|brandmark|wordmark)/i.test(`${lower} ${title} ${sourceName}`)) return true;

  const width = pickNumber(row, ['width', 'image_width', 'original_width']);
  const height = pickNumber(row, ['height', 'image_height', 'original_height']);
  if (width && height) {
    if (width < 220 || height < 160) return true;
    const ratio = width / height;
    if (Math.abs(ratio - 1) < 0.08 && width <= 800 && height <= 800) return true;
  } else {
    if (/favicon/.test(title)) return true;
  }
  return false;
}

function toCandidate(input: unknown, domain: string): ImageCandidate | null {
  if (!input || typeof input !== 'object') return null;
  const row = input as Record<string, unknown>;
  const originalUrl = pickImageUrl(row);
  if (!originalUrl || !/^https?:\/\//i.test(originalUrl)) return null;
  if (shouldRejectImageRow(originalUrl, row)) return null;
  if (isLikelyUnsafeImageUrl(originalUrl)) return null;
  const sourceTitle =
    pickString(row, ['title']) ||
    pickString((row.source as Record<string, unknown>) ?? {}, ['name']) ||
    undefined;
  const sourceLink =
    pickString((row.source as Record<string, unknown>) ?? {}, ['link']) ||
    pickString(row, ['link', 'source_link']) ||
    undefined;
  const width =
    pickNumber(row, ['width', 'image_width', 'original_width']) ||
    pickNumber((row.original as Record<string, unknown>) ?? {}, ['width']);
  const height =
    pickNumber(row, ['height', 'image_height', 'original_height']) ||
    pickNumber((row.original as Record<string, unknown>) ?? {}, ['height']);
  const thumbnail =
    pickString(row, ['thumbnail', 'thumbnail_url', 'thumbnail_image']) ||
    pickString((row.thumbnail as Record<string, unknown>) ?? {}, ['link']) ||
    undefined;

  return {
    originalUrl,
    thumbnailUrl: thumbnail,
    sourceTitle,
    sourceLink,
    width,
    height,
    provider: 'searchapi',
  };
}

function dedupeAndRankCandidates(candidates: ImageCandidate[], domain: string): ImageCandidate[] {
  const seen = new Set<string>();
  const scored = candidates.map((candidate) => {
    const key = normalizeForDedup(candidate.originalUrl);
    if (seen.has(key)) return { candidate, score: -9999 };
    seen.add(key);
    let score = 0;
    const url = candidate.originalUrl.toLowerCase();
    const title = (candidate.sourceTitle || '').toLowerCase();
    const sourceLink = (candidate.sourceLink || '').toLowerCase();
    const w = candidate.width ?? 0;
    const h = candidate.height ?? 0;
    if (sourceLink.includes(domain) || url.includes(domain)) score += 30;
    if (w >= 1400 || h >= 1400) score += 18;
    if (w >= 1000 || h >= 1000) score += 10;
    if (w > 0 && h > 0) {
      const ratio = w / h;
      if (ratio >= 1.1 && ratio <= 2.4) score += 10;
      if (Math.abs(ratio - 1) < 0.1) score -= 8;
    }
    if (/(logo|icon|favicon|brand mark|symbol)/i.test(`${url} ${title}`)) score -= 50;
    if (/products?|showroom|factory|plant|campus|office|store/.test(`${url} ${title}`)) score += 8;
    return { candidate, score };
  });
  return scored
    .filter((item) => item.score > -1000)
    .sort((a, b) => b.score - a.score)
    .map((item) => item.candidate);
}

function normalizeForDedup(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    const keep = new URLSearchParams();
    for (const key of ['w', 'h', 'width', 'height']) {
      const value = u.searchParams.get(key);
      if (value) keep.set(key, value);
    }
    u.search = keep.toString();
    return u.toString();
  } catch {
    return url;
  }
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
