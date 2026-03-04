import { createHash } from 'node:crypto';
import { fetchWithRetry } from '../lib/http.js';
import { getEnv } from '../env.js';
import { getDeterministicPlaceholderImages } from './placeholders.js';
import { scrapeWebsiteMetadata } from './scraper.js';

export type BusinessCandidate = {
  name: string;
  address: string;
  placeId: string;
};

export type ResolvedBusiness = {
  companyName: string;
  address: string;
  phone: string;
  websiteUrl: string;
  photoUrls: string[];
  businessType?: string;
  businessDescription?: string;
  services?: string[];
  logoUrl?: string;
};

type ResolveBusinessInput =
  | { query: string; placeId?: undefined }
  | { query?: undefined; placeId: string };

export async function resolveBusiness(
  input: ResolveBusinessInput,
): Promise<{ candidates?: BusinessCandidate[]; resolved?: ResolvedBusiness }> {
  const apiKey = getEnv().GOOGLE_PLACES_API_KEY?.trim();

  if (!apiKey) {
    return mockResolveBusiness(input);
  }

  if (input.placeId) {
    return { resolved: await googlePlaceDetails(apiKey, input.placeId) };
  }

  const query = input.query ?? '';
  const candidates = await googleSuggestCandidates(apiKey, query);
  if (candidates.length === 1) {
    return { resolved: await googlePlaceDetails(apiKey, candidates[0].placeId) };
  }
  return { candidates };
}

export async function suggestBusinessCandidates(query: string): Promise<BusinessCandidate[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const apiKey = getEnv().GOOGLE_PLACES_API_KEY?.trim();
  if (!apiKey) {
    const mock = await mockResolveBusiness({ query: trimmed });
    return (mock.candidates ?? []).slice(0, 8);
  }
  const suggested = await googleSuggestCandidates(apiKey, trimmed).catch(() => []);
  if (suggested.length > 0) return suggested;

  const found = await googleFindCandidates(apiKey, trimmed).catch(() => []);
  if (found.length > 0) return found.slice(0, 8);

  // Keep UI usable even when Places returns no candidates for the query.
  const mock = await mockResolveBusiness({ query: trimmed });
  return (mock.candidates ?? []).slice(0, 8);
}

async function mockResolveBusiness(
  input: ResolveBusinessInput,
): Promise<{ candidates?: BusinessCandidate[]; resolved?: ResolvedBusiness }> {
  if (!input.placeId) {
    const q = (input.query ?? '').trim();
    const digest = createHash('sha1').update(q.toLowerCase()).digest('hex').slice(0, 6);
    return {
      candidates: [
        { name: `${q} Downtown`, address: '123 Main St, Sample City', placeId: `mock-${digest}-a` },
        { name: `${q} North`, address: '400 North Ave, Sample City', placeId: `mock-${digest}-b` },
        { name: `${q} Plaza`, address: '88 Market Blvd, Sample City', placeId: `mock-${digest}-c` },
      ],
    };
  }

  const seed = input.placeId;
  const photoUrls = await getDeterministicPlaceholderImages(seed, 10);
  return {
    resolved: {
      companyName: `Business ${seed.slice(-4).toUpperCase()}`,
      address: '123 Main St, Sample City, ST',
      phone: '(555) 010-2026',
      websiteUrl: 'https://example.com',
      photoUrls,
      businessType: 'Local Business',
      businessDescription: 'A trusted local business focused on quality service and customer satisfaction.',
      services: ['Professional services', 'Customer support', 'Tailored solutions'],
      logoUrl: photoUrls[0],
    },
  };
}

async function googleFindCandidates(apiKey: string, query: string): Promise<BusinessCandidate[]> {
  const url = new URL('https://maps.googleapis.com/maps/api/place/findplacefromtext/json');
  url.searchParams.set('input', query);
  url.searchParams.set('inputtype', 'textquery');
  url.searchParams.set('fields', 'place_id,name,formatted_address');
  url.searchParams.set('key', apiKey);
  const response = await fetchWithRetry(url, { timeoutMs: 10_000, retries: 1 });
  if (!response.ok) throw new Error(`Places find failed: ${response.status}`);
  const json = (await response.json()) as any;
  const candidates = Array.isArray(json.candidates) ? json.candidates : [];
  return candidates.map((c: any) => ({
    name: c.name ?? 'Unknown',
    address: c.formatted_address ?? '',
    placeId: c.place_id,
  }));
}

async function googleSuggestCandidates(apiKey: string, query: string): Promise<BusinessCandidate[]> {
  const autocompleteUrl = new URL('https://maps.googleapis.com/maps/api/place/autocomplete/json');
  autocompleteUrl.searchParams.set('input', query);
  autocompleteUrl.searchParams.set('key', apiKey);
  autocompleteUrl.searchParams.set('language', 'en');

  const autoRes = await fetchWithRetry(autocompleteUrl, { timeoutMs: 10_000, retries: 1 });
  if (!autoRes.ok) {
    throw new Error(`Places autocomplete failed: ${autoRes.status}`);
  }
  const autoJson = (await autoRes.json()) as any;
  const predictions = Array.isArray(autoJson.predictions) ? autoJson.predictions : [];
  return predictions.slice(0, 8).map((p: any) => ({
    name: p.structured_formatting?.main_text ?? p.description ?? 'Unknown',
    address: p.structured_formatting?.secondary_text ?? p.description ?? '',
    placeId: p.place_id,
  }));
}

async function googlePlaceDetails(apiKey: string, placeId: string): Promise<ResolvedBusiness> {
  const detailsUrl = new URL('https://maps.googleapis.com/maps/api/place/details/json');
  detailsUrl.searchParams.set(
    'fields',
    'name,formatted_address,formatted_phone_number,website,photos,url,types,editorial_summary',
  );
  detailsUrl.searchParams.set('place_id', placeId);
  detailsUrl.searchParams.set('key', apiKey);

  const response = await fetchWithRetry(detailsUrl, { timeoutMs: 10_000, retries: 1 });
  if (!response.ok) throw new Error(`Place details failed: ${response.status}`);
  const json = (await response.json()) as any;
  const result = json.result ?? {};
  const types = Array.isArray(result.types) ? (result.types as string[]) : [];
  const photos = Array.isArray(result.photos) ? result.photos : [];
  let photoUrls = photos
    .slice(0, 12)
    .map((photo: any) => photo?.photo_reference as string | undefined)
    .filter((ref: string | undefined): ref is string => Boolean(ref))
    .map((photoReference: string) => {
    const u = new URL('https://maps.googleapis.com/maps/api/place/photo');
    u.searchParams.set('maxwidth', '1600');
      u.searchParams.set('photo_reference', photoReference);
    u.searchParams.set('key', apiKey);
    return u.toString();
  });

  // Fallback to Places API v1 photo media URLs when legacy details has no photos.
  if (photoUrls.length === 0) {
    photoUrls = await googlePlacePhotosV1(apiKey, placeId).catch(() => []);
  }
  if (photoUrls.length === 0 && typeof result.website === 'string' && result.website.trim()) {
    photoUrls = await scrapeWebsiteImageCandidates(result.website.trim()).catch(() => []);
  }

  const fallbackPhotos = photoUrls.length > 0 ? photoUrls : await getDeterministicPlaceholderImages(placeId, 8);
  return {
    companyName: result.name ?? 'Business',
    address: result.formatted_address ?? '',
    phone: result.formatted_phone_number ?? '',
    websiteUrl: result.website ?? result.url ?? 'https://example.com',
    photoUrls: fallbackPhotos,
    businessType: mapPlaceType(types[0]),
    businessDescription:
      result?.editorial_summary?.overview ??
      `${result.name ?? 'This business'} is focused on delivering a premium customer experience.`,
    services: mapServicesFromTypes(types),
  };
}

async function scrapeWebsiteImageCandidates(websiteUrl: string): Promise<string[]> {
  const scraped = await withTimeout(
    scrapeWebsiteMetadata(websiteUrl),
    4_000,
    'Website scrape timeout',
  );
  return (scraped.imageCandidates ?? []).slice(0, 12);
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function googlePlacePhotosV1(apiKey: string, placeId: string): Promise<string[]> {
  const detailsUrl = `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`;
  const res = await fetchWithRetry(detailsUrl, {
    timeoutMs: 10_000,
    retries: 1,
    headers: {
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask': 'photos',
    },
  });
  if (!res.ok) return [];
  const json = (await res.json()) as any;
  const photos = Array.isArray(json?.photos) ? json.photos : [];
  return photos
    .slice(0, 12)
    .map((photo: any) => photo?.name as string | undefined)
    .filter((name: string | undefined): name is string => Boolean(name))
    .map((name: string) => {
      const mediaUrl = new URL(`https://places.googleapis.com/v1/${name}/media`);
      mediaUrl.searchParams.set('maxWidthPx', '1600');
      mediaUrl.searchParams.set('key', apiKey);
      return mediaUrl.toString();
    });
}

function mapPlaceType(primaryType: string | undefined): string {
  if (!primaryType) return 'Local Business';
  const value = primaryType.toLowerCase();
  if (value.includes('car') || value.includes('auto') || value.includes('dealership')) return 'Automotive';
  if (value.includes('dentist') || value.includes('doctor') || value.includes('hospital') || value.includes('clinic')) return 'Healthcare';
  if (value.includes('restaurant') || value.includes('cafe') || value.includes('bakery') || value.includes('food')) return 'Food and Beverage';
  if (value.includes('spa') || value.includes('beauty') || value.includes('hair')) return 'Beauty and Wellness';
  if (value.includes('hotel') || value.includes('lodging') || value.includes('resort')) return 'Hospitality';
  return 'Local Business';
}

function mapServicesFromTypes(types: string[]): string[] {
  const joined = types.map((t) => t.toLowerCase());
  if (joined.some((t) => t.includes('car') || t.includes('auto') || t.includes('dealership'))) {
    return ['Vehicle sales', 'Consultations', 'Customer support'];
  }
  if (joined.some((t) => t.includes('dentist') || t.includes('doctor') || t.includes('clinic') || t.includes('hospital'))) {
    return ['Consultations', 'Care services', 'Personalized treatment support'];
  }
  if (joined.some((t) => t.includes('restaurant') || t.includes('cafe') || t.includes('food') || t.includes('bakery'))) {
    return ['Fresh menu options', 'In-store experience', 'Customer service'];
  }
  if (joined.some((t) => t.includes('spa') || t.includes('beauty') || t.includes('hair'))) {
    return ['Personal care services', 'Consultations', 'Tailored treatments'];
  }
  if (joined.some((t) => t.includes('hotel') || t.includes('lodging') || t.includes('resort'))) {
    return ['Guest services', 'Comfortable stays', 'Premium amenities'];
  }
  return ['Professional services', 'Customer support', 'Tailored solutions'];
}
