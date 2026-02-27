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
  projectSpecSchema.parse(spec);
  await assertProjectSpecMediaUrlsSafe(spec);

  await prisma.project.update({
    where: { id: project.id },
    data: {
      specJson: spec as any,
    },
  });

  const renderJobId = await createRenderJobAndQueue(project.id, 'preview');
  await prisma.project.update({
    where: { id: project.id },
    data: { lastPreviewRenderId: renderJobId },
  });

  return { projectId: project.id, spec };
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
    maxAssets: 4,
    timeoutMs: 5_000,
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
  projectSpecSchema.parse(spec);
  await assertProjectSpecMediaUrlsSafe(spec);
  await prisma.project.update({
    where: { id: project.id },
    data: { specJson: spec as any },
  });

  const renderJobId = await createRenderJobAndQueue(project.id, 'preview');
  await prisma.project.update({
    where: { id: project.id },
    data: { lastPreviewRenderId: renderJobId },
  });

  return { projectId: project.id, spec };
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
    const businessType = inferBusinessTypeFromSpec(spec);
    const businessDescription = inferBusinessDescriptionFromSpec(spec);
    const services = inferServicesFromSpec(spec);
    try {
      scriptText = await withTimeout(
        generateMarketingScriptWithOpenAi({
          companyName: spec.tracks.bottomBanner.companyName || spec.tracks.endScreen.companyName,
          address: spec.tracks.bottomBanner.address || spec.tracks.endScreen.address,
          phone: spec.tracks.bottomBanner.phone || spec.tracks.endScreen.phone,
          websiteUrl: spec.tracks.bottomBanner.websiteUrl || spec.tracks.endScreen.websiteUrl,
          businessType,
          businessDescription,
          services,
          durationSec: spec.format.durationSec,
        }),
        5_000,
        'AI script generation timed out',
      );
    } catch (error) {
      console.error('[voice] script generation failed, using fallback', error);
      scriptText = buildSafeVoiceFallback(spec.tracks.bottomBanner.companyName || spec.tracks.endScreen.companyName);
    }
  }

  if (!scriptText) {
    throw new AppError(400, 'Script text is required');
  }

  if (!hasElevenLabsConfig()) {
    throw new AppError(400, 'ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID are required');
  }

  let createdAssetId = '';
  let publicUrl = spec.tracks.voice.ttsAssetUrl;
  try {
    const tts = await withTimeout(
      synthesizeVoiceWithElevenLabs({
        text: scriptText,
        voiceIdHint: spec.tracks.voice.voiceId,
      }),
      7_000,
      'Voice synthesis timed out',
    );
    const r2Key = `projects/${projectId}/tts/voice-${Date.now()}-${randomUUID()}.mp3`;
    publicUrl = await uploadBufferToR2(tts.buffer, r2Key, tts.mimeType || 'audio/mpeg');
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
    createdAssetId = asset.id;
  } catch (error) {
    console.error('[voice] tts generation failed, keeping script update only', error);
  }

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
    assetId: createdAssetId,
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

function inferBusinessTypeFromSpec(spec: ProjectSpec): string {
  const name = (spec.tracks.bottomBanner.companyName || spec.tracks.endScreen.companyName || '').toLowerCase();
  if (name.includes('auto') || name.includes('motors') || name.includes('tesla')) return 'Automotive';
  if (name.includes('dental') || name.includes('clinic') || name.includes('medical')) return 'Healthcare';
  if (name.includes('hotel') || name.includes('resort')) return 'Hospitality';
  if (name.includes('salon') || name.includes('spa')) return 'Beauty and Wellness';
  if (name.includes('restaurant') || name.includes('cafe') || name.includes('pizza')) return 'Food and Beverage';
  return 'Local Business';
}

function inferBusinessDescriptionFromSpec(spec: ProjectSpec): string {
  const name = spec.tracks.bottomBanner.companyName || spec.tracks.endScreen.companyName || 'This business';
  return `${name} focuses on delivering quality products and services with a strong customer experience.`;
}

function inferServicesFromSpec(spec: ProjectSpec): string[] {
  const type = inferBusinessTypeFromSpec(spec);
  if (type === 'Automotive') return ['Vehicle sales', 'Consultations', 'Customer support'];
  if (type === 'Healthcare') return ['Consultations', 'Care services', 'Personalized support'];
  if (type === 'Hospitality') return ['Guest services', 'Comfortable stays', 'Premium amenities'];
  if (type === 'Beauty and Wellness') return ['Personal care services', 'Consultations', 'Tailored treatments'];
  if (type === 'Food and Beverage') return ['Fresh menu options', 'In-store experience', 'Customer service'];
  return ['Professional services', 'Customer support', 'Tailored solutions'];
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
  return `Discover ${name}, where quality service and a premium customer experience come first. Our team helps you choose the right solution quickly and confidently. Choose ${name} for trusted expertise and real value.`;
}
