/**
 * Optional interviewer-avatar generation with OPENROUTER_IMAGE_MODEL.
 * Disabled unless IMAGE_GENERATION_ENABLED=true. Interviews never depend on it.
 *
 * OpenRouter image models are called through chat completions with
 * `modalities: ["image", "text"]`; images come back as base64 data URLs in
 * `choices[0].message.images[].image_url.url`.
 */
import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { User } from '../../models/User.js';
import { recordUsage } from '../usage/usage.service.js';

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const ALLOWED_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

export interface GeneratedImage {
  data: Buffer;
  contentType: string;
}

export type ImageGenerator = (prompt: string, signal: AbortSignal) => Promise<{ image: GeneratedImage; usage?: { promptTokens: number; completionTokens: number } }>;

export function imageStatus() {
  return { enabled: env.IMAGE_GENERATION_ENABLED && !!env.OPENROUTER_API_KEY, model: env.OPENROUTER_IMAGE_MODEL };
}

export function parseDataUrl(url: string): GeneratedImage | null {
  const m = /^data:(image\/[a-z+.-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(url.trim());
  if (!m) return null;
  return { contentType: m[1]!.toLowerCase(), data: Buffer.from(m[2]!.replace(/\s/g, ''), 'base64') };
}

export const openRouterImageGenerator: ImageGenerator = async (prompt, signal) => {
  if (!env.OPENROUTER_API_KEY) throw new AppError(503, 'IMAGE_GENERATION_DISABLED', 'OPENROUTER_API_KEY is not configured');
  let res: Response;
  try {
    res = await fetch(`${env.OPENROUTER_BASE_URL}/chat/completions`, {
      method: 'POST',
      signal,
      headers: {
        Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': env.OPENROUTER_SITE_URL,
        'X-Title': env.OPENROUTER_APP_NAME,
      },
      body: JSON.stringify({
        model: env.OPENROUTER_IMAGE_MODEL,
        modalities: ['image', 'text'],
        messages: [{ role: 'user', content: prompt }],
      }),
    });
  } catch (err) {
    throw new AppError(502, 'AI_PROVIDER_ERROR', signal.aborted ? 'Image generation timed out' : `Network error: ${(err as Error).message}`, undefined, true);
  }
  const text = await res.text();
  if (!res.ok) {
    throw new AppError(502, 'AI_PROVIDER_ERROR', `Image model rejected the request (${res.status}): ${text.slice(0, 200)}`, undefined, res.status === 429 || res.status >= 500);
  }
  let body: {
    choices?: { message?: { images?: { image_url?: { url?: string } }[] } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
    error?: { message?: string };
  };
  try {
    body = JSON.parse(text);
  } catch {
    throw new AppError(502, 'AI_PROVIDER_ERROR', 'Image model returned a non-JSON response', undefined, true);
  }
  if (body.error) throw new AppError(502, 'AI_PROVIDER_ERROR', `Image model error: ${body.error.message ?? 'unknown'}`, undefined, true);
  const url = body.choices?.[0]?.message?.images?.[0]?.image_url?.url;
  const image = url ? parseDataUrl(url) : null;
  if (!image) throw new AppError(502, 'AI_OUTPUT_INVALID', 'The image model did not return an image', undefined, true);
  return {
    image,
    usage: { promptTokens: body.usage?.prompt_tokens ?? 0, completionTokens: body.usage?.completion_tokens ?? 0 },
  };
};

let generator: ImageGenerator = openRouterImageGenerator;
let enabledOverride: boolean | undefined;

/** Test seam. */
export function setImageGenerator(g: ImageGenerator | null, enabled?: boolean) {
  generator = g ?? openRouterImageGenerator;
  enabledOverride = enabled;
}

function isEnabled() {
  return enabledOverride ?? imageStatus().enabled;
}

export function avatarPrompt(style?: string) {
  return [
    'Create a square, head-and-shoulders portrait illustration of a friendly, professional job interviewer',
    'for use as a small circular avatar in an interview practice app.',
    'Neutral, softly lit background, warm and approachable expression, business-casual attire,',
    'clean modern digital illustration, no text, no logos, no watermark.',
    style ? `Style preference from the user: ${style}` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

export async function generateAvatar(userId: string, style?: string) {
  if (!isEnabled()) {
    throw new AppError(503, 'IMAGE_GENERATION_DISABLED', 'Image generation is disabled. Set IMAGE_GENERATION_ENABLED=true and OPENROUTER_API_KEY on the server.');
  }
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), env.IMAGE_TIMEOUT_MS);
  try {
    const { image, usage } = await generator(avatarPrompt(style), controller.signal);
    if (!ALLOWED_TYPES.has(image.contentType)) throw new AppError(502, 'AI_OUTPUT_INVALID', `Unsupported image type ${image.contentType}`, undefined, true);
    if (image.data.length === 0 || image.data.length > MAX_IMAGE_BYTES) {
      throw new AppError(502, 'AI_OUTPUT_INVALID', 'Generated image is empty or too large', undefined, true);
    }
    const now = new Date();
    await User.updateOne(
      { _id: userId },
      { $set: { avatarImage: { data: image.data, contentType: image.contentType, createdAt: now }, avatarUpdatedAt: now } },
    );
    await recordUsage({
      userId,
      kind: 'image',
      provider: 'openrouter',
      model: env.OPENROUTER_IMAGE_MODEL,
      operation: 'avatar',
      promptTokens: usage?.promptTokens ?? 0,
      completionTokens: usage?.completionTokens ?? 0,
      totalTokens: (usage?.promptTokens ?? 0) + (usage?.completionTokens ?? 0),
      latencyMs: Date.now() - started,
      success: true,
    });
  } catch (err) {
    logger.warn({ err }, 'avatar generation failed');
    await recordUsage({
      userId,
      kind: 'image',
      provider: 'openrouter',
      model: env.OPENROUTER_IMAGE_MODEL,
      operation: 'avatar',
      latencyMs: Date.now() - started,
      success: false,
      errorCode: err instanceof AppError ? err.code : 'IMAGE_FAILED',
    });
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function getAvatar(userId: string): Promise<GeneratedImage | null> {
  const user = await User.findById(userId).select('+avatarImage');
  const img = user?.avatarImage;
  if (!img?.data || !img.contentType) return null;
  return { data: Buffer.from(img.data), contentType: img.contentType };
}

export async function deleteAvatar(userId: string) {
  await User.updateOne({ _id: userId }, { $unset: { avatarImage: 1 }, $set: { avatarUpdatedAt: null } });
}
