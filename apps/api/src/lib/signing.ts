import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { getEnv } from '../env.js';
import { AppError } from './errors.js';
import { redisConnection } from './redis.js';

type ExportSigningPayload = {
  projectId: string;
  kind: 'preview' | 'final';
};

export async function verifySignedExportRequestIfEnabled(
  request: FastifyRequest,
  payload: ExportSigningPayload,
): Promise<void> {
  const env = getEnv();
  if (!env.REQUIRE_SIGNED_EXPORTS) return;
  if (!env.EXPORT_SIGNING_SECRET) {
    throw new AppError(500, 'Server misconfigured: REQUIRE_SIGNED_EXPORTS is enabled but EXPORT_SIGNING_SECRET is missing');
  }

  const timestampHeader = oneHeader(request.headers['x-signature-timestamp']);
  const signatureHeader = oneHeader(request.headers['x-signature']);
  const nonceHeader = oneHeader(request.headers['x-signature-nonce']);
  if (!timestampHeader || !signatureHeader || !nonceHeader) {
    throw new AppError(401, 'Missing signature headers');
  }
  if (nonceHeader.length > 200) throw new AppError(400, 'x-signature-nonce too long');

  const timestampSec = Number.parseInt(timestampHeader, 10);
  if (!Number.isFinite(timestampSec)) throw new AppError(401, 'Invalid signature timestamp');
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - timestampSec) > env.EXPORT_SIGNING_MAX_SKEW_SEC) {
    throw new AppError(401, 'Signature timestamp outside allowed window');
  }

  const canonical = [
    'v1',
    request.method.toUpperCase(),
    request.url,
    String(timestampSec),
    nonceHeader,
    payload.projectId,
    payload.kind,
  ].join('\n');

  const expected = createHmac('sha256', env.EXPORT_SIGNING_SECRET).update(canonical).digest('hex');
  if (!safeEqualHex(signatureHeader, expected)) {
    throw new AppError(401, 'Invalid request signature');
  }

  const replayKey = `sigreplay:export:${nonceHeader}`;
  const replaySet = await redisConnection.set(replayKey, String(timestampSec), 'NX', 'EX', env.EXPORT_SIGNING_MAX_SKEW_SEC);
  if (replaySet !== 'OK') {
    throw new AppError(409, 'Signature nonce already used');
  }
}

function oneHeader(value: string | string[] | undefined): string | null {
  if (!value) return null;
  return Array.isArray(value) ? value[0] ?? null : value;
}

function safeEqualHex(provided: string, expected: string): boolean {
  const a = Buffer.from(provided.trim(), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function buildExportSignatureExample(args: {
  signingSecret: string;
  method: string;
  url: string;
  timestampSec: number;
  nonce: string;
  projectId: string;
  kind: 'preview' | 'final';
}) {
  const canonical = ['v1', args.method.toUpperCase(), args.url, String(args.timestampSec), args.nonce, args.projectId, args.kind].join('\n');
  return createHmac('sha256', args.signingSecret).update(canonical).digest('hex');
}
