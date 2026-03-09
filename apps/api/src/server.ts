import Fastify from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import { ZodError } from 'zod';
import { getEnv } from './env.js';
import { AppError, formatZodError } from './lib/errors.js';
import { ensureStockPlaceholders } from './services/placeholders.js';
import { projectRoutes } from './routes/projects.js';
import { renderRoutes } from './routes/renders.js';

export async function buildServer() {
  const env = getEnv();
  const fastify = Fastify({
    trustProxy: true,
    logger: {
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'req.headers.x-api-key',
          'req.headers.x-signature',
          'req.headers.proxy-authorization',
        ],
        remove: true,
      },
      transport:
        process.env.NODE_ENV !== 'production'
          ? {
              target: 'pino-pretty',
              options: { translateTime: 'HH:MM:ss', colorize: true },
            }
          : undefined,
    },
    bodyLimit: 50 * 1024 * 1024,
    requestTimeout: 15_000,
    keepAliveTimeout: 5_000,
    connectionTimeout: 10_000,
    routerOptions: {
      maxParamLength: 256,
    },
  });

  const allowedOrigins = env.API_CORS_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean);
  await fastify.register(cors, {
    origin: (origin, cb) => {
      if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
      cb(new Error(`CORS blocked origin: ${origin}`), false);
    },
  });

  await fastify.register(helmet, {
    global: true,
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  });

  await fastify.register(multipart, {
    limits: {
      fileSize: 50 * 1024 * 1024,
      files: 1,
      fields: 10,
      parts: 12,
    },
  });

  await fastify.register(rateLimit, {
    global: true,
    max: 120,
    timeWindow: '1 minute',
    errorResponseBuilder: () => ({
      message: 'Too many requests',
    }),
    keyGenerator: (request) => {
      const forwarded = request.headers['x-forwarded-for'];
      if (typeof forwarded === 'string' && forwarded.trim()) {
        return forwarded.split(',')[0]!.trim();
      }
      return request.ip;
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

  // Do not block API startup/health checks on R2 seeding.
  setImmediate(() => {
    void ensureStockPlaceholders().catch((err) => {
      fastify.log.warn({ err }, 'Failed to seed placeholder assets on startup');
    });
  });

  return fastify;
}
