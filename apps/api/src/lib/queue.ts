import { Queue } from 'bullmq';
import { redisConnection } from './redis.js';

export const RENDER_QUEUE_NAME = 'render';

export type RenderQueueJob = {
  projectId: string;
  renderJobId: string;
  kind: 'preview' | 'final';
};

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
