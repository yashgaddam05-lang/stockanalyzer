import { readJsonBody, resolveAuth, sendMethodNotAllowed, sendUnauthorized, type ApiRequest, type ApiResponse } from '../_supabase.js';
import { askRag, ragStats, runRagIngest } from '../_rag.js';

// GET  /api/rag                                 -> admins: what is indexed (documents, chunks, latest)
// POST /api/rag { action: 'ask', question, k, mode } -> admins: run the RAG loop (mode naive | hybrid | rerank) and return every step
// POST /api/rag { action: 'ingest' }            -> admins: index the next few 10-Ks and any new research briefs
export default async function handler(request: ApiRequest, response: ApiResponse): Promise<void> {
  if (request.method !== 'GET' && request.method !== 'POST') {
    sendMethodNotAllowed(response, ['GET', 'POST']);
    return;
  }
  const auth = await resolveAuth(request);
  if (auth.kind !== 'user') {
    sendUnauthorized(response, auth.kind === 'invalid' ? 'Your session expired. Sign in again.' : undefined);
    return;
  }
  // Same admin gate as /api/admin: the RPC raises for anyone not in app_admins.
  const { error: notAdmin } = await auth.db.rpc('admin_ai_stats');
  if (notAdmin) {
    response.status(403).json({ error: 'Admins only.' });
    return;
  }

  try {
    if (request.method === 'GET') {
      response.status(200).json(await ragStats());
      return;
    }
    const body = readJsonBody(request) ?? {};
    if (body.action === 'ask') {
      const question = typeof body.question === 'string' ? body.question.trim().slice(0, 500) : '';
      if (question.length < 3) {
        response.status(400).json({ error: 'Ask a question.' });
        return;
      }
      const k = Math.min(Math.max(Number(body.k) || 6, 1), 12);
      response.status(200).json(await askRag(question, k, body.mode === 'hybrid' || body.mode === 'rerank' ? body.mode : 'naive'));
      return;
    }
    if (body.action === 'ingest') {
      const result = await runRagIngest({ deadlineMs: 240_000, maxFilings: 8 });
      response.status(200).json({ ...result, stats: await ragStats() });
      return;
    }
    response.status(400).json({ error: 'Unknown action.' });
  } catch (error) {
    response.status(500).json({ error: error instanceof Error ? error.message : 'RAG failed.' });
  }
}
