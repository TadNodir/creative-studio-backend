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
import { ensureStockPlaceholders } from '../services/placeholders.js';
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
        const spec = await ensureVoiceForFinalRender(projectId, parsedSpec, kind);
        await assertProjectSpecMediaUrlsSafe(spec);
        // eslint-disable-next-line no-console
        console.log('[worker] render:start', { renderJobId, kind, timeoutSec: getEnv().RENDER_JOB_TIMEOUT_SEC });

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

async function ensureVoiceForFinalRender(
  projectId: string,
  spec: ProjectSpec,
  kind: 'preview' | 'final',
): Promise<ProjectSpec> {
  if (kind !== 'final') return spec;
  if (!spec.tracks.voice.enabled) return spec;
  if (spec.tracks.voice.ttsAssetUrl) return spec;

  const scriptText = spec.tracks.voice.scriptText?.trim();
  if (!scriptText) return spec;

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
    return updatedSpec;
  }

  if (!hasElevenLabsConfig()) return spec;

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

    return updatedSpec;
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn('[worker] final voice synthesis skipped', {
      projectId,
      error: error instanceof Error ? error.message : 'unknown',
    });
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
