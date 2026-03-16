import { Queue } from 'bullmq';
import { getEnv } from '../env.js';
import { AppError } from './errors.js';
import { redisConnection } from './redis.js';

export const RENDER_QUEUE_NAME = 'render';
export const ENRICHMENT_QUEUE_NAME = 'enrichment';
export const VOICE_QUEUE_NAME = 'voice';

export type RenderQueueJob = {
  projectId: string;
  renderJobId: string;
  kind: 'preview' | 'final';
};

// render queue
export const renderQueue = new Queue<RenderQueueJob>(RENDER_QUEUE_NAME, {
  connection: redisConnection,
  defaultJobOptions: {
    removeOnComplete: 100,
    removeOnFail: 200,
    attempts: 2,
    backoff: {
      type: 'exponential',
      delay: 1000,
    },
  },
});

export type EnrichmentQueueJob = {
  projectId: string;
  sourceType: 'url' | 'business';
  sourceValue: string;
};

export const enrichmentQueue = new Queue<EnrichmentQueueJob>(ENRICHMENT_QUEUE_NAME, {
  connection: redisConnection,
  defaultJobOptions: {
    removeOnComplete: 200,
    removeOnFail: 300,
    attempts: 1,
    backoff: {
      type: 'fixed',
      delay: 1000,
    },
  },
});

export type VoiceQueueJob = {
  projectId: string;
};

export const voiceQueue = new Queue<VoiceQueueJob>(VOICE_QUEUE_NAME, {
  connection: redisConnection,
  defaultJobOptions: {
    removeOnComplete: 300,
    removeOnFail: 500,
    attempts: 2,
    backoff: {
      type: 'exponential',
      delay: 1500,
    },
  },
});

export async function assertRenderQueueCapacity() {
  const env = getEnv();
  const counts = await renderQueue.getJobCounts('waiting', 'active', 'delayed');
  if ((counts.waiting ?? 0) > env.RENDER_QUEUE_MAX_WAITING) {
    throw new AppError(429, 'Render queue is busy. Try again later.', {
      queue: 'render',
      waiting: counts.waiting ?? 0,
    });
  }
  if ((counts.active ?? 0) > env.RENDER_QUEUE_MAX_ACTIVE) {
    throw new AppError(429, 'Render workers are saturated. Try again later.', {
      queue: 'render',
      active: counts.active ?? 0,
    });
  }
}
