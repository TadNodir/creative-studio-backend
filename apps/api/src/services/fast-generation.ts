import { createHash } from 'node:crypto';
import * as cheerio from 'cheerio';
import type { Prisma } from '@prisma/client';
import { fetchWithRetry, assertSafeOutboundUrl } from '../lib/http.js';
import { getEnv } from '../env.js';

export type GenerationStatus =
  | 'draft'
  | 'enriching'
  | 'ready'
  | 'ready_with_placeholders'
  | 'insufficient_assets'
  | 'failed';

export type ParsedMetadata = {
  title?: string;
  description?: string;
  ogImage?: string;
  twitterTitle?: string;
  twitterDescription?: string;
  twitterImage?: string;
  themeColor?: string;
  jsonLd: Array<Record<string, unknown>>;
  businessName?: string;
  businessDescription?: string;
  businessPhone?: string;
  businessAddress?: string;
  logoCandidates: string[];
  scoredCandidates: ScoredImageCandidate[];
  candidateImages: string[];
};

export type ImageCandidateSource = 'og' | 'twitter' | 'jsonld' | 'img' | 'search_fallback' | 'searchapi';

export type ScoredImageCandidate = {
  url: string;
  source: ImageCandidateSource;
  score: number;
  width?: number;
  height?: number;
};

export type DownloadedAsset = {
  sourceUrl: string;
  publicUrl: string;
  r2Key: string;
  mimeType: string;
  contentHash?: string;
  fromCache: boolean;
  source: ImageCandidateSource;
  score?: number;
  width?: number;
  height?: number;
};

export function isPlaceholderImageUrl(url: string): boolean {
  const value = String(url || '').toLowerCase();
  return value.includes('/seed/placeholders/') || value.includes('creative studio placeholder');
}

type Fetcher = (url: string, opts?: { timeoutMs?: number; retries?: number; headers?: Record<string, string> }) => Promise<Response>;

const DOMAIN_CACHE_TTL_SEC = 24 * 60 * 60;
const BRAND_CACHE_TTL_SEC = 24 * 60 * 60;
const ASSET_CACHE_TTL_SEC = 7 * 24 * 60 * 60;
const SEARCH_FALLBACK_TIMEOUT_MS = 3_500;

export async function fetchHtmlWithBudget(
  url: string,
  budgetMs: number,
  fetcher: Fetcher = (u, o) => fetchWithRetry(u, o ?? {}),
): Promise<{ html: string; finalUrl: string }> {
  const startedAt = Date.now();
  const timeoutMs = Math.max(800, Math.min(2_000, budgetMs));
  const response = await fetcher(normalizeHttpUrl(url), {
    timeoutMs,
    retries: 1,
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
      accept: 'text/html,application/xhtml+xml',
    },
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch HTML (${response.status})`);
  }
  const html = await response.text();
  if (Date.now() - startedAt > budgetMs) {
    throw new Error(`HTML fetch budget exceeded (${budgetMs}ms)`);
  }
  return { html, finalUrl: response.url || normalizeHttpUrl(url) };
}

export async function preflightUrl(inputUrl: string): Promise<{
  normalizedUrl: string;
  reachable: boolean;
  statusCode: number;
  contentType: string;
  finalUrl: string;
}> {
  const normalizedUrl = normalizeHttpUrl(inputUrl);
  await assertSafeOutboundUrl(normalizedUrl);
  const commonHeaders = {
    accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  };
  let response: Response;
  try {
    response = await fetchWithRetry(normalizedUrl, {
      method: 'HEAD',
      timeoutMs: 2_000,
      retries: 0,
      maxRedirects: 3,
      headers: commonHeaders,
    }).catch(async () => {
      return fetchWithRetry(normalizedUrl, {
        method: 'GET',
        timeoutMs: 2_000,
        retries: 0,
        maxRedirects: 3,
        headers: {
          ...commonHeaders,
          range: 'bytes=0-2048',
        },
      });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const statusMatch = /HTTP\s+(\d{3})/i.exec(message);
    if (statusMatch) {
      return {
        normalizedUrl,
        reachable: false,
        statusCode: Number(statusMatch[1]),
        contentType: '',
        finalUrl: normalizedUrl,
      };
    }
    if (/(timeout|econnreset|enotfound|eai_again|socket hang up)/i.test(message)) {
      return {
        normalizedUrl,
        reachable: false,
        statusCode: 0,
        contentType: '',
        finalUrl: normalizedUrl,
      };
    }
    throw error;
  }

  // Some origins return incomplete content-type for HEAD, so do a tiny GET fallback.
  if (!response.headers.get('content-type')) {
    response = await fetchWithRetry(normalizedUrl, {
      method: 'GET',
      timeoutMs: 2_000,
      retries: 0,
      maxRedirects: 3,
      headers: {
        ...commonHeaders,
        range: 'bytes=0-2048',
      },
    });
  }
  const statusCode = response.status;
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const finalUrl = response.url || normalizedUrl;
  const reachable = response.ok;

  if (!['http:', 'https:'].includes(new URL(finalUrl).protocol)) {
    throw new Error('Only http(s) URLs are allowed');
  }
  if (reachable && !contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
    throw new Error(`Unsupported content type: ${contentType || 'unknown'}`);
  }
  return { normalizedUrl, reachable, statusCode, contentType, finalUrl };
}

export function extractOgAndJsonLd(html: string, baseUrl: string): ParsedMetadata {
  const $ = cheerio.load(html);
  const base = new URL(baseUrl);
  const title = pickFirstMetaValue($, [
    'meta[property="og:title"]',
    'meta[name="twitter:title"]',
  ]) || $('title').first().text().trim() || undefined;
  const description = pickFirstMetaValue($, [
    'meta[property="og:description"]',
    'meta[name="twitter:description"]',
    'meta[name="description"]',
  ]) || undefined;
  const ogImage = absolutizeUrl(pickFirstMetaValue($, ['meta[property="og:image"]']) || undefined, base);
  const twitterTitle = pickFirstMetaValue($, ['meta[name="twitter:title"]']) || undefined;
  const twitterDescription = pickFirstMetaValue($, ['meta[name="twitter:description"]']) || undefined;
  const twitterImage = absolutizeUrl(pickFirstMetaValue($, ['meta[name="twitter:image"]']) || undefined, base);
  const themeColor =
    $('meta[name="theme-color"]').attr('content')?.trim() ||
    $('meta[name="msapplication-TileColor"]').attr('content')?.trim() ||
    undefined;

  const jsonLd: Array<Record<string, unknown>> = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).contents().text().trim();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      collectJsonLdNodes(parsed, jsonLd);
    } catch {
      // ignore malformed JSON-LD
    }
  });

  const business = extractBusinessFromJsonLd(jsonLd);
  const logoCandidates = extractLogoCandidates($, base, jsonLd, ogImage, twitterImage);

  const imgCandidates: ScoredImageCandidate[] = [];
  if (ogImage) imgCandidates.push(scoreImageCandidate({ url: ogImage, source: 'og' }));
  if (twitterImage) imgCandidates.push(scoreImageCandidate({ url: twitterImage, source: 'twitter' }));
  for (const imageUrl of extractJsonLdImageUrls(jsonLd, base)) {
    imgCandidates.push(scoreImageCandidate({ url: imageUrl, source: 'jsonld' }));
  }

  $('img').each((_, el) => {
    const src = $(el).attr('src') || $(el).attr('data-src') || $(el).attr('data-lazy-src');
    const abs = absolutizeUrl(src, base);
    if (!abs || !/^https?:/i.test(abs)) return;
    const width = parseMaybeInt($(el).attr('width'));
    const height = parseMaybeInt($(el).attr('height'));
    imgCandidates.push(scoreImageCandidate({ url: abs, source: 'img', width, height }));
    const srcset = $(el).attr('srcset') || $(el).attr('data-srcset');
    for (const srcsetUrl of parseSrcsetUrls(srcset, base)) {
      imgCandidates.push(scoreImageCandidate({ url: srcsetUrl, source: 'img' }));
    }
  });

  // Scrape <picture><source srcset> — modern responsive images often only appear here.
  $('picture source, source[srcset]').each((_, el) => {
    const srcset = $(el).attr('srcset') || $(el).attr('data-srcset');
    for (const srcsetUrl of parseSrcsetUrls(srcset, base)) {
      imgCandidates.push(scoreImageCandidate({ url: srcsetUrl, source: 'img' }));
    }
    const src = $(el).attr('src') || $(el).attr('data-src');
    const abs = absolutizeUrl(src, base);
    if (abs && /^https?:/i.test(abs)) {
      imgCandidates.push(scoreImageCandidate({ url: abs, source: 'img' }));
    }
  });

  // Scrape lazy-loaded background images stored in data attributes.
  $('[data-bg], [data-background-image], [data-background]').each((_, el) => {
    const bg =
      $(el).attr('data-bg') ||
      $(el).attr('data-background-image') ||
      $(el).attr('data-background');
    const abs = absolutizeUrl(bg, base);
    if (abs && /^https?:/i.test(abs)) {
      imgCandidates.push(scoreImageCandidate({ url: abs, source: 'img' }));
    }
  });

  for (const rawUrl of extractInlineImageUrls(html, base)) {
    imgCandidates.push(scoreImageCandidate({ url: rawUrl, source: 'img' }));
  }

  const scoredCandidates = selectBestImageCandidatesDetailed(imgCandidates, 24);

  return {
    title,
    description,
    ogImage,
    twitterTitle,
    twitterDescription,
    twitterImage,
    themeColor,
    jsonLd,
    businessName: business.name,
    businessDescription: business.description,
    businessPhone: business.phone,
    businessAddress: business.address,
    logoCandidates,
    scoredCandidates,
    candidateImages: scoredCandidates.map((c) => c.url).slice(0, 12),
  };
}

export function selectBestImageCandidates(
  candidates: Array<string | ScoredImageCandidate>,
  maxCount = 12,
): string[] {
  return selectBestImageCandidatesDetailed(candidates, maxCount).map((c) => c.url);
}

export function selectBestImageCandidatesDetailed(
  candidates: Array<string | ScoredImageCandidate>,
  maxCount = 12,
): ScoredImageCandidate[] {
  const normalized: ScoredImageCandidate[] = [];
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      normalized.push(scoreImageCandidate({ url: candidate, source: 'img' }));
    } else {
      normalized.push(scoreImageCandidate(candidate));
    }
  }

  const deduped = new Map<string, ScoredImageCandidate>();
  for (const candidate of normalized) {
    const key = normalizeImageUrlForDedup(candidate.url);
    if (!key) continue;
    const prev = deduped.get(key);
    if (!prev || candidate.score > prev.score) {
      deduped.set(key, candidate);
    }
  }

  return [...deduped.values()]
    .filter((candidate) => !shouldRejectImageCandidate(candidate))
    .sort((a, b) => b.score - a.score)
    .slice(0, maxCount);
}

export async function headCheckCandidatesWithinBudget(
  candidates: string[],
  budgetMs = 2_000,
): Promise<string[]> {
  const startedAt = Date.now();
  const scored: Array<{ url: string; score: number }> = [];
  for (const candidate of candidates) {
    // Google Places photo endpoints are valid image providers but can reject/behave oddly on HEAD.
    // Keep them in the pool without preflight loss.
    if (isTrustedPlacesPhotoUrl(candidate)) {
      const dims = inferDimensionsFromUrl(candidate);
      const longEdge = Math.max(dims.width ?? 0, dims.height ?? 0);
      const boost = longEdge >= 1200 ? 20 : longEdge >= 800 ? 8 : 0;
      scored.push({ url: candidate, score: scoreImageUrl(candidate) + boost + 12 });
      continue;
    }
    if (Date.now() - startedAt > budgetMs) break;
    try {
      const res = await fetchWithRetry(candidate, {
        timeoutMs: Math.max(250, budgetMs - (Date.now() - startedAt)),
        retries: 0,
        headers: { accept: 'image/*' },
        method: 'HEAD',
      });
      if (!res.ok) continue;
      const contentType = res.headers.get('content-type')?.toLowerCase() ?? '';
      if (!contentType.startsWith('image/')) continue;
      const contentLength = Number.parseInt(res.headers.get('content-length') ?? '', 10);
      if (Number.isFinite(contentLength) && contentLength > 0 && contentLength < 12_000) continue;
      const dims = inferDimensionsFromUrl(candidate);
      const longEdge = Math.max(dims.width ?? 0, dims.height ?? 0);
      const boost = longEdge >= 1200 ? 20 : longEdge >= 800 ? 8 : 0;
      scored.push({ url: candidate, score: scoreImageUrl(candidate) + boost });
    } catch {
      // ignore
    }
  }
  if (scored.length === 0) return candidates.slice(0, 6);
  return scored.sort((a, b) => b.score - a.score).map((item) => item.url);
}

function isTrustedPlacesPhotoUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();
    if (host === 'maps.googleapis.com' && path.includes('/maps/api/place/photo')) return true;
    if (host === 'places.googleapis.com' && path.includes('/media')) return true;
    return false;
  } catch {
    return false;
  }
}

export async function downloadAndUploadToR2Concurrently(input: {
  projectId: string;
  urls: Array<string | ScoredImageCandidate>;
  keyPrefix: string;
  maxAssets?: number;
  concurrency?: number;
  totalBudgetMs?: number;
  timeoutMsPerRequest?: number;
  retries?: number;
}, deps?: {
  getCachedAsset?: (key: string) => Promise<{ publicUrl: string; r2Key: string; mimeType: string; contentHash?: string } | null>;
  setCachedAsset?: (
    key: string,
    value: { publicUrl: string; r2Key: string; mimeType: string; contentHash?: string },
    ttlSec: number,
  ) => Promise<void>;
  downloadAndUpload?: (
    url: string,
    keyPrefix: string,
    options: {
      maxBytes: number;
      allowedMimePrefixes: string[];
      timeoutMs: number;
      retries: number;
    },
  ) => Promise<{ publicUrl: string; r2Key: string; mimeType: string; contentHash?: string }>;
}): Promise<DownloadedAsset[]> {
  const startedAt = Date.now();
  const maxAssets = input.maxAssets ?? 12;
  const timeoutMsPerRequest = input.timeoutMsPerRequest ?? 2_000;
  const totalBudgetMs = input.totalBudgetMs ?? 8_000;
  const concurrency = Math.max(1, Math.min(input.concurrency ?? 6, 6));
  const urls = input.urls.slice(0, maxAssets * 2).map((entry) =>
    typeof entry === 'string'
      ? scoreImageCandidate({ url: entry, source: 'img' })
      : scoreImageCandidate(entry),
  );

  const queue = [...urls];
  const results: DownloadedAsset[] = [];
  const seenContentHashes = new Set<string>();
  const seenPublicUrls = new Set<string>();

  async function worker() {
    while (queue.length > 0 && results.length < maxAssets) {
      if (Date.now() - startedAt > totalBudgetMs) return;
      const candidate = queue.shift();
      if (!candidate) return;
      const url = candidate.url;
      const hash = hashUrl(url);
      const cacheKey = `asset:url:${hash}`;
      const cached = deps?.getCachedAsset
        ? await deps.getCachedAsset(cacheKey)
        : await redisGetJson<{ publicUrl: string; r2Key: string; mimeType: string; contentHash?: string }>(cacheKey);
      if (cached?.publicUrl && cached?.r2Key && cached?.mimeType) {
        if (seenPublicUrls.has(cached.publicUrl)) {
          continue;
        }
        if (cached.contentHash && seenContentHashes.has(cached.contentHash)) {
          continue;
        }
        if (cached.contentHash) seenContentHashes.add(cached.contentHash);
        seenPublicUrls.add(cached.publicUrl);
        results.push({
          sourceUrl: url,
          publicUrl: cached.publicUrl,
          r2Key: cached.r2Key,
          mimeType: cached.mimeType,
          contentHash: cached.contentHash,
          fromCache: true,
          source: candidate.source,
          score: candidate.score,
          width: candidate.width,
          height: candidate.height,
        });
        continue;
      }
      try {
        const downloader = deps?.downloadAndUpload ?? defaultDownloadAndUploadToR2;
        const uploaded = await downloader(url, input.keyPrefix, {
          maxBytes: 10 * 1024 * 1024,
          allowedMimePrefixes: ['image/'],
          timeoutMs: timeoutMsPerRequest,
          retries: input.retries ?? 1,
        });
        const cacheValue = {
          publicUrl: uploaded.publicUrl,
          r2Key: uploaded.r2Key,
          mimeType: uploaded.mimeType,
          contentHash: uploaded.contentHash,
        };
        if (deps?.setCachedAsset) {
          await deps.setCachedAsset(cacheKey, cacheValue, ASSET_CACHE_TTL_SEC);
        } else {
          await redisSetJson(cacheKey, cacheValue, ASSET_CACHE_TTL_SEC);
        }
        if (uploaded.contentHash && seenContentHashes.has(uploaded.contentHash)) {
          continue;
        }
        if (seenPublicUrls.has(uploaded.publicUrl)) {
          continue;
        }
        if (uploaded.contentHash) seenContentHashes.add(uploaded.contentHash);
        seenPublicUrls.add(uploaded.publicUrl);
        results.push({
          sourceUrl: url,
          publicUrl: uploaded.publicUrl,
          r2Key: uploaded.r2Key,
          mimeType: uploaded.mimeType,
          contentHash: uploaded.contentHash,
          fromCache: false,
          source: candidate.source,
          score: candidate.score,
          width: candidate.width,
          height: candidate.height,
        });
      } catch {
        // best effort within budget
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results.slice(0, maxAssets);
}

export async function updateProjectSpecAtomic(input: {
  projectId: string;
  spec: unknown;
  generationStatus: GenerationStatus;
}, deps?: {
  updateSpecJson?: (projectId: string, spec: unknown) => Promise<void>;
  setStatus?: (projectId: string, status: GenerationStatus) => Promise<void>;
}): Promise<void> {
  if (deps?.updateSpecJson) {
    await deps.updateSpecJson(input.projectId, input.spec);
  } else {
    const prisma = await getPrismaClient();
    await prisma.project.update({
      where: { id: input.projectId },
      data: { specJson: input.spec as Prisma.InputJsonValue },
    });
  }

  if (deps?.setStatus) {
    await deps.setStatus(input.projectId, input.generationStatus);
  } else {
    await setGenerationStatus(input.projectId, input.generationStatus);
  }
}

export async function setGenerationStatus(projectId: string, status: GenerationStatus): Promise<void> {
  try {
    const redisConnection = await getRedisConnection();
    await redisConnection.set(`project:status:${projectId}`, status, 'EX', DOMAIN_CACHE_TTL_SEC);
  } catch (error) {
    console.warn('[generation] setGenerationStatus failed', {
      projectId,
      status,
      message: error instanceof Error ? error.message : 'unknown redis error',
    });
  }
}

export async function getGenerationStatus(projectId: string): Promise<GenerationStatus | null> {
  try {
    const redisConnection = await getRedisConnection();
    const value = await redisConnection.get(`project:status:${projectId}`);
    if (
      value === 'draft' ||
      value === 'enriching' ||
      value === 'ready' ||
      value === 'ready_with_placeholders' ||
      value === 'insufficient_assets' ||
      value === 'failed'
    ) {
      return value;
    }
    return null;
  } catch (error) {
    console.warn('[generation] getGenerationStatus failed', {
      projectId,
      message: error instanceof Error ? error.message : 'unknown redis error',
    });
    return null;
  }
}

export async function setGenerationMeta(projectId: string, meta: {
  realImageCount: number;
  selectedAssetIds: string[];
  fallbackUsed: boolean;
}): Promise<void> {
  try {
    await redisSetJson(`project:meta:${projectId}`, meta, DOMAIN_CACHE_TTL_SEC);
  } catch (error) {
    console.warn('[generation] setGenerationMeta failed', {
      projectId,
      message: error instanceof Error ? error.message : 'unknown redis error',
    });
  }
}

export async function getGenerationMeta(projectId: string): Promise<{
  realImageCount: number;
  selectedAssetIds: string[];
  fallbackUsed: boolean;
} | null> {
  try {
    return await redisGetJson<{
      realImageCount: number;
      selectedAssetIds: string[];
      fallbackUsed: boolean;
    }>(`project:meta:${projectId}`);
  } catch (error) {
    console.warn('[generation] getGenerationMeta failed', {
      projectId,
      message: error instanceof Error ? error.message : 'unknown redis error',
    });
    return null;
  }
}

export async function getCachedDomainMetadata(domain: string): Promise<ParsedMetadata | null> {
  return redisGetJson<ParsedMetadata>(`meta:domain:${domain}`);
}

export async function setCachedDomainMetadata(domain: string, metadata: ParsedMetadata): Promise<void> {
  await redisSetJson(`meta:domain:${domain}`, metadata, DOMAIN_CACHE_TTL_SEC);
}

export async function getCachedBrandKit(domain: string): Promise<{ logoUrl?: string; accentColor?: string } | null> {
  return redisGetJson<{ logoUrl?: string; accentColor?: string }>(`brand:domain:${domain}`);
}

export async function setCachedBrandKit(
  domain: string,
  brand: { logoUrl?: string; accentColor?: string },
): Promise<void> {
  await redisSetJson(`brand:domain:${domain}`, brand, BRAND_CACHE_TTL_SEC);
}

export function normalizeHttpUrl(value: string): string {
  const trimmed = value.trim();
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return new URL(withProto).toString();
}

export function extractDomain(value: string): string {
  return new URL(normalizeHttpUrl(value)).hostname.toLowerCase();
}

export function hashUrl(value: string): string {
  return createHash('sha1').update(value).digest('hex');
}

async function redisGetJson<T>(key: string): Promise<T | null> {
  const redisConnection = await getRedisConnection();
  const raw = await redisConnection.get(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function redisSetJson(key: string, value: unknown, ttlSec: number): Promise<void> {
  const redisConnection = await getRedisConnection();
  await redisConnection.set(key, JSON.stringify(value), 'EX', ttlSec);
}

async function getRedisConnection() {
  const { redisConnection } = await import('../lib/redis.js');
  return redisConnection;
}

async function getPrismaClient() {
  const { prisma } = await import('../lib/prisma.js');
  return prisma;
}

async function defaultDownloadAndUploadToR2(
  url: string,
  keyPrefix: string,
  options: {
    maxBytes: number;
    allowedMimePrefixes: string[];
    timeoutMs: number;
    retries: number;
  },
) {
  const { downloadUrlToR2 } = await import('../lib/r2.js');
  return downloadUrlToR2(url, keyPrefix, options);
}

function scoreImageUrl(url: string): number {
  let score = 0;
  if (/\b(hero|cover|header|banner)\b/i.test(url)) score += 15;
  if (/\b(large|xl|1920|1080|1200|1600)\b/i.test(url)) score += 10;
  if (/\.(jpg|jpeg|png|webp|avif|jfif)(\?|$)/i.test(url)) score += 6;
  if (/sprite|thumb|small|icon|logo|avatar/i.test(url)) score -= 10;
  return score;
}

export async function getSearchFallbackCandidates(
  seed: { query: string; domain?: string },
): Promise<ScoredImageCandidate[]> {
  const env = getEnv();
  if (String(env.ENABLE_SEARCH_FALLBACK || '').toLowerCase() !== 'true') {
    return [];
  }

  const query = [seed.query, seed.domain].filter(Boolean).join(' ').trim();
  if (!query) return [];

  const candidates = await searchViaSerpApi(query).catch(() => []);
  return selectBestImageCandidatesDetailed(
    candidates.map((url) => scoreImageCandidate({ url, source: 'search_fallback' })),
    10,
  );
}

function absolutizeUrl(url: string | undefined, base: URL): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url, base).toString();
  } catch {
    return undefined;
  }
}

function pickFirstMetaValue($: cheerio.CheerioAPI, selectors: string[]): string | null {
  for (const selector of selectors) {
    const value = $(selector).attr('content')?.trim();
    if (value) return value;
  }
  return null;
}

function collectJsonLdNodes(input: unknown, out: Array<Record<string, unknown>>) {
  if (!input) return;
  if (Array.isArray(input)) {
    input.forEach((entry) => collectJsonLdNodes(entry, out));
    return;
  }
  if (typeof input !== 'object') return;
  const obj = input as Record<string, unknown>;
  out.push(obj);
  const graph = obj['@graph'];
  if (Array.isArray(graph)) {
    graph.forEach((entry) => collectJsonLdNodes(entry, out));
  }
}

function extractJsonLdImageUrls(jsonLd: Array<Record<string, unknown>>, base: URL): string[] {
  const urls: string[] = [];
  for (const node of jsonLd) {
    const imageField = node.image;
    for (const url of normalizeJsonLdImageField(imageField, base)) {
      urls.push(url);
    }
  }
  return urls;
}

function normalizeJsonLdImageField(value: unknown, base: URL): string[] {
  if (!value) return [];
  if (typeof value === 'string') {
    const abs = absolutizeUrl(value, base);
    return abs ? [abs] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry) => normalizeJsonLdImageField(entry, base));
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const src = typeof obj.url === 'string' ? obj.url : typeof obj.contentUrl === 'string' ? obj.contentUrl : null;
    if (!src) return [];
    const abs = absolutizeUrl(src, base);
    return abs ? [abs] : [];
  }
  return [];
}

function extractBusinessFromJsonLd(jsonLd: Array<Record<string, unknown>>): {
  name?: string;
  description?: string;
  phone?: string;
  address?: string;
} {
  const isBusinessNode = (node: Record<string, unknown>) => {
    const t = node['@type'];
    if (typeof t === 'string') {
      const lower = t.toLowerCase();
      return lower.includes('organization') || lower.includes('localbusiness');
    }
    if (Array.isArray(t)) {
      return t.some((item) => typeof item === 'string' && /(organization|localbusiness)/i.test(item));
    }
    return false;
  };
  const node = jsonLd.find(isBusinessNode);
  if (!node) return {};

  const addressField = node.address;
  let address = '';
  if (typeof addressField === 'string') {
    address = addressField;
  } else if (addressField && typeof addressField === 'object') {
    const a = addressField as Record<string, unknown>;
    const parts = [
      a.streetAddress,
      a.addressLocality,
      a.addressRegion,
      a.postalCode,
      a.addressCountry,
    ]
      .filter((p) => typeof p === 'string' && p.trim())
      .map((p) => String(p).trim());
    address = parts.join(', ');
  }

  return {
    name: typeof node.name === 'string' ? node.name.trim() : undefined,
    description: typeof node.description === 'string' ? node.description.trim() : undefined,
    phone: typeof node.telephone === 'string' ? node.telephone.trim() : undefined,
    address: address || undefined,
  };
}

function extractLogoCandidates(
  $: cheerio.CheerioAPI,
  base: URL,
  jsonLd: Array<Record<string, unknown>>,
  ogImage?: string,
  twitterImage?: string,
): string[] {
  const candidates: string[] = [];
  $('link[rel]').each((_, el) => {
    const rel = ($(el).attr('rel') || '').toLowerCase();
    if (!/(icon|apple-touch-icon|mask-icon)/i.test(rel)) return;
    const href = absolutizeUrl($(el).attr('href'), base);
    if (href) candidates.push(href);
  });
  for (const node of jsonLd) {
    const logo = node.logo;
    for (const logoUrl of normalizeJsonLdImageField(logo, base)) {
      candidates.push(logoUrl);
    }
  }
  if (ogImage) candidates.push(ogImage);
  if (twitterImage) candidates.push(twitterImage);
  return [...new Set(candidates)];
}

function parseMaybeInt(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function inferDimensionsFromUrl(url: string): { width?: number; height?: number } {
  try {
    const u = new URL(url);
    const width = parseMaybeInt(
      u.searchParams.get('w') || u.searchParams.get('width') || u.searchParams.get('maxwidth') || undefined,
    );
    const height = parseMaybeInt(
      u.searchParams.get('h') || u.searchParams.get('height') || u.searchParams.get('maxheight') || undefined,
    );
    return { width, height };
  } catch {
    return {};
  }
}

function scoreImageCandidate(candidate: {
  url: string;
  source: ImageCandidateSource;
  width?: number;
  height?: number;
  score?: number;
}): ScoredImageCandidate {
  const dims = {
    width: candidate.width ?? inferDimensionsFromUrl(candidate.url).width,
    height: candidate.height ?? inferDimensionsFromUrl(candidate.url).height,
  };

  let score = candidate.score ?? 0;
  if (candidate.source === 'og') score += 120;
  if (candidate.source === 'twitter') score += 105;
  if (candidate.source === 'jsonld') score += 95;
  if (candidate.source === 'search_fallback') score += 88;
  if (candidate.source === 'searchapi') score += 112;
  if (candidate.source === 'img') score += 65;
  score += scoreImageUrl(candidate.url);

  const longEdge = Math.max(dims.width ?? 0, dims.height ?? 0);
  if (longEdge >= 1600) score += 28;
  else if (longEdge >= 1200) score += 18;
  else if (longEdge >= 800) score += 8;

  if (dims.width && dims.height && dims.height > 0) {
    const ratio = dims.width / dims.height;
    if (ratio >= 0.9 && ratio <= 2.2) score += 14;
    score -= Math.min(16, Math.abs(ratio - 16 / 9) * 10);
  }

  return {
    url: candidate.url,
    source: candidate.source,
    score,
    width: dims.width,
    height: dims.height,
  };
}

function shouldRejectImageCandidate(candidate: ScoredImageCandidate): boolean {
  const url = candidate.url.toLowerCase();
  if (!/^https?:\/\//i.test(url)) return true;
  if (isPlaceholderImageUrl(url)) return true;
  if (url.startsWith('data:')) return true;
  if (/\.(gif)(\?|$)/i.test(url)) return true;
  if (/(tracking|pixel|spacer)(?:[./_-]|$)/i.test(url)) return true;
  if (/(favicon|sprite|avatar|apple-touch-icon|mask-icon|open_graph_logo|wordmark|brandmark|logo)(?:[./_-]|$)/i.test(url)) {
    return true;
  }
  return false;
}

function extractInlineImageUrls(html: string, base: URL): string[] {
  const found = new Set<string>();
  const patterns = [
    /https?:\/\/[^\s"'()<>]+?\.(?:jpe?g|png|webp|avif|jfif)(?:\?[^\s"'()<>]*)?/gi,
    /\/[^\s"'()<>]+?\.(?:jpe?g|png|webp|avif|jfif)(?:\?[^\s"'()<>]*)?/gi,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(html)) !== null) {
      const candidate = match[0];
      const abs = absolutizeUrl(candidate, base);
      if (abs && /^https?:\/\//i.test(abs)) {
        found.add(abs);
      }
    }
  }
  return [...found];
}

function parseSrcsetUrls(srcset: string | undefined, base: URL): string[] {
  if (!srcset) return [];
  const found: string[] = [];
  for (const part of srcset.split(',')) {
    const candidate = part.trim().split(/\s+/)[0];
    if (!candidate) continue;
    const abs = absolutizeUrl(candidate, base);
    if (!abs || !/^https?:\/\//i.test(abs)) continue;
    found.push(abs);
  }
  return found;
}

function normalizeImageUrlForDedup(url: string): string | null {
  try {
    const u = new URL(url);
    const keepParams = new URLSearchParams();
    // Keep geometry params and identity-bearing params.
    // Google Places photo URLs differ primarily by `photo_reference` (legacy)
    // or `name` (v1 media), so dropping these collapses distinct photos.
    for (const key of [
      'w',
      'h',
      'width',
      'height',
      'fit',
      'crop',
      'photo_reference',
      'name',
      'id',
      'img',
      'image',
    ]) {
      const value = u.searchParams.get(key);
      if (value) keepParams.set(key, value);
    }
    u.search = keepParams.toString();
    return u.toString();
  } catch {
    return null;
  }
}

async function searchViaSerpApi(query: string): Promise<string[]> {
  const apiKey = getEnv().SERPAPI_API_KEY?.trim();
  if (!apiKey) return [];
  const url = new URL('https://serpapi.com/search.json');
  url.searchParams.set('engine', 'google_images');
  url.searchParams.set('q', query);
  url.searchParams.set('api_key', apiKey);
  const response = await fetchWithRetry(url.toString(), {
    timeoutMs: SEARCH_FALLBACK_TIMEOUT_MS,
    retries: 0,
  });
  if (!response.ok) return [];
  const json = (await response.json()) as any;
  const images = Array.isArray(json?.images_results) ? json.images_results : [];
  return images
    .map((img: any) => (typeof img?.original === 'string' ? img.original : null))
    .filter((u: string | null): u is string => Boolean(u))
    .slice(0, 15);
}
