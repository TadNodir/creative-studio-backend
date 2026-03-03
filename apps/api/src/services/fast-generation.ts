import { createHash } from 'node:crypto';
import * as cheerio from 'cheerio';
import type { Prisma } from '@prisma/client';
import { fetchWithRetry } from '../lib/http.js';

export type GenerationStatus = 'draft' | 'enriching' | 'ready';

export type ParsedMetadata = {
  title?: string;
  description?: string;
  ogImage?: string;
  themeColor?: string;
  jsonLd: Array<Record<string, unknown>>;
  candidateImages: string[];
};

export type DownloadedAsset = {
  sourceUrl: string;
  publicUrl: string;
  r2Key: string;
  mimeType: string;
  fromCache: boolean;
};

type Fetcher = (url: string, opts?: { timeoutMs?: number; retries?: number; headers?: Record<string, string> }) => Promise<Response>;

const DOMAIN_CACHE_TTL_SEC = 24 * 60 * 60;
const BRAND_CACHE_TTL_SEC = 24 * 60 * 60;
const ASSET_CACHE_TTL_SEC = 7 * 24 * 60 * 60;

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
      'user-agent': 'Mozilla/5.0 (compatible; VibeStudioBot/1.0)',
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

export function extractOgAndJsonLd(html: string, baseUrl: string): ParsedMetadata {
  const $ = cheerio.load(html);
  const base = new URL(baseUrl);
  const title =
    $('meta[property="og:title"]').attr('content')?.trim() ||
    $('title').first().text().trim() ||
    undefined;
  const description =
    $('meta[property="og:description"]').attr('content')?.trim() ||
    $('meta[name="description"]').attr('content')?.trim() ||
    undefined;
  const ogImage = absolutizeUrl($('meta[property="og:image"]').attr('content'), base);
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
      if (Array.isArray(parsed)) {
        parsed.forEach((p) => {
          if (p && typeof p === 'object') jsonLd.push(p as Record<string, unknown>);
        });
      } else if (parsed && typeof parsed === 'object') {
        jsonLd.push(parsed as Record<string, unknown>);
      }
    } catch {
      // ignore malformed JSON-LD
    }
  });

  const imgCandidates: Array<{ url: string; width?: number; height?: number; score: number }> = [];
  if (ogImage) imgCandidates.push({ url: ogImage, score: 10_000 });

  $('img').each((_, el) => {
    const src = $(el).attr('src') || $(el).attr('data-src') || $(el).attr('data-lazy-src');
    const abs = absolutizeUrl(src, base);
    if (!abs || !/^https?:/i.test(abs)) return;
    const width = Number.parseInt($(el).attr('width') ?? '', 10);
    const height = Number.parseInt($(el).attr('height') ?? '', 10);
    const area = Number.isFinite(width) && Number.isFinite(height) ? width * height : 0;
    const aspectPenalty =
      Number.isFinite(width) && Number.isFinite(height) && height > 0
        ? Math.abs(width / height - 16 / 9) * 100
        : 20;
    imgCandidates.push({ url: abs, width, height, score: area - aspectPenalty });
  });

  return {
    title,
    description,
    ogImage,
    themeColor,
    jsonLd,
    candidateImages: selectBestImageCandidates(imgCandidates.map((c) => c.url), 12),
  };
}

export function selectBestImageCandidates(candidates: string[], maxCount = 12): string[] {
  const deduped = [...new Set(candidates.map((c) => c.trim()).filter(Boolean))];
  const filtered = deduped
    .filter((url) => /^https?:\/\//i.test(url))
    .filter((url) => !/\.(svg)(\?|$)/i.test(url))
    .filter((url) => !/logo|icon|avatar|favicon/i.test(url));

  const ranked = filtered.sort((a, b) => scoreImageUrl(b) - scoreImageUrl(a));
  return ranked.slice(0, maxCount);
}

export async function headCheckCandidatesWithinBudget(
  candidates: string[],
  budgetMs = 2_000,
): Promise<string[]> {
  const startedAt = Date.now();
  const valid: string[] = [];
  for (const candidate of candidates) {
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
      if (contentType.startsWith('image/')) valid.push(candidate);
    } catch {
      // ignore
    }
  }
  return valid.length > 0 ? valid : candidates.slice(0, 6);
}

export async function downloadAndUploadToR2Concurrently(input: {
  projectId: string;
  urls: string[];
  keyPrefix: string;
  maxAssets?: number;
  concurrency?: number;
  totalBudgetMs?: number;
  timeoutMsPerRequest?: number;
  retries?: number;
}, deps?: {
  getCachedAsset?: (key: string) => Promise<{ publicUrl: string; r2Key: string; mimeType: string } | null>;
  setCachedAsset?: (
    key: string,
    value: { publicUrl: string; r2Key: string; mimeType: string },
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
  ) => Promise<{ publicUrl: string; r2Key: string; mimeType: string }>;
}): Promise<DownloadedAsset[]> {
  const startedAt = Date.now();
  const maxAssets = input.maxAssets ?? 12;
  const timeoutMsPerRequest = input.timeoutMsPerRequest ?? 2_000;
  const totalBudgetMs = input.totalBudgetMs ?? 8_000;
  const concurrency = Math.max(1, Math.min(input.concurrency ?? 6, 6));
  const urls = [...new Set(input.urls)].slice(0, maxAssets * 2);

  const queue = [...urls];
  const results: DownloadedAsset[] = [];

  async function worker() {
    while (queue.length > 0 && results.length < maxAssets) {
      if (Date.now() - startedAt > totalBudgetMs) return;
      const url = queue.shift();
      if (!url) return;
      const hash = hashUrl(url);
      const cacheKey = `asset:url:${hash}`;
      const cached = deps?.getCachedAsset
        ? await deps.getCachedAsset(cacheKey)
        : await redisGetJson<{ publicUrl: string; r2Key: string; mimeType: string }>(cacheKey);
      if (cached?.publicUrl && cached?.r2Key && cached?.mimeType) {
        results.push({
          sourceUrl: url,
          publicUrl: cached.publicUrl,
          r2Key: cached.r2Key,
          mimeType: cached.mimeType,
          fromCache: true,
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
        };
        if (deps?.setCachedAsset) {
          await deps.setCachedAsset(cacheKey, cacheValue, ASSET_CACHE_TTL_SEC);
        } else {
          await redisSetJson(cacheKey, cacheValue, ASSET_CACHE_TTL_SEC);
        }
        results.push({
          sourceUrl: url,
          publicUrl: uploaded.publicUrl,
          r2Key: uploaded.r2Key,
          mimeType: uploaded.mimeType,
          fromCache: false,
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
  const redisConnection = await getRedisConnection();
  await redisConnection.set(`project:status:${projectId}`, status, 'EX', DOMAIN_CACHE_TTL_SEC);
}

export async function getGenerationStatus(projectId: string): Promise<GenerationStatus | null> {
  const redisConnection = await getRedisConnection();
  const value = await redisConnection.get(`project:status:${projectId}`);
  if (value === 'draft' || value === 'enriching' || value === 'ready') return value;
  return null;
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
  if (/\.(jpg|jpeg|png|webp)(\?|$)/i.test(url)) score += 6;
  if (/sprite|thumb|small|icon|logo|avatar/i.test(url)) score -= 10;
  return score;
}

function absolutizeUrl(url: string | undefined, base: URL): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url, base).toString();
  } catch {
    return undefined;
  }
}
