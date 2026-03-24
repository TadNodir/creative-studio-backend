import * as cheerio from 'cheerio';
import { prisma } from '../lib/prisma.js';
import { downloadUrlToR2 } from '../lib/r2.js';
import { fetchWithRetry } from '../lib/http.js';
import {
  extractOgAndJsonLd,
  isPlaceholderImageUrl,
  normalizeHttpUrl,
  selectBestImageCandidatesDetailed,
  type ScoredImageCandidate,
} from './fast-generation.js';
import { scrapePageWithPlaywright } from './playwright-image-scraper.js';

type CrawlPage = { url: string; depth: number; priority: number };
type CrawledUploadedAsset = {
  assetId: string;
  sourceUrl: string;
  publicUrl: string;
  r2Key: string;
  mimeType: string;
  contentHash?: string;
  source: string;
  score?: number;
  width?: number;
  height?: number;
};

export type UrlCrawlAcquisitionResult = {
  normalizedUrl: string;
  finalUrl: string;
  companyName?: string;
  businessDescription?: string;
  businessPhone?: string;
  businessAddress?: string;
  accentColor?: string;
  logoCandidates: string[];
  uploaded: CrawledUploadedAsset[];
  telemetry: {
    pagesQueued: number;
    pagesFetched: number;
    pagesSkipped: number;
    candidateCountByPage: Array<{ url: string; count: number }>;
    imageDownloadAttempts: number;
    uploadSuccessCount: number;
    distinctHashCount: number;
    selectedImageUrls: string[];
    skippedDuplicateUrls: number;
    skippedDuplicateHashes: number;
    totalCrawlMs: number;
    totalDownloadMs: number;
  };
};

const HIGH_VALUE_PATTERNS = [
  /^\/$/,
  /^\/about/i,
  /^\/products?/i,
  /^\/services?/i,
  /^\/shop/i,
  /^\/portfolio/i,
  /^\/gallery/i,
  /^\/projects?/i,
  /^\/work/i,
  /^\/locations?/i,
  /^\/facilities?/i,
  /^\/campus/i,
  /^\/news/i,
  /^\/press/i,
  /^\/blog/i,
];

const SKIP_PATTERNS = [
  /login/i,
  /privacy/i,
  /terms/i,
  /legal/i,
  /cart/i,
  /account/i,
  /support/i,
  /docs?/i,
];

export async function crawlWebsiteForDistinctImages(input: {
  projectId: string;
  websiteUrl: string;
  maxImages?: number;
  maxPages?: number;
  maxDepth?: number;
  pageConcurrency?: number;
  downloadConcurrency?: number;
  pageTimeoutMs?: number;
  crawlBudgetMs?: number;
  downloadTimeoutMs?: number;
  keyPrefix?: string;
}): Promise<UrlCrawlAcquisitionResult> {
  const startedAt = Date.now();
  const maxImages = input.maxImages ?? 6;
  const maxPages = input.maxPages ?? 10;
  const maxDepth = input.maxDepth ?? 1;
  const pageConcurrency = Math.max(1, Math.min(input.pageConcurrency ?? 5, 6));
  const downloadConcurrency = Math.max(1, Math.min(input.downloadConcurrency ?? 6, 6));
  const pageTimeoutMs = input.pageTimeoutMs ?? 2_500;
  const crawlBudgetMs = input.crawlBudgetMs ?? 12_000;
  const downloadTimeoutMs = input.downloadTimeoutMs ?? 2_500;
  const keyPrefix = input.keyPrefix ?? `projects/${input.projectId}/scraped-images`;

  const normalizedUrl = normalizeHttpUrl(input.websiteUrl);
  const normalizedRoot = new URL(normalizedUrl);
  const rootHost = normalizedRoot.hostname.toLowerCase();

  let finalUrl = normalizedUrl;
  let companyName = '';
  let businessDescription = '';
  let businessPhone = '';
  let businessAddress = '';
  let accentColor = '';
  const logoCandidates = new Set<string>();

  const pageQueue: CrawlPage[] = [{ url: normalizedUrl, depth: 0, priority: 1000 }];
  const pageSeen = new Set<string>([stripHash(normalizedUrl)]);
  const candidateSeen = new Set<string>();
  const candidateQueue: ScoredImageCandidate[] = [];
  const candidateCountByPage: Array<{ url: string; count: number }> = [];
  const uploads: CrawledUploadedAsset[] = [];
  const uploadedHashes = new Set<string>();
  const selectedImageUrls = new Set<string>();

  let pagesQueued = 1;
  let pagesFetched = 0;
  let pagesSkipped = 0;
  let imageDownloadAttempts = 0;
  let uploadSuccessCount = 0;
  let skippedDuplicateUrls = 0;
  let skippedDuplicateHashes = 0;
  let totalDownloadMs = 0;
  let crawlDone = false;
  let fetchingWorkers = 0;

  const crawlDeadline = startedAt + crawlBudgetMs;

  async function loadSitemapCandidates(baseUrl: string): Promise<string[]> {
    try {
      const u = new URL(baseUrl);
      u.pathname = '/sitemap.xml';
      u.search = '';
      u.hash = '';
      const res = await fetchWithRetry(u.toString(), {
        timeoutMs: 2_000,
        retries: 0,
        headers: {
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
          accept: 'application/xml,text/xml;q=0.9,*/*;q=0.1',
        },
      });
      if (!res.ok) return [];
      const xml = await res.text();
      const locMatches = [...xml.matchAll(/<loc>([^<]+)<\/loc>/gi)].map((m) => m[1]?.trim()).filter(Boolean) as string[];
      const out: string[] = [];
      for (const loc of locMatches) {
        try {
          const parsed = new URL(loc, baseUrl);
          if (!isSameSite(parsed, rootHost)) continue;
          if (shouldSkipPath(parsed.pathname)) continue;
          out.push(stripHash(parsed.toString()));
        } catch {
          // ignore invalid
        }
        if (out.length >= 50) break;
      }
      return out;
    } catch {
      return [];
    }
  }

  function enqueuePage(url: string, depth: number, anchorText?: string) {
    if (depth > maxDepth) return;
    const clean = stripHash(url);
    if (pageSeen.has(clean)) return;
    if (pageQueue.length >= 60) return;
    try {
      const parsed = new URL(clean);
      if (!isSameSite(parsed, rootHost)) return;
      if (shouldSkipPath(parsed.pathname)) return;
      const priority = computePagePriority(parsed.pathname, anchorText);
      pageSeen.add(clean);
      pageQueue.push({ url: clean, depth, priority });
      pagesQueued += 1;
    } catch {
      // ignore
    }
  }

  function enqueueCandidates(candidates: ScoredImageCandidate[]) {
    for (const candidate of candidates) {
      const normalized = normalizeCandidateUrl(candidate.url);
      if (!normalized) continue;
      if (candidateSeen.has(normalized)) {
        skippedDuplicateUrls += 1;
        continue;
      }
      if (shouldRejectSlideshowCandidate(candidate.url, candidate.width, candidate.height)) continue;
      candidateSeen.add(normalized);
      candidateQueue.push({ ...candidate, url: normalized });
    }
  }

  async function crawlWorker() {
    while (!crawlDone) {
      if (Date.now() >= crawlDeadline) return;
      if (uploads.length >= maxImages) return;
      if (pagesFetched >= maxPages) return;

      if (pageQueue.length === 0) {
        // Wait if another worker is still fetching (it may enqueue new pages).
        if (fetchingWorkers === 0) return;
        await new Promise((resolve) => setTimeout(resolve, 30));
        continue;
      }

      pageQueue.sort((a, b) => b.priority - a.priority);
      const current = pageQueue.shift();
      if (!current) continue;
      pagesFetched += 1;
      fetchingWorkers += 1;

      try {
        const response = await fetchWithRetry(current.url, {
          timeoutMs: pageTimeoutMs,
          retries: 0,
          headers: {
            'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'accept-language': 'en-US,en;q=0.9',
          },
        });
        if (!response.ok) {
          pagesSkipped += 1;
          continue;
        }
        const contentType = (response.headers.get('content-type') || '').toLowerCase();
        if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
          pagesSkipped += 1;
          continue;
        }
        const html = await response.text();
        finalUrl = response.url || finalUrl;
        const parsed = extractOgAndJsonLd(html, response.url || current.url);
        if (!companyName) companyName = parsed.businessName || parsed.title || '';
        if (!businessDescription) businessDescription = parsed.businessDescription || parsed.description || '';
        if (!businessPhone) businessPhone = parsed.businessPhone || '';
        if (!businessAddress) businessAddress = parsed.businessAddress || '';
        if (!accentColor && parsed.themeColor) accentColor = parsed.themeColor;
        for (const logo of parsed.logoCandidates) {
          if (logo && !isPlaceholderImageUrl(logo)) logoCandidates.add(logo);
        }
        const pageCandidates = selectBestImageCandidatesDetailed(parsed.scoredCandidates, 18)
          .filter((c) => !isPlaceholderImageUrl(c.url));
        candidateCountByPage.push({ url: current.url, count: pageCandidates.length });
        enqueueCandidates(pageCandidates);

        const $ = cheerio.load(html);
        $('a[href]').each((_, el) => {
          const href = $(el).attr('href');
          if (!href) return;
          const text = $(el).text().trim();
          try {
            const target = new URL(href, response.url || current.url);
            enqueuePage(target.toString(), current.depth + 1, text);
          } catch {
            // ignore bad href
          }
        });
      } catch {
        pagesSkipped += 1;
      } finally {
        fetchingWorkers -= 1;
      }
    }
  }

  async function downloadWorker() {
    while (!crawlDone || candidateQueue.length > 0) {
      if (uploads.length >= maxImages) return;
      const candidate = candidateQueue.shift();
      if (!candidate) {
        if (crawlDone) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
        continue;
      }
      if (shouldRejectSlideshowCandidate(candidate.url, candidate.width, candidate.height)) continue;
      imageDownloadAttempts += 1;
      const downStarted = Date.now();
      try {
        const uploaded = await downloadUrlToR2(candidate.url, keyPrefix, {
          maxBytes: 10 * 1024 * 1024,
          allowedMimePrefixes: ['image/'],
          timeoutMs: downloadTimeoutMs,
          retries: 1,
        });
        totalDownloadMs += Date.now() - downStarted;
        if (uploadedHashes.has(uploaded.contentHash)) {
          skippedDuplicateHashes += 1;
          continue;
        }
        uploadedHashes.add(uploaded.contentHash);
        selectedImageUrls.add(uploaded.publicUrl);

        const created = await prisma.asset.create({
          data: {
            projectId: input.projectId,
            type: 'image',
            source: 'scrape',
            originalUrl: `${candidate.source}|${candidate.url}|${uploaded.contentHash ?? ''}`,
            r2Key: uploaded.r2Key,
            mimeType: uploaded.mimeType,
          },
          select: { id: true },
        });
        uploads.push({
          assetId: created.id,
          sourceUrl: candidate.url,
          publicUrl: uploaded.publicUrl,
          r2Key: uploaded.r2Key,
          mimeType: uploaded.mimeType,
          contentHash: uploaded.contentHash,
          source: candidate.source,
          score: candidate.score,
          width: candidate.width,
          height: candidate.height,
        });
        uploadSuccessCount += 1;
      } catch {
        totalDownloadMs += Date.now() - downStarted;
      }
    }
  }

  const sitemapPages = await loadSitemapCandidates(normalizedUrl);
  for (const u of sitemapPages.slice(0, 24)) {
    enqueuePage(u, 1);
  }

  // Run Playwright first — it renders JS, sees lazy-loaded images, reads CSS
  // backgrounds, and handles SPAs/Next.js sites that return blank HTML to a
  // plain fetch.  Only fall through to the HTTP crawl workers when Playwright
  // alone found fewer than maxImages distinct candidates.
  try {
    const playwrightCandidates = await scrapePageWithPlaywright(normalizedUrl, {
      // Draft (budget=5s)  → 3 000 ms: fast path, challenge bypass skipped.
      // Enrichment (25s)   → 23 000 ms: full challenge bypass + scrolling.
      timeoutMs: Math.min(Math.max(crawlBudgetMs - 2_000, 3_000), 40_000),
      maxCandidates: 30,
    });
    enqueueCandidates(playwrightCandidates);
  } catch (err: unknown) {
    // eslint-disable-next-line no-console
    console.warn('[playwright-scraper] root page failed, falling through to HTTP crawl', {
      url: normalizedUrl,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // HTTP crawl: only run when Playwright didn't surface enough candidates.
  if (candidateQueue.length < maxImages) {
    await Promise.all(Array.from({ length: pageConcurrency }, () => crawlWorker()));
  }
  crawlDone = true;
  await Promise.all(Array.from({ length: downloadConcurrency }, () => downloadWorker()));

  const uploaded = uploads.slice(0, maxImages);

  return {
    normalizedUrl,
    finalUrl,
    companyName: companyName || undefined,
    businessDescription: businessDescription || undefined,
    businessPhone: businessPhone || undefined,
    businessAddress: businessAddress || undefined,
    accentColor: accentColor || undefined,
    logoCandidates: [...logoCandidates],
    uploaded,
    telemetry: {
      pagesQueued,
      pagesFetched,
      pagesSkipped,
      candidateCountByPage,
      imageDownloadAttempts,
      uploadSuccessCount,
      distinctHashCount: uploadedHashes.size,
      selectedImageUrls: [...selectedImageUrls].slice(0, maxImages),
      skippedDuplicateUrls,
      skippedDuplicateHashes,
      totalCrawlMs: Math.min(Date.now() - startedAt, crawlBudgetMs),
      totalDownloadMs,
    },
  };
}

function stripHash(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    return u.toString();
  } catch {
    return url;
  }
}

function isSameSite(url: URL, rootHost: string): boolean {
  const host = url.hostname.toLowerCase();
  return host === rootHost || host.endsWith(`.${rootHost}`) || rootHost.endsWith(`.${host}`);
}

function computePagePriority(pathname: string, anchorText?: string): number {
  let score = 0;
  const path = pathname.toLowerCase();
  if (path === '/' || path === '') score += 80;
  for (const pattern of HIGH_VALUE_PATTERNS) {
    if (pattern.test(path)) {
      score += 60;
      break;
    }
  }
  if (anchorText) {
    const t = anchorText.toLowerCase();
    if (/(about|products?|services?|portfolio|gallery|projects?|work|locations?|facilities?|campus|news|press|blog)/.test(t)) {
      score += 25;
    }
  }
  if (shouldSkipPath(path)) score -= 150;
  return score;
}

function shouldSkipPath(pathname: string): boolean {
  const value = pathname.toLowerCase();
  return SKIP_PATTERNS.some((p) => p.test(value));
}

function normalizeCandidateUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (!/^https?:$/i.test(u.protocol)) return null;
    u.hash = '';
    return u.toString();
  } catch {
    return null;
  }
}

function shouldRejectSlideshowCandidate(url: string, width?: number, height?: number): boolean {
  const lower = String(url || '').toLowerCase();
  if (!/^https?:\/\//i.test(lower)) return true;
  if (isPlaceholderImageUrl(lower)) return true;
  if (lower.startsWith('data:')) return true;
  if (/\.(gif)(\?|$)/i.test(lower)) return true;
  if (/(tracking|pixel|spacer)(?:[./_-]|$)/i.test(lower)) return true;
  if (/(logo|favicon|icon|sprite|avatar|wordmark|brandmark|open_graph_logo|apple-touch-icon|mask-icon)(?:[./_-]|$)/i.test(lower)) {
    return true;
  }
  const looksLikeImage =
    /\.(png|jpe?g|webp|avif|jfif)(\?|$)/i.test(lower) ||
    /(format|fm|image|img|photo|media)/i.test(lower);
  if (!looksLikeImage && width === undefined && height === undefined) return true;
  return false;
}
