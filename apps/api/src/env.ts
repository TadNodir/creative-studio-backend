import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  R2_ENDPOINT: z.string().url(),
  R2_ACCESS_KEY_ID: z.string().min(1),
  R2_SECRET_ACCESS_KEY: z.string().min(1),
  R2_BUCKET: z.string().min(1),
  R2_PUBLIC_BASE_URL: z.string().url(),
  REMOTION_SERVE_URL: z.string().optional().or(z.literal('')),
  PLAYWRIGHT_ENABLED: z.string().optional(),
  GOOGLE_PLACES_API_KEY: z.string().optional(),
  ENABLE_SEARCH_FALLBACK: z.string().optional(),
  SERPAPI_API_KEY: z.string().optional(),
  SEARCHAPI_API_KEY: z.string().optional(),
  SEARCHAPI_GL: z.string().optional(),
  SEARCHAPI_HL: z.string().optional(),
  SEARCHAPI_SAFE: z.string().optional(),
  GOOGLE_CSE_API_KEY: z.string().optional(),
  GOOGLE_CSE_CX: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().default('gpt-5-nano'),
  OPENAI_MODEL_FALLBACKS: z.string().optional(),
  ELEVENLABS_API_KEY: z.string().optional(),
  ELEVENLABS_VOICE_ID: z.string().optional(),
  ELEVENLABS_VOICE_ID_FEMALE_WARM: z.string().optional(),
  ELEVENLABS_VOICE_ID_MALE_ENERGETIC: z.string().optional(),
  ELEVENLABS_VOICE_ID_FEMALE_BRITISH: z.string().optional(),
  ELEVENLABS_MODEL_ID: z.string().default('eleven_turbo_v2_5'),
  EXPORT_SIGNING_SECRET: z.string().optional(),
  EXPORT_SIGNING_MAX_SKEW_SEC: z.coerce.number().int().positive().default(300),
  REQUIRE_SIGNED_EXPORTS: z.coerce.boolean().default(false),
  IDEMPOTENCY_TTL_SEC: z.coerce.number().int().positive().default(86400),
  RENDER_QUEUE_MAX_WAITING: z.coerce.number().int().positive().default(200),
  RENDER_QUEUE_MAX_ACTIVE: z.coerce.number().int().positive().default(10),
  RENDER_PER_PROJECT_INFLIGHT_MAX: z.coerce.number().int().positive().default(2),
  RENDER_JOB_TIMEOUT_SEC: z.coerce.number().int().positive().default(600),
  PORT: z.coerce.number().default(3001),
  API_CORS_ORIGINS: z.string().default('http://localhost:3000,http://localhost:5173')
});

export type AppEnv = z.infer<typeof envSchema>;

let cachedEnv: AppEnv | null = null;

export function getEnv(): AppEnv {
  if (cachedEnv) return cachedEnv;
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const message = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${message}`);
  }
  cachedEnv = parsed.data;
  return cachedEnv;
}
