import { Worker } from 'bullmq';
import { projectSpecSchema } from '../../../../packages/shared/validators/projectSpec.zod.js';
import { makeRedisConnection } from '../lib/redis.js';
import { ENRICHMENT_QUEUE_NAME, type EnrichmentQueueJob } from '../lib/queue.js';
import { prisma } from '../lib/prisma.js';
import { resolveBusiness } from '../services/business-resolver.js';
import { fetchSearchApiImagesForWebsite } from '../services/searchApiImages.js';
import {
  downloadAndUploadToR2Concurrently,
  extractDomain,
  fetchHtmlWithBudget,
  extractOgAndJsonLd,
  getCachedBrandKit,
  getCachedDomainMetadata,
  getSearchFallbackCandidates,
  isPlaceholderImageUrl,
  selectBestImageCandidatesDetailed,
  setCachedBrandKit,
  setCachedDomainMetadata,
  setGenerationStatus,
  updateProjectSpecAtomic,
} from '../services/fast-generation.js';

export function createEnrichmentWorker() {
  const worker = new Worker<EnrichmentQueueJob>(
    ENRICHMENT_QUEUE_NAME,
    async (job) => {
      const { projectId, sourceType, sourceValue } = job.data;
      // eslint-disable-next-line no-console
      console.log('[enrichment] job:start', { projectId, sourceType });
      await setGenerationStatus(projectId, 'enriching');
      try {
        const project = await prisma.project.findUnique({
          where: { id: projectId },
          select: { id: true, specJson: true },
        });
        if (!project) throw new Error(`Project ${projectId} not found`);

        const spec = projectSpecSchema.parse(project.specJson);

      let candidates = selectBestImageCandidatesDetailed(
        spec.scenes.map((s) => s.imageUrl).filter(Boolean),
        16,
      ).filter((c) => !isPlaceholderImageUrl(c.url));
      let brandLogo = spec.tracks.bottomBanner.logoUrl;
      let accentColor = spec.tracks.bottomBanner.accentColor;

      if (sourceType === 'url') {
        try {
          const domain = extractDomain(sourceValue);
          const cached = await getCachedDomainMetadata(domain);
          const brandCached = await getCachedBrandKit(domain);
          const searchApiStartedAt = Date.now();
          const searchApiCandidates = await fetchSearchApiImagesForWebsite({
            websiteUrl: sourceValue,
            companyName: spec.tracks.bottomBanner.companyName,
          }).catch(() => []);
          const searchApiMs = Date.now() - searchApiStartedAt;
          const selectedSearchApi = searchApiCandidates
            .filter((candidate) => !isPlaceholderImageUrl(candidate.originalUrl))
            .map((candidate) => ({
              url: candidate.originalUrl,
              source: 'searchapi' as const,
              score: 0,
              width: candidate.width,
              height: candidate.height,
            }))
            .slice(0, 6);
          if (selectedSearchApi.length >= 4) {
            candidates = selectBestImageCandidatesDetailed(
              [...selectedSearchApi, ...candidates],
              16,
            ).filter((candidate) => !isPlaceholderImageUrl(candidate.url));
          }
          // eslint-disable-next-line no-console
          console.log('[enrichment] searchapi', {
            projectId,
            searchApiMs,
            selectedImageCount: selectedSearchApi.length,
            fallbackUsed: selectedSearchApi.length < 4,
          });
          if (cached) {
            candidates = selectBestImageCandidatesDetailed(
              [...(cached.scoredCandidates ?? []), ...cached.candidateImages, ...candidates],
              16,
            ).filter((c) => !isPlaceholderImageUrl(c.url));
          }
          if (selectedSearchApi.length < 4 && (!cached || candidates.length < 4)) {
            const { html, finalUrl } = await fetchHtmlWithBudget(sourceValue, 2_000);
            const parsed = extractOgAndJsonLd(html, finalUrl);
            candidates = selectBestImageCandidatesDetailed(
              [...parsed.scoredCandidates, ...candidates],
              16,
            );
            const searchFallback = await getSearchFallbackCandidates({
              query: parsed.businessName || parsed.title || domain,
              domain,
            });
            candidates = selectBestImageCandidatesDetailed(
              [...candidates, ...searchFallback],
              16,
            ).filter((c) => !isPlaceholderImageUrl(c.url));
            if (candidates.length < 4) {
              try {
                const business = await resolveBusiness({
                  query: `${parsed.businessName || parsed.title || domain} ${domain}`.trim(),
                });
                if (business.resolved?.photoUrls?.length) {
                  candidates = selectBestImageCandidatesDetailed(
                    [...candidates, ...business.resolved.photoUrls],
                    16,
                  ).filter((c) => !isPlaceholderImageUrl(c.url));
                }
              } catch {
                // best effort
              }
            }
            if (candidates.length >= 4) {
              await setCachedDomainMetadata(domain, parsed);
            }
            await setCachedBrandKit(domain, {
              logoUrl: parsed.logoCandidates?.[0] || parsed.ogImage,
              accentColor: parsed.themeColor,
            });
            if (parsed.logoCandidates?.[0]) brandLogo = parsed.logoCandidates[0];
            else if (parsed.ogImage) brandLogo = parsed.ogImage;
            if (parsed.themeColor) accentColor = parsed.themeColor;
          }
          if (brandCached?.logoUrl) brandLogo = brandCached.logoUrl;
          if (brandCached?.accentColor) accentColor = brandCached.accentColor;
        } catch {
          // best effort
        }
      } else {
        try {
          const business = await resolveBusiness(
            sourceValue.startsWith('ChIJ') || sourceValue.startsWith('mock-')
              ? { placeId: sourceValue }
              : { query: sourceValue },
          );
          if (business.resolved?.photoUrls?.length) {
            candidates = selectBestImageCandidatesDetailed(
              [...business.resolved.photoUrls, ...candidates],
              16,
            ).filter((c) => !isPlaceholderImageUrl(c.url));
          }
        } catch {
          // best effort
        }
      }

      const downloaded = await downloadAndUploadToR2Concurrently({
        projectId,
        urls: candidates,
        keyPrefix: `projects/${projectId}/enriched-images`,
        maxAssets: 12,
        concurrency: 6,
        totalBudgetMs: 8_000,
        timeoutMsPerRequest: 2_000,
        retries: 1,
      });

      if (downloaded.length > 0) {
        const chosen = downloaded.slice(0, Math.min(6, downloaded.length));
        spec.scenes = spec.scenes.map((scene, idx) => ({
          ...scene,
          imageUrl: chosen[idx % chosen.length]!.publicUrl,
        }));
        // eslint-disable-next-line no-console
        console.log('[enrichment] chosenImages', chosen.map((c) => ({
          url: c.sourceUrl,
          source: c.source,
          score: c.score ?? 0,
          width: c.width,
          height: c.height,
        })));
        for (const asset of chosen) {
          await prisma.asset.create({
            data: {
              projectId,
              type: 'image',
              source: sourceType === 'url' ? 'scrape' : 'places',
              originalUrl: `${asset.source}|${asset.sourceUrl}`,
              r2Key: asset.r2Key,
              mimeType: asset.mimeType,
            },
          });
        }
      }

      if (brandLogo) {
        spec.tracks.bottomBanner.logoUrl = brandLogo;
        spec.tracks.endScreen.logoUrl = brandLogo;
      }
      if (accentColor && /^#?[0-9a-fA-F]{6}$/.test(accentColor.replace('#', ''))) {
        const normalized = accentColor.startsWith('#') ? accentColor : `#${accentColor}`;
        spec.tracks.bottomBanner.accentColor = normalized;
      }

        await updateProjectSpecAtomic({
          projectId,
          spec,
          generationStatus: 'ready',
        });
        // eslint-disable-next-line no-console
        console.log('[enrichment] job:done', { projectId });
      } catch (error) {
        await setGenerationStatus(projectId, 'ready');
        throw error;
      }
    },
    {
      connection: makeRedisConnection(),
      concurrency: 2,
    },
  );

  worker.on('failed', (job, error) => {
    // eslint-disable-next-line no-console
    console.error('[enrichment] job:failed', { id: job?.id, error: error.message });
  });

  return worker;
}
