import { Worker } from 'bullmq';
import { projectSpecSchema } from '../../../../packages/shared/validators/projectSpec.zod.js';
import { makeRedisConnection } from '../lib/redis.js';
import { ENRICHMENT_QUEUE_NAME, type EnrichmentQueueJob } from '../lib/queue.js';
import { prisma } from '../lib/prisma.js';
import { resolveBusiness } from '../services/business-resolver.js';
import { getDeterministicPlaceholderImages } from '../services/placeholders.js';
import { fetchSearchApiImagesForWebsite } from '../services/searchApiImages.js';
import { crawlWebsiteForDistinctImages } from '../services/url-crawl-images.js';
import {
  downloadAndUploadToR2Concurrently,
  extractOgAndJsonLd,
  fetchHtmlWithBudget,
  isPlaceholderImageUrl,
  selectBestImageCandidatesDetailed,
  setGenerationMeta,
  setGenerationStatus,
  updateProjectSpecAtomic,
} from '../services/fast-generation.js';

function selectDistinctAssets<T extends { publicUrl: string; contentHash?: string }>(assets: T[], max = 6): T[] {
  const seenUrls = new Set<string>();
  const seenHashes = new Set<string>();
  const out: T[] = [];
  for (const asset of assets) {
    if (!asset.publicUrl || isPlaceholderImageUrl(asset.publicUrl)) continue;
    if (seenUrls.has(asset.publicUrl)) continue;
    if (asset.contentHash && seenHashes.has(asset.contentHash)) continue;
    seenUrls.add(asset.publicUrl);
    if (asset.contentHash) seenHashes.add(asset.contentHash);
    out.push(asset);
    if (out.length >= max) break;
  }
  return out;
}

function composeSceneUrls(realUrls: string[], placeholders: string[], count = 6): string[] {
  const uniqueReal = [...new Set(realUrls.filter(Boolean))].filter((u) => !isPlaceholderImageUrl(u)).slice(0, count);
  const missing = Math.max(0, count - uniqueReal.length);
  if (missing === 0) return uniqueReal;
  return [...uniqueReal, ...placeholders.slice(0, missing)];
}

function collectSearchApiCandidateUrls(
  candidates: Array<{ originalUrl: string; thumbnailUrl?: string }>,
  max = 48,
): string[] {
  const unique = new Set<string>();
  for (const candidate of candidates) {
    const value = String(candidate.originalUrl || '').trim();
    if (!value || isPlaceholderImageUrl(value)) continue;
    unique.add(value);
    if (unique.size >= max) return [...unique];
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
      let selectedAssetIds: string[] = [];
      const placeholderImages = await getDeterministicPlaceholderImages(sourceValue, 6);

      if (sourceType === 'url') {
        try {
          const crawled = await crawlWebsiteForDistinctImages({
            projectId,
            websiteUrl: sourceValue,
            maxImages: 6,
            maxPages: 10,
            maxDepth: 1,
            pageConcurrency: 5,
            downloadConcurrency: 6,
            pageTimeoutMs: 2_500,
            crawlBudgetMs: 15_000,
            downloadTimeoutMs: 2_500,
            keyPrefix: `projects/${projectId}/enriched-images`,
          });
          const chosen = selectDistinctAssets(crawled.uploaded, 6);
          selectedAssetIds = chosen.map((asset) => asset.assetId);
          if (crawled.telemetry.uploadSuccessCount > 0 && selectedAssetIds.length === 0) {
            // eslint-disable-next-line no-console
            console.error('[enrichment] selection:empty-after-uploads', {
              projectId,
              uploadSuccessCount: crawled.telemetry.uploadSuccessCount,
              distinctHashCount: crawled.telemetry.distinctHashCount,
              selectedAssetIds,
            });
          }
          fallbackUsed = chosen.length < 6;
          if (chosen.length > 0) {
            const sceneUrls = composeSceneUrls(
              chosen.map((c) => c.publicUrl),
              placeholderImages,
              spec.scenes.length,
            );
            spec.scenes = spec.scenes.map((scene, idx) => ({
              ...scene,
              imageUrl: sceneUrls[idx] ?? scene.imageUrl,
            }));
            await setGenerationMeta(projectId, {
              realImageCount: chosen.length,
              selectedAssetIds,
              fallbackUsed,
            });
            // eslint-disable-next-line no-console
            console.log('[enrichment] chosenImages', chosen.map((c) => ({
              url: c.sourceUrl,
              source: c.source,
              score: c.score ?? 0,
              width: c.width,
              height: c.height,
            })));
          }
          // Search API fallback: when direct crawl finds nothing (e.g. site blocked by Cloudflare),
          // try Google Images as a last resort before falling back to placeholders.
          if (chosen.length === 0) {
            fallbackUsed = true;
            // eslint-disable-next-line no-console
            console.log('[enrichment] crawl:empty — trying Search API fallback', { projectId, url: sourceValue });
            const searchCandidates = await fetchSearchApiImagesForWebsite({
              websiteUrl: sourceValue,
              companyName: crawled.companyName,
            }).catch(() => []);
            const searchUrls = collectSearchApiCandidateUrls(searchCandidates, 48);
            if (searchUrls.length > 0) {
              const urlCandidates = selectBestImageCandidatesDetailed(
                searchUrls.map((url) => ({ url, source: 'searchapi' as const, score: 0 })),
                24,
              ).filter((c) => !isPlaceholderImageUrl(c.url));
              const downloaded = await downloadAndUploadToR2Concurrently({
                projectId,
                urls: urlCandidates,
                keyPrefix: `projects/${projectId}/enriched-images`,
                maxAssets: 12,
                concurrency: 6,
                totalBudgetMs: 8_000,
                timeoutMsPerRequest: 2_000,
                retries: 1,
              });
              const searchChosen = selectDistinctAssets(downloaded, 6);
              if (searchChosen.length > 0) {
                const searchSceneUrls = composeSceneUrls(
                  searchChosen.map((c) => c.publicUrl),
                  placeholderImages,
                  spec.scenes.length,
                );
                spec.scenes = spec.scenes.map((scene, idx) => ({
                  ...scene,
                  imageUrl: searchSceneUrls[idx] ?? scene.imageUrl,
                }));
                for (const asset of searchChosen) {
                  const created = await prisma.asset.create({
                    data: {
                      projectId,
                      type: 'image',
                      source: 'scrape',
                      originalUrl: `${asset.source}|${asset.sourceUrl}|${asset.contentHash ?? ''}`,
                      r2Key: asset.r2Key,
                      mimeType: asset.mimeType,
                    },
                    select: { id: true },
                  });
                  selectedAssetIds.push(created.id);
                }
                await setGenerationMeta(projectId, {
                  realImageCount: searchChosen.length,
                  selectedAssetIds,
                  fallbackUsed,
                });
                // eslint-disable-next-line no-console
                console.log('[enrichment] searchapi:chosen', { projectId, count: searchChosen.length });
              }
            }
          }

          if (crawled.logoCandidates[0] && !isPlaceholderImageUrl(crawled.logoCandidates[0]) && !sceneUrls.includes(crawled.logoCandidates[0])) {
            brandLogo = crawled.logoCandidates[0];
          }
          if (crawled.accentColor) accentColor = crawled.accentColor;
          // eslint-disable-next-line no-console
          console.log('[enrichment] crawl:url', {
            projectId,
            normalizedUrl: crawled.normalizedUrl,
            finalUrl: crawled.finalUrl,
            pagesQueued: crawled.telemetry.pagesQueued,
            pagesFetched: crawled.telemetry.pagesFetched,
            pagesSkipped: crawled.telemetry.pagesSkipped,
            candidateCountByPage: crawled.telemetry.candidateCountByPage,
            imageDownloadAttempts: crawled.telemetry.imageDownloadAttempts,
            uploadSuccessCount: crawled.telemetry.uploadSuccessCount,
            distinctHashCount: crawled.telemetry.distinctHashCount,
            selectedImageUrls: crawled.telemetry.selectedImageUrls,
            skippedDuplicateUrls: crawled.telemetry.skippedDuplicateUrls,
            skippedDuplicateHashes: crawled.telemetry.skippedDuplicateHashes,
            totalCrawlMs: crawled.telemetry.totalCrawlMs,
            totalDownloadMs: crawled.telemetry.totalDownloadMs,
          });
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

      let chosenCount = selectedAssetIds.length;
      if (sourceType !== 'url') {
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

        const chosen = selectDistinctAssets(downloaded, 6);

        chosenCount = chosen.length;

        if (chosen.length > 0) {
          const sceneUrls = composeSceneUrls(
            chosen.map((c) => c.publicUrl),
            placeholderImages,
            spec.scenes.length,
          );
          spec.scenes = spec.scenes.map((scene, idx) => ({
            ...scene,
            imageUrl: sceneUrls[idx] ?? scene.imageUrl,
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
            const created = await prisma.asset.create({
              data: {
                projectId,
                type: 'image',
                source: 'places',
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
      }
      chosenCount = spec.scenes.filter((scene) => !isPlaceholderImageUrl(scene.imageUrl)).length;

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

      // Use the last scene image as the end screen background so the card
      // has a real photo behind it rather than a plain black fill.
      const lastSceneImageUrl = spec.scenes[spec.scenes.length - 1]?.imageUrl;
      if (lastSceneImageUrl) {
        spec.tracks.endScreen.backgroundImageUrl = lastSceneImageUrl;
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
          generationStatus: chosenCount >= 6 ? 'ready' : 'ready_with_placeholders',
        });
        // eslint-disable-next-line no-console
        console.log('[enrichment] job:done', {
          projectId,
          realImageCount: chosenCount,
          placeholderCount: Math.max(0, 6 - chosenCount),
          fallbackUsed,
          selectedAssetIds,
          generationStatus: chosenCount >= 6 ? 'ready' : 'ready_with_placeholders',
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
