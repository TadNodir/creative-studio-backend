import type { ProjectSpec } from '../../../../packages/shared/types/projectSpec.js';
import { AppError } from '../lib/errors.js';
import { assertSafeOutboundUrl } from '../lib/http.js';

export async function assertProjectSpecMediaUrlsSafe(spec: ProjectSpec): Promise<void> {
  const urls = new Set<string>();

  for (const scene of spec.scenes) {
    if (scene.imageUrl?.trim()) urls.add(scene.imageUrl.trim());
  }
  if (spec.tracks.bottomBanner.logoUrl?.trim()) urls.add(spec.tracks.bottomBanner.logoUrl.trim());
  if (spec.tracks.endScreen.logoUrl?.trim()) urls.add(spec.tracks.endScreen.logoUrl.trim());
  if (spec.tracks.music.assetUrl?.trim()) urls.add(spec.tracks.music.assetUrl.trim());
  if (spec.tracks.voice.ttsAssetUrl?.trim()) urls.add(spec.tracks.voice.ttsAssetUrl.trim());
  if (spec.tracks.qrCode.targetUrl?.trim()) urls.add(spec.tracks.qrCode.targetUrl.trim());

  for (const url of urls) {
    try {
      await assertSafeOutboundUrl(url);
    } catch (error) {
      throw new AppError(400, `Unsafe URL in project spec: ${url}`, {
        reason: error instanceof Error ? error.message : 'invalid URL',
      });
    }
  }
}
