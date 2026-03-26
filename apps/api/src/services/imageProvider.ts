/**
 * imageProvider.ts
 *
 * 3-step fallback pipeline used when Playwright + HTTP crawl returned < 6 images.
 * Playwright is intentionally NOT re-run here — it already ran in url-crawl-images.ts.
 *
 * Step 1: Page screenshots → R2 (graceful skip if R2 unavailable)
 * Step 2: SerpAPI Google Images Light (skipped if SERPAPI_KEY absent)
 * Step 3: Branded SVG placeholder data: URIs (always succeeds)
 */
import { createHash, randomUUID } from 'node:crypto';
import { fetchWithRetry } from '../lib/http.js';
import { downloadUrlToR2, uploadBufferToR2 } from '../lib/r2.js';
import { screenshotPageSections } from './playwright-image-scraper.js';

const TARGET_COUNT = 6;
/** Minimum PNG bytes to treat a screenshot as non-blank (blank=pure color≈few KB). */
const MIN_SCREENSHOT_BYTES = 20_000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeBrandedPlaceholderSvg(slotIndex: number, brandName: string): Buffer {
  const COLORS = ['#1e3a5f', '#2d6a4f', '#7b2d8b', '#c0392b', '#1a535c', '#b45309'];
  const bg = COLORS[slotIndex % COLORS.length];
  const safeLabel = brandName
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .slice(0, 60);
  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080" viewBox="0 0 1920 1080">
  <defs>
    <linearGradient id="g${slotIndex}" x1="0" x2="1" y1="0" y2="1">
      <stop offset="0%" stop-color="${bg}"/>
      <stop offset="100%" stop-color="#0d1117"/>
    </linearGradient>
  </defs>
  <rect width="1920" height="1080" fill="url(#g${slotIndex})"/>
  <circle cx="${300 + slotIndex * 60}" cy="${200 + slotIndex * 50}" r="160" fill="#ffffff" opacity="0.06"/>
  <circle cx="${1620 - slotIndex * 40}" cy="${860 - slotIndex * 30}" r="220" fill="#ffffff" opacity="0.04"/>
  <text x="960" y="490" fill="#ffffff" font-size="80" font-family="Arial, sans-serif" font-weight="700" text-anchor="middle">${safeLabel}</text>
  <text x="960" y="590" fill="#ffffff" font-size="36" font-family="Arial, sans-serif" opacity="0.7" text-anchor="middle">Image ${slotIndex + 1}</text>
</svg>`;
  return Buffer.from(svg, 'utf8');
}

function svgToDataUri(buf: Buffer): string {
  return `data:image/svg+xml;base64,${buf.toString('base64')}`;
}

async function uploadGracefully(
  buf: Buffer,
  key: string,
  contentType: string,
): Promise<string | null> {
  try {
    return await uploadBufferToR2(buf, key, contentType);
  } catch {
    return null;
  }
}

async function fetchSerpApiImages(query: string, count: number): Promise<string[]> {
  const apiKey = process.env.SERPAPI_KEY?.trim();
  if (!apiKey) return [];

  try {
    const reqUrl = new URL('https://serpapi.com/search');
    reqUrl.searchParams.set('engine', 'google_images_light');
    reqUrl.searchParams.set('q', query);
    reqUrl.searchParams.set('image_type', 'photo');
    reqUrl.searchParams.set('safe', 'active');
    reqUrl.searchParams.set('api_key', apiKey);

    const resp = await fetchWithRetry(reqUrl.toString(), { timeoutMs: 5_000, retries: 0 });
    if (!resp.ok) {
      // eslint-disable-next-line no-console
      console.warn('[imageProvider] SerpAPI non-OK response', { status: resp.status, query });
      return [];
    }

    const json = (await resp.json()) as Record<string, unknown>;
    const items = Array.isArray(json.images_results)
      ? (json.images_results as Record<string, unknown>[])
      : [];
    // eslint-disable-next-line no-console
    console.log('[imageProvider] SerpAPI response', { query, itemCount: items.length });

    return items
      .map((item) => String(item.original ?? ''))
      .filter((u) => /^https?:\/\//i.test(u))
      .filter((u) => {
        // Skip obviously small/thumbnail images based on URL patterns
        return !/thumbs?\.|thumbnail|\.gif(\?|$)/i.test(u);
      })
      .slice(0, count);
  } catch {
    return [];
  }
}

function brandFromUrl(url: string): string {
  try {
    const hostname = new URL(url).hostname.replace(/^www\./i, '');
    return (hostname.split('.')[0] ?? hostname).replace(/[-_]+/g, ' ') || 'Brand';
  } catch {
    return 'Brand';
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface GetAdImagesOptions {
  /** Used to namespace R2 screenshot keys. Falls back to 'scratch'. */
  projectId?: string;
  /** Overall budget in ms. Default: 18 000. */
  timeoutMs?: number;
}

/**
 * Returns exactly 6 image URLs/data: URIs for the given URL.
 * Called only when Playwright + HTTP crawl already ran and found < 6 images.
 *
 * Pipeline order:
 *   1. Page screenshots uploaded to R2 (graceful skip if R2 unavailable)
 *   2. SerpAPI Google Images Light (skipped if SERPAPI_KEY absent)
 *   3. Branded SVG placeholder data: URIs (always succeeds)
 */
export async function getAdImages(
  url: string,
  options?: GetAdImagesOptions,
): Promise<string[]> {
  const budget = options?.timeoutMs ?? 18_000;
  const startedAt = Date.now();
  const keyPrefix = options?.projectId
    ? `projects/${options.projectId}/screenshots`
    : 'scratch/screenshots';

  const results: string[] = [];

  function elapsed(): number {
    return Date.now() - startedAt;
  }

  // ── Step 1: Page screenshots ──────────────────────────────────────────────
  {
    const remaining = budget - elapsed();
    const step1Budget = Math.min(remaining - 3_000, 8_000);
    if (step1Budget > 2_000) {
      const needed = TARGET_COUNT - results.length;
      const step1Start = Date.now();
      try {
        const shots = await screenshotPageSections(url, {
          timeoutMs: step1Budget,
          maxShots: needed + 2,
        });
        for (const buf of shots) {
          if (results.length >= TARGET_COUNT) break;
          if (buf.byteLength < MIN_SCREENSHOT_BYTES) continue;
          const hash = createHash('sha1').update(buf).digest('hex').slice(0, 10);
          const key = `${keyPrefix}/${hash}-${randomUUID()}.png`;
          const publicUrl = await uploadGracefully(buf, key, 'image/png');
          if (publicUrl) results.push(publicUrl);
        }
      } catch {
        // Screenshots failed — continue
      }
      // eslint-disable-next-line no-console
      console.log(
        `[imageProvider] Step 1 (screenshots): ${results.length}/${TARGET_COUNT} in ${Date.now() - step1Start}ms`,
      );
    }
  }

  if (results.length >= TARGET_COUNT) return results.slice(0, TARGET_COUNT);

  // ── Step 2: SerpAPI Google Images Light ───────────────────────────────────
  {
    const apiKey = process.env.SERPAPI_KEY?.trim();
    if (apiKey && budget - elapsed() > 2_000) {
      const needed = TARGET_COUNT - results.length;
      const step2Start = Date.now();
      const brand = brandFromUrl(url);
      const query = `${brand} business photos`;
      // eslint-disable-next-line no-console
      console.log('[imageProvider] Step 2 (SerpAPI): query', { query, needed });
      const serpUrls = await fetchSerpApiImages(query, needed).catch((err: unknown) => {
        // eslint-disable-next-line no-console
        console.warn('[imageProvider] SerpAPI fetch threw', { error: err instanceof Error ? err.message : String(err) });
        return [] as string[];
      });
      for (const u of serpUrls) {
        if (results.length >= TARGET_COUNT) break;
        try {
          const uploaded = await downloadUrlToR2(u, keyPrefix, {
            maxBytes: 10 * 1024 * 1024,
            allowedMimePrefixes: ['image/'],
            timeoutMs: 3_000,
            retries: 0,
          });
          results.push(uploaded.publicUrl);
        } catch {
          // R2 unavailable or hotlink blocked — use raw URL as fallback
          results.push(u);
        }
      }
      // eslint-disable-next-line no-console
      console.log(
        `[imageProvider] Step 2 (SerpAPI): ${results.length}/${TARGET_COUNT} in ${Date.now() - step2Start}ms`,
      );
    } else {
      // eslint-disable-next-line no-console
      console.log(
        `[imageProvider] Step 2 (SerpAPI): skipped (key=${!!process.env.SERPAPI_KEY?.trim()})`,
      );
    }
  }

  if (results.length >= TARGET_COUNT) return results.slice(0, TARGET_COUNT);

  // ── Step 3: Branded SVG placeholder images ────────────────────────────────
  {
    const brand = brandFromUrl(url);
    const needed = TARGET_COUNT - results.length;
    for (let i = 0; i < needed; i++) {
      const slotIndex = results.length;
      const buf = makeBrandedPlaceholderSvg(slotIndex, brand);
      const hash = createHash('sha1').update(buf).digest('hex').slice(0, 10);
      const key = `${keyPrefix}/placeholder-${hash}-${i}.svg`;
      const publicUrl = await uploadGracefully(buf, key, 'image/svg+xml');
      results.push(publicUrl ?? svgToDataUri(buf));
    }
    // eslint-disable-next-line no-console
    console.log(
      `[imageProvider] Step 3 (placeholders): ${results.length}/${TARGET_COUNT} total in ${elapsed()}ms`,
    );
  }

  return results.slice(0, TARGET_COUNT);
}
