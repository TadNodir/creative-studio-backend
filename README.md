# tADnar creative studio Backend Monorepo (API + Worker)

TypeScript backend for a simplified Creative Studio for advertisement generation, designed for Railway deployment.

This repo scaffolds:

- `apps/api`: Fastify REST API + BullMQ worker + Remotion renderer
- `packages/shared`: shared `ProjectSpec` TypeScript type + Zod validator
- `apps/web`: placeholder folder to match monorepo layout (frontend is expected to be integrated here later)

## Stack

- Fastify + TypeScript
- Prisma + PostgreSQL
- BullMQ + Redis (ioredis)
- Cloudflare R2 via AWS SDK v3 S3 client
- Remotion server-side rendering (worker process)

## Monorepo Structure

```txt
apps/
  api/
    src/
    remotion/
    prisma/
  web/              # placeholder folder for frontend integration
packages/
  shared/
    types/projectSpec.ts
    validators/projectSpec.zod.ts
```

## Architecture

The backend turns a website URL or business name into a short video ad. It runs as two Node/TypeScript processes from one codebase: a Fastify API and a background worker. They communicate through BullMQ queues in Redis and share a Postgres database.

```txt
Frontend ──HTTP──> API (Fastify) ──BullMQ jobs──> Redis ──> Worker
                     │                                      ├─ enrichment (concurrency 2)
                     │                                      ├─ voice      (concurrency 2)
                     │                                      └─ render     (concurrency 1)
                     └────────> Postgres + Cloudflare R2 <──────┘
```

### ProjectSpec

Each video is described by one JSON document, the `ProjectSpec`: format, scenes, banner, end screen, QR code, music and voice. The API creates it, the workers improve it, the editor changes it, and Remotion renders it to MP4.

- Type: [`projectSpec.ts`](packages/shared/types/projectSpec.ts)
- Validator: [`projectSpec.zod.ts`](packages/shared/validators/projectSpec.zod.ts)
- Storage: `Project.specJson` in Postgres

### Generation flow

1. **Draft (during the request):** The API checks the URL and scrapes the site with a short time budget. It fills any missing image slots (6 in total) with placeholders, saves the spec, queues the enrichment, voice and preview render jobs, and returns the draft.
2. **Enrichment (worker):** Scrapes again with a longer budget. Remaining gaps are filled from page screenshots, then SerpAPI images (if `SERPAPI_KEY` is set), then branded placeholders.
3. **Voice (worker):** OpenAI writes the script and ElevenLabs converts it to an MP3.
4. **Render (worker):** Remotion renders the MP4 and uploads it to R2. Previews are 960×540; final exports use the size in the spec.

The three jobs run independently, so they can overlap or finish in any order.

Business generation follows the same flow but gets its initial data from Google Places, or from mock data when `GOOGLE_PLACES_API_KEY` is not set. An ambiguous query returns a list of candidates instead of a project.

Clients can poll `GET /api/projects/:projectId/status` for generation progress and `GET /api/renders/:renderJobId` for render progress.

### Code layout

| Location | Role |
| --- | --- |
| [`apps/api/src/index.ts`](apps/api/src/index.ts) | API entry point |
| [`apps/api/src/worker.ts`](apps/api/src/worker.ts) | Worker entry point |
| [`apps/api/src/routes/`](apps/api/src/routes/) | HTTP endpoints and input validation |
| [`apps/api/src/services/`](apps/api/src/services/) | Business logic: scraping, AI, spec building, rendering |
| [`apps/api/src/workers/`](apps/api/src/workers/) | Queue consumers |
| [`apps/api/src/lib/`](apps/api/src/lib/) | Redis, R2, queues, safe HTTP, signing, idempotency |
| [`apps/api/remotion/`](apps/api/remotion/) | Video template (React) |
| [`packages/shared/`](packages/shared/) | `ProjectSpec` type and validator |

### Data stores

| Store | Contents |
| --- | --- |
| Postgres | Projects, assets and render jobs ([schema](apps/api/prisma/schema.prisma)) |
| Redis | Queues, caches, idempotency keys, and generation status (expires after 24 hours) |
| Cloudflare R2 | Images, logos, audio and rendered videos |

### Known limitations

- **No user accounts or project ownership.** Anyone with a project ID can read or edit that project.
- **Concurrent spec updates can be lost.** The editor and workers each overwrite the whole spec. Enrichment preserves newer voice data but can overwrite user edits made while it runs, and the voice worker can overwrite enriched images.
- **The first preview can be outdated.** It is queued alongside enrichment, and enrichment does not queue a new preview when it finishes.
- **`REQUIRE_SIGNED_EXPORTS=false` enables signing.** The value is parsed with `z.coerce.boolean()`, which treats any non-empty string as true. Leave the variable unset to disable signing.

## Environment Variables

Copy `.env.example` to `.env` and fill values:

- `DATABASE_URL`
- `REDIS_URL`
- `R2_ENDPOINT`
- `R2_ACCESS_KEY_ID`
- `R2_SECRET_ACCESS_KEY`
- `R2_BUCKET`
- `R2_PUBLIC_BASE_URL`
- `REMOTION_SERVE_URL` (optional)
- `PLAYWRIGHT_ENABLED` (optional, reserved)
- `GOOGLE_PLACES_API_KEY` (optional)
- `SEARCHAPI_API_KEY` (optional; enables SearchApi Google Images primary discovery for URL generation)
- `OPENAI_API_KEY` (optional; enables AI script generation)
- `OPENAI_MODEL` (optional; default `gpt-5-nano`)
- `OPENAI_MODEL_FALLBACKS` (optional CSV; tried in order after `OPENAI_MODEL`)
- `ELEVENLABS_API_KEY` (optional; required for TTS audio generation)
- `ELEVENLABS_VOICE_ID` (optional; required for TTS audio generation)
- `ELEVENLABS_VOICE_ID_FEMALE_WARM` (optional; maps editor `female-warm`)
- `ELEVENLABS_VOICE_ID_MALE_ENERGETIC` (optional; maps editor `male-energetic`)
- `ELEVENLABS_VOICE_ID_FEMALE_BRITISH` (optional; maps editor `female-british`)
- `ELEVENLABS_MODEL_ID` (optional; default `eleven_turbo_v2_5`)
- `EXPORT_SIGNING_SECRET` (optional; used when `REQUIRE_SIGNED_EXPORTS=true`)
- `EXPORT_SIGNING_MAX_SKEW_SEC` (default `300`)
- `REQUIRE_SIGNED_EXPORTS` (default `false`)
- `IDEMPOTENCY_TTL_SEC` (default `86400`)
- `RENDER_QUEUE_MAX_WAITING` (default `200`)
- `RENDER_QUEUE_MAX_ACTIVE` (default `10`)
- `RENDER_PER_PROJECT_INFLIGHT_MAX` (default `2`)
- `PORT` (defaults to `3001`)
- `API_CORS_ORIGINS` (CSV; default includes `localhost:3000` and `localhost:5173`)

## Local Dev

You do not need a local `.env` if you are only deploying to Railway.

For local Prisma CLI usage (`prisma migrate dev`), Prisma reads env vars from `apps/api/.env` by default, so create `apps/api/.env` (or export vars in your shell).

1. Install dependencies:

```bash
npm install
```

2. Generate Prisma client and run migrations:

```bash
npm run prisma:generate
npm --workspace @vibe/api run prisma:migrate:dev
```

3. Start the API server (port `3001` by default):

```bash
npm run api
```

4. Start the render worker in a separate terminal:

```bash
npm run worker
```

## Production Scripts (Railway-friendly)

- API service start: `npm run start:api`
- Worker service start: `npm run start:worker`
- Apply committed migrations: `npm run migrate:deploy`

## Railway Deploy (API + Worker)

Deploy two Railway services from this same repo:

1. `api` service
   - Start command: `npm run start:api`
2. `worker` service
   - Start command: `npm run start:worker`

Both services must share the same:

- `DATABASE_URL` (Railway Postgres)
- `REDIS_URL` (Railway Redis)
- R2 credentials / bucket vars

Before starting `api` and `worker`, run migrations once against the shared Postgres database:

- One-off Railway shell or Job command: `npm run migrate:deploy`

Recommended Railway service settings:

- API healthcheck path: `/healthz`
- API port env: `PORT=3001` (or Railway-assigned port; app respects `PORT`)
- Keep API and worker in separate services (same repo, different start commands)
- Use the same region for API, worker, Postgres, and Redis when possible

### Worker Docker Deploy (Recommended for Remotion on Railway)

Remotion's headless Chrome often needs additional Linux libraries that are not present in Railway's default Node runtime image. If worker renders fail with errors like `libnspr4.so: cannot open shared object file`, deploy the worker with the provided Dockerfile.

Files:

- `Dockerfile.worker`
- `.dockerignore`

Railway worker service settings (Docker deploy):

1. Keep `Root Directory` at the monorepo root (`creative-studio-backend` or `/` if repo root is this folder).
2. Switch the worker service to Dockerfile-based deploy.
3. Set Dockerfile path to:

```txt
Dockerfile.worker
```

4. No separate build/start command is needed (the Dockerfile runs the worker).

Notes:

- API service can continue using Railpack/NPM deploy.
- Worker Docker pre-installs Remotion browser runtime (`npx remotion browser ensure`) and uses `REMOTION_BROWSERS_CACHE=/app/.remotion`, so preview renders do not download Chrome at runtime.
- Worker Docker image still uses the same env vars (`DATABASE_URL`, `REDIS_URL`, R2 vars).

## Cloudflare R2 Setup

1. Create an R2 bucket (e.g. `vibe-studio`).
2. Create an API token with object read/write access.
3. Set:
   - `R2_ENDPOINT` to your S3-compatible endpoint (`https://<accountid>.r2.cloudflarestorage.com`)
   - `R2_ACCESS_KEY_ID`
   - `R2_SECRET_ACCESS_KEY`
   - `R2_BUCKET`
4. Configure a public domain (Cloudflare custom domain or public bucket route) and set:
   - `R2_PUBLIC_BASE_URL=https://cdn.yourdomain.com`

## API Endpoints

### 1) Generate from URL

`POST /api/projects/generate/url`

Body:

```json
{ "url": "https://example.com" }
```

Returns:

```json
{ "projectId": "cuid", "spec": { "...ProjectSpec": true } }
```

Behavior:

- Uses SearchApi Google Images as the primary image discovery source (first 6 valid images)
- Downloads selected images to R2 in parallel and builds scenes from R2 URLs
- Falls back to the scraper pipeline when SearchApi is unavailable, times out, or returns too few valid images
- Falls back to deterministic seeded placeholder images in R2
- Creates `Project` + `Asset` rows
- Enqueues preview render job

## URL Image Ingestion (SearchApi Primary)

- Why SearchApi is primary:
  - Faster, more consistent brand image discovery than raw homepage scraping on modern JS-heavy sites.
- When scraping fallback is used:
  - `SEARCHAPI_API_KEY` is missing
  - SearchApi request fails/times out
  - SearchApi returns fewer than 4 valid images
- Performance model:
  - SearchApi call is first and time-bounded
  - First 6 valid images are downloaded/uploaded in parallel
  - Scraping runs only when needed, preserving fast-path generation latency

### 2) Generate from Business

`POST /api/projects/generate/business`

Body options:

```json
{ "query": "ACME Dental Austin" }
```

or

```json
{ "placeId": "..." }
```

or

```json
{ "query": { "placeId": "..." } }
```

Returns either candidates (ambiguous):

```json
{
  "candidates": [
    { "name": "ACME Dental Downtown", "address": "123 Main St", "placeId": "mock-..." }
  ]
}
```

Or a created project:

```json
{ "projectId": "cuid", "spec": { "...ProjectSpec": true } }
```

Notes:

- Uses Google Places API when `GOOGLE_PLACES_API_KEY` is set
- Otherwise returns deterministic mock candidates and placeholder-backed business photos

### 3) Get Project

`GET /api/projects/:projectId`

Returns:

```json
{
  "projectId": "cuid",
  "spec": { "...ProjectSpec": true },
  "assets": [],
  "renders": []
}
```

### 3b) Get Project Generation Status

`GET /api/projects/:projectId/status`

Returns:

```json
{
  "generationStatus": "draft",
  "lastUpdatedAt": "2026-03-03T10:25:00.000Z"
}
```

### 4) Save Project Spec

`PUT /api/projects/:projectId/spec`

Body:

```json
{
  "spec": { "...ProjectSpec": true },
  "enqueuePreview": false
}
```

Returns:

```json
{ "ok": true }
```

### 5) Export / Queue Render

`POST /api/projects/:projectId/export`

Body:

```json
{ "kind": "preview" }
```

or

```json
{ "kind": "final" }
```

Returns:

```json
{ "renderJobId": "cuid" }
```

### 6) Get Render Status

`GET /api/renders/:renderJobId`

Returns:

```json
{ "status": "queued" }
```

or when complete:

```json
{ "status": "done", "outputUrl": "https://cdn.example.com/projects/.../final.mp4" }
```

### 7) Upload Asset (logo/image/music)

`POST /api/projects/:projectId/assets/upload`

`multipart/form-data` fields:

- `file` (binary)
- `type` = `logo` | `image` | `music`

Returns:

```json
{ "assetId": "cuid", "url": "https://cdn.example.com/projects/.../upload.png" }
```

## Sample cURL Commands

Generate from URL:

```bash
curl -X POST http://localhost:3001/api/projects/generate/url \
  -H "Content-Type: application/json" \
  -d "{\"url\":\"https://example.com\"}"
```

Generate business candidates:

```bash
curl -X POST http://localhost:3001/api/projects/generate/business \
  -H "Content-Type: application/json" \
  -d "{\"query\":\"Coffee shop Seattle\"}"
```

Generate from selected place:

```bash
curl -X POST http://localhost:3001/api/projects/generate/business \
  -H "Content-Type: application/json" \
  -d "{\"placeId\":\"mock-abc123-a\"}"
```

Get project:

```bash
curl http://localhost:3001/api/projects/<PROJECT_ID>
```

Save spec:

```bash
curl -X PUT http://localhost:3001/api/projects/<PROJECT_ID>/spec \
  -H "Content-Type: application/json" \
  -d @spec-payload.json
```

Queue final render:

```bash
curl -X POST http://localhost:3001/api/projects/<PROJECT_ID>/export \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: export-123" \
  -d "{\"kind\":\"final\"}"
```

Check render:

```bash
curl http://localhost:3001/api/renders/<RENDER_JOB_ID>
```

Upload a logo:

```bash
curl -X POST http://localhost:3001/api/projects/<PROJECT_ID>/assets/upload \
  -F "type=logo" \
  -F "file=@./logo.png"
```

## Shared Contract

Shared files for frontend/backend integration:

- `packages/shared/types/projectSpec.ts`
- `packages/shared/validators/projectSpec.zod.ts`

The `ProjectSpec` includes the frontend-required shape plus optional media URLs:

- `tracks.music.assetUrl?`
- `tracks.voice.ttsAssetUrl?`

## Notes / Tradeoffs

- URL scraping is intentionally cheap and best-effort (metadata + image tags).
- Business generation is mocked deterministically unless `GOOGLE_PLACES_API_KEY` is present.
- AI/TTS generation is best-effort and should run asynchronously so initial draft latency stays low.
- Placeholder images are seeded to R2 on startup for deterministic fallback behavior.

## Fast Draft + Async Enrichment Architecture

To improve latency on `Generate a creative`, generation is split into 2 phases:

1. Fast Draft (sync request path)
- Strict request budget (`~10-12s`) with early return.
- HTML fetch timeout: `2s`.
- HEAD validation budget: `2s total`.
- Quick candidate selection (`3-6` images) and immediate draft `ProjectSpec`.
- If expensive work is slow, draft returns with remote URLs or placeholders and continues in background.
- Project status is set to `draft` then `enriching`.

2. Async Enrichment (BullMQ worker path)
- Enrichment job runs in background via Redis queue.
- Downloads better images concurrently (concurrency `6`, total budget `8s`, retries `1`).
- Uploads to R2 and updates project scenes.
- Applies cached domain metadata / brand kit (logo/accent color).
- Optionally improves script + TTS (non-blocking for initial response).
- Atomically persists updated spec and marks status `ready`.

Caching strategy:
- Domain metadata cache (OG + JSON-LD + candidate images), 24h.
- Brand kit cache (logo + accent color), 24h.
- Asset-by-URL cache (downloaded/uploaded result by URL hash), 7d.

### URL Preflight

Before URL-based generation starts, call:

- `POST /api/url/preflight`
- body: `{ "url": "https://example.com" }`
- returns:
  - `normalizedUrl`
  - `reachable`
  - `statusCode`
  - `contentType`
  - `finalUrl`

Preflight behavior:
- Normalizes URL and follows redirects (max `3`).
- Uses strict timeout budget (`2s`) with header-first probing.
- Rejects non-`http/https`, private/internal hosts (SSRF guard), and non-HTML targets.

### URL Image Ingestion Priority

For `POST /api/projects/generate/url`, image candidates are prioritized in this order:

1. `og:image`
2. `twitter:image`
3. JSON-LD `image` values
4. `<img>` candidates
5. optional search fallback (`ENABLE_SEARCH_FALLBACK=true`)

Filtering/scoring fast heuristics:
- Rejects `svg`, `gif`, sprites, pixels, data URIs, tiny assets.
- Deduplicates by normalized URL (keeps key sizing params only).
- Prefers larger assets and aspect ratios compatible with 16:9 output.
- Logs selected candidates with debug metadata:
  - `chosenImages: [{ url, source, score, width, height }]`

Image source attribution:
- Each downloaded image asset stores provenance in `Asset.originalUrl` as:
  - `<source>|<originalUrl>`
- Source values: `og`, `twitter`, `jsonld`, `img`, `search_fallback`.

## Security Hardening (Implemented + Required Ops)

Implemented in code:

- Zod validation on request bodies and `ProjectSpec`
- Fastify security headers via `@fastify/helmet`
- Global + route-level rate limiting via `@fastify/rate-limit`
- CORS allowlist
- Multipart upload size caps + MIME allowlists
- Upload magic-byte / file signature validation (PNG/JPEG/WebP/MP3/WAV)
- Outbound fetch SSRF protections:
  - only `http/https`
  - no embedded credentials
  - blocks localhost/private/reserved IPs (DNS-resolved too)
  - safe redirect handling with redirect limit
- Remote scrape/download size limits and timeouts
- Redaction of sensitive URL query params (e.g. Google Places `key`) before persistence/serialization
- Render-time validation of spec media URLs before worker fetches them
- Redis-backed idempotency support on export requests (`Idempotency-Key`)
- Queue backpressure limits and per-project inflight render caps
- Optional HMAC request signing for export endpoint (replay-protected nonce + timestamp)

Operational controls you still need (important):

- Put the API behind Cloudflare (or equivalent) with WAF + bot protections + rate limiting
- Restrict `GOOGLE_PLACES_API_KEY` by API and (where possible) IP/usage limits
- Rotate R2 and Google keys periodically
- Keep `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` only in Railway env vars (never in frontend)
- Run dependency scanning regularly (`npm audit`, Dependabot/Renovate, Railway image updates)
- Monitor API + worker logs and queue depth, alert on spikes / repeated failures
- Use least-privilege database and R2 credentials

Security caveat:

- No application can be guaranteed “secure from all hacker attacks / DDoS / CVEs.” The changes here reduce common risks, but ongoing patching, monitoring, and infrastructure protections are mandatory.

### Optional Signed Export Requests (Production)

If you want to restrict abuse of `POST /api/projects/:projectId/export`, enable:

- `REQUIRE_SIGNED_EXPORTS=true`
- `EXPORT_SIGNING_SECRET=<long random secret>`

Then send these headers on export requests:

- `x-signature-timestamp`: Unix epoch seconds
- `x-signature-nonce`: unique random string per request
- `x-signature`: hex HMAC-SHA256 of this canonical string:

```txt
v1
POST
/api/projects/<PROJECT_ID>/export
<timestampSec>
<nonce>
<projectId>
<kind>
```

`kind` is `preview` or `final`.

Requests outside the allowed time window (`EXPORT_SIGNING_MAX_SKEW_SEC`) or with a reused nonce are rejected.
