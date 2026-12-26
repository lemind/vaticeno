// One generated image (spec 005 FR-024): the event poster. Outside the JSON client because it returns bytes, not a
// schema; the caller records its cost and treats any failure as no image. And the race poster's text read back.
import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import { type CallCost, modelCost, usageOf } from './client.js';
import { loadInstruction } from './instructions.js';
import { IMAGE_MODEL, IMAGE_USD } from './prices.js';

export async function generateImage(
  apiKey: string,
  prompt: string,
): Promise<{ png: Buffer; costs: CallCost[] }> {
  const ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: 60_000 } });
  const res = await ai.models.generateContent({
    model: IMAGE_MODEL,
    contents: prompt,
    config: { imageConfig: { aspectRatio: '16:9' } },
  });
  const costs: CallCost[] = [
    { provider: 'gemini', operation: 'feed_model', units: 1, usdCost: IMAGE_USD },
  ];
  const data = res.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)
    ?.inlineData?.data;
  if (!data) throw Object.assign(new Error('no image in the answer'), { costs });
  return { png: Buffer.from(data, 'base64'), costs };
}

const PosterText = z.object({
  title: z.array(z.string().max(80)).max(10),
  board: z.array(z.string().max(80)).max(20),
});

// The text on a race poster as drawn (005 FR-025a): image models misspell and repeat text, so it is read back before
// posting. A failure throws, with the call's cost when it was made.
export async function readPosterText(
  apiKey: string,
  model: string,
  png: Buffer,
): Promise<{ title: string[]; board: string[]; costs: CallCost[] }> {
  const ai = new GoogleGenAI({ apiKey, httpOptions: { timeout: 60_000 } });
  const res = await ai.models.generateContent({
    model,
    contents: [
      {
        role: 'user',
        parts: [
          { inlineData: { mimeType: 'image/png', data: png.toString('base64') } },
        ],
      },
    ],
    config: {
      systemInstruction: loadInstruction('poster-read.v2'),
      responseMimeType: 'application/json',
      responseJsonSchema: z.toJSONSchema(PosterText),
    },
  });
  const costs = [modelCost(model, 'feed_model', usageOf(res.usageMetadata))];
  let raw: unknown;
  try {
    raw = JSON.parse(res.text ?? '');
  } catch (error) {
    throw Object.assign(new Error(`poster text unreadable: ${String(error)}`), {
      costs,
    });
  }
  const parsed = PosterText.safeParse(raw);
  if (!parsed.success)
    throw Object.assign(new Error('poster text off schema'), { costs });
  return { ...parsed.data, costs };
}
