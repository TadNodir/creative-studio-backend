import IORedis from 'ioredis';
import { getEnv } from '../env.js';

const redisUrl = getEnv().REDIS_URL;
const RedisCtor = IORedis as unknown as new (
  url: string,
  options: { maxRetriesPerRequest: null; enableReadyCheck: boolean },
) => any;

export const redisConnection = new RedisCtor(redisUrl, {
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
});

export function makeRedisConnection() {
  return new RedisCtor(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  });
}
