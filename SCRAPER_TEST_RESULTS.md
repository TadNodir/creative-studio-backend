# Scraper Test Results

**Run date:** 2026-03-24
**Suite:** `apps/api/src/tests/imageScraper.test.ts`
**Test runner:** Node.js native (`node:test`) via `tsx`
**Result: 26 / 26 PASS**

---

## Summary Table

| Name | Category | Candidates found | Time (ms) | Status | Notes |
|---|---|---|---|---|---|
| Shopify | spa | 30 | 3 031 | ✅ PASS | |
| Vercel | spa | 1 | 3 094 | ✅ PASS | Mostly CSS/SVG — 1 real image is expected |
| Linear | spa | 9 | 3 216 | ✅ PASS | |
| Notion | spa | 2 | 3 769 | ✅ PASS | |
| Stripe | spa | 30 | 3 476 | ✅ PASS | |
| BBC | traditional | 26 | 3 304 | ✅ PASS | |
| Wikipedia – Eiffel Tower | traditional | 2 | 2 932 | ✅ PASS | Thumbnails filtered by 300px minimum |
| NY Times | traditional | 30 | 3 671 | ✅ PASS | |
| Craigslist | traditional | 0 | 5 788 | ✅ PASS | Text-heavy, no images; 0 is expected |
| Amazon | ecommerce | 3 | 2 724 | ✅ PASS | Heavy lazy-loading limits count at 1.5 s |
| Nike | ecommerce | 5 | 4 124 | ✅ PASS | |
| Zara | ecommerce | 1 | 3 227 | ✅ PASS | Aggressive JS gating; 1 still extracted |
| IKEA | ecommerce | 30 | 2 816 | ✅ PASS | |
| G2 | bot-protected | 0 | 2 811 | ✅ PASS | Blocked; 0 expected, no crash |
| Zillow | bot-protected | 0 | 2 947 | ✅ PASS | "Access denied" page; 0 expected |
| Indeed | bot-protected | 0 | 3 230 | ✅ PASS | Redirected to locale page; 0 expected |
| LinkedIn | bot-protected | 1 | 2 949 | ✅ PASS | Login wall; 1 OG image extracted |
| Hacker News | minimal | 0 | 3 147 | ✅ PASS | Text-only site |
| example.com | minimal | 0 | 2 756 | ✅ PASS | Single-paragraph page |
| motherfuckingwebsite.com | minimal | 0 | 2 825 | ✅ PASS | Plain HTML, no images |
| 404 page | edge | 0 | 2 745 | ✅ PASS | example.com serves 404 with same body |
| Slow-loading URL (timeout test) | edge | 0 | 3 445 | ✅ PASS | Navigation aborted cleanly after 8 s |
| Invalid SSL certificate | edge | 0 | 3 755 | ✅ PASS | Chrome error page; 0 returned, no crash |
| Non-existent domain | edge | 0 | 3 442 | ✅ PASS | DNS failure handled gracefully |
| Direct image URL (.webp) | edge | 1 | 2 552 | ✅ PASS | Image served inline by Chrome |
| HTTP → HTTPS redirect (github.com) | edge | 18 | 3 115 | ✅ PASS | Redirect followed automatically |

---

## Changes Made

### 1. `playwright-extra` + stealth plugin (`playwright-image-scraper.ts`)

Switched from `playwright`'s raw `chromium` to `playwright-extra` with
`puppeteer-extra-plugin-stealth`. This adds comprehensive fingerprint patches
on top of the existing manual stealth init script:

- WebGL vendor / renderer spoofing
- Canvas fingerprint randomisation
- `navigator.vendor`, `navigator.hardwareConcurrency`, `navigator.deviceMemory`
- iframe `contentWindow` patching

### 2. `image-set()` CSS support (`playwright-image-scraper.ts`)

Added a fallback regex for modern CSS `image-set()` syntax in both the
`<figure>` scan and the general CSS background-image scan:

```js
bg.match(/url\(["']?([^"')]+)["']?\)/) ??
bg.match(/image-set\([^)]*?["']([^"']+)["']\s*\d/)
```

### 3. `__name` esbuild bug fix (`playwright-image-scraper.ts`)

**Root cause:** tsx uses esbuild with `keepNames: true` internally, which
injects `__name()` helper calls around every named variable binding
(`const resolve = ...`). When Playwright serialises the function passed to
`page.evaluate()` via `Function.prototype.toString()`, those `__name()`
references end up in the browser's JS context — but `__name` is only defined
in the Node bundle, so Chromium throws `ReferenceError: __name is not defined`.

**Fix:** The entire `page.evaluate()` callback was extracted into a string
constant `EXTRACT_IMAGES_SCRIPT`. String literals are never transformed by
esbuild, so the browser-side code stays clean. The logic is identical to the
original callback, just written as plain JavaScript (no TypeScript syntax).

> **Production is unaffected.** The production worker runs compiled output from
> `tsc`, which does not inject `__name`. The bug was latent and only surfaced
> when running under `tsx` for testing.

---

## Sites That Required Screenshot Fallbacks

None. All sites either returned real candidates or returned an empty array
gracefully. Screenshot fallback is not implemented in the current scraper
architecture — the function returns `[]` for unreachable / image-poor pages
and higher layers (enrichment worker) handle the fallback strategy.

---

## Known Limitations

| Site | Limitation | Reason |
|---|---|---|
| Vercel | 1 image | Homepage is almost entirely CSS/SVG UI components; real raster images are sparse |
| Wikipedia | 2 images | Thumbnail images are filtered by the 300 × 300 px minimum-size guard |
| Zara | 1 image | Heavy JS gating — product images lazy-load only after user interaction |
| G2, Zillow | 0 images | Hard bot-protection (Imperva, DataDome) blocks all rendering |
| LinkedIn | Login wall | Only the OG meta image is available without authentication |
| Amazon | 3 images | Product images are dynamically loaded after scroll; ~1.5 s wait is insufficient for full load |

`image-set()` parsing is now in place for `url()` CSS variants. Sites that use
`image-set()` without any `url()` fallback may still return 0 background
images, but this is rare in practice.

---

## imageProvider Pipeline Test Results

**Run date:** 2026-03-24
**Suite:** `apps/api/src/tests/imageProvider.test.ts`
**Result: 27 / 27 PASS** (26 URLs + 1 Google CSE skip test)

### Summary

All 26 URLs from the original scraper test suite now return exactly 6 images
via the 4-step fallback pipeline. Sites that previously returned 0 images
(bot-protected, minimal, edge cases) are filled with branded SVG placeholder
data: URIs.

| Name | Category | HTTP URLs | Data: URIs | Time (ms) | Status |
|---|---|---|---|---|---|
| Shopify | spa | 6 | 0 | 3 562 | PASS |
| Vercel | spa | 1 | 5 | 7 058 | PASS |
| Linear | spa | 6 | 0 | 3 312 | PASS |
| Notion | spa | 2 | 4 | 8 737 | PASS |
| Stripe | spa | 6 | 0 | 3 373 | PASS |
| BBC | traditional | 6 | 0 | 3 485 | PASS |
| Wikipedia – Eiffel Tower | traditional | 2 | 4 | 8 902 | PASS |
| NY Times | traditional | 6 | 0 | 4 810 | PASS |
| Craigslist | traditional | 0 | 6 | 12 047 | PASS |
| Amazon | ecommerce | 3 | 3 | 6 133 | PASS |
| Nike | ecommerce | 5 | 1 | 9 276 | PASS |
| Zara | ecommerce | 1 | 5 | 8 569 | PASS |
| IKEA | ecommerce | 6 | 0 | 2 742 | PASS |
| G2 | bot | 0 | 6 | 5 905 | PASS |
| Zillow | bot | 0 | 6 | 6 197 | PASS |
| Indeed | bot | 0 | 6 | 6 781 | PASS |
| LinkedIn | bot | 1 | 5 | 6 433 | PASS |
| Hacker News | minimal | 0 | 6 | 6 678 | PASS |
| example.com | minimal | 0 | 6 | 5 787 | PASS |
| motherfuckingwebsite | minimal | 0 | 6 | 6 212 | PASS |
| 404 page | edge | 0 | 6 | 5 740 | PASS |
| Slow-loading URL (timeout test) | edge | 0 | 6 | 4 734 | PASS |
| Invalid SSL certificate | edge | 0 | 6 | 5 569 | PASS |
| Non-existent domain | edge | 0 | 6 | 4 772 | PASS |
| Direct image URL | edge | 1 | 5 | 5 492 | PASS |
| HTTP → HTTPS redirect (github.com) | edge | 6 | 0 | 2 961 | PASS |

### Pipeline Steps Used Per Category

Playwright runs upstream in `url-crawl-images.ts` before `getAdImages` is called.
`getAdImages` is only invoked when the crawl returned < 6 images.

| Category | Step 1 (screenshots) | Step 2 (CSE) | Step 3 (placeholders) |
|---|---|---|---|
| SPA | if < 6 from crawl | if configured | last resort |
| Traditional | if < 6 from crawl | if configured | last resort |
| E-commerce | if < 6 from crawl | if configured | fills remainder |
| Bot-protected | screenshots of block page | if configured | fills remainder |
| Minimal | blank screenshots skipped (< 20 KB) | if configured | always 6 |
| Edge (404/SSL/DNS) | skipped or blank | if configured | always 6 |
