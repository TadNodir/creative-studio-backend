import { getEnv } from '../env.js';
import { fetchWithRetry } from '../lib/http.js';

export type ScriptSeed = {
  companyName: string;
  address?: string;
  phone?: string;
  websiteUrl?: string;
  durationSec?: number;
};

export function hasOpenAiConfig() {
  return Boolean(getEnv().OPENAI_API_KEY?.trim());
}

export function hasElevenLabsConfig() {
  const env = getEnv();
  const hasAnyVoiceId = Boolean(
    env.ELEVENLABS_VOICE_ID?.trim() ||
    env.ELEVENLABS_VOICE_ID_FEMALE_WARM?.trim() ||
    env.ELEVENLABS_VOICE_ID_MALE_ENERGETIC?.trim() ||
    env.ELEVENLABS_VOICE_ID_FEMALE_BRITISH?.trim(),
  );
  return Boolean(env.ELEVENLABS_API_KEY?.trim() && hasAnyVoiceId);
}

export async function generateMarketingScriptWithOpenAi(seed: ScriptSeed): Promise<string> {
  const env = getEnv();
  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY is not configured');
  }

  const durationSec = Math.max(10, Math.min(120, seed.durationSec ?? 30));
  const prompt = [
    `Business: ${seed.companyName || 'Business'}`,
    seed.address ? `Address: ${seed.address}` : '',
    seed.phone ? `Phone: ${seed.phone}` : '',
    seed.websiteUrl ? `Website (for context only, do NOT say it): ${seed.websiteUrl}` : '',
    `Target duration: about ${durationSec} seconds`,
    'Write one concise ad voiceover script.',
    'Requirements:',
    '- Plain text only, no markdown, no emojis, no hashtags.',
    '- Keep it natural, premium, and conversion-focused with one clear call to action.',
    '- Do NOT include URLs, domain names, "www", "http", or "dot com".',
    '- Do NOT read out website links.',
    '- Max 70 words total so it fits in 30 seconds comfortably.',
  ]
    .filter(Boolean)
    .join('\n');

  const response = await fetchWithRetry('https://api.openai.com/v1/responses', {
    method: 'POST',
    timeoutMs: 20_000,
    retries: 1,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: env.OPENAI_MODEL,
      input: [
        {
          role: 'system',
          content:
            'You write short direct voiceover scripts for local business promo videos that maximize leads.',
        },
        { role: 'user', content: prompt },
      ],
      max_output_tokens: 260,
    }),
  });

  if (!response.ok) {
    const detail = await safeReadText(response);
    throw new Error(`OpenAI request failed (${response.status}): ${detail}`);
  }

  const json = (await response.json()) as any;
  const text = extractOpenAiOutputText(json);
  if (!text) {
    throw new Error('OpenAI returned empty script');
  }
  return enforceVoiceoverConstraints(normalizeScriptText(text));
}

export async function synthesizeVoiceWithElevenLabs(input: {
  text: string;
  voiceIdHint?: string;
}): Promise<{ buffer: Buffer; mimeType: string }> {
  const env = getEnv();
  const apiKey = env.ELEVENLABS_API_KEY?.trim();
  const voiceId = resolveElevenLabsVoiceId(input.voiceIdHint);
  if (!apiKey || !voiceId) {
    throw new Error('ElevenLabs is not configured');
  }
  const text = normalizeScriptText(input.text);
  if (!text) {
    throw new Error('Cannot synthesize empty script');
  }

  const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`;
  const response = await fetchWithRetry(url, {
    method: 'POST',
    timeoutMs: 30_000,
    retries: 1,
    headers: {
      'xi-api-key': apiKey,
      'Content-Type': 'application/json',
      Accept: 'audio/mpeg',
    },
    body: JSON.stringify({
      model_id: env.ELEVENLABS_MODEL_ID,
      text,
      voice_settings: {
        stability: 0.45,
        similarity_boost: 0.75,
      },
    }),
  });

  if (!response.ok) {
    const detail = await safeReadText(response);
    throw new Error(`ElevenLabs request failed (${response.status}): ${detail}`);
  }

  const mimeType = response.headers.get('content-type')?.split(';')[0]?.trim() || 'audio/mpeg';
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.byteLength === 0) {
    throw new Error('ElevenLabs returned empty audio');
  }
  return { buffer: bytes, mimeType };
}

function resolveElevenLabsVoiceId(voiceIdHint?: string): string | null {
  const env = getEnv();
  const hint = (voiceIdHint || '').trim().toLowerCase();

  if (hint === 'female-warm') {
    return env.ELEVENLABS_VOICE_ID_FEMALE_WARM?.trim() || env.ELEVENLABS_VOICE_ID?.trim() || null;
  }
  if (hint === 'male-energetic') {
    return env.ELEVENLABS_VOICE_ID_MALE_ENERGETIC?.trim() || env.ELEVENLABS_VOICE_ID?.trim() || null;
  }
  if (hint === 'female-british') {
    return env.ELEVENLABS_VOICE_ID_FEMALE_BRITISH?.trim() || env.ELEVENLABS_VOICE_ID?.trim() || null;
  }
  return env.ELEVENLABS_VOICE_ID?.trim() || null;
}

function extractOpenAiOutputText(json: any): string {
  if (typeof json?.output_text === 'string' && json.output_text.trim()) {
    return json.output_text;
  }
  if (Array.isArray(json?.output)) {
    const pieces: string[] = [];
    for (const item of json.output) {
      if (Array.isArray(item?.content)) {
        for (const content of item.content) {
          if (typeof content?.text === 'string') pieces.push(content.text);
        }
      }
    }
    if (pieces.length > 0) return pieces.join('\n');
  }
  return '';
}

function normalizeScriptText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 3000);
}

function enforceVoiceoverConstraints(text: string): string {
  const noUrl = text
    .replace(/\bhttps?:\/\/\S+/gi, '')
    .replace(/\bwww\.\S+/gi, '')
    .replace(/\b\S+\.(com|net|org|io|co|de|us|uk|ai)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  const words = noUrl.split(' ').filter(Boolean);
  const limited = words.slice(0, 70).join(' ').trim();
  return limited || noUrl;
}

async function safeReadText(response: Response): Promise<string> {
  try {
    const text = await response.text();
    return text.slice(0, 300);
  } catch {
    return 'unknown error';
  }
}
