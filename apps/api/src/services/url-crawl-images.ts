import { prisma } from '../lib/prisma.js';
import { downloadUrlToR2 } from '../lib/r2.js';
import { fetchWithRetry } from '../lib/http.js';
import {
  extractOgAndJsonLd,
  isPlaceholderImageUrl,
  normalizeHttpUrl,
  type ScoredImageCandidate,
} from './fast-generation.js';
import { scrapePageWithPlaywright } from './playwright-image-scraper.js';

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

export async function crawlWebsiteForDistinctImages(input: {
  projectId: string;
  websiteUrl: string;
  maxImages?: number;
  /** @deprecated no longer used — kept for call-site compatibility */
  maxPages?: number;
  /** @deprecated no longer used — kept for call-site compatibility */
  maxDepth?: number;
  /** @deprecated no longer used — kept for call-site compatibility */
  pageConcurrency?: number;
  downloadConcurrency?: number;
  /** @deprecated no longer used — kept for call-site compatibility */
  pageTimeoutMs?: number;
  crawlBudgetMs?: number;
  downloadTimeoutMs?: number;
  keyPrefix?: string;
}): Promise<UrlCrawlAcquisitionResult> {
  const startedAt = Date.now();
  const maxImages = input.maxImages ?? 6;
  const downloadConcurrency = Math.max(1, Math.min(input.downloadConcurrency ?? 6, 6));
  const crawlBudgetMs = input.crawlBudgetMs ?? 12_000;
  const downloadTimeoutMs = input.downloadTimeoutMs ?? 2_500;
  const keyPrefix = input.keyPrefix ?? `projects/${input.projectId}/scraped-images`;

  const normalizedUrl = normalizeHttpUrl(input.websiteUrl);

  let finalUrl = normalizedUrl;
  let companyName = '';
  let businessDescription = '';
  let businessPhone = '';
  let businessAddress = '';
  let accentColor = '';
  const logoCandidates = new Set<string>();

  const candidateSeen = new Set<string>();
  const candidateQueue: ScoredImageCandidate[] = [];
  const uploads: CrawledUploadedAsset[] = [];
  const uploadedHashes = new Set<string>();
  const selectedImageUrls = new Set<string>();

  let imageDownloadAttempts = 0;
  let uploadSuccessCount = 0;
  let skippedDuplicateUrls = 0;
  let skippedDuplicateHashes = 0;
  let totalDownloadMs = 0;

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

  async function downloadWorker() {
    while (uploads.length < maxImages) {
      const candidate = candidateQueue.shift();
      if (!candidate) return;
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

  // ── Phase 1: metadata fetch + Playwright scrape in parallel ──────────────
  // A single lightweight HTTP fetch extracts OG/JSON-LD metadata (company name,
  // description, logo, accent colour).  Playwright runs at the same time for
  // image candidates.  Neither waits for the other.
  const metadataTask = fetchWithRetry(normalizedUrl, {
    timeoutMs: 3_000,
    retries: 0,
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
    },
  })
    .then(async (response) => {
      if (!response.ok) return;
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
      if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) return;
      const html = await response.text();
      finalUrl = response.url || finalUrl;
      const parsed = extractOgAndJsonLd(html, response.url || normalizedUrl);
      companyName = parsed.businessName || parsed.title || '';
      businessDescription = parsed.businessDescription || parsed.description || '';
      businessPhone = parsed.businessPhone || '';
      businessAddress = parsed.businessAddress || '';
      if (parsed.themeColor) accentColor = parsed.themeColor;
      for (const logo of parsed.logoCandidates) {
        if (logo && !isPlaceholderImageUrl(logo)) logoCandidates.add(logo);
      }
    })
    .catch(() => { /* metadata is best-effort */ });

  const playwrightTask = scrapePageWithPlaywright(normalizedUrl, {
    // Draft (budget=5s)  → 3 000 ms: fast path, challenge bypass skipped.
    // Enrichment (25s)   → 23 000 ms: full challenge bypass + scrolling.
    timeoutMs: Math.min(Math.max(crawlBudgetMs - 2_000, 3_000), 40_000),
    maxCandidates: 30,
  })
    .then((candidates) => {
      enqueueCandidates(candidates);
    })
    .catch((err: unknown) => {
      // eslint-disable-next-line no-console
      console.warn('[playwright-scraper] root page failed', {
        url: normalizedUrl,
        error: err instanceof Error ? err.message : String(err),
      });
    });

  await Promise.all([metadataTask, playwrightTask]);

  // ── Phase 2: download all Playwright candidates to R2 ────────────────────
  // Sort by score descending so highest-quality candidates are downloaded first
  // and fill the maxImages slots before lower-scored ones.
  candidateQueue.sort((a, b) => b.score - a.score);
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
      pagesQueued: 1,
      pagesFetched: 1,
      pagesSkipped: 0,
      candidateCountByPage: [],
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
