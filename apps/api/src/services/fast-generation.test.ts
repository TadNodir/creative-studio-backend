import test from 'node:test';
import assert from 'node:assert/strict';

function setTestEnv() {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://user:pass@localhost:5432/db';
  process.env.REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
  process.env.R2_ENDPOINT = process.env.R2_ENDPOINT ?? 'https://example.r2.cloudflarestorage.com';
  process.env.R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID ?? 'test-key';
  process.env.R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY ?? 'test-secret';
  process.env.R2_BUCKET = process.env.R2_BUCKET ?? 'test-bucket';
  process.env.R2_PUBLIC_BASE_URL = process.env.R2_PUBLIC_BASE_URL ?? 'https://cdn.example.com';
}

test('normalizeHttpUrl adds protocol', async () => {
  setTestEnv();
  const { normalizeHttpUrl } = await import('./fast-generation.js');
  const out = normalizeHttpUrl('example.com');
  assert.equal(out, 'https://example.com/');
});

test('extractOgAndJsonLd parses OG tags and json-ld', async () => {
  setTestEnv();
  const { extractOgAndJsonLd } = await import('./fast-generation.js');
  const html = `
    <html>
      <head>
        <title>Fallback title</title>
        <meta property="og:title" content="OG Title" />
        <meta property="og:description" content="OG Desc" />
        <meta property="og:image" content="/hero.jpg" />
        <meta name="theme-color" content="#123456" />
        <script type="application/ld+json">{"@type":"LocalBusiness","name":"Acme"}</script>
      </head>
      <body>
        <img src="/hero-large.jpg" width="1200" height="700" />
        <img src="/logo-small.png" width="80" height="80" />
      </body>
    </html>
  `;
  const parsed = extractOgAndJsonLd(html, 'https://acme.test/page');
  assert.equal(parsed.title, 'OG Title');
  assert.equal(parsed.description, 'OG Desc');
  assert.equal(parsed.ogImage, 'https://acme.test/hero.jpg');
  assert.equal(parsed.themeColor, '#123456');
  assert.equal(parsed.jsonLd.length, 1);
  assert.ok(parsed.candidateImages.some((u) => u.includes('hero')));
});

test('selectBestImageCandidates filters and prioritizes likely hero images', async () => {
  setTestEnv();
  const { selectBestImageCandidates } = await import('./fast-generation.js');
  const result = selectBestImageCandidates([
    'https://a.test/logo.png',
    'https://a.test/hero-1920.jpg',
    'https://a.test/banner-xl.webp',
    'https://a.test/icon-small.jpg',
  ], 3);
  assert.equal(result.length, 2);
  assert.equal(result[0], 'https://a.test/hero-1920.jpg');
  assert.ok(!result.includes('https://a.test/icon-small.jpg'));
});

test('downloadAndUploadToR2Concurrently uses cache and downloader within limits', async () => {
  setTestEnv();
  const { downloadAndUploadToR2Concurrently, hashUrl } = await import('./fast-generation.js');
  const cache = new Map<string, { publicUrl: string; r2Key: string; mimeType: string }>();
  const seenDownloads: string[] = [];
  cache.set(`asset:url:${hashUrl('https://example.com/cached.jpg')}`, {
    publicUrl: 'https://cdn.example.com/a.jpg',
    r2Key: 'projects/p/a.jpg',
    mimeType: 'image/jpeg',
  });

  const out = await downloadAndUploadToR2Concurrently({
    projectId: 'p1',
    urls: ['https://example.com/cached.jpg', 'https://example.com/new.jpg'],
    keyPrefix: 'projects/p1/enriched',
    maxAssets: 2,
    totalBudgetMs: 5000,
  }, {
    getCachedAsset: async (key) => cache.get(key) ?? null,
    setCachedAsset: async (key, value) => {
      cache.set(key, value);
    },
    downloadAndUpload: async (url) => {
      seenDownloads.push(url);
      return {
        publicUrl: 'https://cdn.example.com/new.jpg',
        r2Key: 'projects/p/new.jpg',
        mimeType: 'image/jpeg',
      };
    },
  });

  assert.equal(out.length, 2);
  assert.equal(seenDownloads.length, 1);
  assert.equal(seenDownloads[0], 'https://example.com/new.jpg');
  assert.ok(cache.has(`asset:url:${hashUrl('https://example.com/new.jpg')}`));
});

test('updateProjectSpecAtomic updates spec then status', async () => {
  setTestEnv();
  const { updateProjectSpecAtomic } = await import('./fast-generation.js');
  const calls: string[] = [];
  await updateProjectSpecAtomic({
    projectId: 'p123',
    spec: { foo: 'bar' },
    generationStatus: 'ready',
  }, {
    updateSpecJson: async () => {
      calls.push('updateSpec');
    },
    setStatus: async () => {
      calls.push('setStatus');
    },
  });

  assert.deepEqual(calls, ['updateSpec', 'setStatus']);
});
