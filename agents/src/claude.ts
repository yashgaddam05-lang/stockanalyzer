// Claude on Amazon Bedrock for the agents Lambda. Credentials come from the Lambda execution role (default AWS chain).
// Opus 5.5 is served on bedrock-mantle; Sonnet 5.5 and Haiku 5.5 on bedrock-runtime (global cross-region profiles).
import { AnthropicBedrock, AnthropicBedrockMantle } from '@anthropic-ai/bedrock-sdk';

export const MODELS = {
  orchestrator: { id: 'anthropic.claude-opus-5-5', endpoint: 'mantle' },
  analyst: { id: 'global.anthropic.claude-sonnet-5-5', endpoint: 'runtime' },
  fast: { id: 'global.anthropic.claude-haiku-5-5', endpoint: 'runtime' },
} as const;
export type ModelKey = keyof typeof MODELS;

const region = () => process.env.BEDROCK_REGION || process.env.AWS_REGION || 'us-east-1';
let mantle: AnthropicBedrockMantle | null = null;
let runtime: AnthropicBedrock | null = null;

export function clientFor(key: ModelKey): AnthropicBedrockMantle | AnthropicBedrock {
  if (MODELS[key].endpoint === 'mantle') return (mantle ??= new AnthropicBedrockMantle({ awsRegion: region(), apiKey: null, maxRetries: 2 }));
  return (runtime ??= new AnthropicBedrock({ awsRegion: region(), maxRetries: 2 }));
}

/** Per million tokens (input, output), list prices, to log cost per run. */
const PRICES: Record<ModelKey, [number, number]> = { orchestrator: [4, 20], analyst: [2, 10], fast: [0.1, 0.5] };

export type Usage = { input: number; output: number; costUsd: number };
export const emptyUsage = (): Usage => ({ input: 0, output: 0, costUsd: 0 });

export function addUsage(total: Usage, key: ModelKey, u: { input_tokens?: number | null; output_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }) {
  const [inP, outP] = PRICES[key];
  const input = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
  const billedIn = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) * 1.25 + (u.cache_read_input_tokens ?? 0) * 0.1;
  total.input += input;
  total.output += u.output_tokens ?? 0;
  total.costUsd += (billedIn * inP + (u.output_tokens ?? 0) * outP) / 1e6;
}

/** One specialist call (no tools): text in, text out. */
export async function ask(key: ModelKey, system: string, user: string, maxTokens: number, usage: Usage): Promise<string> {
  const msg = await clientFor(key).messages.create({
    model: MODELS[key].id,
    max_tokens: maxTokens,
    system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: user }],
    output_config: { effort: 'low' },
  });
  addUsage(usage, key, msg.usage);
  if (msg.stop_reason === 'refusal') return 'The specialist declined this request.';
  return msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('').trim();
}
