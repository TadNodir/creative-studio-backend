import { z } from 'zod';
import type { FastifyPluginAsync } from 'fastify';
import { projectSpecSchema } from '../../../../packages/shared/validators/projectSpec.zod.js';
import { AppError } from '../lib/errors.js';
import { assertUploadMagicMatchesDeclared } from '../lib/file-sniff.js';
import { getIdempotentResponse, readIdempotencyKey, storeIdempotentResponse } from '../lib/idempotency.js';
import { prisma } from '../lib/prisma.js';
import { makeR2Key, mimeTypeToExt, uploadBufferToR2 } from '../lib/r2.js';
import { verifySignedExportRequestIfEnabled } from '../lib/signing.js';
import {
  createRenderJobAndQueue,
  generateProjectFromBusiness,
  generateProjectFromUrl,
  getProjectGenerationStatus,
  getProjectWithRelations,
  regenerateProjectVoiceover,
  updateProjectSpec,
} from '../services/projects.js';
import { suggestBusinessCandidates } from '../services/business-resolver.js';
import { preflightUrl } from '../services/fast-generation.js';
import { coerceProjectSpec, serializeAsset, serializeRender } from '../services/serializers.js';
import { ensureStockMusicAssets } from '../services/placeholders.js';

const generateUrlBodySchema = z.object({
  url: z.string().trim().min(1).max(2048),
});

const preflightUrlBodySchema = z.object({
  url: z.string().trim().min(1).max(2048),
});

const generateBusinessBodySchema = z
  .object({
    query: z.string().trim().min(1).max(256).optional(),
    placeId: z.string().trim().min(1).max(256).optional(),
  })
  .or(
    z.object({
      query: z.object({
        placeId: z.string().trim().min(1).max(256),
      }),
    }),
  );

const updateSpecBodySchema = z.object({
  spec: projectSpecSchema,
  enqueuePreview: z.boolean().optional(),
});

const exportBodySchema = z.object({
  kind: z.enum(['preview', 'final']).default('final'),
});

const regenerateVoiceBodySchema = z.object({
  scriptText: z.string().trim().min(1).max(3000).optional(),
  voiceId: z.string().trim().min(1).max(128).optional(),
  generateScript: z.boolean().optional(),
});

const uploadMimeAllowlist: Record<'logo' | 'image' | 'music', Set<string>> = {
  logo: new Set(['image/png', 'image/jpeg', 'image/webp']),
  image: new Set(['image/png', 'image/jpeg', 'image/webp']),
  music: new Set(['audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav']),
};

const uploadMaxBytes: Record<'logo' | 'image' | 'music', number> = {
  logo: 8 * 1024 * 1024,
  image: 12 * 1024 * 1024,
  music: 25 * 1024 * 1024,
};

export const projectRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/api/music/stock', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, async (_request, reply) => {
    const urls = await ensureStockMusicAssets();
    return reply.send({ urls });
  });

  fastify.post('/api/url/preflight', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const body = preflightUrlBodySchema.parse(request.body);
    let result;
    try {
      result = await preflightUrl(body.url);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'URL preflight failed';
      const lower = message.toLowerCase();
      if (
        lower.includes('only http(s)') ||
        lower.includes('private') ||
        lower.includes('localhost') ||
        lower.includes('reserved') ||
        lower.includes('credentials')
      ) {
        throw new AppError(400, message);
      }
      result = {
        normalizedUrl: body.url,
        reachable: false,
        statusCode: 0,
        contentType: '',
        finalUrl: body.url,
      };
    }
    return reply.send(result);
  });

  fastify.get('/api/places/suggest', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const query = z.object({
      query: z.string().trim().min(1).max(256),
    }).parse(request.query);
    const candidates = await suggestBusinessCandidates(query.query);
    return reply.send({ candidates });
  });

  fastify.post('/api/projects/generate/url', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const body = generateUrlBodySchema.parse(request.body);
    const result = await generateProjectFromUrl(body.url);
    return reply.send(result);
  });

  fastify.post('/api/projects/generate/business', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const parsed = generateBusinessBodySchema.parse(request.body);
    const normalized =
      'query' in parsed && typeof parsed.query === 'object'
        ? { placeId: parsed.query.placeId }
        : (parsed as { query?: string; placeId?: string });

    const result = await generateProjectFromBusiness(normalized);
    return reply.send(result);
  });

  fastify.get('/api/projects/:projectId', async (request, reply) => {
    const params = z.object({ projectId: z.string().min(1) }).parse(request.params);
    const project = await getProjectWithRelations(params.projectId);

    return reply.send({
      projectId: project.id,
      spec: coerceProjectSpec(project.specJson),
      assets: project.assets.map(serializeAsset),
      renders: project.renders.map(serializeRender),
    });
  });

  fastify.get('/api/projects/:projectId/status', async (request, reply) => {
    const params = z.object({ projectId: z.string().min(1) }).parse(request.params);
    const status = await getProjectGenerationStatus(params.projectId);
    return reply.send(status);
  });

  fastify.put('/api/projects/:projectId/spec', {
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const params = z.object({ projectId: z.string().min(1) }).parse(request.params);
    const body = updateSpecBodySchema.parse(request.body);
    await updateProjectSpec(params.projectId, body.spec, body.enqueuePreview);
    return reply.send({ ok: true });
  });

  fastify.post('/api/projects/:projectId/export', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const params = z.object({ projectId: z.string().min(1) }).parse(request.params);
    const body = exportBodySchema.parse(request.body ?? {});
    await verifySignedExportRequestIfEnabled(request, {
      projectId: params.projectId,
      kind: body.kind,
    });

    const idempotencyKey = readIdempotencyKey(request);
    if (idempotencyKey) {
      const cached = await getIdempotentResponse<{ renderJobId: string }>({
        namespace: 'projects',
        resourceId: params.projectId,
        action: `export:${body.kind}`,
        idempotencyKey,
        payload: body,
      });
      if (cached) {
        return reply.header('x-idempotent-replay', 'true').send(cached);
      }
    }

    const renderJobId = await createRenderJobAndQueue(params.projectId, body.kind);
    const responseBody = { renderJobId };
    if (idempotencyKey) {
      await storeIdempotentResponse({
        namespace: 'projects',
        resourceId: params.projectId,
        action: `export:${body.kind}`,
        idempotencyKey,
        payload: body,
        response: responseBody,
      });
    }
    return reply.send(responseBody);
  });

  fastify.post('/api/projects/:projectId/voiceover/regenerate', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const params = z.object({ projectId: z.string().min(1) }).parse(request.params);
    const body = regenerateVoiceBodySchema.parse(request.body ?? {});
    const result = await regenerateProjectVoiceover(params.projectId, body);
    return reply.send(result);
  });

  fastify.post('/api/projects/:projectId/assets/upload', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const params = z.object({ projectId: z.string().min(1) }).parse(request.params);
    const project = await prisma.project.findUnique({ where: { id: params.projectId }, select: { id: true } });
    if (!project) throw new AppError(404, 'Project not found');

    const parts = request.parts();
    let uploadType: 'logo' | 'image' | 'music' | null = null;
    let filePartMeta: { filename: string; mimetype: string } | null = null;
    let fileBuffer: Buffer | null = null;

    for await (const part of parts) {
      if (part.type === 'file') {
        filePartMeta = {
          filename: part.filename ?? 'upload.bin',
          mimetype: part.mimetype ?? 'application/octet-stream',
        };
        fileBuffer = await part.toBuffer();
      } else if (part.fieldname === 'type') {
        const v = String(part.value);
        if (v === 'logo' || v === 'image' || v === 'music') {
          uploadType = v;
        }
      }
    }

    if (!filePartMeta || !fileBuffer) throw new AppError(400, 'Multipart file field is required');
    if (!uploadType) throw new AppError(400, 'Multipart field "type" must be logo, image, or music');

    const buffer = fileBuffer;
    const declaredMimeType = (filePartMeta.mimetype || 'application/octet-stream').toLowerCase();
    const { safeMimeType } = assertUploadMagicMatchesDeclared({
      uploadType,
      buffer,
      declaredMimeType,
    });
    const mimeType = safeMimeType;
    if (!uploadMimeAllowlist[uploadType].has(mimeType)) {
      throw new AppError(400, `Disallowed file type for ${uploadType}: ${mimeType}`);
    }
    if (buffer.byteLength > uploadMaxBytes[uploadType]) {
      throw new AppError(400, `File too large for ${uploadType} (max ${uploadMaxBytes[uploadType]} bytes)`);
    }
    const ext = mimeTypeToExt(mimeType);
    const filename = filePartMeta.filename || `upload${ext}`;
    const r2Key = makeR2Key(`projects/${params.projectId}/uploads/${uploadType}`, filename, ext);
    const url = await uploadBufferToR2(buffer, r2Key, mimeType);

    const asset = await prisma.asset.create({
      data: {
        projectId: params.projectId,
        type: uploadType === 'music' ? 'music' : uploadType,
        source: 'upload',
        originalUrl: null,
        r2Key,
        mimeType,
      },
    });

    return reply.send({ assetId: asset.id, url });
  });
};
