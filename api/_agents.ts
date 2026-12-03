// The 3x Hunter agent team on AWS (agents/ -> Lambda 3xhunter-agents): an Opus orchestrator that delegates to specialist
// agents over live 3x Hunter data. Reached through its IAM-only Function URL, signed with SigV4 using the same keyless
// Vercel OIDC -> IAM role path as Bedrock. Any failure before text arrives throws, so _llm.ts falls back to the normal
// chain and the assistant never goes down because of the agents.
//
// Env:
//   AGENTS_ENABLED=1     master switch (off by default)
//   AGENTS_URL           the stack output FunctionUrl, e.g. https://abc.lambda-url.us-east-1.on.aws/
//   AGENTS_ROLE_ARN      role Vercel assumes (falls back to BEDROCK_ROLE_ARN); must be allowed to invoke the function URL
//   AGENTS_REGION        default us-east-1
import { Sha256 } from '@aws-crypto/sha256-js';
import { SignatureV4 } from '@smithy/signature-v4';
import { awsCredentialsProvider } from '@vercel/functions/oidc';

export type AgentsRequest = {
  /** Cached rules and knowledge blocks (become the orchestrator's system prefix). */
  system: string;
  /** Per-user and per-turn data (account, research, screen); passed as data, not instructions. */
  context?: string;
  messages: { role: 'user' | 'assistant'; content: string }[];
  maxTokens: number;
  effort: 'low' | 'medium' | 'high';
  signal?: AbortSignal;
};

export type AgentsUsage = { model: string; inputTokens: number; outputTokens: number; costUsd: number };

export type AgentEvent =
  | { type: 'text'; text: string }
  | { type: 'agent'; agent: string; detail?: string }
  | { type: 'done'; stop_reason: string | null; usage?: { input?: number; output?: number; costUsd?: number }; ms?: number }
  | { type: 'error'; error: string; status?: number };

export class AgentsError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

const roleArn = () => process.env.AGENTS_ROLE_ARN || process.env.BEDROCK_ROLE_ARN;
const region = () => process.env.AGENTS_REGION || 'us-east-1';

export function agentsConfigured(): boolean {
  return process.env.AGENTS_ENABLED === '1' && Boolean(process.env.AGENTS_URL) && Boolean(roleArn());
}

let signer: SignatureV4 | null = null;
function getSigner(): SignatureV4 {
  if (signer) return signer;
  const credentials = awsCredentialsProvider({ roleArn: roleArn()!, clientConfig: { region: region() } });
  signer = new SignatureV4({ service: 'lambda', region: region(), credentials, sha256: Sha256 });
  return signer;
}

/** Same finish vocabulary as the OpenRouter path ("stop", "length", ...). */
export function finishOf(reason: string | null | undefined): string | null {
  if (reason === 'end_turn' || reason === 'stop_sequence') return 'stop';
  if (reason === 'max_tokens') return 'length';
  if (reason === 'refusal') return 'content_filter';
  return reason ?? null;
}

/** Splits an NDJSON byte stream into parsed events; malformed lines are skipped. */
export async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<AgentEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const parse = (line: string): AgentEvent | null => {
    if (!line.trim()) return null;
    try {
      return JSON.parse(line) as AgentEvent;
    } catch {
      return null;
    }
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut: number;
    while ((cut = buffer.indexOf('\n')) !== -1) {
      const event = parse(buffer.slice(0, cut));
      buffer = buffer.slice(cut + 1);
      if (event) yield event;
    }
  }
  const last = parse(buffer + decoder.decode());
  if (last) yield last;
}

async function post(req: AgentsRequest): Promise<Response> {
  const url = new URL(process.env.AGENTS_URL!);
  const body = JSON.stringify({ system: req.system, context: req.context, messages: req.messages, maxTokens: req.maxTokens, effort: req.effort });
  const signed = await getSigner().sign({
    method: 'POST',
    protocol: url.protocol,
    hostname: url.hostname,
    path: url.pathname || '/',
    headers: { host: url.hostname, 'content-type': 'application/json' },
    body,
  });
  const response = await fetch(url, { method: 'POST', headers: signed.headers as Record<string, string>, body, signal: req.signal });
  if (!response.ok || !response.body) {
    const text = await response.text().catch(() => '');
    throw new AgentsError(text.slice(0, 200) || response.statusText || 'agents request failed', response.status || 502);
  }
  return response;
}

/**
 * Streams one answer from the agent team. Resolves with the finish reason. Throws AgentsError if the team fails;
 * the caller falls back to the normal chain when no text has reached the user yet.
 */
export async function agentsStream(
  req: AgentsRequest,
  on: { onText: (t: string) => void; onWorking?: () => void; onUsage?: (u: AgentsUsage) => void },
): Promise<string | null> {
  const response = await post(req);
  let finish: string | null = null;
  let ended = false;
  for await (const event of readEvents(response.body!)) {
    if (event.type === 'text') on.onText(event.text);
    else if (event.type === 'agent') on.onWorking?.();
    else if (event.type === 'error') throw new AgentsError(event.error, event.status ?? 502);
    else if (event.type === 'done') {
      ended = true;
      finish = finishOf(event.stop_reason);
      on.onUsage?.({
        model: 'agents:orchestrator',
        inputTokens: event.usage?.input ?? 0,
        outputTokens: event.usage?.output ?? 0,
        costUsd: event.usage?.costUsd ?? 0,
      });
    }
  }
  if (!ended) throw new AgentsError('agents stream ended early', 502);
  return finish;
}
