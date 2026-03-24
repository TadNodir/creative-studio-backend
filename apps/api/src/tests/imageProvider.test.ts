/**
 * Integration test suite for the getAdImages pipeline.
 *
 * Verifies that getAdImages() always returns exactly 6 image URLs/data: URIs
 * for every URL — regardless of bot protection, 404s, or missing API keys.
 *
 * Run with:
 *   npx tsx --test src/tests/imageProvider.test.ts
 */

const TARGET_COUNT = 6;

// Stub required env vars BEFORE any dynamic imports
process.env.DATABASE_URL ??= 'postgresql://user:pass@localhost:5432/db';
process.env.REDIS_URL ??= 'redis://localhost:6379';
process.env.R2_ENDPOINT ??= 'https://example.r2.cloudflarestorage.com';
process.env.R2_ACCESS_KEY_ID ??= 'test-key';
process.env.R2_SECRET_ACCESS_KEY ??= 'test-secret';
process.env.R2_BUCKET ??= 'test-bucket';
process.env.R2_PUBLIC_BASE_URL ??= 'https://cdn.example.com';
process.env.OPENAI_API_KEY ??= 'test';
process.env.ELEVENLABS_API_KEY ??= 'test';
// Intentionally NOT setting GOOGLE_CSE_API_KEY / GOOGLE_CSE_CX to test graceful skip

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import http from 'node:http';

type GetAdImagesFn = (
  url: string,
  opts?: { projectId?: string; timeoutMs?: number },
) => Promise<string[]>;
type CloseFn = () => Promise<void>;

interface TestCase {
  name: string;
  url: string;
  category: string;
  /** Override scrape timeout, e.g. for the artificial slow-load test. */
  pipelineTimeoutMs?: number;
}

const TEST_CASES: TestCase[] = [
  // ── SPA ──────────────────────────────────────────────────────────────────
  { name: 'Shopify', url: 'https://www.shopify.com', category: 'spa' },
  { name: 'Vercel', url: 'https://www.vercel.com', category: 'spa' },
  { name: 'Linear', url: 'https://www.linear.app', category: 'spa' },
  { name: 'Notion', url: 'https://www.notion.so', category: 'spa' },
  { name: 'Stripe', url: 'https://stripe.com', category: 'spa' },
  // ── Traditional ──────────────────────────────────────────────────────────
  { name: 'BBC', url: 'https://www.bbc.com', category: 'traditional' },
  { name: 'Wikipedia – Eiffel Tower', url: 'https://en.wikipedia.org/wiki/Eiffel_Tower', category: 'traditional' },
  { name: 'NY Times', url: 'https://www.nytimes.com', category: 'traditional' },
  { name: 'Craigslist', url: 'https://craigslist.org', category: 'traditional' },
  // ── E-commerce ────────────────────────────────────────────────────────────
  { name: 'Amazon', url: 'https://www.amazon.com', category: 'ecommerce' },
  { name: 'Nike', url: 'https://www.nike.com', category: 'ecommerce' },
  { name: 'Zara', url: 'https://www.zara.com', category: 'ecommerce' },
  { name: 'IKEA', url: 'https://www.ikea.com', category: 'ecommerce' },
  // ── Bot-protected ─────────────────────────────────────────────────────────
  { name: 'G2', url: 'https://www.g2.com', category: 'bot' },
  { name: 'Zillow', url: 'https://www.zillow.com', category: 'bot' },
  { name: 'Indeed', url: 'https://www.indeed.com', category: 'bot' },
  { name: 'LinkedIn', url: 'https://www.linkedin.com', category: 'bot' },
  // ── Minimal ───────────────────────────────────────────────────────────────
  { name: 'Hacker News', url: 'https://news.ycombinator.com', category: 'minimal' },
  { name: 'example.com', url: 'https://example.com', category: 'minimal' },
  { name: 'motherfuckingwebsite', url: 'https://motherfuckingwebsite.com', category: 'minimal' },
  // ── Edge cases ────────────────────────────────────────────────────────────
  { name: '404 page', url: 'https://example.com/this-page-definitely-does-not-exist-xyz-12345', category: 'edge' },
  { name: 'Slow-loading URL (timeout test)', url: 'https://httpstat.us/200?sleep=35000', category: 'edge', pipelineTimeoutMs: 20_000 },
  { name: 'Invalid SSL certificate', url: 'https://expired.badssl.com/', category: 'edge' },
  { name: 'Non-existent domain', url: 'https://thisdomaindoesnotexist12345abcxyz.com', category: 'edge' },
  { name: 'Direct image URL', url: 'https://www.gstatic.com/webp/gallery/1.webp', category: 'edge' },
  { name: 'HTTP → HTTPS redirect (github.com)', url: 'http://github.com', category: 'edge' },
];

/** Returns true for an http/https URL or a data:image/ URI. */
function isValidImageReference(value: string): boolean {
  return /^https?:\/\//i.test(value) || value.startsWith('data:image/');
}

/** HEAD request — returns status code or 0 on network error. */
function headRequest(url: string, timeoutMs = 5_000): Promise<number> {
  return new Promise((resolve) => {
    try {
      const parsed = new URL(url);
      const lib = parsed.protocol === 'https:' ? https : http;
      const req = lib.request(
        url,
        { method: 'HEAD', timeout: timeoutMs, rejectUnauthorized: false },
        (res) => { resolve(res.statusCode ?? 0); res.resume(); },
      );
      req.on('timeout', () => { req.destroy(); resolve(0); });
      req.on('error', () => resolve(0));
      req.end();
    } catch {
      resolve(0);
    }
  });
}

// ---------------------------------------------------------------------------

describe('getAdImages pipeline', { concurrency: 1 }, () => {
  let getAdImages: GetAdImagesFn;
  let closeBrowser: CloseFn;

  const summary: Array<{
    name: string; category: string; count: number;
    elapsed: number; httpUrls: number; dataUris: number;
    status: 'PASS' | 'FAIL'; notes: string;
  }> = [];

  before(async () => {
    const scraper = await import('../services/playwright-image-scraper.js');
    const provider = await import('../services/imageProvider.js');
    getAdImages = provider.getAdImages as GetAdImagesFn;
    closeBrowser = scraper.closePlaywrightBrowser;
    console.log('[setup] imageProvider loaded');
  });

  after(async () => {
    await closeBrowser?.().catch(() => {});

    const pad = (s: string, n: number) => s.slice(0, n).padEnd(n);
    const line = '─'.repeat(115);
    console.log('\n' + line);
    console.log(
      pad('Name', 38) + pad('Category', 14) +
      pad('Count', 8) + pad('HTTP', 8) + pad('Data:', 8) +
      pad('Time(ms)', 12) + 'Status  Notes',
    );
    console.log(line);
    for (const r of summary) {
      console.log(
        pad(r.name, 38) + pad(r.category, 14) +
        pad(String(r.count), 8) + pad(String(r.httpUrls), 8) + pad(String(r.dataUris), 8) +
        pad(String(r.elapsed), 12) + pad(r.status, 8) + r.notes,
      );
    }
    console.log(line + '\n');
  });

  // ── Per-URL tests ─────────────────────────────────────────────────────────
  for (const tc of TEST_CASES) {
    it(`[${tc.category}] ${tc.name}`, { timeout: 40_000 }, async () => {
      const pipelineTimeout = tc.pipelineTimeoutMs ?? 20_000;
      const start = Date.now();
      let images: string[] = [];
      let notes = '';

      // 1. Must not throw
      try {
        images = await getAdImages(tc.url, { timeoutMs: pipelineTimeout });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        summary.push({ name: tc.name, category: tc.category, count: 0, elapsed: Date.now() - start, httpUrls: 0, dataUris: 0, status: 'FAIL', notes: `threw: ${msg}` });
        assert.fail(`getAdImages threw for ${tc.url}: ${msg}`);
      }

      const elapsed = Date.now() - start;
      const httpUrls = images.filter((u) => /^https?:\/\//i.test(u)).length;
      const dataUris = images.filter((u) => u.startsWith('data:')).length;

      // 2. Must return an array
      assert.ok(Array.isArray(images), 'return value must be an array');

      // 3. Must return exactly 6 items
      assert.equal(images.length, TARGET_COUNT, `expected exactly ${TARGET_COUNT} images, got ${images.length}`);

      // 4. Each item must be a valid image reference
      for (const item of images) {
        assert.ok(typeof item === 'string' && item.length > 0, `item must be non-empty string`);
        assert.ok(
          isValidImageReference(item),
          `item must be https:// URL or data:image/ URI, got: ${item.slice(0, 100)}`,
        );
      }

      // 5. No duplicates (exact match)
      const unique = new Set(images);
      assert.equal(unique.size, images.length, `duplicate images found`);

      // 6. Must complete within pipelineTimeout + 5s buffer
      const hardCap = pipelineTimeout + 5_000;
      assert.ok(elapsed <= hardCap, `took ${elapsed}ms, exceeds hard cap of ${hardCap}ms`);

      // 7. Soft reachability check — HTTP URLs only, non-edge/bot/minimal categories
      if (!['edge', 'bot', 'minimal'].includes(tc.category)) {
        const firstHttpUrl = images.find((u) => /^https?:\/\//i.test(u));
        if (firstHttpUrl) {
          const status = await headRequest(firstHttpUrl, 5_000);
          if (status === 0) {
            notes += `HEAD→network error; `;
          } else if (status >= 400) {
            notes += `HEAD→${status}; `;
          }
          // Soft warning only — don't hard-fail (CDNs may reject HEAD-only)
        }
      }

      notes += `${httpUrls} http + ${dataUris} data:`;
      summary.push({ name: tc.name, category: tc.category, count: images.length, elapsed, httpUrls, dataUris, status: 'PASS', notes });
      console.log(`  ✓ [${tc.category.toUpperCase()}] ${tc.name} → 6 images (${httpUrls} http + ${dataUris} data:) in ${elapsed}ms`);
    });
  }

  // ── Extra: graceful skip when Google CSE env vars absent ──────────────────
  it('skips Google CSE gracefully when env vars absent', { timeout: 35_000 }, async () => {
    const savedKey = process.env.GOOGLE_CSE_API_KEY;
    const savedCx = process.env.GOOGLE_CSE_CX;
    delete process.env.GOOGLE_CSE_API_KEY;
    delete process.env.GOOGLE_CSE_CX;

    try {
      const images = await getAdImages('https://example.com', { timeoutMs: 20_000 });
      assert.equal(images.length, TARGET_COUNT, 'should return 6 images without Google CSE');
      assert.ok(images.every(isValidImageReference), 'all items must be valid image references');
    } finally {
      if (savedKey !== undefined) process.env.GOOGLE_CSE_API_KEY = savedKey;
      if (savedCx !== undefined) process.env.GOOGLE_CSE_CX = savedCx;
    }
  });
});
