import * as cheerio from 'cheerio';
import { fetchWithRetry, readResponseBufferLimited } from '../lib/http.js';

type ScrapedImageCandidate = {
  url: string;
  width?: number;
  height?: number;
  score: number;
};

export type UrlScrapeResult = {
  title?: string;
  description?: string;
  ogImage?: string;
  websiteUrl: string;
  imageCandidates: string[];
};

export async function scrapeWebsiteMetadata(inputUrl: string): Promise<UrlScrapeResult> {
  const normalizedUrl = normalizeHttpUrl(inputUrl);
  const response = await fetchWithRetry(normalizedUrl, {
    timeoutMs: 10_000,
    retries: 1,
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch URL (${response.status})`);
  }

  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (contentType && !contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
    throw new Error(`Unsupported content type: ${contentType}`);
  }
  const html = (await readResponseBufferLimited(response, 2 * 1024 * 1024)).toString('utf8');
  const $ = cheerio.load(html);
  const baseUrl = new URL(normalizedUrl);

  const title =
    $('meta[property="og:title"]').attr('content')?.trim() ||
    $('title').first().text().trim() ||
    undefined;
  const description =
    $('meta[property="og:description"]').attr('content')?.trim() ||
    $('meta[name="description"]').attr('content')?.trim() ||
    undefined;
  const ogImage = absolutizeUrl($('meta[property="og:image"]').attr('content'), baseUrl);

  const candidates: ScrapedImageCandidate[] = [];
  if (ogImage) {
    candidates.push({ url: ogImage, score: 10_000 });
  }

  $('img').each((_, el) => {
    const src = $(el).attr('src') || $(el).attr('data-src') || $(el).attr('data-lazy-src');
    const abs = absolutizeUrl(src, baseUrl);
    if (!abs) return;
    if (!/^https?:/i.test(abs)) return;
    const width = Number.parseInt($(el).attr('width') ?? '', 10);
    const height = Number.parseInt($(el).attr('height') ?? '', 10);
    const area = Number.isFinite(width) && Number.isFinite(height) ? width * height : 0;
    const aspectPenalty =
      Number.isFinite(width) && Number.isFinite(height) && height > 0
        ? Math.abs(width / height - 16 / 9) * 100
        : 20;
    const score = area - aspectPenalty;
    candidates.push({ url: abs, width, height, score });
  });

  const imageCandidates = dedupeByUrl(
    candidates
      .sort((a, b) => b.score - a.score)
      .filter((c) => !/\.(svg)(\?|$)/i.test(c.url))
      .slice(0, 20)
      .map((c) => c.url),
  ).slice(0, 8);

  return {
    title,
    description,
    ogImage,
    websiteUrl: normalizedUrl,
    imageCandidates,
  };
}

function normalizeHttpUrl(value: string): string {
  const trimmed = value.trim();
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return new URL(withProto).toString();
}

function absolutizeUrl(url: string | undefined, base: URL): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url, base).toString();
  } catch {
    return undefined;
  }
}

function dedupeByUrl(values: string[]) {
  return [...new Set(values)];
}
