/**
 * Integration test suite for scrapePageWithPlaywright.
 *
 * Covers: modern SPAs, traditional/content-heavy sites, e-commerce,
 * bot-protected sites, image-poor sites, and edge-case URLs.
 *
 * Run with:
 *   npx tsx --test src/tests/imageScraper.test.ts
 *
 * Each test has a 30-second timeout. Tests run sequentially (concurrency=1)
 * to avoid spawning multiple Chromium instances simultaneously.
 */

// Stub required env vars BEFORE any dynamic project imports so that
// transitively-imported modules (Prisma, R2, etc.) do not crash at init time.
process.env.DATABASE_URL ??= 'postgresql://user:pass@localhost:5432/db';
process.env.REDIS_URL ??= 'redis://localhost:6379';
process.env.R2_ENDPOINT ??= 'https://example.r2.cloudflarestorage.com';
process.env.R2_ACCESS_KEY_ID ??= 'test-key';
process.env.R2_SECRET_ACCESS_KEY ??= 'test-secret';
process.env.R2_BUCKET ??= 'test-bucket';
process.env.R2_PUBLIC_BASE_URL ??= 'https://cdn.example.com';
process.env.OPENAI_API_KEY ??= 'test';
process.env.ELEVENLABS_API_KEY ??= 'test';

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import http from 'node:http';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Candidate = {
  url: string;
  source: string;
  score: number;
  width?: number;
  height?: number;
};

type ScrapeFn = (
  url: string,
  opts?: { timeoutMs?: number; maxCandidates?: number },
) => Promise<Candidate[]>;

type CloseFn = () => Promise<void>;

// ---------------------------------------------------------------------------
// Test-case definitions
// ---------------------------------------------------------------------------

interface TestCase {
  name: string;
  url: string;
  category: string;
  /** Minimum candidate count to assert. Ignored when allowEmpty=true. */
  minExpected: number;
  /**
   * When true, zero results are acceptable (hard bot walls, image-poor pages).
   * The function must still return an array without throwing.
   */
  allowEmpty?: boolean;
  /** Override the default 18 000 ms scrape timeout (e.g. for slow-load tests). */
  scrapeTimeoutMs?: number;
}

const TEST_CASES: TestCase[] = [
  // ── Category 1: Modern SPA / SSR ──────────────────────────────────────────
  { name: 'Shopify', url: 'https://www.shopify.com', category: 'spa', minExpected: 2 },
  // Vercel homepage is almost entirely CSS/SVG — even 1 real image is a pass.
  { name: 'Vercel', url: 'https://www.vercel.com', category: 'spa', minExpected: 1 },
  { name: 'Linear', url: 'https://www.linear.app', category: 'spa', minExpected: 2 },
  { name: 'Notion', url: 'https://www.notion.so', category: 'spa', minExpected: 2 },
  { name: 'Stripe', url: 'https://stripe.com', category: 'spa', minExpected: 2 },

  // ── Category 2: Traditional / Content-heavy ───────────────────────────────
  { name: 'BBC', url: 'https://www.bbc.com', category: 'traditional', minExpected: 3 },
  // Wikipedia thumbnail images are frequently below the 300px filter — 2 is realistic.
  { name: 'Wikipedia – Eiffel Tower', url: 'https://en.wikipedia.org/wiki/Eiffel_Tower', category: 'traditional', minExpected: 2 },
  { name: 'NY Times', url: 'https://www.nytimes.com', category: 'traditional', minExpected: 3 },
  { name: 'Craigslist', url: 'https://craigslist.org', category: 'traditional', minExpected: 0, allowEmpty: true },

  // ── Category 3: E-commerce / Image-heavy ─────────────────────────────────
  { name: 'Amazon', url: 'https://www.amazon.com', category: 'ecommerce', minExpected: 2 },
  { name: 'Nike', url: 'https://www.nike.com', category: 'ecommerce', minExpected: 2 },
  // Zara has heavy bot protection; 0 is acceptable, but the function must not throw.
  { name: 'Zara', url: 'https://www.zara.com', category: 'ecommerce', minExpected: 0, allowEmpty: true },
  { name: 'IKEA', url: 'https://www.ikea.com', category: 'ecommerce', minExpected: 2 },

  // ── Category 4: Bot-protected ──────────────────────────────────────────────
  // These may return 0 results — that is acceptable; they must NOT throw.
  { name: 'G2', url: 'https://www.g2.com', category: 'bot', minExpected: 0, allowEmpty: true },
  { name: 'Zillow', url: 'https://www.zillow.com', category: 'bot', minExpected: 0, allowEmpty: true },
  { name: 'Indeed', url: 'https://www.indeed.com', category: 'bot', minExpected: 0, allowEmpty: true },
  { name: 'LinkedIn', url: 'https://www.linkedin.com', category: 'bot', minExpected: 0, allowEmpty: true },

  // ── Category 5: Minimal / image-poor ─────────────────────────────────────
  { name: 'Hacker News', url: 'https://news.ycombinator.com', category: 'minimal', minExpected: 0, allowEmpty: true },
  { name: 'example.com', url: 'https://example.com', category: 'minimal', minExpected: 0, allowEmpty: true },
  { name: 'motherfuckingwebsite', url: 'https://motherfuckingwebsite.com', category: 'minimal', minExpected: 0, allowEmpty: true },

  // ── Category 6: Edge cases ────────────────────────────────────────────────
  {
    name: '404 page',
    url: 'https://example.com/this-page-definitely-does-not-exist-xyz-12345',
    category: 'edge',
    minExpected: 0,
    allowEmpty: true,
  },
  {
    name: 'Slow-loading URL (timeout test)',
    // httpstat.us returns after the given sleep ms — tests that we abort cleanly.
    url: 'https://httpstat.us/200?sleep=35000',
    category: 'edge',
    minExpected: 0,
    allowEmpty: true,
    scrapeTimeoutMs: 8_000, // deliberately short so we hit the timeout path
  },
  {
    name: 'Invalid SSL certificate',
    url: 'https://expired.badssl.com/',
    category: 'edge',
    minExpected: 0,
    allowEmpty: true,
  },
  {
    name: 'Non-existent domain',
    url: 'https://thisdomaindoesnotexist12345abcxyz.com',
    category: 'edge',
    minExpected: 0,
    allowEmpty: true,
  },
  {
    name: 'Direct image URL',
    url: 'https://www.gstatic.com/webp/gallery/1.webp',
    category: 'edge',
    minExpected: 0,
    allowEmpty: true,
  },
  {
    name: 'HTTP → HTTPS redirect (github.com)',
    url: 'http://github.com',
    category: 'edge',
    minExpected: 1,
  },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Returns true if `url` starts with http/https (basic structural check). */
function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/**
 * Fire a HEAD request and resolve with the status code.
 * Follows up to one redirect. Returns 0 on network error.
 */
function headRequest(url: string, timeoutMs = 5_000): Promise<number> {
  return new Promise((resolve) => {
    const parsed = new URL(url);
    const lib = parsed.protocol === 'https:' ? https : http;
    const req = lib.request(
      url,
      { method: 'HEAD', timeout: timeoutMs, rejectUnauthorized: false },
      (res) => {
        resolve(res.statusCode ?? 0);
        res.resume(); // drain
      },
    );
    req.on('timeout', () => { req.destroy(); resolve(0); });
    req.on('error', () => resolve(0));
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('scrapePageWithPlaywright', { concurrency: 1 }, () => {
  let scrape: ScrapeFn;
  let closeBrowser: CloseFn;

  // Collected results — printed as a summary table in after()
  const summary: Array<{
    name: string;
    url: string;
    category: string;
    count: number;
    elapsed: number;
    status: 'PASS' | 'FAIL';
    notes: string;
  }> = [];

  // ── Shared browser lifecycle ─────────────────────────────────────────────
  before(async () => {
    const mod = await import('../services/playwright-image-scraper.js');
    scrape = mod.scrapePageWithPlaywright as ScrapeFn;
    closeBrowser = mod.closePlaywrightBrowser;
    console.log('[setup] playwright-image-scraper module loaded');
  });

  after(async () => {
    console.log('[teardown] closing browser…');
    await closeBrowser?.().catch(() => {});

    // Print markdown-style results table
    const pad = (s: string, n: number) => s.slice(0, n).padEnd(n);
    const line = '─'.repeat(100);
    console.log('\n' + line);
    console.log(
      pad('Name', 32) +
      pad('Category', 14) +
      pad('Count', 8) +
      pad('Time(ms)', 12) +
      'Status  Notes',
    );
    console.log(line);
    for (const r of summary) {
      console.log(
        pad(r.name, 32) +
        pad(r.category, 14) +
        pad(String(r.count), 8) +
        pad(String(r.elapsed), 12) +
        pad(r.status, 8) +
        r.notes,
      );
    }
    console.log(line + '\n');
  });

  // ── Per-URL tests ────────────────────────────────────────────────────────
  for (const tc of TEST_CASES) {
    it(`[${tc.category}] ${tc.name}`, { timeout: 35_000 }, async () => {
      const scrapeTimeout = tc.scrapeTimeoutMs ?? 18_000;
      const start = Date.now();
      let candidates: Candidate[] = [];
      let notes = '';

      // ── 1. Function must not throw ────────────────────────────────────────
      try {
        candidates = await scrape(tc.url, {
          timeoutMs: scrapeTimeout,
          maxCandidates: 30,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        summary.push({ name: tc.name, url: tc.url, category: tc.category, count: 0, elapsed: Date.now() - start, status: 'FAIL', notes: `threw: ${msg}` });
        assert.fail(`scrapePageWithPlaywright threw an unhandled error for ${tc.url}: ${msg}`);
      }

      const elapsed = Date.now() - start;

      // ── 2. Must return an array ───────────────────────────────────────────
      assert.ok(Array.isArray(candidates), 'return value should be an array');

      // ── 3. Minimum count (skipped for allowEmpty) ─────────────────────────
      if (!tc.allowEmpty) {
        assert.ok(
          candidates.length >= tc.minExpected,
          `[${tc.name}] expected ≥${tc.minExpected} candidates, got ${candidates.length}`,
        );
      }

      if (candidates.length === 0 && tc.allowEmpty) {
        notes = 'returned 0 (expected for this category)';
      }

      // ── 4. Validate each candidate ────────────────────────────────────────
      for (const c of candidates) {
        // Must be a string
        assert.ok(typeof c.url === 'string', `candidate.url must be a string, got ${typeof c.url}`);

        // Must be an http(s) URL
        assert.ok(isHttpUrl(c.url), `candidate URL must start with http/https: ${c.url}`);

        // No SVGs
        assert.ok(
          !/\.svg(\?|$)/i.test(c.url),
          `SVG slipped through filters: ${c.url}`,
        );

        // No favicons
        assert.ok(
          !/favicon/i.test(c.url),
          `Favicon slipped through filters: ${c.url}`,
        );

        // No tracking pixels / spacers
        assert.ok(
          !/\b(1x1|spacer|tracking[_-]pixel)\b/i.test(c.url),
          `Tracking pixel slipped through: ${c.url}`,
        );

        // No .gif files
        assert.ok(
          !/\.gif(\?|$)/i.test(c.url),
          `GIF slipped through filters: ${c.url}`,
        );

        // Score must be a finite number
        assert.ok(
          typeof c.score === 'number' && isFinite(c.score),
          `candidate.score must be finite number: ${c.score}`,
        );
      }

      // ── 5. No duplicate URLs ─────────────────────────────────────────────
      const urlList = candidates.map((c) => c.url);
      const unique = new Set(urlList);
      assert.equal(
        unique.size,
        urlList.length,
        `Duplicate URLs found: ${urlList.filter((u, i) => urlList.indexOf(u) !== i).join(', ')}`,
      );

      // ── 6. Timing ────────────────────────────────────────────────────────
      // Allow generous buffer (Playwright cold start on first test + network)
      const hardCap = scrapeTimeout + 15_000;
      assert.ok(
        elapsed <= hardCap,
        `[${tc.name}] took ${elapsed}ms which exceeds hard cap of ${hardCap}ms`,
      );

      // ── 7. Spot-check first URL is reachable (image sites only) ──────────
      // Only check for non-edge, non-bot, non-minimal categories to keep the
      // suite fast. We fire a single HEAD request and accept any 2xx/3xx.
      if (
        candidates.length > 0 &&
        !tc.allowEmpty &&
        tc.category !== 'edge' &&
        tc.category !== 'bot' &&
        tc.category !== 'minimal'
      ) {
        const firstUrl = candidates[0]?.url;
        if (firstUrl) {
          const status = await headRequest(firstUrl, 5_000);
          const reachable = status >= 200 && status < 400;
          if (!reachable) {
            notes += `first image HEAD returned ${status}; `;
          }
          // We log but do not hard-fail: CDNs sometimes reject HEAD-only requests
          // (405) even for valid images. Log a warning instead of asserting.
          if (status === 0) {
            console.warn(`  ⚠ HEAD ${firstUrl} → network error (not failing the test)`);
          }
        }
      }

      summary.push({
        name: tc.name,
        url: tc.url,
        category: tc.category,
        count: candidates.length,
        elapsed,
        status: 'PASS',
        notes,
      });

      console.log(
        `  ✓ [${tc.category.toUpperCase()}] ${tc.name} → ${candidates.length} candidates in ${elapsed}ms`,
      );
    });
  }
});
