import { getEnv } from '../env.js';
import { fetchWithRetry } from '../lib/http.js';

export type ScriptSeed = {
  companyName: string;
  address?: string;
  phone?: string;
  websiteUrl?: string;
  businessType?: string;
  businessDescription?: string;
  services?: string[];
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
  return generateMarketingScriptWithOpenAiInternal(seed, { allowFallback: true });
}

export async function generateMarketingScriptWithOpenAiStrict(seed: ScriptSeed): Promise<string> {
  return generateMarketingScriptWithOpenAiInternal(seed, { allowFallback: false });
}

async function generateMarketingScriptWithOpenAiInternal(
  seed: ScriptSeed,
  options: { allowFallback: boolean },
): Promise<string> {
  const env = getEnv();
  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY is not configured');
  }

  const durationSec = Math.max(10, Math.min(120, seed.durationSec ?? 30));
  const normalizedCompanyName = normalizeCompanyNameForScript(seed.companyName);
  const lengthLimits = getDurationWordLimits(durationSec);
  const systemPrompt = [
    'You are a professional advertising copywriter specializing in short video ad voiceovers for businesses.',
    '',
    'Your task is to generate a clear, engaging, and professional 30-second voiceover script.',
    '',
    'STRICT RULES:',
    '- Do NOT include any website URLs',
    '- Do NOT include phone numbers',
    '- Do NOT include addresses or location details',
    '- Do NOT use bullet points or formatting',
    '- Do NOT use emojis',
    '- Do NOT use hashtags',
    '- Do NOT invent false claims or unrealistic promises',
    '- The script must sound good when spoken aloud (TTS-friendly)',
    '- Avoid overly complex words and jargon',
    '- Write in full sentences only',
    '',
    'Length requirement:',
    `- ${lengthLimits.minWords} to ${lengthLimits.maxWords} words for this target duration`,
    '',
    'Focus:',
    '- Describe what the business does',
    '- Highlight value and customer experience',
    '- Maintain a confident, premium advertising tone',
  ].join('\n');

  const businessType = inferBusinessType(seed);
  const businessDescription = inferBusinessDescription(seed);
  const services = inferServices(seed);
  const userPrompt = [
    'Write a professional 30-second video ad voiceover script for the following business.',
    '',
    `Business Name: ${normalizedCompanyName || 'Business'}`,
    `Business Type: ${businessType}`,
    `Description: ${businessDescription}`,
    `Products/Services: ${services}`,
    'Tone: Professional and engaging',
    '',
    'The voiceover should introduce the business, explain what makes it valuable, and create a positive impression suitable for a TV or streaming advertisement.',
    `Target duration: ${durationSec} seconds.`,
  ].join('\n');

  const prompts = [userPrompt];
  const fallbackModels = (env.OPENAI_MODEL_FALLBACKS || '')
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
  const candidateModels = Array.from(new Set([env.OPENAI_MODEL, ...fallbackModels].filter(Boolean)));
  for (const model of candidateModels) {
    for (let attempt = 0; attempt < prompts.length; attempt += 1) {
      const rawText = await requestOpenAiScript(apiKey, model, systemPrompt, prompts[attempt]);
      if (!rawText) continue;
      const constrained = enforceVoiceoverConstraints(normalizeScriptText(rawText), seed);
      if (constrained) {
        return constrained;
      }
    }
  }

  if (!options.allowFallback) {
    throw new Error('OpenAI returned empty script');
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
    timeoutMs: 12_000,
    retries: 0,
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
  const companyName = normalizeCompanyNameForScript(seed.companyName);
  const durationSec = Math.max(10, Math.min(120, seed.durationSec ?? 30));
  const { maxWords } = getDurationWordLimits(durationSec);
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

  noUrl = noUrl
    .replace(/\b(introducing|discover)\s*,/gi, '$1')
    .replace(/\s+,/g, ',')
    .replace(/\(\s*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!containsCompanyReference(noUrl, companyName)) {
    noUrl = `${companyName} delivers premium service and a professional customer experience. ${noUrl}`.trim();
  }

  const words = noUrl.split(' ').filter(Boolean);
  const limited = words.slice(0, maxWords).join(' ').trim();
  const sentenceSafe = normalizeSentenceEnding(limited);
  return sentenceSafe || `${companyName} delivers premium service and a professional customer experience.`;
}

function buildFallbackAdScript(seed: ScriptSeed): string {
  const name = normalizeCompanyNameForScript(seed.companyName);
  const raw = `Discover ${name}, where quality service and standout results come first. Our team helps you find the right solution fast, with a smooth and professional experience from start to finish. Choose ${name} for trusted expertise, premium care, and real value. Visit us today and see why so many customers choose us again and again.`;
  return enforceVoiceoverConstraints(normalizeScriptText(raw), seed);
}

function getDurationWordLimits(durationSec: number): { minWords: number; maxWords: number } {
  // Conservative speaking rate to avoid ending cutoff in final render.
  // For 30s this yields ~58 words max.
  const safeWordsPerSec = 2.0;
  const maxWords = Math.max(24, Math.min(170, Math.floor(durationSec * safeWordsPerSec) - 2));
  const minWords = Math.max(16, Math.min(maxWords - 4, Math.floor(maxWords * 0.72)));
  return { minWords, maxWords };
}

function normalizeSentenceEnding(text: string): string {
  const trimmed = text.trim().replace(/\s+/g, ' ');
  if (!trimmed) return '';
  if (/[.!?]"?$/.test(trimmed)) return trimmed;
  const lastSentenceBoundary = Math.max(trimmed.lastIndexOf('.'), trimmed.lastIndexOf('!'), trimmed.lastIndexOf('?'));
  if (lastSentenceBoundary >= 20) {
    return trimmed.slice(0, lastSentenceBoundary + 1).trim();
  }
  return `${trimmed}.`;
}

function normalizeCompanyNameForScript(name: string | undefined): string {
  const raw = (name || '').trim();
  if (!raw) return 'this business';
  const withoutProtocol = raw.replace(/^https?:\/\//i, '');
  const withoutWww = withoutProtocol.replace(/^www\./i, '');
  const hostLike = withoutWww.replace(/\/.*$/, '');
  const root = hostLike.split('.')[0] || hostLike;
  const cleaned = root
    .replace(/[-_]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'this business';
  return cleaned
    .split(' ')
    .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : part))
    .join(' ');
}

function containsCompanyReference(script: string, companyName: string): boolean {
  const normalizedScript = script.toLowerCase();
  const parts = companyName
    .toLowerCase()
    .split(' ')
    .map((p) => p.trim())
    .filter((p) => p.length >= 3);
  if (parts.length === 0) return false;
  return parts.some((part) => normalizedScript.includes(part));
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
  systemPrompt: string,
  userPrompt: string,
): Promise<string> {
  return requestOpenAiScriptViaResponses(apiKey, model, systemPrompt, userPrompt);
}

async function requestOpenAiScriptViaResponses(
  apiKey: string,
  model: string,
  systemPrompt: string,
  userPrompt: string,
): Promise<string> {
  const response = await fetchWithRetry('https://api.openai.com/v1/responses', {
    method: 'POST',
    timeoutMs: 20000,
    retries: 1,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      input: `${systemPrompt}\n\n${userPrompt}`,
      max_output_tokens: 500,
      reasoning: { effort: "minimal" },
      text: { format: { type: "text" } },
    }),
  });

  if (!response.ok) {
    const detail = await safeReadText(response);
    console.error(`[voice] OpenAI responses API failed (${response.status})`, detail);
    return '';
  }

  const json = (await response.json()) as any;

  console.log("[voice] OpenAI raw response:", JSON.stringify(json).slice(0, 500));

  const text = extractOpenAiOutputText(json);

  if (!text.trim() && json.status === "incomplete") {
    console.warn("Model hit token limit, retrying with higher tokens");
  }

  return text;
}

function inferBusinessType(seed: ScriptSeed): string {
  if (seed.businessType?.trim()) return seed.businessType.trim();
  const name = (seed.companyName || '').toLowerCase();
  if (name.includes('auto') || name.includes('motors') || name.includes('tesla')) return 'Automotive';
  if (name.includes('dental') || name.includes('clinic') || name.includes('medical')) return 'Healthcare';
  if (name.includes('hotel') || name.includes('resort')) return 'Hospitality';
  if (name.includes('salon') || name.includes('spa')) return 'Beauty and Wellness';
  if (name.includes('restaurant') || name.includes('cafe') || name.includes('pizza')) return 'Food and Beverage';
  return 'Local Business';
}

function inferBusinessDescription(seed: ScriptSeed): string {
  if (seed.businessDescription?.trim()) return seed.businessDescription.trim();
  const name = seed.companyName || 'This business';
  return `${name} focuses on delivering quality products and services with a strong customer experience.`;
}

function inferServices(seed: ScriptSeed): string {
  if (Array.isArray(seed.services) && seed.services.length > 0) {
    return seed.services.filter(Boolean).join(', ');
  }
  const type = inferBusinessType(seed);
  if (type === 'Automotive') return 'Vehicle sales, consultations, and customer support';
  if (type === 'Healthcare') return 'Consultations, treatment support, and patient care';
  if (type === 'Hospitality') return 'Guest services, stays, and premium amenities';
  if (type === 'Beauty and Wellness') return 'Personal care services and tailored treatments';
  if (type === 'Food and Beverage') return 'Menu offerings, dine-in experience, and customer service';
  return 'Professional services and tailored customer solutions';
}
