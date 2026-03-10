import { randomUUID } from 'node:crypto';
import { Worker } from 'bullmq';
import { projectSpecSchema } from '../../../../packages/shared/validators/projectSpec.zod.js';
import { makeRedisConnection } from '../lib/redis.js';
import { prisma } from '../lib/prisma.js';
import { VOICE_QUEUE_NAME, type VoiceQueueJob } from '../lib/queue.js';
import { uploadBufferToR2 } from '../lib/r2.js';
import {
  generateMarketingScriptWithOpenAiStrict,
  hasElevenLabsConfig,
  hasOpenAiConfig,
  synthesizeVoiceWithElevenLabs,
} from '../services/ai-voice.js';
import { assertProjectSpecMediaUrlsSafe } from '../services/spec-security.js';

export function createVoiceWorker() {
  const worker = new Worker<VoiceQueueJob>(
    VOICE_QUEUE_NAME,
    async (job) => {
      const { projectId } = job.data;
      // eslint-disable-next-line no-console
      console.log('[voice-worker] job:start', { projectId, queueJobId: job.id });

      const project = await prisma.project.findUnique({
        where: { id: projectId },
        select: { id: true, specJson: true },
      });
      if (!project) throw new Error(`Project ${projectId} not found`);

      const spec = projectSpecSchema.parse(project.specJson);
      if (!spec.tracks.voice.enabled) {
        // eslint-disable-next-line no-console
        console.log('[voice-worker] voice disabled, skipping', { projectId });
        return;
      }
      if (spec.tracks.voice.ttsAssetUrl) {
        // eslint-disable-next-line no-console
        console.log('[voice-worker] tts already present, skipping', { projectId });
        return;
      }

      if (!hasOpenAiConfig()) {
        throw new Error('OPENAI_API_KEY is required for strict voice generation');
      }

      const normalizedCompanyName =
        normalizeCompanyName(spec.tracks.bottomBanner.companyName) ||
        normalizeCompanyName(spec.tracks.endScreen.companyName) ||
        'this business';

      const scriptText = await withTimeout(
        generateMarketingScriptWithOpenAiStrict({
          companyName: normalizedCompanyName,
          address: spec.tracks.bottomBanner.address || spec.tracks.endScreen.address,
          phone: spec.tracks.bottomBanner.phone || spec.tracks.endScreen.phone,
          websiteUrl: spec.tracks.bottomBanner.websiteUrl || spec.tracks.endScreen.websiteUrl,
          durationSec: spec.format.durationSec,
        }),
        7_000,
        'Voice worker script generation timed out',
      );

      spec.tracks.voice.scriptText = scriptText;
      if (!hasElevenLabsConfig()) {
        throw new Error('ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID are required for strict voice generation');
      }

      const tts = await withTimeout(
        synthesizeVoiceWithElevenLabs({
          text: scriptText,
          voiceIdHint: spec.tracks.voice.voiceId,
        }),
        10_000,
        'Voice worker TTS generation timed out',
      );

      const r2Key = `projects/${projectId}/tts/bg-${Date.now()}-${randomUUID()}.mp3`;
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

      spec.tracks.voice.ttsAssetUrl = ttsAssetUrl;
      await assertProjectSpecMediaUrlsSafe(spec);
      await prisma.project.update({
        where: { id: projectId },
        data: { specJson: spec as any },
      });
      // eslint-disable-next-line no-console
      console.log('[voice-worker] job:done', { projectId, r2Key });
    },
    {
      connection: makeRedisConnection(),
      concurrency: 2,
    },
  );

  worker.on('failed', (job, error) => {
    // eslint-disable-next-line no-console
    console.error('[voice-worker] job:failed', { id: job?.id, error: error.message });
  });

  return worker;
}

function normalizeCompanyName(value: string | undefined): string {
  const raw = (value || '').trim();
  if (!raw) return 'this business';
  const withoutProto = raw.replace(/^https?:\/\//i, '');
  const withoutWww = withoutProto.replace(/^www\./i, '');
  const hostLike = withoutWww.replace(/\/.*$/, '');
  const root = hostLike.split('.')[0] || hostLike;
  const cleaned = root
    .replace(/[-_]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || 'this business';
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
