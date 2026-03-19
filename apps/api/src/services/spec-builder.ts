import type { ProjectSpec } from '../../../../packages/shared/types/projectSpec.js';
import { getDeterministicPlaceholderImages } from './placeholders.js';

export type SpecSeedInput = {
  companyName: string;
  address?: string;
  phone?: string;
  websiteUrl?: string;
  logoUrl?: string;
  imageUrls?: string[];
  sourceHint: string;
};

export async function buildInitialProjectSpec(input: SpecSeedInput): Promise<ProjectSpec> {
  const durationSec = 30;
  const sceneCount = 6;
  const sceneDuration = 4;
  const imagePool =
    input.imageUrls && input.imageUrls.length > 0
      ? input.imageUrls
      : await getDeterministicPlaceholderImages(input.sourceHint, sceneCount);

  const scenes = Array.from({ length: sceneCount }, (_, i) => ({
    id: `scene-${i + 1}`,
    startSec: i * sceneDuration,
    endSec: (i + 1) * sceneDuration,
    imageUrl: imagePool[i % imagePool.length] ?? '',
    label: `Scene ${i + 1}`,
    transition: 'fade' as const,
  }));

  const websiteUrl = normalizeWebsiteUrl(input.websiteUrl ?? input.sourceHint);

  return {
    format: { width: 1920, height: 1080, fps: 30, durationSec },
    scenes,
    tracks: {
      bottomBanner: {
        enabled: true,
        companyName: input.companyName || 'Business',
        address: input.address ?? '',
        phone: input.phone ?? '',
        websiteUrl,
        logoUrl: input.logoUrl ?? '',
        accentColor: '#2563EB',
      },
      endScreen: {
        enabled: true,
        companyName: input.companyName || 'Business',
        address: input.address ?? '',
        phone: input.phone ?? '',
        websiteUrl,
        logoUrl: input.logoUrl ?? '',
        accentColor: '#0EA5E9',
        backgroundImageUrl: imagePool[sceneCount - 1] ?? '',
      },
      qrCode: {
        enabled: true,
        targetUrl: websiteUrl.startsWith('http') ? websiteUrl : `https://${websiteUrl}`,
      },
      music: {
        enabled: true,
        category: 'Corporate',
        trackName: 'Corporate',
        volume: 20,
      },
      voice: {
        enabled: true,
        voiceId: 'female-warm',
        scriptText: buildDefaultVoiceScript(input.companyName, input.address, websiteUrl),
      },
    },
  };
}

function normalizeWebsiteUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'example.com';
  try {
    const url = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
    return url.hostname + (url.pathname && url.pathname !== '/' ? url.pathname : '');
  } catch {
    return trimmed.replace(/^https?:\/\//, '');
  }
}

function buildDefaultVoiceScript(companyName: string, address?: string, websiteUrl?: string): string {
  const name = companyName || 'our business';
  void address;
  void websiteUrl;
  return `Discover ${name}, where quality, service, and customer experience come first. Our team is ready to help you find the right solution with confidence and care.`;
}
