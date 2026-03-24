# Image Scraping Plan

## Goal
Extract high-quality real images from any website URL so video projects have
real brand visuals instead of placeholders.

## Architecture

### 1. Playwright (primary — all sites)
Every URL crawl starts with Playwright running playwright's **own managed
Chromium** (not the system `apt` package). The managed binary is patched and
less fingerprint-able than the distro build.

Before each page load a **stealth init script** patches the browser context:
- Removes `navigator.webdriver` (the #1 headless signal Cloudflare checks)
- Fakes `navigator.plugins` (headless Chrome has 0 plugins)
- Sets `navigator.languages` to `['en-US', 'en']`
- Adds `window.chrome.runtime` (absent in headless)
- Patches `navigator.permissions.query` for the notifications check

This allows Playwright to pass Cloudflare's IUAM (I'm Under Attack Mode)
JavaScript challenge in most cases.

**What Playwright extracts per page:**
- OG / Twitter meta images (score 200 / 180)
- `<picture><source srcset>` (score 80 + size + layout bonuses)
- `<img>` tags including lazy-load attributes `data-src`, `data-lazy-src` etc. (score 60+)
- CSS `background-image` on up to 400 visible elements (score 30+)

**Scoring bonuses:**
- `+50` if inside `main / article / .content`
- `−40` if inside `nav / header / footer`
- `+20` for landscape aspect ratio (1.2–2.5)
- `−30` for extreme ratios (>5 or <0.2)
- Up to `+80` for image area

**Filtering (post-scrape):**
Images are rejected if they match: favicon, .ico, .svg, .gif, logo, icon,
sprite, placeholder, loading, spinner, tracking pixels, or are smaller than
300×300 px.

### 2. HTTP crawl (parallel / fallback within the crawl)
Runs concurrently with Playwright across up to 10 pages (5 workers, max depth 1).
Uses `fetchWithRetry` with a realistic Chrome UA, cheerio for HTML parsing,
and the same image-scoring logic as the draft generation step.

### 3. Deduplication
Images are deduplicated by:
1. Normalized URL (prevents @2x / @1x duplicates)
2. SHA-256 content hash after download (catches CDN variants of the same image)

### 4. Placeholders (last resort)
If fewer than 6 real images are found after crawl + download, deterministic
SVG placeholders are used to fill the remaining scene slots. These are seeded
by the source URL so they are consistent across re-generations.

## Cloudflare / Bot Protection Strategy

| Signal Cloudflare checks | Our patch |
|---|---|
| `navigator.webdriver === true` | Removed via `addInitScript` |
| `navigator.plugins.length === 0` | Faked to `[1,2,3,4,5]` |
| `navigator.languages` mismatch | Set to `['en-US','en']` |
| `window.chrome` missing | Added stub object |
| `permissions.query` behaviour | Patched for notifications |
| User-Agent headless string | Set to Chrome 125 desktop UA |
| `--disable-blink-features=AutomationControlled` | Added to launch args |

Sites that use server-side IP reputation (bot score, residential proxy checks)
cannot be bypassed client-side. For those cases the result is 0 images and
placeholders are used.

## Docker Setup

```
# Playwright's managed Chromium — downloaded at image build time
ENV PLAYWRIGHT_BROWSERS_PATH=/app/.playwright-browsers
RUN npx playwright install chromium

# Remotion's Chrome Headless Shell — downloaded at image build time
RUN node -e "import('@remotion/renderer').then(m=>m.ensureBrowser())"
```

Both browsers are baked into the Docker layer so there is no runtime download
on the first job.

## Key Files

| File | Role |
|---|---|
| `apps/api/src/services/playwright-image-scraper.ts` | Playwright browser pool + stealth patches + DOM extraction |
| `apps/api/src/services/url-crawl-images.ts` | Orchestrates Playwright + HTTP crawl, dedup, R2 upload |
| `apps/api/src/workers/enrichment.worker.ts` | BullMQ worker — calls crawl, selects images, updates project |
| `apps/api/src/services/fast-generation.ts` | HTTP-based image discovery used in draft generation |
| `Dockerfile.worker` | Worker Docker image — bakes in both browsers |
