import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { objectExistsInR2, uploadBufferToR2 } from '../lib/r2.js';

const PLACEHOLDER_COLORS = ['#0f172a', '#1d4ed8', '#047857', '#b45309', '#be185d', '#7c3aed', '#0f766e', '#c2410c'];
let cachedStockUrls: string[] | null = null;

function makePlaceholderSvg(index: number): Buffer {
  const bg = PLACEHOLDER_COLORS[index % PLACEHOLDER_COLORS.length];
  const fg = '#ffffff';
  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080" viewBox="0 0 1920 1080">
  <defs>
    <linearGradient id="g" x1="0" x2="1" y1="0" y2="1">
      <stop offset="0%" stop-color="${bg}"/>
      <stop offset="100%" stop-color="#111827"/>
    </linearGradient>
  </defs>
  <rect width="1920" height="1080" fill="url(#g)"/>
  <circle cx="${220 + index * 40}" cy="${180 + index * 30}" r="140" fill="${fg}" opacity="0.08"/>
  <circle cx="${1650 - index * 30}" cy="${860 - index * 10}" r="210" fill="${fg}" opacity="0.06"/>
  <text x="120" y="430" fill="${fg}" font-size="92" font-family="Arial, sans-serif" font-weight="700">TADNAR Creative Studio Placeholder ${index + 1}</text>
  <text x="120" y="540" fill="${fg}" font-size="44" font-family="Arial, sans-serif" opacity="0.9">Fallback image used when scraping or Places photos are unavailable.</text>
</svg>`;
  return Buffer.from(svg, 'utf8');
}

export async function ensureStockPlaceholders(): Promise<string[]> {
  if (cachedStockUrls) return cachedStockUrls;

  const urls: string[] = [];
  for (let i = 0; i < 8; i++) {
    const digest = createHash('sha1').update(`vibe-stock-${i}`).digest('hex').slice(0, 8);
    const key = `seed/placeholders/${digest}-${i + 1}.svg`;
    const exists = await objectExistsInR2(key);
    if (!exists) {
      await uploadBufferToR2(makePlaceholderSvg(i), key, 'image/svg+xml');
    }
    urls.push(`${process.env.R2_PUBLIC_BASE_URL!.replace(/\/$/, '')}/${key}`);
  }
  cachedStockUrls = urls;
  return urls;
}

export async function getDeterministicPlaceholderImages(seed: string, count: number): Promise<string[]> {
  const stock = await ensureStockPlaceholders();
  const hash = createHash('sha1').update(seed).digest();
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    out.push(stock[(hash[i % hash.length] + i) % stock.length]);
  }
  return out;
}

// Maps frontend category names to their resource filenames
const STOCK_MUSIC_FILES: Record<string, string> = {
  Acoustic: 'Acoustic.mp3',
  Afrobeats: 'Afrobeats.mp3',
  Chill: 'Chill.mp3',
  Christmas: 'Christmas.mp3',
  Corporate: 'Corporate.mp3',
  Electro: 'Electro.mp3',
  Latin: 'Latin.mp3',
  Rock: 'Rock.mp3',
};

let cachedMusicUrls: Record<string, string> | null = null;

export async function ensureStockMusicAssets(): Promise<Record<string, string>> {
  if (cachedMusicUrls) return cachedMusicUrls;

  const resourcesDir = resolve(process.cwd(), 'src', 'resources');
  const urls: Record<string, string> = {};

  for (const [category, filename] of Object.entries(STOCK_MUSIC_FILES)) {
    const key = `seed/music/${filename.toLowerCase()}`;
    const exists = await objectExistsInR2(key);
    if (!exists) {
      const filePath = resolve(resourcesDir, filename);
      const buffer = await readFile(filePath);
      await uploadBufferToR2(buffer, key, 'audio/mpeg');
    }
    urls[category] = `${process.env.R2_PUBLIC_BASE_URL!.replace(/\/$/, '')}/${key}`;
  }

  cachedMusicUrls = urls;
  return urls;
}
