// Request parsing for the agents Lambda, kept free of Lambda globals so it can be unit-tested.
import type { RunInput } from './orchestrator.js';

export type UrlEvent = { rawPath?: string; body?: string; isBase64Encoded?: boolean; requestContext?: { http?: { method?: string } } };

export const VERSION = process.env.AGENTS_VERSION || 'dev';

export function parseInput(event: UrlEvent): RunInput | string {
  let body: unknown;
  try {
    const raw = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : (event.body ?? '');
    body = JSON.parse(raw);
  } catch {
    return 'Body must be JSON';
  }
  const b = body as Partial<RunInput>;
  if (!Array.isArray(b.messages) || !b.messages.length) return 'messages is required';
  const messages = b.messages
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m) => ({ role: m.role, content: m.content.slice(0, 20000) }));
  if (!messages.length || messages[messages.length - 1].role !== 'user') return 'last message must be from the user';
  return {
    messages: messages.slice(-20),
    system: typeof b.system === 'string' ? b.system.slice(0, 60000) : undefined,
    context: typeof b.context === 'string' ? b.context.slice(0, 60000) : undefined,
    maxTokens: Math.min(Math.max(Number(b.maxTokens) || 16000, 1000), 32000),
    effort: b.effort === 'low' || b.effort === 'high' ? b.effort : 'medium',
  };
}

