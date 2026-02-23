import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { Worker } from 'bullmq';
import { projectSpecSchema } from '../../../../packages/shared/validators/projectSpec.zod.js';
import { makeRedisConnection } from '../lib/redis.js';
import { RENDER_QUEUE_NAME, type RenderQueueJob } from '../lib/queue.js';
import { prisma } from '../lib/prisma.js';
import { mimeTypeToExt, uploadBufferToR2 } from '../lib/r2.js';
import { ensureStockPlaceholders } from '../services/placeholders.js';
import { renderProjectSpecToMp4 } from '../services/remotion-renderer.js';
import { assertProjectSpecMediaUrlsSafe } from '../services/spec-security.js';

export function createRenderWorker() {
  const worker = new Worker<RenderQueueJob>(
    RENDER_QUEUE_NAME,
    async (job) => {
      const { projectId, renderJobId, kind } = job.data;
      await prisma.renderJob.update({
        where: { id: renderJobId },
        data: { status: 'running', error: null },
      });

      try {
        const project = await prisma.project.findUnique({
          where: { id: projectId },
          select: { id: true, specJson: true },
        });
        if (!project) throw new Error(`Project ${projectId} not found`);

        const spec = projectSpecSchema.parse(project.specJson);
        await assertProjectSpecMediaUrlsSafe(spec);

        const rendered = await renderProjectSpecToMp4({ spec, kind });
        try {
          const buffer = await readFile(rendered.outputPath);
          const ext = mimeTypeToExt('video/mp4') || '.mp4';
          const r2Key = `projects/${projectId}/renders/${kind}/${basename(rendered.outputPath, ext)}-${renderJobId}.mp4`;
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
        } finally {
          await rendered.cleanup();
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown render failure';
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
