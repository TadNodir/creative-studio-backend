import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker } from 'bullmq';
import { projectSpecSchema } from '../../../../packages/shared/validators/projectSpec.zod.js';
import type { ProjectSpec } from '../../../../packages/shared/types/projectSpec.js';
import { getEnv } from '../env.js';
import { makeRedisConnection } from '../lib/redis.js';
import { RENDER_QUEUE_NAME, type RenderQueueJob } from '../lib/queue.js';
import { prisma } from '../lib/prisma.js';
import { mimeTypeToExt, uploadBufferToR2 } from '../lib/r2.js';
import { hasElevenLabsConfig, synthesizeVoiceWithElevenLabs } from '../services/ai-voice.js';
import { ensureStockMusicAssets, ensureStockPlaceholders } from '../services/placeholders.js';
import { renderProjectSpecToMp4 } from '../services/remotion-renderer.js';
import { assertProjectSpecMediaUrlsSafe } from '../services/spec-security.js';

export function createRenderWorker() {
  const worker = new Worker<RenderQueueJob>(
    RENDER_QUEUE_NAME,
    async (job) => {
      const { projectId, renderJobId, kind } = job.data;
      // eslint-disable-next-line no-console
      console.log('[worker] job:start', { queueJobId: job.id, projectId, renderJobId, kind });
      await prisma.renderJob.update({
        where: { id: renderJobId },
        data: { status: 'running', error: null },
      });

      try {
        // eslint-disable-next-line no-console
        console.log('[worker] project:load', { projectId, renderJobId });
        const project = await prisma.project.findUnique({
          where: { id: projectId },
          select: { id: true, specJson: true },
        });
        if (!project) throw new Error(`Project ${projectId} not found`);

        const parsedSpec = projectSpecSchema.parse(project.specJson);
        const specWithVoice = await ensureVoiceForRender(projectId, parsedSpec, kind);
        const spec = await ensureMusicForRender(specWithVoice);
        await assertProjectSpecMediaUrlsSafe(spec);
        // eslint-disable-next-line no-console
        console.log('[worker] render:start', {
          renderJobId,
          kind,
          timeoutSec: getEnv().RENDER_JOB_TIMEOUT_SEC,
          voiceEnabled: spec.tracks.voice.enabled,
          hasVoiceAssetUrl: Boolean(spec.tracks.voice.ttsAssetUrl),
        });

        const rendered = await withTimeout(
          renderProjectSpecToMp4({ spec, kind }),
          getEnv().RENDER_JOB_TIMEOUT_SEC * 1000,
          `Render timed out after ${getEnv().RENDER_JOB_TIMEOUT_SEC}s`,
        );
        try {
          // eslint-disable-next-line no-console
          console.log('[worker] render:read-output', { renderJobId, path: rendered.outputPath });
          const buffer = await readFile(rendered.outputPath);
          const ext = mimeTypeToExt('video/mp4') || '.mp4';
          const r2Key = `projects/${projectId}/renders/${kind}/${basename(rendered.outputPath, ext)}-${renderJobId}.mp4`;
          // eslint-disable-next-line no-console
          console.log('[worker] render:upload-r2', { renderJobId, bytes: buffer.byteLength, r2Key });
          await uploadBufferToR2(buffer, r2Key, 'video/mp4');

          const outputAsset = await prisma.asset.create({
            data: {
              projectId,
              type: 'video',
              source: 'render',
              originalUrl: null,
              r2Key,
              mimeType: 'video/mp4',
            },
          });

          await prisma.renderJob.update({
            where: { id: renderJobId },
            data: {
              status: 'done',
              outputAssetId: outputAsset.id,
              error: null,
            },
          });
          // eslint-disable-next-line no-console
          console.log('[worker] job:done', { renderJobId, outputAssetId: outputAsset.id });
        } finally {
          await rendered.cleanup();
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown render failure';
        // eslint-disable-next-line no-console
        console.error('[worker] job:error', { renderJobId, message });
        await prisma.renderJob.update({
          where: { id: renderJobId },
          data: {
            status: 'failed',
            error: message.slice(0, 4000),
          },
        });
        throw error;
      }
    },
    {
      connection: makeRedisConnection(),
      concurrency: 1,
    },
  );

  worker.on('failed', (job, error) => {
    // eslint-disable-next-line no-console
    console.error('Render job failed', job?.id, error);
  });
  worker.on('completed', (job) => {
    // eslint-disable-next-line no-console
    console.log('Render job completed', job.id);
  });

  ensureStockPlaceholders().catch((error) => {
    // eslint-disable-next-line no-console
    console.warn('Placeholder seeding failed in worker:', error);
  });

  return worker;
}

async function ensureVoiceForRender(
  projectId: string,
  spec: ProjectSpec,
  kind: 'preview' | 'final',
): Promise<ProjectSpec> {
  if (!spec.tracks.voice.enabled) return spec;
  if (spec.tracks.voice.ttsAssetUrl) return spec;

  const waitedSpec = await waitForBackgroundVoiceAsset(projectId, kind === 'final' ? 8_000 : 3_000);
  if (waitedSpec?.tracks.voice.ttsAssetUrl) {
    // eslint-disable-next-line no-console
    console.log('[worker] voice:waited-background-ready', { projectId, kind });
    return waitedSpec;
  }

  if (kind === 'preview') {
    return spec;
  }

  const scriptText = spec.tracks.voice.scriptText?.trim();
  if (!scriptText) {
    if (kind === 'final') {
      throw new Error('Voice is enabled but scriptText is empty for final export');
    }
    return spec;
  }

  const latestVoiceAsset = await prisma.asset.findFirst({
    where: {
      projectId,
      type: 'voice',
      source: 'tts',
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true, r2Key: true },
  });

  if (latestVoiceAsset?.r2Key) {
    const ttsAssetUrl = `${getEnv().R2_PUBLIC_BASE_URL.replace(/\/$/, '')}/${latestVoiceAsset.r2Key}`;
    const updatedSpec: ProjectSpec = {
      ...spec,
      tracks: {
        ...spec.tracks,
        voice: {
          ...spec.tracks.voice,
          ttsAssetUrl,
        },
      },
    };
    await prisma.project.update({
      where: { id: projectId },
      data: { specJson: updatedSpec as any },
    });
    // eslint-disable-next-line no-console
    console.log('[worker] voice:reused-existing-asset', { projectId, kind });
    return updatedSpec;
  }

  if (!hasElevenLabsConfig()) {
    if (kind === 'final') {
      throw new Error(
        'Voice is enabled but no TTS asset exists and ElevenLabs is not configured in worker environment',
      );
    }
    return spec;
  }

  try {
    const tts = await withTimeout(
      synthesizeVoiceWithElevenLabs({
        text: scriptText,
        voiceIdHint: spec.tracks.voice.voiceId,
      }),
      10_000,
      'Final render voice synthesis timed out',
    );

    const r2Key = `projects/${projectId}/tts/final-${Date.now()}-${randomUUID()}.mp3`;
    const ttsAssetUrl = await uploadBufferToR2(tts.buffer, r2Key, tts.mimeType || 'audio/mpeg');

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

    const updatedSpec: ProjectSpec = {
      ...spec,
      tracks: {
        ...spec.tracks,
        voice: {
          ...spec.tracks.voice,
          ttsAssetUrl,
        },
      },
    };

    await prisma.project.update({
      where: { id: projectId },
      data: { specJson: updatedSpec as any },
    });
    // eslint-disable-next-line no-console
    console.log('[worker] voice:generated-for-render', { projectId, kind, r2Key });

    return updatedSpec;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unknown';
    if (kind === 'final') {
      throw new Error(`Final export requires voice, but TTS generation failed: ${message}`);
    }
    // eslint-disable-next-line no-console
    console.warn('[worker] preview voice synthesis skipped', { projectId, error: message });
    return spec;
  }
}

async function waitForBackgroundVoiceAsset(projectId: string, timeoutMs: number): Promise<ProjectSpec | null> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { specJson: true },
    });
    if (!project) return null;
    const parsed = projectSpecSchema.safeParse(project.specJson);
    if (parsed.success && parsed.data.tracks.voice.ttsAssetUrl) {
      return parsed.data;
    }
    await sleep(700);
  }
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureMusicForRender(spec: ProjectSpec): Promise<ProjectSpec> {
  if (!spec.tracks.music.enabled) return spec;
  if (spec.tracks.music.assetUrl) return spec;

  try {
    const stockUrls = await ensureStockMusicAssets();
    const assetUrl = stockUrls[spec.tracks.music.category];
    if (!assetUrl) return spec;
    return {
      ...spec,
      tracks: { ...spec.tracks, music: { ...spec.tracks.music, assetUrl } },
    };
  } catch {
    return spec;
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
