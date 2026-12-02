// Claude on Amazon Bedrock (bedrock-mantle endpoint, Messages API), used first for answers that need no live web search.
// Bedrock has no server-side web search, so web answers stay on OpenRouter. Any Bedrock failure before text arrives falls
// back to the OpenRouter chain in _llm.ts, so turning Bedrock on can never take the assistant down.
//
// Env (Vercel reserves the AWS_* names, so these are BEDROCK_*):
//   BEDROCK_ENABLED=1            master switch
//   BEDROCK_REGION               default us-east-1
//   BEDROCK_ROLE_ARN             preferred: Vercel OIDC assumes this IAM role (no long-lived AWS keys stored anywhere)
//   BEDROCK_ACCESS_KEY_ID + BEDROCK_SECRET_ACCESS_KEY   or an IAM user's keys
//   BEDROCK_API_KEY              or a Bedrock API key (bearer token)
import { AnthropicBedrockMantle } from '@anthropic-ai/bedrock-sdk';
import type Anthropic from '@anthropic-ai/sdk';
import { awsCredentialsProvider } from '@vercel/functions/oidc';

// Per million tokens (input, output). Bedrock global-endpoint list prices match Anthropic's; used to log cost per answer.
const PRICES: Record<string, [number, number]> = {
  'anthropic.claude-opus-5-5': [4, 20],
  'anthropic.claude-sonnet-5-5': [2, 10],
  'anthropic.claude-haiku-5-5': [0.1, 0.5],
};

export function bedrockConfigured(): boolean {
  if (process.env.BEDROCK_ENABLED !== '1') return false;
  return Boolean(
    process.env.BEDROCK_ROLE_ARN ||
      (process.env.BEDROCK_ACCESS_KEY_ID && process.env.BEDROCK_SECRET_ACCESS_KEY) ||
      process.env.BEDROCK_API_KEY,
  );
}

/** OpenRouter id -> Bedrock id: "anthropic/claude-opus-5.5" -> "anthropic.claude-opus-5-5". Non-Claude models drop out. */
export function toBedrockModel(openRouterId: string): string | null {
  const m = /^anthropic\/(claude-[a-z]+-[\d.]+)$/.exec(openRouterId);
  return m ? `anthropic.${m[1].replace(/\./g, '-')}` : null;
}

let client: AnthropicBedrockMantle | null = null;
function bedrock(): AnthropicBedrockMantle {
  if (client) return client;
  const awsRegion = process.env.BEDROCK_REGION || 'us-east-1';
  const roleArn = process.env.BEDROCK_ROLE_ARN;
  if (roleArn) {
    const provider = awsCredentialsProvider({ roleArn, clientConfig: { region: awsRegion } });
    client = new AnthropicBedrockMantle({ awsRegion, apiKey: null, providerChainResolver: async () => provider, maxRetries: 1 });
  } else if (process.env.BEDROCK_ACCESS_KEY_ID && process.env.BEDROCK_SECRET_ACCESS_KEY) {
    client = new AnthropicBedrockMantle({
      awsRegion,
      apiKey: null,
      awsAccessKey: process.env.BEDROCK_ACCESS_KEY_ID,
      awsSecretAccessKey: process.env.BEDROCK_SECRET_ACCESS_KEY,
      maxRetries: 1,
    });
  } else {
    client = new AnthropicBedrockMantle({ awsRegion, apiKey: process.env.BEDROCK_API_KEY, maxRetries: 1 });
  }
  return client;
}

export type BedrockRequest = {
  models: string[]; // Bedrock ids, tried in order
  system: { text: string; cache?: boolean }[];
  messages: { role: 'user' | 'assistant'; content: string }[];
  maxTokens: number;
  effort: 'low' | 'medium' | 'high';
  signal?: AbortSignal;
};

export type BedrockUsage = { model: string; inputTokens: number; outputTokens: number; costUsd: number };

export class BedrockError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

function costOf(model: string, u: Anthropic.Usage): number {
  const [inP, outP] = PRICES[model] ?? [0, 0];
  const input = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) * 1.25 + (u.cache_read_input_tokens ?? 0) * 0.1;
  return (input * inP + (u.output_tokens ?? 0) * outP) / 1e6;
}

/** Same finish vocabulary as the OpenRouter path ("stop", "length", ...). */
function finishOf(reason: string | null | undefined): string | null {
  if (reason === 'end_turn' || reason === 'stop_sequence') return 'stop';
  if (reason === 'max_tokens') return 'length';
  if (reason === 'refusal') return 'content_filter';
  return reason ?? null;
}

function params(req: BedrockRequest, model: string): Anthropic.MessageCreateParamsNonStreaming {
  return {
    model,
    max_tokens: req.maxTokens,
    system: req.system.map((s) => ({ type: 'text' as const, text: s.text, ...(s.cache ? { cache_control: { type: 'ephemeral' as const } } : {}) })),
    messages: req.messages,
    output_config: { effort: req.effort },
  };
}

/**
 * Streams one answer, trying each model in order until one starts. Throws BedrockError if none produced text
 * (the caller then falls back to OpenRouter). A refusal before any text also throws, so the fallback chain answers.
 */
export async function bedrockStream(
  req: BedrockRequest,
  on: { onText: (t: string) => void; onWorking?: () => void; onUsage?: (u: BedrockUsage) => void },
): Promise<string | null> {
  let lastError: unknown;
  for (const model of req.models) {
    let started = false;
    try {
      const stream = bedrock().messages.stream(params(req, model), { signal: req.signal });
      stream.on('streamEvent', (event) => {
        if (event.type === 'content_block_start' && event.content_block.type === 'thinking') on.onWorking?.();
        else if (event.type === 'content_block_delta' && event.delta.type === 'thinking_delta') on.onWorking?.();
      });
      stream.on('text', (text) => {
        started = true;
        on.onText(text);
      });
      const final = await stream.finalMessage();
      on.onUsage?.({ model: `bedrock:${model}`, inputTokens: final.usage.input_tokens, outputTokens: final.usage.output_tokens, costUsd: costOf(model, final.usage) });
      if (!started && final.stop_reason === 'refusal') throw new BedrockError('refused', 200);
      return finishOf(final.stop_reason);
    } catch (error) {
      if (started) throw error; // text already reached the user: don't restart the answer on another model
      lastError = error;
      console.warn('bedrock model failed', model, (error as { status?: number })?.status ?? '', (error as Error)?.message ?? error);
    }
  }
  throw lastError instanceof Error ? lastError : new BedrockError('Bedrock unavailable', 503);
}

/** One-shot completion on Bedrock (summaries, voice). Throws on failure so the caller can fall back. */
export async function bedrockComplete(req: BedrockRequest, onUsage?: (u: BedrockUsage) => void): Promise<string> {
  let lastError: unknown;
  for (const model of req.models) {
    try {
      const msg = await bedrock().messages.create(params(req, model), { signal: req.signal });
      onUsage?.({ model: `bedrock:${model}`, inputTokens: msg.usage.input_tokens, outputTokens: msg.usage.output_tokens, costUsd: costOf(model, msg.usage) });
      if (msg.stop_reason === 'refusal') throw new BedrockError('refused', 200);
      return msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('').trim();
    } catch (error) {
      lastError = error;
      console.warn('bedrock model failed', model, (error as { status?: number })?.status ?? '', (error as Error)?.message ?? error);
    }
  }
  throw lastError instanceof Error ? lastError : new BedrockError('Bedrock unavailable', 503);
}
