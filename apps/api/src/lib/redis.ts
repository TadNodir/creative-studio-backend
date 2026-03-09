import IORedis from 'ioredis';
import { getEnv } from '../env.js';

const redisUrl = getEnv().REDIS_URL;
const RedisCtor = IORedis as unknown as new (
  url: string,
  options: {
    maxRetriesPerRequest: null;
    enableReadyCheck: boolean;
    connectTimeout: number;
    commandTimeout: number;
    keepAlive: number;
    retryStrategy: (times: number) => number | null;
    enableOfflineQueue: boolean;
  },
) => any;

const REDIS_CONNECT_TIMEOUT_MS = 5_000;
const REDIS_COMMAND_TIMEOUT_MS = 15_000;
const REDIS_MAX_RETRY_DELAY_MS = 5_000;
const REDIS_MAX_RECONNECT_ATTEMPTS = 200;

function redisRetryStrategy(times: number): number | null {
  if (times >= REDIS_MAX_RECONNECT_ATTEMPTS) {
    // Allow long-lived services to survive transient Railway network stalls.
    return null;
  }
  const delay = Math.min(200 * 2 ** Math.min(times, 5), REDIS_MAX_RETRY_DELAY_MS);
  return delay;
}

function createRedisClient() {
  const client = new RedisCtor(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    connectTimeout: REDIS_CONNECT_TIMEOUT_MS,
    commandTimeout: REDIS_COMMAND_TIMEOUT_MS,
    keepAlive: 30_000,
    retryStrategy: redisRetryStrategy,
    enableOfflineQueue: true,
  });

  attachRedisDiagnostics(client);
  return client;
}

let lastRedisErrorLogAt = 0;
function attachRedisDiagnostics(client: any) {
  client.on('error', (error: Error) => {
    const now = Date.now();
    if (now - lastRedisErrorLogAt < 5_000) return;
    lastRedisErrorLogAt = now;
    // eslint-disable-next-line no-console
    console.error('[redis] connection error', {
      message: error.message,
      code: (error as any)?.code ?? undefined,
      hint: 'Check REDIS_URL and Railway private networking between API/worker and Redis service.',
    });
  });

  client.on('end', () => {
    // eslint-disable-next-line no-console
    console.error('[redis] connection closed');
  });
}

export const redisConnection = createRedisClient();

export function makeRedisConnection() {
  return createRedisClient();
}
