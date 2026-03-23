import { chromium, type Browser } from 'playwright-core';
import type { ScoredImageCandidate } from './fast-generation.js';

// ---------------------------------------------------------------------------
// Browser pool — lazy singleton, auto-reconnects on disconnect
// ---------------------------------------------------------------------------

let _browser: Browser | null = null;
let _launchPromise: Promise<Browser> | null = null;

/**
 * Path to the system-installed Chromium binary.
 * In Docker (Dockerfile.worker) we install Chromium via apt and export
 * CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium. Falls back to the common
 * apt path so local Docker runs work without setting the env var. 
 */
const CHROMIUM_EXECUTABLE =
  process.env.CHROMIUM_EXECUTABLE_PATH ?? '/usr/bin/chromium';

async function acquireBrowser(): Promise<Browser> {
  if (_browser?.isConnected()) return _browser;
  if (_launchPromise) return _launchPromise;

  _launchPromise = chromium.launch({
    executablePath: CHROMIUM_EXECUTABLE,
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage', // Use /tmp instead of /dev/shm (important in Docker)
      '--disable-gpu',
      '--no-first-run',
    ],
  });

  try {
    _browser = await _launchPromise;
  } finally {
    _launchPromise = null;
  }

  _browser.on('disconnected', () => {
    _browser = null;
    _launchPromise = null;
  });

  return _browser;
}

export async function closePlaywrightBrowser(): Promise<void> {
  const b = _browser;
  _browser = null;
  _launchPromise = null;
  if (b) await b.close().catch(() => {});
}

// ---------------------------------------------------------------------------
// Image scraper
// ---------------------------------------------------------------------------

/**
 * Renders `url` in a headless Chromium page and extracts image candidates.
 * Handles JS-rendered sites, lazy-loaded images, OG/Twitter meta tags,
 * srcset, picture/source, and CSS background-image.
 *
 * Returns candidates sorted by score descending in `ScoredImageCandidate`
 * format so they can drop directly into `url-crawl-images.ts`'s queue.
 */
export async function scrapePageWithPlaywright(
  url: string,
  options?: { timeoutMs?: number; maxCandidates?: number },
): Promise<ScoredImageCandidate[]> {
  const totalTimeoutMs = options?.timeoutMs ?? 12_000;
  const maxCandidates = options?.maxCandidates ?? 30;

  const browser = await acquireBrowser();
  // Use a fresh context per scrape so the UA and cookies don't bleed across jobs.
  // A realistic desktop UA is critical — sites return blank pages to headless bots.
  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
    viewport: { width: 1920, height: 1080 },
    extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
  });
  const page = await context.newPage();

  try {
    // Block fonts, media, stylesheets — but never images
    await page.route('**/*', (route) => {
      const type = route.request().resourceType();
      if (type === 'font' || type === 'media' || type === 'stylesheet') {
        return route.abort();
      }
      return route.continue();
    });

    // Use 'load' (not 'networkidle') — modern SPAs never reach networkidle due to
    // continuous polling/analytics, causing a timeout before React/Vue renders any DOM.
    const navTimeoutMs = Math.max(2_000, totalTimeoutMs - 3_000);
    let navSucceeded = false;
    try {
      await page.goto(url, { timeout: navTimeoutMs, waitUntil: 'load' });
      navSucceeded = true;
    } catch {
      // Timeout or navigation error — proceed with whatever has rendered so far
      try {
        await page.waitForLoadState('domcontentloaded', { timeout: 2_000 });
      } catch {
        // carry on regardless
      }
    }

    // Give JS frameworks time to hydrate / render images into the DOM.
    // Longer wait on failure because domcontentloaded fires before React renders.
    await page.waitForTimeout(navSucceeded ? 1_500 : 2_500).catch(() => {});

    // Handle Cloudflare / anti-bot challenge pages ("Just a moment...", etc.).
    // The challenge page fires a JS redirect to the real site after ~2-5 seconds.
    // We detect it by title and wait for the subsequent navigation to complete.
    const initialTitle = await page.title().catch(() => '');
    const isChallengeTitle = /just a moment|checking your browser|attention required|enable javascript|please wait|ddos-guard|security check/i.test(initialTitle);
    // Only attempt the challenge bypass when there is enough time budget remaining.
    // ~5s is needed for navigation + initial wait + post-challenge load + DOM extraction.
    // Short-budget callers (API draft crawl) skip this and fail fast; the enrichment
    // worker always has enough budget (10s) to wait it out.
    const challengeWaitMs = totalTimeoutMs - 5_000;
    if (isChallengeTitle && challengeWaitMs > 500) {
      // eslint-disable-next-line no-console
      console.log('[playwright-scraper] anti-bot challenge detected, waiting for resolution', { title: initialTitle, challengeWaitMs });
      try {
        // Cloudflare's JS challenge auto-solves in ~3-5s then redirects to the real page.
        // Poll until the title changes; navigation will destroy the JS context and throw,
        // which is the normal signal that the redirect happened and the real page is loading.
        await page.waitForFunction(
          (t: string) => document.title !== t,
          initialTitle,
          { timeout: challengeWaitMs, polling: 300 },
        );
      } catch {
        // Either the context was destroyed by navigation (expected for Cloudflare redirect)
        // or the challenge timed out — both cases are fine, proceed with whatever loaded.
        // eslint-disable-next-line no-console
        console.log('[playwright-scraper] challenge wait ended (navigation or timeout)');
      }
      // Give the real page time to finish loading after the redirect.
      await page.waitForLoadState('domcontentloaded', { timeout: 3_000 }).catch(() => {});
      await page.waitForTimeout(1_500).catch(() => {});
    }

    // Scroll halfway down to trigger above-the-fold lazy loaders
    await page.evaluate(() => { window.scrollTo(0, document.body.scrollHeight / 2); }).catch(() => {});
    await page.waitForTimeout(500).catch(() => {});

    // Diagnostic: log where the browser actually ended up
    const finalUrl = page.url();
    const pageTitle = await page.title().catch(() => '');
    // eslint-disable-next-line no-console
    console.log('[playwright-scraper] nav', { requested: url, finalUrl, pageTitle, navSucceeded, challengeDetected: isChallengeTitle });

    // ---------------------------------------------------------------------------
    // DOM evaluation — runs inside the browser context (plain JS, no TS types)
    // ---------------------------------------------------------------------------
    const rawCandidates = await page.evaluate(() => {
      type Raw = { url: string; source: string; score: number; width?: number; height?: number };

      const base = document.baseURI || location.href;

      function resolve(href: string): string | null {
        const trimmed = (href ?? '').trim();
        if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return null;
        try { return new URL(trimmed, base).toString(); } catch { return null; }
      }

      function bestFromSrcset(srcset: string): string | null {
        if (!srcset) return null;
        let bestUrl: string | null = null;
        let bestW = 0;
        for (const part of srcset.split(',')) {
          const tokens = part.trim().split(/\s+/);
          const u = tokens[0];
          if (!u) continue;
          const w = parseFloat(tokens[1] || '1');
          if (w >= bestW) { bestW = w; bestUrl = u; }
        }
        return bestUrl;
      }

      function inMain(el: Element): boolean {
        return !!el.closest('main, [role="main"], article, .content, #content, .main, #main');
      }

      function inChrome(el: Element): boolean {
        return !!el.closest('nav, header, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"]');
      }

      function sizeScore(w?: number, h?: number): number {
        if (!w || !h) return 0;
        return Math.min(80, (w * h) / 10_000);
      }

      function aspectScore(w?: number, h?: number): number {
        if (!w || !h) return 0;
        const r = w / h;
        if (r >= 1.2 && r <= 2.5) return 20;  // Good landscape content ratio
        if (r > 5 || r < 0.2) return -30;      // Very wide/tall = likely banner or icon
        return 0;
      }

      const results: Raw[] = [];

      // --- OG / Twitter meta (highest priority) ---
      const ogImage =
        document.querySelector<HTMLMetaElement>('meta[property="og:image"]')?.content;
      const twImage =
        document.querySelector<HTMLMetaElement>('meta[name="twitter:image"]')?.content ??
        document.querySelector<HTMLMetaElement>('meta[name="twitter:image:src"]')?.content;

      for (const [src, base_score] of [[ogImage, 200], [twImage, 180]] as [string | undefined, number][]) {
        if (!src) continue;
        const u = resolve(src);
        if (u) results.push({ url: u, source: 'og', score: base_score });
      }

      // --- <picture> / <source> elements ---
      for (const source of Array.from(document.querySelectorAll<HTMLSourceElement>('picture source[srcset]'))) {
        const best = bestFromSrcset(source.srcset);
        if (!best) continue;
        const u = resolve(best);
        if (!u) continue;
        const img = source.closest('picture')?.querySelector('img');
        const w = img?.naturalWidth || undefined;
        const h = img?.naturalHeight || undefined;
        const el = source.closest('picture') ?? source;
        results.push({
          url: u, source: 'img',
          score: 80 + sizeScore(w, h) + aspectScore(w, h) + (inMain(el) ? 50 : 0) + (inChrome(el) ? -40 : 0),
          width: w, height: h,
        });
      }

      // --- <img> elements ---
      for (const img of Array.from(document.querySelectorAll<HTMLImageElement>('img'))) {
        // Support common lazy-loading attribute patterns
        let src =
          img.dataset['src'] ??
          img.dataset['lazySrc'] ??
          img.dataset['originalSrc'] ??
          img.dataset['original'] ??
          img.src;
        const ss = img.dataset['srcset'] ?? img.srcset;
        if (ss) { const b = bestFromSrcset(ss); if (b) src = b; }
        if (!src) continue;
        const u = resolve(src);
        if (!u) continue;

        const w = img.naturalWidth || img.width || undefined;
        const h = img.naturalHeight || img.height || undefined;

        results.push({
          url: u, source: 'img',
          score: 60 + sizeScore(w, h) + aspectScore(w, h) + (inMain(img) ? 50 : 0) + (inChrome(img) ? -40 : 0),
          width: w || undefined, height: h || undefined,
        });
      }

      // --- CSS background-image on visible elements ---
      // Cap at 400 elements for performance
      const allEls = Array.from(document.querySelectorAll<HTMLElement>('*')).slice(0, 400);
      for (const el of allEls) {
        const bg = getComputedStyle(el).backgroundImage;
        if (!bg || bg === 'none') continue;
        const m = bg.match(/url\(["']?([^"')]+)["']?\)/);
        if (!m?.[1]) continue;
        const u = resolve(m[1]);
        if (!u) continue;
        const r = el.getBoundingClientRect();
        const w = r.width ? Math.round(r.width) : undefined;
        const h = r.height ? Math.round(r.height) : undefined;
        results.push({
          url: u, source: 'img',
          score: 30 + sizeScore(w, h) + aspectScore(w, h) + (inMain(el) ? 50 : 0) + (inChrome(el) ? -40 : 0),
          width: w, height: h,
        });
      }

      return results;
    });

    // ---------------------------------------------------------------------------
    // Post-processing: filter noise, deduplicate, rank
    // ---------------------------------------------------------------------------
    const REJECT_PATTERNS = [
      /favicon/i,
      /\.ico(\?|$)/i,
      /\.svg(\?|$)/i,
      /\.gif(\?|$)/i,
      /\blogo\b/i,
      /\bicon\b/i,
      /sprite/i,
      /placeholder/i,
      /loading/i,
      /spinner/i,
      /\b(tracking|pixel|1x1|spacer|blank)\b/i,
    ];

    const seen = new Set<string>();
    const filtered: ScoredImageCandidate[] = [];

    for (const c of rawCandidates.sort((a, b) => b.score - a.score)) {
      if (seen.has(c.url)) continue;
      seen.add(c.url);
      if (!c.url.startsWith('http')) continue;
      if (REJECT_PATTERNS.some((p) => p.test(c.url))) continue;
      // Reject demonstrably small images (tracking pixels, icons)
      if (c.width && c.height && (c.width < 300 || c.height < 300)) continue;
      if (c.width === 1 || c.height === 1) continue;

      filtered.push({
        url: c.url,
        source: c.source as ScoredImageCandidate['source'],
        score: c.score,
        width: c.width,
        height: c.height,
      });

      if (filtered.length >= maxCandidates) break;
    }

    // eslint-disable-next-line no-console
    console.log('[playwright-scraper] extracted', {
      url,
      rawCount: rawCandidates.length,
      filteredCount: filtered.length,
    });

    return filtered;
  } finally {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
  }
}
