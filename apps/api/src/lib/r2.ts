import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { createHash, randomUUID } from 'node:crypto';
import { basename, extname } from 'node:path';
import { getEnv } from '../env.js';
import { fetchWithRetry, guessMimeTypeFromUrl, readResponseBufferLimited } from './http.js';

const env = getEnv();

export const r2Client = new S3Client({
  region: 'auto',
  endpoint: env.R2_ENDPOINT,
  forcePathStyle: true,
  credentials: {
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
  },
});

export function toPublicR2Url(r2Key: string): string {
  return `${env.R2_PUBLIC_BASE_URL.replace(/\/$/, '')}/${r2Key.replace(/^\//, '')}`;
}

export async function uploadBufferToR2(
  buffer: Buffer,
  key: string,
  contentType: string,
): Promise<string> {
  await r2Client.send(
    new PutObjectCommand({
      Bucket: env.R2_BUCKET,
      Key: key,
      Body: buffer,
      ContentType: contentType,
      CacheControl: contentType.startsWith('image/') ? 'public, max-age=604800' : undefined,
    }),
  );
  return toPublicR2Url(key);
}

export async function objectExistsInR2(key: string): Promise<boolean> {
  try {
    await r2Client.send(new HeadObjectCommand({ Bucket: env.R2_BUCKET, Key: key }));
    return true;
  } catch {
    return false;
  }
}

export function makeR2Key(prefix: string, sourceName: string, fallbackExt?: string): string {
  const safeBase = basename(sourceName).replace(/[^\w.\-]+/g, '-').slice(0, 80) || randomUUID();
  const ext = extname(safeBase) || fallbackExt || '';
  const root = safeBase.replace(new RegExp(`${ext.replace('.', '\\.')}$`), '') || 'asset';
  return `${prefix.replace(/\/$/, '')}/${root}-${randomUUID()}${ext}`;
}

export async function downloadUrlToR2(
  url: string,
  keyPrefix: string,
  options: { maxBytes?: number; allowedMimePrefixes?: string[]; timeoutMs?: number; retries?: number } = {},
): Promise<{ publicUrl: string; r2Key: string; mimeType: string; bytes: number; contentHash: string }> {
  const response = await fetchWithRetry(url, {
    timeoutMs: options.timeoutMs ?? 15_000,
    retries: options.retries ?? 2,
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
      accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    },
  });
  if (!response.ok) {
    throw new Error(`Failed downloading ${url}: ${response.status}`);
  }

  const maxBytes = options.maxBytes ?? 10 * 1024 * 1024;
  const buffer = await readResponseBufferLimited(response, maxBytes);
  const contentHash = createHash('sha256').update(buffer).digest('hex');
  const headerContentType = response.headers.get('content-type')?.split(';')[0]?.trim();
  const mimeType = headerContentType || guessMimeTypeFromUrl(url);
  if (options.allowedMimePrefixes?.length) {
    const allowed = options.allowedMimePrefixes.some((prefix) => mimeType.toLowerCase().startsWith(prefix.toLowerCase()));
    if (!allowed) {
      throw new Error(`Disallowed content type: ${mimeType}`);
    }
  }
  const ext = mimeTypeToExt(mimeType);
  const urlHash = createHash('sha1').update(url).digest('hex').slice(0, 10);
  const r2Key = `${keyPrefix.replace(/\/$/, '')}/${urlHash}-${contentHash.slice(0, 12)}-${randomUUID()}${ext}`;
  const publicUrl = await uploadBufferToR2(buffer, r2Key, mimeType);
  return { publicUrl, r2Key, mimeType, bytes: buffer.byteLength, contentHash };
}

export function mimeTypeToExt(mimeType: string): string {
  if (mimeType.includes('png')) return '.png';
  if (mimeType.includes('jpeg') || mimeType.includes('jpg')) return '.jpg';
  if (mimeType.includes('webp')) return '.webp';
  if (mimeType.includes('gif')) return '.gif';
  if (mimeType.includes('svg')) return '.svg';
  if (mimeType.includes('mp3') || mimeType.includes('mpeg')) return '.mp3';
  if (mimeType.includes('wav')) return '.wav';
  if (mimeType.includes('mp4')) return '.mp4';
  return '';
}
