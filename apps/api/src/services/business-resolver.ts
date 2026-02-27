import { createHash } from 'node:crypto';
import { fetchWithRetry } from '../lib/http.js';
import { getEnv } from '../env.js';
import { getDeterministicPlaceholderImages } from './placeholders.js';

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
    'name,formatted_address,formatted_phone_number,website,photos,url',
  );
  detailsUrl.searchParams.set('place_id', placeId);
  detailsUrl.searchParams.set('key', apiKey);

  const response = await fetchWithRetry(detailsUrl, { timeoutMs: 10_000, retries: 1 });
  if (!response.ok) throw new Error(`Place details failed: ${response.status}`);
  const json = (await response.json()) as any;
  const result = json.result ?? {};
  const photos = Array.isArray(result.photos) ? result.photos : [];
  const photoUrls = photos.slice(0, 12).map((photo: any) => {
    const u = new URL('https://maps.googleapis.com/maps/api/place/photo');
    u.searchParams.set('maxwidth', '1600');
    u.searchParams.set('photo_reference', photo.photo_reference);
    u.searchParams.set('key', apiKey);
    return u.toString();
  });

  const fallbackPhotos = photoUrls.length > 0 ? photoUrls : await getDeterministicPlaceholderImages(placeId, 8);
  return {
    companyName: result.name ?? 'Business',
    address: result.formatted_address ?? '',
    phone: result.formatted_phone_number ?? '',
    websiteUrl: result.website ?? result.url ?? 'https://example.com',
    photoUrls: fallbackPhotos,
  };
}
