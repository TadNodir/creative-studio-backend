import { projectSpecSchema } from '../../../../packages/shared/validators/projectSpec.zod.js';
import type { ProjectSpec } from '../../../../packages/shared/types/projectSpec.js';
import { randomUUID } from 'node:crypto';
import { AppError } from '../lib/errors.js';
import { prisma } from '../lib/prisma.js';
import { downloadUrlToR2, uploadBufferToR2 } from '../lib/r2.js';
import { getEnv } from '../env.js';
import { guessMimeTypeFromUrl, redactUrlSecrets } from '../lib/http.js';
import { assertRenderQueueCapacity, enrichmentQueue, renderQueue, voiceQueue } from '../lib/queue.js';
import { resolveBusiness } from './business-resolver.js';
import { getDeterministicPlaceholderImages } from './placeholders.js';
import { buildInitialProjectSpec } from './spec-builder.js';
import { assertProjectSpecMediaUrlsSafe } from './spec-security.js';
import { fetchSearchApiImagesForWebsite } from './searchApiImages.js';
import { crawlWebsiteForDistinctImages } from './url-crawl-images.js';
import {
  downloadAndUploadToR2Concurrently,
  extractDomain,
  extractOgAndJsonLd,
  fetchHtmlWithBudget,
  getCachedBrandKit,
  getGenerationStatus,
  getGenerationMeta,
  isPlaceholderImageUrl,
  preflightUrl,
  headCheckCandidatesWithinBudget,
  selectBestImageCandidates,
  setCachedBrandKit,
  setGenerationMeta,
  updateProjectSpecAtomic,
} from './fast-generation.js';
import {
  generateMarketingScriptWithOpenAi,
  hasElevenLabsConfig,
  hasOpenAiConfig,
  synthesizeVoiceWithElevenLabs,
} from './ai-voice.js';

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

async function resolveAndUploadProjectLogo(input: {
  projectId: string;
  websiteUrl?: string;
  companyName?: string;
  existingLogoUrl?: string;
  sceneUrls: string[];
}): Promise<string> {
  const candidates: string[] = [];
  if (input.existingLogoUrl?.trim()) {
    candidates.push(input.existingLogoUrl.trim());
  }

  let domain = '';
  if (input.websiteUrl?.trim()) {
    try {
      domain = extractDomain(input.websiteUrl);
    } catch {
      domain = '';
    }
  }

  if (domain) {
    const brand = await getCachedBrandKit(domain).catch(() => null);
    if (brand?.logoUrl?.trim()) candidates.push(brand.logoUrl.trim());
  }

  if (input.websiteUrl?.trim()) {
    try {
      const { html, finalUrl } = await fetchHtmlWithBudget(input.websiteUrl, 1_800);
      const parsed = extractOgAndJsonLd(html, finalUrl);
      candidates.push(...(parsed.logoCandidates ?? []));
      if (parsed.ogImage) candidates.push(parsed.ogImage);
      if (parsed.themeColor && domain) {
        await setCachedBrandKit(domain, {
          logoUrl: parsed.logoCandidates?.[0] || parsed.ogImage,
          accentColor: parsed.themeColor,
        });
      }
    } catch {
      // best effort
    }
  }

  if (input.websiteUrl?.trim()) {
    candidates.push(
      `https://www.google.com/s2/favicons?sz=256&domain_url=${encodeURIComponent(input.websiteUrl)}`,
    );
  }

  const sanitized = sanitizeLogoCandidateUrls(candidates, input.sceneUrls);
  if (sanitized.length === 0) return '';

  const uploaded = await downloadAndUploadToR2Concurrently({
    projectId: input.projectId,
    urls: sanitized.map((url) => ({ url, source: 'img' as const, score: 500 })),
    keyPrefix: `projects/${input.projectId}/logos`,
    maxAssets: 1,
    concurrency: 1,
    totalBudgetMs: 3_000,
    timeoutMsPerRequest: 1_800,
    retries: 0,
  }).catch(() => []);

  return uploaded[0]?.publicUrl ?? sanitized[0] ?? '';
}

export async function generateProjectFromUrl(url: string): Promise<{ projectId: string; spec: ProjectSpec }> {
  const startedAt = Date.now();
  let preflight: Awaited<ReturnType<typeof preflightUrl>>;
  const normalizedInputUrl = /^https?:\/\//i.test(url.trim()) ? url.trim() : `https://${url.trim()}`;
  try {
    preflight = await preflightUrl(url);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'URL preflight failed';
    const lower = message.toLowerCase();
    // Keep security and clearly invalid URL checks strict.
    if (
      lower.includes('only http(s)') ||
      lower.includes('unsupported content type') ||
      lower.includes('private') ||
      lower.includes('localhost') ||
      lower.includes('reserved') ||
      lower.includes('credentials')
    ) {
      throw new AppError(400, message);
    }
    // Soft-fail preflight for transient upstream/bot blocks and continue fast draft generation.
    preflight = {
      normalizedUrl: normalizedInputUrl,
      reachable: false,
      statusCode: 0,
      contentType: '',
      finalUrl: normalizedInputUrl,
    };
    console.warn('[generation] preflight soft-failed, continuing', {
      url: normalizedInputUrl,
      message,
    });
  }
  const domain = extractDomain(preflight.finalUrl);
  const project = await prisma.project.create({
    data: {
      sourceType: 'url',
      sourceValue: url,
      specJson: {},
    },
  });
  const fallbackImages = await getDeterministicPlaceholderImages(url, 6);
  let companyName = deriveCompanyNameFromUrl(preflight.finalUrl);
  let businessDescription = '';
  let businessPhone = '';
  let businessAddress = '';
  let websiteUrl = preflight.finalUrl;
  let logoUrl = '';
  let accentColor = '#2563EB';
  let chosenDebug: Array<{
    url: string;
    source: string;
    score: number;
    width?: number;
    height?: number;
  }> = [];
  // Short budget for the draft crawl — the enrichment worker does the full scrape.
  // Keeping this under 5s ensures the API endpoint responds well within Railway's
  // timeout even on Cloudflare-protected sites (challenge bypass is skipped when
  // the Playwright budget < 5s; the worker's 15s budget handles it instead).
  const crawl = await crawlWebsiteForDistinctImages({
    projectId: project.id,
    websiteUrl: preflight.finalUrl,
    maxImages: 6,
    maxPages: 10,
    maxDepth: 1,
    pageConcurrency: 5,
    downloadConcurrency: 6,
    pageTimeoutMs: 1_500,
    crawlBudgetMs: 5_000,
    downloadTimeoutMs: 2_000,
    keyPrefix: `projects/${project.id}/scraped-images`,
  });

  companyName = crawl.companyName || companyName;
  businessDescription = crawl.businessDescription || businessDescription;
  businessPhone = crawl.businessPhone || businessPhone;
  businessAddress = crawl.businessAddress || businessAddress;
  websiteUrl = crawl.finalUrl || websiteUrl;
  if (crawl.logoCandidates[0]) logoUrl = crawl.logoCandidates[0];
  if (crawl.accentColor) accentColor = normalizeHexColor(crawl.accentColor) ?? accentColor;

  const selectedAssets = selectDistinctRealAssets(crawl.uploaded, 6);
  const selectedAssetIds = selectedAssets.map((entry) => entry.assetId);
  if (crawl.telemetry.uploadSuccessCount > 0 && selectedAssetIds.length === 0) {
    console.error('[generation] selection:empty-after-uploads', {
      projectId: project.id,
      uploadSuccessCount: crawl.telemetry.uploadSuccessCount,
      distinctHashCount: crawl.telemetry.distinctHashCount,
      selectedAssetIds,
    });
  }
  chosenDebug = selectedAssets.map((entry) => ({
    url: entry.sourceUrl,
    source: entry.source,
    score: entry.score ?? 0,
    width: entry.width,
    height: entry.height,
  }));

  const selectedUrls = selectedAssets.map((entry) => entry.publicUrl);
  const imageUrlsForSpec = composeSceneImageUrls(selectedUrls, fallbackImages, 6);
  const realImageCount = imageUrlsForSpec.filter((u) => !isPlaceholderImageUrl(u)).length;
  const hasReadyRealImages = realImageCount >= 6;
  const placeholderCount = Math.max(0, 6 - realImageCount);

  const resolvedLogoUrl = await resolveAndUploadProjectLogo({
    projectId: project.id,
    websiteUrl,
    companyName,
    existingLogoUrl: logoUrl,
    sceneUrls: imageUrlsForSpec,
  });

  const spec = await buildInitialProjectSpec({
    companyName: companyName || 'Business',
    address: businessAddress,
    phone: businessPhone,
    websiteUrl,
    logoUrl: resolvedLogoUrl || '',
    imageUrls: imageUrlsForSpec,
    sourceHint: preflight.finalUrl,
  });
  spec.tracks.bottomBanner.accentColor = accentColor;
  projectSpecSchema.parse(spec);
  await assertProjectSpecMediaUrlsSafe(spec);

  await updateProjectSpecAtomic({
    projectId: project.id,
    spec,
    generationStatus: 'draft',
  });
  await setGenerationMeta(project.id, {
    realImageCount,
    selectedAssetIds,
    fallbackUsed: placeholderCount > 0,
  });
  await enrichmentQueue.add(`enrich:url:${project.id}`, {
    projectId: project.id,
    sourceType: 'url',
    sourceValue: url,
  });
  await voiceQueue.add(`voice:${project.id}`, { projectId: project.id }, { jobId: `voice-${project.id}` });
  console.info('[generation] draft:url', {
    projectId: project.id,
    domain,
    elapsedMs: Date.now() - startedAt,
    normalizedUrl: crawl.normalizedUrl,
    finalUrl: crawl.finalUrl,
    pagesQueued: crawl.telemetry.pagesQueued,
    pagesFetched: crawl.telemetry.pagesFetched,
    pagesSkipped: crawl.telemetry.pagesSkipped,
    candidateCountByPage: crawl.telemetry.candidateCountByPage,
    imageDownloadAttempts: crawl.telemetry.imageDownloadAttempts,
    uploadSuccessCount: crawl.telemetry.uploadSuccessCount,
    distinctHashCount: crawl.telemetry.distinctHashCount,
    skippedDuplicateUrls: crawl.telemetry.skippedDuplicateUrls,
    skippedDuplicateHashes: crawl.telemetry.skippedDuplicateHashes,
    totalCrawlMs: crawl.telemetry.totalCrawlMs,
    totalDownloadMs: crawl.telemetry.totalDownloadMs,
    totalGenerationMs: Date.now() - startedAt,
    selectedImageUrls: crawl.telemetry.selectedImageUrls,
    fallbackUsed: placeholderCount > 0,
    selectedImageCount: realImageCount,
    imageCount: spec.scenes.length,
    placeholderCount,
    selectedAssetIds,
    generationStatus: 'draft',
    chosenImages: chosenDebug,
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
  const result = await withTimeout(
    resolveBusiness(
      input.placeId ? { placeId: input.placeId } : { query: input.query ?? '' },
    ),
    4_000,
    'Business resolver timed out',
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

  const fallbackImages = await getDeterministicPlaceholderImages(sourceValue, 6);
  let imageSources = selectBestImageCandidates(result.resolved.photoUrls ?? [], 36);
  if (imageSources.length < 6 && result.resolved.websiteUrl?.trim()) {
      try {
        const searchApiWebsiteCandidates = await fetchSearchApiImagesForWebsite({
          websiteUrl: result.resolved.websiteUrl,
          companyName: result.resolved.companyName,
        });
        const searchApiWebsiteUrls = collectSearchApiCandidateUrls(searchApiWebsiteCandidates, 48);
        imageSources = selectBestImageCandidates([
          ...imageSources,
          ...searchApiWebsiteUrls,
        ], 36);
      } catch {
        // best effort
      }
  }
  imageSources = await headCheckCandidatesWithinBudget(imageSources, 2_000);
  const downloaded = imageSources.length > 0
    ? await downloadAndUploadToR2Concurrently({
      projectId: project.id,
      urls: imageSources,
      keyPrefix: `projects/${project.id}/places-images`,
      maxAssets: 12,
      concurrency: 6,
      totalBudgetMs: 8_000,
      timeoutMsPerRequest: 2_000,
      retries: 1,
    })
    : [];
  const selectedAssets = selectDistinctRealAssets(downloaded, 6);
  const selectedUrls = selectedAssets.map((asset) => asset.publicUrl);
  const selectedAssetIds: string[] = [];
  for (const asset of selectedAssets) {
    const created = await prisma.asset.create({
      data: {
        projectId: project.id,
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

  const imageUrlsForSpec = composeSceneImageUrls(selectedUrls, fallbackImages, 6);
  const realImageCount = imageUrlsForSpec.filter((u) => !isPlaceholderImageUrl(u)).length;
  const hasReadyRealImages = realImageCount >= 6;
  const placeholderCount = Math.max(0, 6 - realImageCount);

  const resolvedLogoUrl = await resolveAndUploadProjectLogo({
    projectId: project.id,
    websiteUrl: result.resolved.websiteUrl,
    companyName: result.resolved.companyName,
    existingLogoUrl: result.resolved.logoUrl,
    sceneUrls: imageUrlsForSpec,
  });

  const spec = await buildInitialProjectSpec({
    companyName: result.resolved.companyName,
    address: result.resolved.address,
    phone: result.resolved.phone,
    websiteUrl: result.resolved.websiteUrl,
    logoUrl: resolvedLogoUrl || '',
    imageUrls: imageUrlsForSpec,
    sourceHint: sourceValue,
  });
  projectSpecSchema.parse(spec);
  await assertProjectSpecMediaUrlsSafe(spec);
  await updateProjectSpecAtomic({
    projectId: project.id,
    spec,
    generationStatus: hasReadyRealImages ? 'draft' : 'ready_with_placeholders',
  });
  await setGenerationMeta(project.id, {
    realImageCount,
    selectedAssetIds,
    fallbackUsed: placeholderCount > 0,
  });
  await enrichmentQueue.add(`enrich:business:${project.id}`, {
    projectId: project.id,
    sourceType: 'business',
    sourceValue,
  });
  await voiceQueue.add(`voice:${project.id}`, { projectId: project.id }, { jobId: `voice-${project.id}` });
  console.info('[generation] draft:business', {
    projectId: project.id,
    placeId: input.placeId ?? null,
    query: input.query ?? null,
    imageCount: spec.scenes.length,
    realImageCount,
    placeholderCount,
    selectedAssetIds,
    generationStatus: hasReadyRealImages ? 'draft' : 'ready_with_placeholders',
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

export async function getProjectGenerationStatus(projectId: string): Promise<{
  generationStatus: 'draft' | 'enriching' | 'ready' | 'ready_with_placeholders' | 'insufficient_assets' | 'failed';
  lastUpdatedAt: string;
  voiceReady: boolean;
  imagesReady: boolean;
  realImageCount: number;
  placeholderCount: number;
  selectedAssetIds: string[];
  fallbackUsed: boolean;
}> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true, updatedAt: true, specJson: true },
  });
  if (!project) throw new AppError(404, 'Project not found');
  const status = await getGenerationStatus(projectId);
  const meta = await getGenerationMeta(projectId);
  const parsed = projectSpecSchema.safeParse(project.specJson);
  const voiceReady = parsed.success
    ? !parsed.data.tracks.voice.enabled || Boolean(parsed.data.tracks.voice.ttsAssetUrl)
    : false;
  const sceneReal = parsed.success
    ? parsed.data.scenes.filter((scene) => !isPlaceholderSceneUrl(scene.imageUrl)).length
    : 0;
  const scenePlaceholderCount = parsed.success
    ? parsed.data.scenes.filter((scene) => isPlaceholderSceneUrl(scene.imageUrl)).length
    : 0;
  const realImageCount = Math.max(sceneReal, meta?.realImageCount ?? 0);
  const hasSixSceneSlots = parsed.success
    ? parsed.data.scenes.length >= 6 && parsed.data.scenes.every((scene) => Boolean(scene.imageUrl?.trim()))
    : false;
  // Rendering must continue even with placeholders as long as timeline has six usable scene slots.
  const imagesReady = hasSixSceneSlots;
  const resolvedStatus = status ?? (imagesReady ? 'ready' : 'ready_with_placeholders');
  // Only promote to 'ready' when enrichment has explicitly finished (resolvedStatus === 'ready')
  // AND both voice and images are available. Preserve 'enriching' so the processing page
  // keeps waiting instead of navigating with placeholder images.
  const effectiveStatus: 'draft' | 'enriching' | 'ready' | 'ready_with_placeholders' | 'insufficient_assets' | 'failed' =
    resolvedStatus === 'failed'
      ? 'failed'
      : resolvedStatus === 'enriching'
      ? 'enriching'
      : resolvedStatus === 'ready' && imagesReady && voiceReady
      ? 'ready'
      : resolvedStatus === 'ready'
      ? 'enriching'
      : resolvedStatus;
  return {
    generationStatus: effectiveStatus,
    lastUpdatedAt: project.updatedAt.toISOString(),
    voiceReady,
    imagesReady,
    realImageCount,
    placeholderCount: scenePlaceholderCount,
    selectedAssetIds: meta?.selectedAssetIds ?? [],
    fallbackUsed: meta?.fallbackUsed ?? false,
  };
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

function deriveCompanyNameFromUrl(url: string): string {
  const host = websiteHostname(url).toLowerCase().replace(/^www\./, '');
  const root = host.split('.')[0] || host;
  const cleaned = root
    .replace(/[-_]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return host || 'Business';
  return cleaned
    .split(' ')
    .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : part))
    .join(' ');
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

function normalizeHexColor(input: string | undefined): string | undefined {
  if (!input) return undefined;
  const trimmed = input.trim();
  const raw = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
  if (/^[0-9a-fA-F]{6}$/.test(raw)) return `#${raw.toUpperCase()}`;
  if (/^[0-9a-fA-F]{3}$/.test(raw)) {
    return `#${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}`.toUpperCase();
  }
  return undefined;
}

function selectDistinctRealAssets<T extends { publicUrl: string; contentHash?: string }>(
  assets: T[],
  maxCount: number,
): T[] {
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
    if (out.length >= maxCount) break;
  }
  return out;
}

function composeSceneImageUrls(realUrls: string[], placeholders: string[], count = 6): string[] {
  const uniqueReal = [...new Set(realUrls.filter(Boolean))].filter((u) => !isPlaceholderImageUrl(u)).slice(0, count);
  const remaining = Math.max(0, count - uniqueReal.length);
  if (remaining === 0) return uniqueReal;
  return [...uniqueReal, ...placeholders.slice(0, remaining)];
}

function isPlaceholderSceneUrl(url: string): boolean {
  if (!url) return true;
  const lower = url.toLowerCase();
  return lower.includes('/seed/placeholders/') || lower.includes('vibe%20studio%20placeholder') || lower.includes('vibe studio placeholder');
}
