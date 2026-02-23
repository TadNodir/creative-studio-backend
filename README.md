# Vibe Studio Backend Monorepo (API + Worker)

TypeScript backend for a simplified Vibe Studio clone, designed for Railway deployment.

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

- Scrapes page metadata + image candidates
- Downloads best images to R2 (best effort)
- Falls back to deterministic seeded placeholder images in R2
- Creates `Project` + `Asset` rows
- Enqueues preview render job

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
- TTS generation is not implemented yet; the schema supports `ttsAssetUrl` for future integration.
- Placeholder images are seeded to R2 on startup for deterministic fallback behavior.
