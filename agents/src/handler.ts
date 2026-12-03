// Lambda entry (Function URL, RESPONSE_STREAM, AWS_IAM auth). POST runs the orchestrator and streams NDJSON events;
// GET /health reports readiness. Only callers allowed by IAM (the site's Vercel role) can reach it.
import { runOrchestrator, type AgentEvent } from './orchestrator.js';
import { VERSION, parseInput, type UrlEvent } from './input.js';

type Writable = { write: (s: string) => void; end: () => void; setContentType?: (t: string) => void };
declare const awslambda: {
  streamifyResponse: (fn: (event: UrlEvent, stream: Writable) => Promise<void>) => unknown;
  HttpResponseStream: { from: (s: Writable, meta: { statusCode: number; headers?: Record<string, string> }) => Writable };
};

export const handler = awslambda.streamifyResponse(async (event, responseStream) => {
  const method = event.requestContext?.http?.method ?? 'POST';
  if (method === 'GET') {
    const out = awslambda.HttpResponseStream.from(responseStream, { statusCode: 200, headers: { 'content-type': 'application/json' } });
    out.write(JSON.stringify({ ok: true, service: '3xhunter-agents', version: VERSION, region: process.env.AWS_REGION }));
    out.end();
    return;
  }
  const input = parseInput(event);
  if (typeof input === 'string') {
    const out = awslambda.HttpResponseStream.from(responseStream, { statusCode: 400, headers: { 'content-type': 'application/json' } });
    out.write(JSON.stringify({ error: input }));
    out.end();
    return;
  }
  const out = awslambda.HttpResponseStream.from(responseStream, { statusCode: 200, headers: { 'content-type': 'application/x-ndjson' } });
  const emit = (e: AgentEvent) => out.write(`${JSON.stringify(e)}\n`);
  try {
    await runOrchestrator(input, emit);
  } catch (error) {
    const status = (error as { status?: number })?.status;
    console.error('orchestrator failed', status ?? '', (error as Error)?.message ?? error);
    emit({ type: 'error', error: (error as Error)?.message?.slice(0, 300) ?? 'failed', status });
  }
  out.end();
});
