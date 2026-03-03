import { Worker } from 'bullmq';
import { projectSpecSchema } from '../../../../packages/shared/validators/projectSpec.zod.js';
import { makeRedisConnection } from '../lib/redis.js';
import { ENRICHMENT_QUEUE_NAME, type EnrichmentQueueJob } from '../lib/queue.js';
import { prisma } from '../lib/prisma.js';
import { resolveBusiness } from '../services/business-resolver.js';
import {
  downloadAndUploadToR2Concurrently,
  extractDomain,
  fetchHtmlWithBudget,
  extractOgAndJsonLd,
  getCachedBrandKit,
  getCachedDomainMetadata,
  selectBestImageCandidates,
  setCachedBrandKit,
  setCachedDomainMetadata,
  setGenerationStatus,
  updateProjectSpecAtomic,
} from '../services/fast-generation.js';
import {
  generateMarketingScriptWithOpenAi,
  hasElevenLabsConfig,
  hasOpenAiConfig,
  synthesizeVoiceWithElevenLabs,
} from '../services/ai-voice.js';
import { uploadBufferToR2 } from '../lib/r2.js';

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

      let candidates: string[] = spec.scenes.map((s) => s.imageUrl).filter(Boolean);
      let brandLogo = spec.tracks.bottomBanner.logoUrl;
      let accentColor = spec.tracks.bottomBanner.accentColor;

      if (sourceType === 'url') {
        try {
          const domain = extractDomain(sourceValue);
          const cached = await getCachedDomainMetadata(domain);
          const brandCached = await getCachedBrandKit(domain);
          if (cached) {
            candidates = selectBestImageCandidates([...cached.candidateImages, ...candidates], 12);
          } else {
            const { html, finalUrl } = await fetchHtmlWithBudget(sourceValue, 2_000);
            const parsed = extractOgAndJsonLd(html, finalUrl);
            candidates = selectBestImageCandidates([...parsed.candidateImages, ...candidates], 12);
            await setCachedDomainMetadata(domain, parsed);
            await setCachedBrandKit(domain, {
              logoUrl: parsed.ogImage,
              accentColor: parsed.themeColor,
            });
            if (parsed.ogImage) brandLogo = parsed.ogImage;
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
            candidates = selectBestImageCandidates([...business.resolved.photoUrls, ...candidates], 12);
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
        for (const asset of chosen) {
          await prisma.asset.create({
            data: {
              projectId,
              type: 'image',
              source: sourceType === 'url' ? 'scrape' : 'places',
              originalUrl: asset.sourceUrl,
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

      if (hasOpenAiConfig()) {
        try {
          const improved = await generateMarketingScriptWithOpenAi({
            companyName: spec.tracks.bottomBanner.companyName || spec.tracks.endScreen.companyName,
            address: '',
            phone: '',
            websiteUrl: spec.tracks.bottomBanner.websiteUrl || spec.tracks.endScreen.websiteUrl,
            businessType: 'Local Business',
            businessDescription: 'Local business with a focus on premium customer experience',
            services: ['Professional services', 'Customer support', 'Tailored solutions'],
            durationSec: spec.format.durationSec,
          });
          if (improved?.trim()) {
            spec.tracks.voice.scriptText = improved.trim();
          }
        } catch {
          // optional enrichment
        }
      }

      if (hasElevenLabsConfig() && spec.tracks.voice.scriptText?.trim()) {
        try {
          const tts = await synthesizeVoiceWithElevenLabs({
            text: spec.tracks.voice.scriptText,
            voiceIdHint: spec.tracks.voice.voiceId,
          });
          const r2Key = `projects/${projectId}/tts/enriched-${Date.now()}.mp3`;
          const url = await uploadBufferToR2(tts.buffer, r2Key, tts.mimeType || 'audio/mpeg');
          const asset = await prisma.asset.create({
            data: {
              projectId,
              type: 'voice',
              source: 'tts',
              originalUrl: null,
              r2Key,
              mimeType: tts.mimeType || 'audio/mpeg',
            },
          });
          spec.tracks.voice.ttsAssetUrl = url;
          void asset;
        } catch {
          // optional enrichment
        }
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
