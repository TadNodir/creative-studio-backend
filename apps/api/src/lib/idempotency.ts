import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { getEnv } from '../env.js';
import { AppError } from './errors.js';
import { redisConnection } from './redis.js';

function hashPayload(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload ?? null)).digest('hex');
}

function idempotencyRedisKey(parts: string[]) {
  return `idem:${parts.join(':')}`;
}

export function readIdempotencyKey(request: FastifyRequest): string | null {
  const header = request.headers['idempotency-key'];
  if (!header) return null;
  const value = Array.isArray(header) ? header[0] : header;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  if (trimmed.length > 200) throw new AppError(400, 'Idempotency-Key too long');
  return trimmed;
}

export async function getIdempotentResponse<T>(args: {
  namespace: string;
  resourceId: string;
  action: string;
  idempotencyKey: string;
  payload: unknown;
}): Promise<T | null> {
  const key = idempotencyRedisKey([args.namespace, args.resourceId, args.action, args.idempotencyKey]);
  const raw = await redisConnection.get(key);
  if (!raw) return null;
  const parsed = JSON.parse(raw) as { payloadHash: string; response: T };
  if (parsed.payloadHash !== hashPayload(args.payload)) {
    throw new AppError(409, 'Idempotency-Key reuse with different payload is not allowed');
  }
  return parsed.response;
}

export async function storeIdempotentResponse<T>(args: {
  namespace: string;
  resourceId: string;
  action: string;
  idempotencyKey: string;
  payload: unknown;
  response: T;
}) {
  const ttlSec = getEnv().IDEMPOTENCY_TTL_SEC;
  const key = idempotencyRedisKey([args.namespace, args.resourceId, args.action, args.idempotencyKey]);
  const body = JSON.stringify({
    payloadHash: hashPayload(args.payload),
    response: args.response,
    createdAt: Date.now(),
  });
  await redisConnection.set(key, body, 'EX', ttlSec);
}
