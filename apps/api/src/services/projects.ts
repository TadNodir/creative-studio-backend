import { projectSpecSchema } from '../../../../packages/shared/validators/projectSpec.zod.js';
import type { ProjectSpec } from '../../../../packages/shared/types/projectSpec.js';
import { randomUUID } from 'node:crypto';
import { AppError } from '../lib/errors.js';
import { prisma } from '../lib/prisma.js';
import { downloadUrlToR2, uploadBufferToR2 } from '../lib/r2.js';
import { getEnv } from '../env.js';
import { guessMimeTypeFromUrl, redactUrlSecrets } from '../lib/http.js';
import { assertRenderQueueCapacity, renderQueue } from '../lib/queue.js';
import { resolveBusiness } from './business-resolver.js';
import { getDeterministicPlaceholderImages } from './placeholders.js';
import { scrapeWebsiteMetadata } from './scraper.js';
import { buildInitialProjectSpec } from './spec-builder.js';
import { assertProjectSpecMediaUrlsSafe } from './spec-security.js';
import {
  generateMarketingScriptWithOpenAi,
  hasElevenLabsConfig,
  hasOpenAiConfig,
  synthesizeVoiceWithElevenLabs,
} from './ai-voice.js';

export async function generateProjectFromUrl(url: string): Promise<{ projectId: string; spec: ProjectSpec }> {
  let scraped:
    | Awaited<ReturnType<typeof scrapeWebsiteMetadata>>
    | undefined;
  try {
    scraped = await scrapeWebsiteMetadata(url);
  } catch {
    scraped = undefined;
  }

  const title = scraped?.title || websiteHostname(url);
  const fallbackImages = await getDeterministicPlaceholderImages(url, 8);
  const imageSources = scraped?.imageCandidates?.length ? scraped.imageCandidates : fallbackImages;

  const project = await prisma.project.create({
    data: {
      sourceType: 'url',
      sourceValue: url,
      specJson: {},
    },
  });

  const uploadedImages = await downloadAndPersistImages({
    projectId: project.id,
    urls: imageSources,
    source: 'scrape',
    prefix: `projects/${project.id}/scraped-images`,
  }).catch(async () => {
    return await persistRemoteImageUrlsAsAssets(project.id, fallbackImages, 'scrape');
  });

  const spec = await buildInitialProjectSpec({
    companyName: title || 'Website',
    address: '',
    phone: '',
    websiteUrl: scraped?.websiteUrl ?? url,
    logoUrl: uploadedImages[0]?.url ?? scraped?.ogImage ?? '',
    imageUrls: uploadedImages.map((a) => a.url),
    sourceHint: url,
  });
  const hydratedSpec = await hydrateInitialVoiceover(project.id, spec);

  projectSpecSchema.parse(hydratedSpec);
  await assertProjectSpecMediaUrlsSafe(hydratedSpec);

  await prisma.project.update({
    where: { id: project.id },
    data: {
      specJson: hydratedSpec as any,
    },
  });

  const renderJobId = await createRenderJobAndQueue(project.id, 'preview');
  await prisma.project.update({
    where: { id: project.id },
    data: { lastPreviewRenderId: renderJobId },
  });

  return { projectId: project.id, spec: hydratedSpec };
}

export async function generateProjectFromBusiness(input: { query?: string; placeId?: string }): Promise<{
  projectId?: string;
  spec?: ProjectSpec;
  candidates?: { name: string; address: string; placeId: string }[];
}> {
  const result = await resolveBusiness(
    input.placeId ? { placeId: input.placeId } : { query: input.query ?? '' },
  );

  if (result.candidates) {
    return { candidates: result.candidates };
  }

  if (!result.resolved) {
    throw new AppError(500, 'Business resolution failed');
  }

  const sourceValue = input.placeId ?? input.query ?? result.resolved.companyName;
  const project = await prisma.project.create({
    data: {
      sourceType: 'business',
      sourceValue,
      specJson: {},
    },
  });

  const downloaded = await downloadAndPersistImages({
    projectId: project.id,
    urls: result.resolved.photoUrls,
    source: 'places',
    prefix: `projects/${project.id}/places-photos`,
    maxAssets: 6,
    timeoutMs: 8_000,
    retries: 1,
    concurrency: 4,
  }).catch(async () => {
    const fallbacks = await getDeterministicPlaceholderImages(sourceValue, 10);
    return await persistRemoteImageUrlsAsAssets(project.id, fallbacks, 'places');
  });

  const spec = await buildInitialProjectSpec({
    companyName: result.resolved.companyName,
    address: result.resolved.address,
    phone: result.resolved.phone,
    websiteUrl: result.resolved.websiteUrl,
    logoUrl: result.resolved.logoUrl ?? downloaded[0]?.url,
    imageUrls: downloaded.map((d) => d.url),
    sourceHint: sourceValue,
  });
  const hydratedSpec = await hydrateInitialVoiceover(project.id, spec, {
    businessType: result.resolved.businessType,
    businessDescription: result.resolved.businessDescription,
    services: result.resolved.services,
  });

  projectSpecSchema.parse(hydratedSpec);
  await assertProjectSpecMediaUrlsSafe(hydratedSpec);
  await prisma.project.update({
    where: { id: project.id },
    data: { specJson: hydratedSpec as any },
  });

  const renderJobId = await createRenderJobAndQueue(project.id, 'preview');
  await prisma.project.update({
    where: { id: project.id },
    data: { lastPreviewRenderId: renderJobId },
  });

  return { projectId: project.id, spec: hydratedSpec };
}

export async function getProjectWithRelations(projectId: string) {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    include: {
      assets: { orderBy: { createdAt: 'desc' } },
      renders: { orderBy: { createdAt: 'desc' } },
    },
  });
  if (!project) {
    throw new AppError(404, 'Project not found');
  }
  return project;
}

export async function updateProjectSpec(projectId: string, spec: ProjectSpec, enqueuePreview?: boolean) {
  projectSpecSchema.parse(spec);
  await assertProjectSpecMediaUrlsSafe(spec);
  const project = await prisma.project.findUnique({ where: { id: projectId }, select: { id: true } });
  if (!project) {
    throw new AppError(404, 'Project not found');
  }
  await prisma.project.update({
    where: { id: projectId },
    data: { specJson: spec as any },
  });
  if (enqueuePreview) {
    const renderJobId = await createRenderJobAndQueue(projectId, 'preview');
    await prisma.project.update({ where: { id: projectId }, data: { lastPreviewRenderId: renderJobId } });
  }
}

export async function createRenderJobAndQueue(projectId: string, kind: 'preview' | 'final') {
  const project = await prisma.project.findUnique({ where: { id: projectId }, select: { id: true, specJson: true } });
  if (!project) throw new AppError(404, 'Project not found');
  const spec = projectSpecSchema.parse(project.specJson);
  await assertProjectSpecMediaUrlsSafe(spec);
  await assertRenderQueueCapacity();

  const inflightMax = getEnv().RENDER_PER_PROJECT_INFLIGHT_MAX;
  const existingInflight = await prisma.renderJob.findMany({
    where: {
      projectId,
      kind,
      status: { in: ['queued', 'running'] },
    },
    orderBy: { createdAt: 'desc' },
    take: inflightMax,
  });
  if (existingInflight.length >= inflightMax && existingInflight[0]) {
    return existingInflight[0].id;
  }

  const renderJob = await prisma.renderJob.create({
    data: {
      projectId,
      kind,
      status: 'queued',
    },
  });

  await prisma.project.update({
    where: { id: projectId },
    data: kind === 'preview' ? { lastPreviewRenderId: renderJob.id } : { lastFinalRenderId: renderJob.id },
  });

  await renderQueue.add(`render:${kind}:${renderJob.id}`, {
    projectId,
    renderJobId: renderJob.id,
    kind,
  });

  return renderJob.id;
}

export async function regenerateProjectVoiceover(
  projectId: string,
  input: { scriptText?: string; voiceId?: string; generateScript?: boolean },
) {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true, specJson: true, sourceType: true, sourceValue: true },
  });
  if (!project) throw new AppError(404, 'Project not found');

  const spec = projectSpecSchema.parse(project.specJson);
  if (input.voiceId?.trim()) {
    spec.tracks.voice.voiceId = input.voiceId.trim();
  }

  const shouldGenerateScript = Boolean(input.generateScript) || !input.scriptText?.trim();
  let scriptText = input.scriptText?.trim() || spec.tracks.voice.scriptText?.trim();

  if (shouldGenerateScript) {
    if (!hasOpenAiConfig()) {
      throw new AppError(400, 'OPENAI_API_KEY is not configured');
    }
    let businessType: string | undefined;
    let businessDescription: string | undefined;
    let services: string[] | undefined;
    if (project.sourceType === 'business') {
      try {
        const resolved = await resolveBusiness({ placeId: project.sourceValue });
        if (resolved.resolved) {
          businessType = resolved.resolved.businessType;
          businessDescription = resolved.resolved.businessDescription;
          services = resolved.resolved.services;
        }
      } catch {
        // Keep generation robust even if details refresh fails.
      }
    }
    scriptText = await generateMarketingScriptWithOpenAi({
      companyName: spec.tracks.bottomBanner.companyName || spec.tracks.endScreen.companyName,
      address: spec.tracks.bottomBanner.address || spec.tracks.endScreen.address,
      phone: spec.tracks.bottomBanner.phone || spec.tracks.endScreen.phone,
      websiteUrl: spec.tracks.bottomBanner.websiteUrl || spec.tracks.endScreen.websiteUrl,
      businessType,
      businessDescription,
      services,
      durationSec: spec.format.durationSec,
    });
  }

  if (!scriptText) {
    throw new AppError(400, 'Script text is required');
  }

  if (!hasElevenLabsConfig()) {
    throw new AppError(400, 'ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID are required');
  }

  const tts = await synthesizeVoiceWithElevenLabs({
    text: scriptText,
    voiceIdHint: spec.tracks.voice.voiceId,
  });
  const r2Key = `projects/${projectId}/tts/voice-${Date.now()}-${randomUUID()}.mp3`;
  const publicUrl = await uploadBufferToR2(tts.buffer, r2Key, tts.mimeType || 'audio/mpeg');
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

  spec.tracks.voice.enabled = true;
  spec.tracks.voice.scriptText = scriptText;
  spec.tracks.voice.ttsAssetUrl = publicUrl;

  projectSpecSchema.parse(spec);
  await assertProjectSpecMediaUrlsSafe(spec);
  await prisma.project.update({
    where: { id: projectId },
    data: { specJson: spec as any },
  });

  return {
    ok: true as const,
    assetId: asset.id,
    voiceId: spec.tracks.voice.voiceId,
    scriptText: spec.tracks.voice.scriptText,
    ttsAssetUrl: spec.tracks.voice.ttsAssetUrl,
  };
}

type DownloadAndPersistImagesInput = {
  projectId: string;
  urls: string[];
  source: 'scrape' | 'places';
  prefix: string;
  maxAssets?: number;
  timeoutMs?: number;
  retries?: number;
  concurrency?: number;
};

async function downloadAndPersistImages(input: DownloadAndPersistImagesInput) {
  const selected = [...new Set(input.urls)].slice(0, input.maxAssets ?? 12);
  const results: { assetId: string; url: string }[] = [];
  const concurrency = Math.max(1, Math.min(input.concurrency ?? 4, selected.length || 1));
  let index = 0;

  async function worker() {
    while (index < selected.length) {
      const currentIndex = index;
      index += 1;
      const url = selected[currentIndex];
      if (!url) {
        continue;
      }
      try {
        const uploaded = await downloadUrlToR2(url, input.prefix, {
          maxBytes: 10 * 1024 * 1024,
          allowedMimePrefixes: ['image/'],
          timeoutMs: input.timeoutMs,
          retries: input.retries,
        });
        const asset = await prisma.asset.create({
          data: {
            projectId: input.projectId,
            type: 'image',
            source: input.source,
            originalUrl: redactUrlSecrets(url) ?? null,
            r2Key: uploaded.r2Key,
            mimeType: uploaded.mimeType,
          },
        });
        results.push({ assetId: asset.id, url: uploaded.publicUrl });
      } catch {
        // Continue with best effort downloads; placeholder fallback handled by caller if needed.
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  if (results.length === 0) {
    throw new Error('No images downloaded');
  }

  return results;
}

async function persistRemoteImageUrlsAsAssets(
  projectId: string,
  urls: string[],
  source: 'scrape' | 'places',
) {
  const created: { assetId: string; url: string }[] = [];
  const publicBase = getEnv().R2_PUBLIC_BASE_URL.replace(/\/$/, '');
  for (const url of urls.slice(0, 12)) {
    const key = url.startsWith(`${publicBase}/`)
      ? url.slice(publicBase.length + 1)
      : url;
    const asset = await prisma.asset.create({
      data: {
        projectId,
        type: 'image',
        source,
        originalUrl: redactUrlSecrets(url) ?? null,
        r2Key: key,
        mimeType: guessMimeTypeFromUrl(url),
      },
    });
    created.push({ assetId: asset.id, url });
  }
  return created;
}

function websiteHostname(url: string) {
  try {
    return new URL(url.startsWith('http') ? url : `https://${url}`).hostname;
  } catch {
    return url;
  }
}

async function hydrateInitialVoiceover(
  projectId: string,
  spec: ProjectSpec,
  context?: { businessType?: string; businessDescription?: string; services?: string[] },
): Promise<ProjectSpec> {
  let nextSpec: ProjectSpec = { ...spec, tracks: { ...spec.tracks, voice: { ...spec.tracks.voice } } };

  if (hasOpenAiConfig()) {
    try {
      const scriptText = await withTimeout(
        generateMarketingScriptWithOpenAi({
          companyName: nextSpec.tracks.bottomBanner.companyName || nextSpec.tracks.endScreen.companyName,
          address: nextSpec.tracks.bottomBanner.address || nextSpec.tracks.endScreen.address,
          phone: nextSpec.tracks.bottomBanner.phone || nextSpec.tracks.endScreen.phone,
          websiteUrl: nextSpec.tracks.bottomBanner.websiteUrl || nextSpec.tracks.endScreen.websiteUrl,
          businessType: context?.businessType,
          businessDescription: context?.businessDescription,
          services: context?.services,
          durationSec: nextSpec.format.durationSec,
        }),
        25_000,
        'OpenAI script generation timed out for initial project generation',
      );
      if (scriptText) {
        nextSpec.tracks.voice.scriptText = scriptText;
      }
    } catch (error) {
      console.error('[voice] OpenAI script generation failed on initial project', error);
      nextSpec.tracks.voice.scriptText = buildSafeVoiceFallback(nextSpec.tracks.bottomBanner.companyName);
    }
  }

  if (!hasElevenLabsConfig() || !nextSpec.tracks.voice.enabled || !nextSpec.tracks.voice.scriptText.trim()) {
    return nextSpec;
  }

  try {
    const tts = await withTimeout(
      synthesizeVoiceWithElevenLabs({
        text: nextSpec.tracks.voice.scriptText,
        voiceIdHint: nextSpec.tracks.voice.voiceId,
      }),
      10_000,
      'ElevenLabs synthesis timed out for initial project generation',
    );
    const r2Key = `projects/${projectId}/tts/voice-${Date.now()}-${randomUUID()}.mp3`;
    const publicUrl = await uploadBufferToR2(tts.buffer, r2Key, tts.mimeType || 'audio/mpeg');
    await prisma.asset.create({
      data: {
        projectId,
        type: 'voice',
        source: 'tts',
        originalUrl: null,
        r2Key,
        mimeType: tts.mimeType || 'audio/mpeg',
      },
    });
    nextSpec = {
      ...nextSpec,
      tracks: {
        ...nextSpec.tracks,
        voice: {
          ...nextSpec.tracks.voice,
          ttsAssetUrl: publicUrl,
        },
      },
    };
  } catch (error) {
    console.error('[voice] ElevenLabs generation failed on initial project', error);
  }

  return nextSpec;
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

function buildSafeVoiceFallback(companyName: string | undefined): string {
  const name = (companyName || 'our business').trim();
  return `Discover ${name}, where quality service and a premium customer experience come first. Our team helps you choose the right solution quickly and confidently. Choose ${name} for trusted expertise and real value, and experience the difference today.`;
}
