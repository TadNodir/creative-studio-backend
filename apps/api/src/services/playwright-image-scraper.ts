import { chromium, type Browser } from 'playwright';
import type { ScoredImageCandidate } from './fast-generation.js';

// ---------------------------------------------------------------------------
// Browser pool — lazy singleton, auto-reconnects on disconnect
// ---------------------------------------------------------------------------

let _browser: Browser | null = null;
let _launchPromise: Promise<Browser> | null = null;

/**
 * Stealth init script injected into every page before any JS runs.
 * Patches the browser fingerprint so Cloudflare and other bot-detectors
 * see a real Chrome session instead of a headless one.
 */
const STEALTH_INIT_SCRIPT = `
  // Remove the webdriver flag that headless Chrome exposes
  Object.defineProperty(navigator, 'webdriver', { get: () => undefined });

  // Fake a minimal plugins list (headless Chrome has 0 plugins)
  Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });

  // Ensure language list looks like a real US browser
  Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });

  // Add the chrome runtime object that headless builds omit
  window.chrome = { runtime: {}, loadTimes: function(){}, csi: function(){}, app: {} };

  // Patch permissions.query so Cloudflare's notification check passes
  (function() {
    var _orig = window.navigator.permissions.query.bind(window.navigator.permissions);
    window.navigator.permissions.query = function(params) {
      if (params && params.name === 'notifications') {
        return Promise.resolve({ state: Notification.permission, onchange: null });
      }
      return _orig(params);
    };
  })();
`;

async function acquireBrowser(): Promise<Browser> {
  if (_browser?.isConnected()) return _browser;
  if (_launchPromise) return _launchPromise;

  // When CHROMIUM_EXECUTABLE_PATH is set (e.g. CI override), use it.
  // Otherwise let playwright use its own managed Chromium binary — it ships
  // a patched build that is harder to fingerprint than the system apt package.
  const executablePath = process.env.CHROMIUM_EXECUTABLE_PATH || undefined;

  _launchPromise = chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--no-first-run',
      '--disable-blink-features=AutomationControlled',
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
 * Stealth patches are injected before each page load to bypass Cloudflare
 * IUAM and other bot-detection systems.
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

  // Inject stealth patches into every page in this context before any JS runs.
  await context.addInitScript(STEALTH_INIT_SCRIPT);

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
    await page.waitForTimeout(navSucceeded ? 1_500 : 2_500).catch(() => {});

    // ---------------------------------------------------------------------------
    // Anti-bot / challenge page detection
    //
    // We split challenges into two categories:
    //   AUTO  — JS-based fingerprint checks that resolve automatically once the
    //           browser passes (Cloudflare IUAM, DDoS-Guard, etc.).  We wait up
    //           to challengeWaitMs for the page title to change, then retry.
    //   HARD  — CAPTCHA / IP-reputation blocks that require human interaction or
    //           a clean IP (Imperva, PerimeterX, DataDome, reCAPTCHA, AWS WAF…).
    //           We log these but do NOT waste budget waiting — they won't clear.
    // ---------------------------------------------------------------------------
    const initialTitle = await page.title().catch(() => '');
    const isAutoChallenge = /just a moment|checking your browser|ddos-guard|please wait/i.test(initialTitle);
    const isHardBlock    = /attention required|enable javascript|access denied|you have been blocked|pardon our interruption|human verification|security check|incapsula|perimeterx|datadome|bot protection/i.test(initialTitle);
    const isChallengeTitle = isAutoChallenge || isHardBlock;
    const challengeWaitMs  = isAutoChallenge ? totalTimeoutMs - 5_000 : 0;

    if (isChallengeTitle) {
      // eslint-disable-next-line no-console
      console.log('[playwright-scraper] anti-bot page detected', { title: initialTitle, kind: isAutoChallenge ? 'auto' : 'hard', challengeWaitMs });
    }

    if (isAutoChallenge && challengeWaitMs > 500) {
      try {
        await page.waitForFunction(
          (t: string) => document.title !== t,
          initialTitle,
          { timeout: challengeWaitMs, polling: 300 },
        );
      } catch {
        // eslint-disable-next-line no-console
        console.log('[playwright-scraper] auto-challenge wait ended (navigation or timeout)');
      }
      await page.waitForLoadState('domcontentloaded', { timeout: 3_000 }).catch(() => {});
      await page.waitForTimeout(1_500).catch(() => {});

      // If still on a challenge page, try navigating again — Cloudflare's JS may
      // have set a clearance cookie during the first load, allowing the second load
      // to bypass the challenge entirely.
      const postChallengeTitle = await page.title().catch(() => '');
      if (/just a moment|checking your browser|ddos-guard|please wait/i.test(postChallengeTitle)) {
        // eslint-disable-next-line no-console
        console.log('[playwright-scraper] still on auto-challenge, retrying navigation', { title: postChallengeTitle });
        try {
          await page.goto(url, { timeout: 12_000, waitUntil: 'load' });
          await page.waitForTimeout(2_500).catch(() => {});
        } catch {
          // best effort — proceed with whatever has rendered
        }
      }
    }

    // Attempt to dismiss common cookie-consent / GDPR overlays so they don't
    // occlude images or bloat the element list.
    await page.evaluate(() => {
      const selectors = [
        '#onetrust-accept-btn-handler',
        '.cc-btn.cc-accept',
        '[aria-label="Accept all"]',
        '[aria-label="Accept All"]',
        '[aria-label="Accept cookies"]',
        'button[id*="accept"][id*="cookie" i]',
        'button[id*="consent"][id*="accept" i]',
        'button[class*="accept"][class*="cookie" i]',
        '.cookie-accept',
        '#cookie-accept',
        '.js-accept-cookies',
        '[data-testid="cookie-accept"]',
      ];
      for (const sel of selectors) {
        const btn = document.querySelector(sel) as HTMLButtonElement | null;
        if (btn) { btn.click(); return; }
      }
    }).catch(() => {});
    await page.waitForTimeout(300).catch(() => {});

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
        if (r >= 1.2 && r <= 2.5) return 20;
        if (r > 5 || r < 0.2) return -30;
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

      // --- <figure role="img"> and hero/banner figures with CSS background-image ---
      // Sites like Apple, Samsung, etc. render hero images as <figure> elements
      // with background-image CSS rather than <img> tags.  We target them
      // specifically before the general CSS scan so they always get extracted.
      const seenFigures = new Set<Element>();
      for (const fig of Array.from(document.querySelectorAll<HTMLElement>(
        'figure[role="img"], figure[class*="hero"], figure[class*="image"], figure[class*="photo"], figure[class*="banner"], figure[class*="media"], figure[class*="unit"]',
      ))) {
        if (seenFigures.has(fig)) continue;
        seenFigures.add(fig);
        const bg = getComputedStyle(fig).backgroundImage;
        if (!bg || bg === 'none') continue;
        const m = bg.match(/url\(["']?([^"')]+)["']?\)/);
        if (!m?.[1]) continue;
        const u = resolve(m[1]);
        if (!u) continue;
        const r = fig.getBoundingClientRect();
        const w = r.width  ? Math.round(r.width)  : undefined;
        const h = r.height ? Math.round(r.height) : undefined;
        results.push({
          url: u, source: 'img',
          score: 70 + sizeScore(w, h) + aspectScore(w, h) + (inMain(fig) ? 50 : 0) + (inChrome(fig) ? -40 : 0),
          width: w, height: h,
        });
      }

      // --- CSS background-image on visible elements ---
      const allEls = Array.from(document.querySelectorAll<HTMLElement>('*')).slice(0, 800);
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

    // Normalize a URL for deduplication: strip responsive-image size and device
    // tokens from the filename so visually identical images at different
    // resolutions/breakpoints don't both make it into the candidate list.
    //
    // Strategy (applied in order):
    //   1. device prefix + dimension: -mobile-600x400, -desktop-1800x760
    //   2. bare NxN dimensions:       -600x400, _1800x760
    //   3. standalone device keywords: -mobile, -desktop, -tablet
    //   4. standalone size keywords:   -large, -small, -medium, -xl, -lg, -sm
    //   5. retina suffixes:            @2x, @3x
    //   6. query params:               ?w=600&h=400 etc.
    function normalizeForDedup(url: string): string {
      try {
        const u = new URL(url);
        u.pathname = u.pathname
          // device keyword immediately followed by a dimension
          .replace(/[-_](?:mobile|desktop|tablet|ipad|iphone)[-_](\d+x\d+)(?=[-_.]|$)/gi, '')
          // bare NxN dimension tokens
          .replace(/[-_](\d+x\d+)(?=[-_.]|$)/gi, '')
          // standalone device keywords
          .replace(/[-_](?:mobile|desktop|tablet)(?=[-_.]|$)/gi, '')
          // standalone size-hint keywords
          .replace(/[-_](?:large|small|medium|xl|lg|sm|xs|thumb|thumbnail)(?=[-_.]|$)/gi, '')
          // retina / DPR markers
          .replace(/@[23]x/gi, '')
          // clean up dashes/underscores that end up directly before the extension
          .replace(/[-_]+\./g, '.');
        u.search = '';
        return u.toString().toLowerCase();
      } catch {
        return url.toLowerCase();
      }
    }

    // seenUrls  — exact-URL dedup (skip true duplicates from multiple DOM sources).
    // seenNorms — normalized dedup (skip size/device variants of an already-accepted image).
    //             Only updated AFTER a candidate passes all filter checks so that a
    //             rejected URL1 does not silently block its valid smaller/larger variant.
    const seenUrls  = new Set<string>();
    const seenNorms = new Set<string>();
    const filtered: ScoredImageCandidate[] = [];

    for (const c of rawCandidates.sort((a, b) => b.score - a.score)) {
      if (seenUrls.has(c.url)) continue;
      seenUrls.add(c.url);

      // Quality / reject filters — run BEFORE norm dedup so a rejected variant
      // does not poison the seenNorms set for its higher-quality counterpart.
      if (!c.url.startsWith('http')) continue;
      if (REJECT_PATTERNS.some((p) => p.test(c.url))) continue;
      if (c.width && c.height && (c.width < 300 || c.height < 300)) continue;
      if (c.width === 1 || c.height === 1) continue;

      // Responsive-variant dedup.
      const norm = normalizeForDedup(c.url);
      if (seenNorms.has(norm)) continue;
      seenNorms.add(norm);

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
