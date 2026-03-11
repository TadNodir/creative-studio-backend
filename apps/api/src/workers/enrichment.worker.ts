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
  setGenerationMeta,
  setGenerationStatus,
  updateProjectSpecAtomic,
} from '../services/fast-generation.js';

function collectSearchApiCandidateUrls(
  candidates: Array<{ originalUrl: string; thumbnailUrl?: string }>,
  max = 48,
): string[] {
  const unique = new Set<string>();
  for (const candidate of candidates) {
    const values = [candidate.originalUrl, candidate.thumbnailUrl].filter(Boolean) as string[];
    for (const value of values) {
      if (isPlaceholderImageUrl(value)) continue;
      unique.add(value);
      if (unique.size >= max) return [...unique];
    }
  }
  return [...unique];
}

function sanitizeLogoCandidateUrls(
  candidates: Array<string | undefined>,
  sceneUrls: string[],
): string[] {
  const sceneSet = new Set(sceneUrls.filter(Boolean));
  const unique = new Set<string>();
  for (const raw of candidates) {
    const value = String(raw || '').trim();
    if (!value) continue;
    if (!/^https?:\/\//i.test(value)) continue;
    if (isPlaceholderImageUrl(value)) continue;
    if (sceneSet.has(value)) continue;
    unique.add(value);
  }
  return [...unique];
}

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
        24,
      ).filter((c) => !isPlaceholderImageUrl(c.url));
      const sceneUrls = spec.scenes.map((s) => s.imageUrl).filter(Boolean);
      let brandLogo = spec.tracks.bottomBanner.logoUrl;
      if (isPlaceholderImageUrl(brandLogo) || sceneUrls.includes(brandLogo)) {
        brandLogo = '';
      }
      let accentColor = spec.tracks.bottomBanner.accentColor;
      let fallbackUsed = false;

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
          const searchApiCandidateUrls = collectSearchApiCandidateUrls(searchApiCandidates, 48);
          const searchApiMs = Date.now() - searchApiStartedAt;
          const selectedSearchApi = searchApiCandidateUrls
            .map((candidate) => ({
              url: candidate,
              source: 'searchapi' as const,
              score: 0,
            }))
            .slice(0, 24);
          if (selectedSearchApi.length >= 4) {
            candidates = selectBestImageCandidatesDetailed(
              [...selectedSearchApi, ...candidates],
              24,
            ).filter((candidate) => !isPlaceholderImageUrl(candidate.url));
          }
          fallbackUsed = selectedSearchApi.length < 4;
          // eslint-disable-next-line no-console
          console.log('[enrichment] searchapi', {
            projectId,
            searchApiMs,
            selectedImageCount: selectedSearchApi.length,
            fallbackUsed,
          });
          if (cached) {
            candidates = selectBestImageCandidatesDetailed(
              [...(cached.scoredCandidates ?? []), ...cached.candidateImages, ...candidates],
              24,
            ).filter((c) => !isPlaceholderImageUrl(c.url));
          }
          if (selectedSearchApi.length < 4 && (!cached || candidates.length < 6)) {
            const { html, finalUrl } = await fetchHtmlWithBudget(sourceValue, 2_000);
            const parsed = extractOgAndJsonLd(html, finalUrl);
            candidates = selectBestImageCandidatesDetailed(
              [...parsed.scoredCandidates, ...candidates],
              24,
            );
            const searchFallback = await getSearchFallbackCandidates({
              query: parsed.businessName || parsed.title || domain,
              domain,
            });
            candidates = selectBestImageCandidatesDetailed(
              [...candidates, ...searchFallback],
              24,
            ).filter((c) => !isPlaceholderImageUrl(c.url));
            if (candidates.length < 6) {
              try {
                const business = await resolveBusiness({
                  query: `${parsed.businessName || parsed.title || domain} ${domain}`.trim(),
                });
                if (business.resolved?.photoUrls?.length) {
                  candidates = selectBestImageCandidatesDetailed(
                    [...candidates, ...business.resolved.photoUrls],
                    24,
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
          if (brandCached?.logoUrl && !isPlaceholderImageUrl(brandCached.logoUrl) && !sceneUrls.includes(brandCached.logoUrl)) {
            brandLogo = brandCached.logoUrl;
          }
          if (brandCached?.accentColor) accentColor = brandCached.accentColor;
        } catch {
          fallbackUsed = true;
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
              24,
            ).filter((c) => !isPlaceholderImageUrl(c.url));
          }
          if (business.resolved?.logoUrl && !isPlaceholderImageUrl(business.resolved.logoUrl) && !sceneUrls.includes(business.resolved.logoUrl)) {
            brandLogo = business.resolved.logoUrl;
          }
          if (!brandLogo && business.resolved?.websiteUrl?.trim()) {
            try {
              const { html, finalUrl } = await fetchHtmlWithBudget(business.resolved.websiteUrl, 1_800);
              const parsed = extractOgAndJsonLd(html, finalUrl);
              if (parsed.logoCandidates?.[0]) brandLogo = parsed.logoCandidates[0];
              else if (parsed.ogImage) brandLogo = parsed.ogImage;
            } catch {
              // best effort
            }
          }
          if (candidates.length < 6 && business.resolved?.websiteUrl?.trim()) {
            const websiteCandidates = await fetchSearchApiImagesForWebsite({
              websiteUrl: business.resolved.websiteUrl,
              companyName: business.resolved.companyName,
            }).catch(() => []);
            const websiteCandidateUrls = collectSearchApiCandidateUrls(websiteCandidates, 48);
            if (websiteCandidateUrls.length > 0) {
              fallbackUsed = true;
              candidates = selectBestImageCandidatesDetailed([
                ...candidates,
                ...websiteCandidateUrls.map((candidate) => ({
                  url: candidate,
                  source: 'searchapi' as const,
                  score: 0,
                })),
              ], 24).filter((c) => !isPlaceholderImageUrl(c.url));
            }
          }
        } catch {
          fallbackUsed = true;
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

      const chosen = downloaded
        .filter((asset) => !isPlaceholderImageUrl(asset.publicUrl))
        .slice(0, 6);
      const selectedAssetIds: string[] = [];

      if (chosen.length > 0) {
        spec.scenes = spec.scenes.map((scene, idx) => {
          if (!chosen[idx]) return scene;
          return {
            ...scene,
            imageUrl: chosen[idx]!.publicUrl,
          };
        });
        // eslint-disable-next-line no-console
        console.log('[enrichment] chosenImages', chosen.map((c) => ({
          url: c.sourceUrl,
          source: c.source,
          score: c.score ?? 0,
          width: c.width,
          height: c.height,
        })));
        for (const asset of chosen) {
          const created = await prisma.asset.create({
            data: {
              projectId,
              type: 'image',
              source: sourceType === 'url' ? 'scrape' : 'places',
              originalUrl: `${asset.source}|${asset.sourceUrl}|${asset.contentHash ?? ''}`,
              r2Key: asset.r2Key,
              mimeType: asset.mimeType,
            },
            select: { id: true },
          });
          selectedAssetIds.push(created.id);
        }

        await setGenerationMeta(projectId, {
          realImageCount: chosen.length,
          selectedAssetIds,
          fallbackUsed,
        });
      }

      if (brandLogo) {
        const logoCandidates = sanitizeLogoCandidateUrls(
          [
            brandLogo,
            spec.tracks.endScreen.logoUrl,
            spec.tracks.bottomBanner.logoUrl,
          ],
          spec.scenes.map((s) => s.imageUrl).filter(Boolean),
        );
        if (logoCandidates.length > 0) {
          const uploadedLogo = await downloadAndUploadToR2Concurrently({
            projectId,
            urls: logoCandidates.map((url) => ({ url, source: 'img' as const, score: 500 })),
            keyPrefix: `projects/${projectId}/logos`,
            maxAssets: 1,
            concurrency: 1,
            totalBudgetMs: 3_000,
            timeoutMsPerRequest: 1_800,
            retries: 0,
          }).catch(() => []);
          if (uploadedLogo[0]?.publicUrl) {
            brandLogo = uploadedLogo[0].publicUrl;
          }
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

      // Avoid clobbering concurrent voice worker updates.
      // Enrichment can run longer than voice generation, so merge the latest voice track before persisting.
      const latestProject = await prisma.project.findUnique({
        where: { id: projectId },
        select: { specJson: true },
      });
      if (latestProject?.specJson) {
        const latestParsed = projectSpecSchema.safeParse(latestProject.specJson);
        if (latestParsed.success) {
          const latestVoice = latestParsed.data.tracks.voice;
          spec.tracks.voice = {
            ...spec.tracks.voice,
            ...latestVoice,
            enabled: spec.tracks.voice.enabled || latestVoice.enabled,
            voiceId: latestVoice.voiceId || spec.tracks.voice.voiceId,
            scriptText: latestVoice.scriptText || spec.tracks.voice.scriptText,
            ttsAssetUrl: latestVoice.ttsAssetUrl || spec.tracks.voice.ttsAssetUrl,
          };
        }
      }

        await updateProjectSpecAtomic({
          projectId,
          spec,
          generationStatus: chosen.length >= 6 ? 'ready' : 'insufficient_assets',
        });
        // eslint-disable-next-line no-console
        console.log('[enrichment] job:done', {
          projectId,
          realImageCount: chosen.length,
          fallbackUsed,
          selectedAssetIds,
          generationStatus: chosen.length >= 6 ? 'ready' : 'insufficient_assets',
        });
      } catch (error) {
        await setGenerationStatus(projectId, 'failed');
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
