import IORedis from 'ioredis';
import { getEnv } from '../env.js';

const redisUrl = getEnv().REDIS_URL;

export const redisConnection = new IORedis(redisUrl, {
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
});

export function makeRedisConnection() {
  return new IORedis(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  });
}
