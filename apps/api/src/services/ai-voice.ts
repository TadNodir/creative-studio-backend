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
  const primaryPrompt = [
    `Business: ${seed.companyName || 'Business'}`,
    seed.address ? `Context address (do NOT say in script): ${seed.address}` : '',
    seed.phone ? `Context phone (do NOT say in script): ${seed.phone}` : '',
    seed.websiteUrl ? `Context website (do NOT say in script): ${seed.websiteUrl}` : '',
    `Target duration: about ${durationSec} seconds`,
    'Write one concise ad voiceover script that sounds premium and conversion-focused.',
    'Requirements:',
    '- Plain text only, no markdown, no emojis, no hashtags.',
    '- Keep it natural, premium, and conversion-focused with one clear call to action.',
    '- Do NOT mention any address, phone number, URL, domain, www, or http.',
    '- Do NOT include URLs, domain names, "www", "http", or "dot com".',
    '- Do NOT read out website links.',
    '- Max 70 words total so it fits in 30 seconds comfortably.',
  ]
    .filter(Boolean)
    .join('\n');
  const retryPrompt = [
    `Business: ${seed.companyName || 'Business'}`,
    'Return exactly one short ad voiceover script sentence block.',
    'No phone, no address, no website, no URLs.',
    'Max 55 words.',
    'Plain text only.',
  ].join('\n');

  const prompts = [primaryPrompt, retryPrompt];
  for (let attempt = 0; attempt < prompts.length; attempt += 1) {
    const rawText = await requestOpenAiScript(apiKey, env.OPENAI_MODEL, prompts[attempt]);
    if (!rawText) continue;
    const constrained = enforceVoiceoverConstraints(normalizeScriptText(rawText), seed);
    if (constrained) {
      return constrained;
    }
  }

  return buildFallbackAdScript(seed);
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
  if (Array.isArray(json?.content)) {
    const pieces = json.content
      .map((c: any) => (typeof c?.text === 'string' ? c.text : ''))
      .filter(Boolean);
    if (pieces.length > 0) return pieces.join('\n');
  }
  if (Array.isArray(json?.output)) {
    const pieces: string[] = [];
    for (const item of json.output) {
      if (typeof item?.text === 'string') pieces.push(item.text);
      if (Array.isArray(item?.content)) {
        for (const content of item.content) {
          if (typeof content?.text === 'string') {
            pieces.push(content.text);
          } else if (typeof content?.output_text === 'string') {
            pieces.push(content.output_text);
          } else if (typeof content?.value === 'string') {
            pieces.push(content.value);
          }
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

function enforceVoiceoverConstraints(text: string, seed: ScriptSeed): string {
  let noUrl = text
    .replace(/\bhttps?:\/\/\S+/gi, '')
    .replace(/\bwww\.\S+/gi, '')
    .replace(/\b\S+\.(com|net|org|io|co|de|us|uk|ai)\b/gi, '')
    .replace(/\+?\d[\d\s().-]{6,}\d/g, '')
    .replace(/\b\d{4,}\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  const blockedPhrases = [seed.address, seed.phone, seed.websiteUrl]
    .map((v) => (v || '').trim())
    .filter(Boolean);
  for (const phrase of blockedPhrases) {
    const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    noUrl = noUrl.replace(new RegExp(escaped, 'gi'), '').replace(/\s+/g, ' ').trim();
  }

  const words = noUrl.split(' ').filter(Boolean);
  const limited = words.slice(0, 70).join(' ').trim();
  return limited || noUrl;
}

function buildFallbackAdScript(seed: ScriptSeed): string {
  const name = (seed.companyName || 'our business').trim();
  const raw = `Discover ${name}, where quality service and standout results come first. Our team helps you find the right solution fast, with a smooth and professional experience from start to finish. Choose ${name} for trusted expertise, premium care, and real value. Visit us today and see why so many customers choose us again and again.`;
  return enforceVoiceoverConstraints(normalizeScriptText(raw), seed);
}

async function safeReadText(response: Response): Promise<string> {
  try {
    const text = await response.text();
    return text.slice(0, 300);
  } catch {
    return 'unknown error';
  }
}

async function requestOpenAiScript(
  apiKey: string,
  model: string,
  prompt: string,
): Promise<string> {
  const responsesText = await requestOpenAiScriptViaResponses(apiKey, model, prompt);
  if (responsesText.trim()) {
    return responsesText;
  }

  const chatText = await requestOpenAiScriptViaChatCompletions(apiKey, model, prompt);
  if (chatText.trim()) {
    return chatText;
  }

  return '';
}

async function requestOpenAiScriptViaResponses(
  apiKey: string,
  model: string,
  prompt: string,
): Promise<string> {
  const response = await fetchWithRetry('https://api.openai.com/v1/responses', {
    method: 'POST',
    timeoutMs: 20_000,
    retries: 1,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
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
    console.error(`[voice] OpenAI responses API failed (${response.status})`, detail);
    return '';
  }

  const json = (await response.json()) as any;
  const text = extractOpenAiOutputText(json);
  if (!text.trim()) {
    console.error('[voice] OpenAI responses API returned empty output');
  }
  return text;
}

async function requestOpenAiScriptViaChatCompletions(
  apiKey: string,
  model: string,
  prompt: string,
): Promise<string> {
  const response = await fetchWithRetry('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    timeoutMs: 20_000,
    retries: 1,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: 'system',
          content:
            'You write short direct voiceover scripts for local business promo videos that maximize leads.',
        },
        { role: 'user', content: prompt },
      ],
      max_tokens: 260,
    }),
  });

  if (!response.ok) {
    const detail = await safeReadText(response);
    console.error(`[voice] OpenAI chat completions API failed (${response.status})`, detail);
    return '';
  }

  const json = (await response.json()) as any;
  const content = json?.choices?.[0]?.message?.content;
  if (typeof content === 'string' && content.trim()) {
    return content.trim();
  }

  console.error('[voice] OpenAI chat completions API returned empty output');
  return '';
}
