import crypto from 'crypto';
import { GoogleGenAI } from '@google/genai';
import env from '../../config/env';
import { AiModelId } from '../../config/models';
import { PLAN_LIMITS, PlanId } from '../../config/plans';
import AiImage from '../../models/aiImage.model';
import { saveObject } from '../storage';
import { recordUsage } from './energy';

// Image models live in the global region
const ai = new GoogleGenAI({ vertexai: true, project: env.GCP_PROJECT, location: 'global' });

/** Most pictures in one answer. */
export const IMAGES_PER_ANSWER = 2;
/** Energy a picture takes from the model's tank, on top of the daily count. */
const IMAGE_ENERGY = 4_000;
const PROMPT_MAX = 2_000;
export const TITLE_MAX = 80;
// A picture that takes longer is dropped, so the answer never hangs
const DRAW_TIMEOUT_MS = 90_000;

// The same look every time, so every BreedX picture feels like one textbook
const STYLE =
  'Clean, flat 2D educational illustration in a modern textbook style. Plain white background, ' +
  'clear dark sans-serif labels with thin leader lines, a calm palette (navy, soft green, warm accents), ' +
  'no gradients, no photo-realism, no decorative clutter, no watermark. Spell every label correctly ' +
  'and keep text short. Subject: ';

const imageEngine = (model: AiModelId) =>
  model === 'orion' || model === 'polaris' ? env.AI_IMAGE_PRO : env.AI_IMAGE_FAST;

const startOfDay = () => {
  const day = new Date();
  day.setUTCHours(0, 0, 0, 0);
  return day;
};

/** Pictures the student can still have today. */
export const imagesLeft = async (userId: string, plan: PlanId) => {
  const used = await AiImage.countDocuments({ owner: userId, createdAt: { $gte: startOfDay() } });
  return Math.max(0, PLAN_LIMITS[plan].imagesPerDay - used);
};

/** The public address of a saved picture. Its name is random, so it can't be guessed. */
export const imageUrl = (name: string) => `${env.API_URL}/api/v1/ai/images/${name}`;

/** Where a picture's file is kept. */
export const imagePath = (name: string) => `ai-images/${name}`;

/**
 * Draws a picture and saves it. Returns its address, or null if the model
 * didn't send an image back.
 */
export const drawImage = async (options: {
  userId: string;
  sessionId: string | null;
  model: AiModelId;
  title: string;
  prompt: string;
  signal?: AbortSignal;
}): Promise<string | null> => {
  const engine = imageEngine(options.model);
  const response = await ai.models.generateContent({
    model: engine,
    contents: STYLE + options.prompt.slice(0, PROMPT_MAX),
    config: {
      responseModalities: ['TEXT', 'IMAGE'],
      imageConfig: { aspectRatio: '4:3' },
      abortSignal: options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(DRAW_TIMEOUT_MS)])
        : AbortSignal.timeout(DRAW_TIMEOUT_MS),
    },
  });
  const part = response.candidates?.[0]?.content?.parts?.find((piece) => piece.inlineData?.data);
  if (!part?.inlineData?.data) return null;

  const contentType = part.inlineData.mimeType || 'image/png';
  const extension = contentType.includes('jpeg') ? 'jpg' : contentType.includes('webp') ? 'webp' : 'png';
  const name = `${crypto.randomBytes(16).toString('base64url')}.${extension}`;
  await saveObject(imagePath(name), Buffer.from(part.inlineData.data, 'base64'), contentType);
  await AiImage.create({
    owner: options.userId,
    session: options.sessionId,
    name,
    contentType,
    title: options.title.slice(0, TITLE_MAX),
    prompt: options.prompt.slice(0, PROMPT_MAX),
    engine,
  });

  const usage = response.usageMetadata;
  await recordUsage({
    userId: options.userId,
    feature: 'ask',
    model: options.model,
    engine,
    energy: IMAGE_ENERGY,
    tokens: { inputTokens: usage?.promptTokenCount ?? 1, outputTokens: usage?.candidatesTokenCount ?? 1 },
    session: options.sessionId ?? undefined,
  });
  return imageUrl(name);
};

/** What the answer model is told about drawing, given how many pictures are left today. */
export const imageInstructions = (left: number) =>
  left > 0
    ? [
        '- You can draw pictures. When a diagram would really help (a labelled structure, a process or cycle, a graph, a map, ' +
          'a comparison), or the student asks for a picture, put this on its own line where the picture belongs:',
        '  [[image: Short title | Detailed description of exactly what to draw: every part and label, layout, arrows]]',
        `  Use at most ${Math.min(left, IMAGES_PER_ANSWER)} per answer, and only when a picture adds something words can't. ` +
          "Keep explaining in words too. Don't say you can't draw.",
      ].join('\n')
    : "- You can't draw pictures right now: today's picture allowance is used up. If asked, describe it clearly in words " +
      'and say pictures come back tomorrow.';

/** Pictures in an answer, as words, for sending it back to the model as history. */
export const picturesAsWords = (text: string) =>
  text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, title: string) => `[Picture you drew: ${title}]`)
    .replace(
      /\[([^\]]*)\]\(breedx-doc:([a-f0-9]{24})\)/g,
      (_, title: string, id: string) => `[Notes document you wrote: "${title}" (doc id ${id})]`
    );
