import { z } from 'zod';
import type { FastifyPluginAsync } from 'fastify';
import { prisma } from '../lib/prisma.js';
import { toPublicR2Url } from '../lib/r2.js';
import { fetchWithRetry } from '../lib/http.js';

export const renderRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/api/renders/:renderJobId', async (request, reply) => {
    const params = z.object({ renderJobId: z.string().min(1) }).parse(request.params);
    const render = await prisma.renderJob.findUnique({
      where: { id: params.renderJobId },
      include: { outputAsset: true },
    });
    if (!render) {
      return reply.code(404).send({ message: 'Render job not found' });
    }

    const outputUrl = render.outputAsset
      ? render.outputAsset.r2Key.startsWith('http://') || render.outputAsset.r2Key.startsWith('https://')
        ? render.outputAsset.r2Key
        : toPublicR2Url(render.outputAsset.r2Key)
      : undefined;

    return reply.send({
      status: render.status,
      outputUrl,
      error: render.error ?? undefined,
    });
  });

  fastify.get('/api/renders/:renderJobId/download', async (request, reply) => {
    const params = z.object({ renderJobId: z.string().min(1) }).parse(request.params);
    const render = await prisma.renderJob.findUnique({
      where: { id: params.renderJobId },
      include: { outputAsset: true },
    });
    if (!render) {
      return reply.code(404).send({ message: 'Render job not found' });
    }
    if (render.status !== 'done' || !render.outputAsset) {
      return reply.code(409).send({ message: 'Render is not ready for download yet' });
    }

    const outputUrl = render.outputAsset.r2Key.startsWith('http://') || render.outputAsset.r2Key.startsWith('https://')
      ? render.outputAsset.r2Key
      : toPublicR2Url(render.outputAsset.r2Key);

    const upstream = await fetchWithRetry(outputUrl, { timeoutMs: 30_000, retries: 1 });
    if (!upstream.ok) {
      return reply.code(502).send({ message: `Failed to fetch render output (${upstream.status})` });
    }

    const fileBuffer = Buffer.from(await upstream.arrayBuffer());
    const extension = render.outputAsset.mimeType === 'video/mp4' ? 'mp4' : 'bin';
    const filename = `${render.kind}-${render.id}.${extension}`;
    const contentType = upstream.headers.get('content-type') || render.outputAsset.mimeType || 'application/octet-stream';

    return reply
      .header('Content-Type', contentType)
      .header('Content-Disposition', `attachment; filename="${filename}"`)
      .send(fileBuffer);
  });
};
