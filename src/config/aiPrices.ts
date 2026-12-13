// What each real model costs us, in US dollars per million tokens. Used only to
// estimate spend on the admin AI page, never to charge students. Vertex can bill
// differently from list prices: keep these in step with the Google Cloud bill.
// Matched by the start of the engine name, most specific first.
export const ENGINE_PRICES: { match: string; input: number; output: number }[] = [
  // Claude (Anthropic list prices)
  { match: 'claude-fable', input: 8, output: 40 },
  { match: 'claude-opus', input: 4, output: 20 },
  { match: 'claude-sonnet', input: 2, output: 10 },
  { match: 'claude-haiku', input: 0.1, output: 0.5 },
  // Gemini
  { match: 'gemini-embedding', input: 0.15, output: 0 },
  { match: 'text-embedding', input: 0.15, output: 0 },
  { match: 'gemini-3.5-flash-lite', input: 0.1, output: 0.4 },
  { match: 'gemini-3.5-flash', input: 0.3, output: 2.5 },
  { match: 'gemini-3.1-pro', input: 2, output: 12 },
  { match: 'gemini-2.5-flash-lite', input: 0.1, output: 0.4 },
  { match: 'gemini-2.5-flash', input: 0.3, output: 2.5 },
  { match: 'gemini-2.5-pro', input: 1.25, output: 10 },
  { match: 'gemini', input: 0.3, output: 2.5 },
];

/** Used for an engine missing above: priced like a mid model so it still shows up. */
const FALLBACK = { input: 0.3, output: 2.5 };

export const priceOf = (engine: string) =>
  ENGINE_PRICES.find((price) => engine.startsWith(price.match)) ?? FALLBACK;

export const costOf = (engine: string, inputTokens: number, outputTokens: number) => {
  const price = priceOf(engine);
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
};

/** Google Cloud text-to-speech, US dollars per million characters past the free tier. */
export const SPEECH_PRICES = { hd: 30, wavenet: 16 };
