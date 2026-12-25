// One generated image (spec 005 FR-024): the event poster. Outside the JSON client because it returns bytes, not a
// schema; the caller records its cost and treats any failure as no image. And the race poster's board read back.
import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import type { CallCost } from './client.js';
import { loadInstruction } from './instructions.js';
import { IMAGE_MODEL, IMAGE_USD, modelCostUsd } from './prices.js';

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

const Board = z.object({ rows: z.array(z.string().max(80)).max(20) });

// The rows of a race poster's odds board as drawn (005 FR-025a): image models misspell and repeat text, so the board
// is read back before posting. A failure throws, with the call's cost when it was made.
export async function readPosterBoard(
  apiKey: string,
  model: string,
  png: Buffer,
): Promise<{ rows: string[]; costs: CallCost[] }> {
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
      systemInstruction: loadInstruction('poster-read.v1'),
      responseMimeType: 'application/json',
    },
  });
  const usage = res.usageMetadata;
  const usd = modelCostUsd(
    model,
    usage?.promptTokenCount ?? 0,
    (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
  );
  const costs: CallCost[] = [
    { provider: 'gemini', operation: 'feed_model', units: 1, usdCost: usd ?? 0 },
  ];
  let raw: unknown;
  try {
    raw = JSON.parse(res.text ?? '');
  } catch (error) {
    throw Object.assign(new Error(`poster board unreadable: ${String(error)}`), {
      costs,
    });
  }
  const parsed = Board.safeParse(raw);
  if (!parsed.success)
    throw Object.assign(new Error('poster board off schema'), { costs });
  return { rows: parsed.data.rows, costs };
}
