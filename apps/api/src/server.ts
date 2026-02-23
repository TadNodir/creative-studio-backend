import Fastify from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import { ZodError } from 'zod';
import { getEnv } from './env.js';
import { AppError, formatZodError } from './lib/errors.js';
import { ensureStockPlaceholders } from './services/placeholders.js';
import { projectRoutes } from './routes/projects.js';
import { renderRoutes } from './routes/renders.js';

export async function buildServer() {
  const env = getEnv();
  const fastify = Fastify({
    logger: {
      transport:
        process.env.NODE_ENV !== 'production'
          ? {
              target: 'pino-pretty',
              options: { translateTime: 'HH:MM:ss', colorize: true },
            }
          : undefined,
    },
    bodyLimit: 50 * 1024 * 1024,
  });

  const allowedOrigins = env.API_CORS_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean);
  await fastify.register(cors, {
    origin: (origin, cb) => {
      if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
      cb(new Error(`CORS blocked origin: ${origin}`), false);
    },
  });

  await fastify.register(multipart, {
    limits: {
      fileSize: 50 * 1024 * 1024,
      files: 1,
    },
  });

  fastify.get('/healthz', async () => ({ ok: true }));

  await fastify.register(projectRoutes);
  await fastify.register(renderRoutes);

  fastify.setErrorHandler((error, _request, reply) => {
    if (error instanceof ZodError) {
      return reply.code(400).send(formatZodError(error));
    }
    if (error instanceof AppError) {
      return reply.code(error.statusCode).send({
        message: error.message,
        details: error.details,
      });
    }
    fastify.log.error(error);
    return reply.code(500).send({ message: 'Internal server error' });
  });

  // Seed deterministic placeholders so fallback responses always point to valid R2 URLs.
  await ensureStockPlaceholders().catch((err) => {
    fastify.log.warn({ err }, 'Failed to seed placeholder assets on startup');
  });

  return fastify;
}
