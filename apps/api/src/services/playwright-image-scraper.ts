// playwright-extra wraps playwright and allows stealth plugins to be applied
// before launch, patching all common bot-detection vectors at the CDP level.
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore — playwright-extra ships CJS; types are compatible at runtime
import { chromium as chromiumExtra } from 'playwright-extra';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import type { Browser, BrowserType } from 'playwright';
import type { ScoredImageCandidate } from './fast-generation.js';

// Cast to BrowserType so the rest of the file can call .launch() / .newContext()
// with full type-safety while the runtime object carries the stealth plugin hooks.
const chromium = chromiumExtra as unknown as BrowserType;
(chromiumExtra as { use: (plugin: unknown) => void }).use(StealthPlugin());

// ---------------------------------------------------------------------------
// Browser-side image extraction script
//
// Written as a plain JavaScript string so that tsx/esbuild never transforms it.
// esbuild's keepNames=true injects __name() helpers into named bindings — those
// helpers only exist in the Node bundle scope and crash when the serialized
// function runs inside Chromium's JS context via page.evaluate().
//
// Logic: collect image candidates from OG/Twitter meta, <picture>, <img>,
// <figure> CSS backgrounds, and general CSS background-image, then return
// them as a plain-object array to be post-processed in Node.
// ---------------------------------------------------------------------------

/* eslint-disable */
const EXTRACT_IMAGES_SCRIPT = `(function () {
  var base = document.baseURI || location.href;

  function resolve(href) {
    var trimmed = (href || '').trim();
    if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return null;
    try { return new URL(trimmed, base).toString(); } catch (e) { return null; }
  }

  function bestFromSrcset(srcset) {
    if (!srcset) return null;
    var bestUrl = null;
    var bestW = 0;
    var parts = srcset.split(',');
    for (var i = 0; i < parts.length; i++) {
      var tokens = parts[i].trim().split(/\\s+/);
      var u = tokens[0];
      if (!u) continue;
      var w = parseFloat(tokens[1] || '1');
      if (w >= bestW) { bestW = w; bestUrl = u; }
    }
    return bestUrl;
  }

  function inMain(el) {
    return !!el.closest('main, [role="main"], article, .content, #content, .main, #main');
  }

  function inChrome(el) {
    return !!el.closest('nav, header, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"]');
  }

  function sizeScore(w, h) {
    if (!w || !h) return 0;
    return Math.min(80, (w * h) / 10000);
  }

  function aspectScore(w, h) {
    if (!w || !h) return 0;
    var r = w / h;
    if (r >= 1.2 && r <= 2.5) return 20;
    if (r > 5 || r < 0.2) return -30;
    return 0;
  }

  function extractBg(bg) {
    if (!bg || bg === 'none') return null;
    var m = bg.match(/url\\(["']?([^"')]+)["']?\\)/) ||
            bg.match(/image-set\\([^)]*?["']([^"']+)["']\\s*\\d/);
    return m ? m[1] : null;
  }

  var results = [];

  // --- OG / Twitter meta (highest priority) ---
  var ogEl = document.querySelector('meta[property="og:image"]');
  var twEl = document.querySelector('meta[name="twitter:image"]') ||
             document.querySelector('meta[name="twitter:image:src"]');
  var ogImage = ogEl ? ogEl.getAttribute('content') : null;
  var twImage = twEl ? twEl.getAttribute('content') : null;
  if (ogImage) { var u = resolve(ogImage); if (u) results.push({ url: u, source: 'og', score: 200 }); }
  if (twImage) { var u = resolve(twImage); if (u) results.push({ url: u, source: 'og', score: 180 }); }

  // --- <picture> / <source> elements ---
  var pictureSources = Array.from(document.querySelectorAll('picture source[srcset]'));
  for (var i = 0; i < pictureSources.length; i++) {
    var source = pictureSources[i];
    var best = bestFromSrcset(source.srcset);
    if (!best) continue;
    var u = resolve(best);
    if (!u) continue;
    var picture = source.closest('picture');
    var img = picture ? picture.querySelector('img') : null;
    var w = img ? (img.naturalWidth || undefined) : undefined;
    var h = img ? (img.naturalHeight || undefined) : undefined;
    var el = picture || source;
    results.push({ url: u, source: 'img',
      score: 80 + sizeScore(w, h) + aspectScore(w, h) + (inMain(el) ? 50 : 0) + (inChrome(el) ? -40 : 0),
      width: w, height: h });
  }

  // --- <img> elements ---
  var imgs = Array.from(document.querySelectorAll('img'));
  for (var i = 0; i < imgs.length; i++) {
    var img = imgs[i];
    var src = img.dataset['src'] || img.dataset['lazySrc'] ||
              img.dataset['originalSrc'] || img.dataset['original'] || img.src;
    var ss = img.dataset['srcset'] || img.srcset;
    if (ss) { var b = bestFromSrcset(ss); if (b) src = b; }
    if (!src) continue;
    var u = resolve(src);
    if (!u) continue;
    var w = img.naturalWidth || img.width || undefined;
    var h = img.naturalHeight || img.height || undefined;
    results.push({ url: u, source: 'img',
      score: 60 + sizeScore(w, h) + aspectScore(w, h) + (inMain(img) ? 50 : 0) + (inChrome(img) ? -40 : 0),
      width: w || undefined, height: h || undefined });
  }

  // --- <figure> hero/banner elements with CSS background-image ---
  var figs = Array.from(document.querySelectorAll(
    'figure[role="img"], figure[class*="hero"], figure[class*="image"], figure[class*="photo"], figure[class*="banner"], figure[class*="media"], figure[class*="unit"]'
  ));
  var seenFigures = new Set();
  for (var i = 0; i < figs.length; i++) {
    var fig = figs[i];
    if (seenFigures.has(fig)) continue;
    seenFigures.add(fig);
    var rawUrl = extractBg(getComputedStyle(fig).backgroundImage);
    if (!rawUrl) continue;
    var u = resolve(rawUrl);
    if (!u) continue;
    var r = fig.getBoundingClientRect();
    var w = r.width ? Math.round(r.width) : undefined;
    var h = r.height ? Math.round(r.height) : undefined;
    results.push({ url: u, source: 'img',
      score: 70 + sizeScore(w, h) + aspectScore(w, h) + (inMain(fig) ? 50 : 0) + (inChrome(fig) ? -40 : 0),
      width: w, height: h });
  }

  // --- CSS background-image on visible elements (up to 800) ---
  var allEls = Array.from(document.querySelectorAll('*')).slice(0, 800);
  for (var i = 0; i < allEls.length; i++) {
    var el = allEls[i];
    var rawUrl = extractBg(getComputedStyle(el).backgroundImage);
    if (!rawUrl) continue;
    var u = resolve(rawUrl);
    if (!u) continue;
    var r = el.getBoundingClientRect();
    var w = r.width ? Math.round(r.width) : undefined;
    var h = r.height ? Math.round(r.height) : undefined;
    results.push({ url: u, source: 'img',
      score: 30 + sizeScore(w, h) + aspectScore(w, h) + (inMain(el) ? 50 : 0) + (inChrome(el) ? -40 : 0),
      width: w, height: h });
  }

  return results;
})()`;
/* eslint-enable */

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
    //
    // IMPORTANT: This is passed as a *string* expression, not a function
    // reference, to prevent tsx/esbuild from injecting __name() helpers into
    // the serialized function body.  Those helpers are defined in the Node
    // bundle scope and are not available in the Chromium execution context.
    // ---------------------------------------------------------------------------
    const rawCandidates = await page.evaluate(EXTRACT_IMAGES_SCRIPT) as Array<{
      url: string; source: string; score: number; width?: number; height?: number;
    }>;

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

/**
 * Takes screenshots of a page at different scroll positions and content sections.
 * Reuses the shared browser singleton (no new Chrome launch).
 * Returns PNG Buffer[] sorted top→bottom.
 */
export async function screenshotPageSections(
  url: string,
  options?: { timeoutMs?: number; maxShots?: number },
): Promise<Buffer[]> {
  const totalTimeoutMs = options?.timeoutMs ?? 8_000;
  const maxShots = Math.max(1, Math.min(options?.maxShots ?? 6, 8));

  const browser = await acquireBrowser();
  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
    viewport: { width: 1920, height: 1080 },
    extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
  });
  await context.addInitScript(STEALTH_INIT_SCRIPT);
  const page = await context.newPage();
  const shots: Buffer[] = [];

  try {
    // Block fonts/media/stylesheets for faster load
    await page.route('**/*', (route) => {
      const type = route.request().resourceType();
      if (type === 'font' || type === 'media' || type === 'stylesheet') {
        return route.abort();
      }
      return route.continue();
    });

    const navTimeoutMs = Math.max(2_000, totalTimeoutMs - 2_000);
    try {
      await page.goto(url, { timeout: navTimeoutMs, waitUntil: 'load' });
      await page.waitForTimeout(1_500).catch(() => {});
    } catch {
      // Partial load — screenshot whatever rendered
      await page.waitForLoadState('domcontentloaded', { timeout: 1_500 }).catch(() => {});
    }

    // Abort if we landed on a bot-challenge or access-denied page — screenshots
    // of Cloudflare / PerimeterX / DataDome interstitials are useless as ad images.
    const pageTitle = await page.title().catch(() => '');
    const pageText  = await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 400)).catch(() => '');
    const isBotPage =
      /just a moment|checking your browser|ddos-guard|verifying you are human|confirm you are human|press.*hold|not a bot|please wait.*moment|working to keep.*safe|security check|enable javascript and cookies|attention required|access denied|you have been blocked|pardon our interruption|human verification|incapsula|perimeterx|datadome|cloudflare/i
        .test(`${pageTitle} ${pageText}`);
    if (isBotPage) {
      // eslint-disable-next-line no-console
      console.log('[playwright-scraper] screenshots skipped — bot/challenge page detected', { url, pageTitle });
      return shots; // empty — caller falls through to CSE / placeholders
    }

    // Screenshot at top (hero/above-fold)
    if (shots.length < maxShots) {
      const buf = await page.screenshot({ type: 'png' }).catch(() => null);
      if (buf) shots.push(buf);
    }

    // Scroll 1 viewport height
    if (shots.length < maxShots) {
      await page.evaluate(() => window.scrollTo(0, 1080)).catch(() => {});
      await page.waitForTimeout(400).catch(() => {});
      const buf = await page.screenshot({ type: 'png' }).catch(() => null);
      if (buf) shots.push(buf);
    }

    // Scroll 2 viewport heights
    if (shots.length < maxShots) {
      await page.evaluate(() => window.scrollTo(0, 2160)).catch(() => {});
      await page.waitForTimeout(400).catch(() => {});
      const buf = await page.screenshot({ type: 'png' }).catch(() => null);
      if (buf) shots.push(buf);
    }

    // Element screenshots for common content sections
    if (shots.length < maxShots) {
      const sectionSelectors = [
        '[class*="hero"]', '[id*="hero"]',
        '[class*="feature"]',
        '[class*="about"]', '[id*="about"]',
        '[class*="product"]',
        '[class*="gallery"]', '[id*="gallery"]',
        '[class*="banner"]',
      ];
      for (const sel of sectionSelectors) {
        if (shots.length >= maxShots) break;
        try {
          const el = await page.$(sel);
          if (!el) continue;
          const box = await el.boundingBox();
          if (!box || box.width < 300 || box.height < 200) continue;
          const buf = await el.screenshot({ type: 'png' }).catch(() => null);
          if (buf) shots.push(buf);
        } catch {
          // skip
        }
      }
    }

    // eslint-disable-next-line no-console
    console.log('[playwright-scraper] screenshots taken', { url, count: shots.length });
  } finally {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
  }

  return shots.slice(0, maxShots);
}
