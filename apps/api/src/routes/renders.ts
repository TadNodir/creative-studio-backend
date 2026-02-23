import { z } from 'zod';
import type { FastifyPluginAsync } from 'fastify';
import { prisma } from '../lib/prisma.js';
import { toPublicR2Url } from '../lib/r2.js';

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
};
