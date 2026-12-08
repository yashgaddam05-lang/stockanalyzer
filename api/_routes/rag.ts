import { createHash, randomBytes } from 'node:crypto';
import { readJsonBody, resolveAuth, sendMethodNotAllowed, sendUnauthorized, supabaseAdmin, type ApiRequest, type ApiResponse } from '../_supabase.js';
import { askRag, filingSignals, inspectChunk, ragStats, runRagIngest, type RagMode } from '../_rag.js';
import { askAws, awsRagStatus, compareRag, syncRagToAws, type AwsMode } from '../_rag-aws.js';
import { buildTree, portfolioFit, treeStatus, type Risk } from '../_rag-tree.js';
import { getPlan } from '../_plan.js';
import { buildGolden, evalOverview, evalResults, reviewGolden, startEval, stepEval } from '../_rag-eval.js';
import { LEVELS, costOf, dailyLimitUsd, spentToday } from '../_ai.js';

// GET  /api/rag                                         -> what is indexed (documents, chunks, latest)
// POST /api/rag { action: 'ask', question, k, mode }    -> run the RAG loop (mode naive | hybrid | rerank) and return every step
// POST /api/rag { action: 'search', question, k, mode, tickers } -> retrieval only: excerpts, scores and vectors, no answer
// POST /api/rag { action: 'inspect', id }               -> one chunk: text, overlap with its neighbours, 384 numbers, nearest chunks
// POST /api/rag { action: 'signals', ticker?, limit? }  -> filing signals per stock and where reading the text pays off
// POST /api/rag { action: 'ask_aws', question, k, aws_mode, tickers } -> same corpus through the Bedrock Knowledge Base
//      (aws_mode retrieve = Bedrock Retrieve + the same answer prompt; generate = Bedrock RetrieveAndGenerate with citations)
// POST /api/rag { action: 'compare', question, k, mode, aws_mode, tickers } -> Supabase (mode, default rerank) vs AWS side by side
// POST /api/rag { action: 'aws_status' }                -> the Bedrock KB's latest ingestion job
// POST /api/rag { action: 'tree_status' }               -> hierarchical index: stock profiles, section summaries, stale stocks
// POST /api/rag { action: 'portfolio_fit', goal, risk, picks, portfolio_id?, judge? } -> hierarchical RAG: stock profiles ->
//      sections -> chunks -> Claude picks and sizes positions, citing the chunks
// Admins only (signed in):
// POST /api/rag { action: 'sync_aws' }                  -> export new Supabase chunks to S3 and start a Bedrock ingestion job
// POST /api/rag { action: 'build_tree', tickers? }      -> write stock profiles + section summaries for stale stocks
// POST /api/rag { action: 'golden_build' }            -> fill the golden set (70 single, 15 cross, 15 trap) as drafts
// POST /api/rag { action: 'eval_start', label? } / { action: 'eval_step', run_id } -> run the golden set in batches
// POST /api/rag { action: 'eval_overview' } / { action: 'eval_results', run_id } / { action: 'golden_review', id, status }
// POST /api/rag { action: 'ingest' }                    -> index the next filings and any new research briefs
// POST /api/rag { action: 'create_key', label }         -> new key for the VS Code MCP server; returned once, only its hash is kept
// POST /api/rag { action: 'list_keys' } / { action: 'revoke_key', id }
// Pro members (signed in, no key): portfolio_fit and tree_status only. Each portfolio_fit costs PICKS_CREDITS AI credits.
// Callers outside the browser send `X-RAG-Key: 3xr_...` instead of a session; a key can read, never ingest or manage keys.

const hash = (key: string) => createHash('sha256').update(key).digest('hex');

function headerValue(request: ApiRequest, name: string): string | null {
  for (const [key, value] of Object.entries(request.headers ?? {})) {
    if (key.toLowerCase() === name) return (Array.isArray(value) ? value[0] : value) ?? null;
  }
  return null;
}

/** 'key' for a valid API key, 'admin' for a signed-in admin, or an error already sent. */
async function authorize(request: ApiRequest, response: ApiResponse): Promise<{ via: 'key' | 'admin'; userId: string } | null> {
  const key = headerValue(request, 'x-rag-key');
  if (key) {
    const { data } = await supabaseAdmin.from('rag_api_keys').select('id, user_id').eq('key_hash', hash(key.trim())).is('revoked_at', null).maybeSingle();
    if (!data) {
      response.status(401).json({ error: 'That RAG key is not valid or was revoked. Create a new one in Admin, RAG lab.' });
      return null;
    }
    const row = data as { id: number; user_id: string };
    await supabaseAdmin.from('rag_api_keys').update({ last_used_at: new Date().toISOString() }).eq('id', row.id);
    return { via: 'key', userId: row.user_id };
  }
  const auth = await resolveAuth(request);
  if (auth.kind !== 'user') {
    sendUnauthorized(response, auth.kind === 'invalid' ? 'Your session expired. Sign in again.' : undefined);
    return null;
  }
  // Same admin gate as /api/admin: the RPC raises for anyone not in app_admins.
  const { error: notAdmin } = await auth.db.rpc('admin_ai_stats');
  if (notAdmin) {
    response.status(403).json({ error: 'Admins only.' });
    return null;
  }
  return { via: 'admin', userId: auth.userId };
}

/** AI credits per portfolio-picks run (credits ≈ cents of model cost; one run is ~3 cents with the Sonnet judge). */
const PICKS_CREDITS = 4;

function fitInput(body: Record<string, unknown>): { goal: string; risk: Risk; picks: number; portfolioId: string | null } | null {
  const goal = typeof body.goal === 'string' ? body.goal.trim().slice(0, 400) : '';
  if (goal.length < 3) return null;
  const risk: Risk = body.risk === 'conservative' || body.risk === 'aggressive' ? body.risk : 'balanced';
  const picks = Math.min(Math.max(Number(body.picks) || 5, 1), 10);
  const portfolioId = typeof body.portfolio_id === 'string' && body.portfolio_id ? body.portfolio_id : null;
  return { goal, risk, picks, portfolioId };
}

/** Portfolio picks for Pro members: plan check, charge credits up front, settle with the real cost (refund if it fails). */
async function proPicks(request: ApiRequest, response: ApiResponse, body: Record<string, unknown>): Promise<void> {
  const auth = await resolveAuth(request);
  if (auth.kind !== 'user') {
    sendUnauthorized(response, auth.kind === 'invalid' ? 'Your session expired. Sign in again.' : undefined);
    return;
  }
  const plan = await getPlan(auth.userId, auth.db);
  if (plan.plan !== 'pro') {
    response.status(402).json({ error: 'Portfolio picks are part of 3x Hunter Pro.', upgrade: true });
    return;
  }
  if (body.action === 'tree_status') {
    response.status(200).json(await treeStatus());
    return;
  }
  const input = fitInput(body);
  if (!input) {
    response.status(400).json({ error: 'Describe the goal, e.g. "long-term growth with a few small bets".' });
    return;
  }
  // Past today's AI budget the picks still run, ranked by score only (no Claude judge, no charge).
  const overBudget = !plan.isAdmin && (await spentToday()) >= dailyLimitUsd();
  let chargeId: number | null = null;
  if (!overBudget) {
    const { data, error } = await supabaseAdmin.rpc('ai_charge', {
      p_owner: auth.userId,
      p_credits: PICKS_CREDITS,
      p_allowance: plan.isAdmin ? 1_000_000 : LEVELS[plan.level].credits,
      p_size: 'portfolio_picks',
    });
    const charged = data as { ok: boolean; id?: number; monthly_left: number; pack_left: number; resets_at: string } | null;
    if (error || !charged) {
      response.status(503).json({ error: 'Portfolio picks are temporarily unavailable.' });
      return;
    }
    if (!charged.ok || !charged.id) {
      response.status(402).json({
        error: `Portfolio picks need ${PICKS_CREDITS} AI credits and you have ${charged.monthly_left + charged.pack_left} left this month. They refresh on ${new Date(charged.resets_at).toLocaleDateString('en-US', { month: 'long', day: 'numeric' })}, or add a credit pack.`,
        upgrade: true,
      });
      return;
    }
    chargeId = charged.id;
  }
  const settle = async (answered: boolean, model: string | null, cost: number) => {
    if (!chargeId) return;
    await supabaseAdmin
      .from('ai_usage')
      .update({ status: answered ? 'ok' : 'refunded', ...(answered ? {} : { credits: 0, from_pack: 0 }), model, cost_usd: Number(cost.toFixed(6)) })
      .eq('id', chargeId)
      .then(undefined, () => undefined);
  };
  try {
    const result = await portfolioFit({ ...input, userId: auth.userId, judge: !overBudget });
    // The judge failing falls back to score-ranked picks: those are free, so the credits go back.
    await settle(result.judged, result.model, result.costUsd);
    response.status(200).json({ ...result, overBudget, credits: chargeId && result.judged ? PICKS_CREDITS : 0 });
  } catch (error) {
    await settle(false, null, costOf({}));
    throw error;
  }
}

const modeOf = (m: unknown): RagMode => (m === 'hybrid' || m === 'rerank' ? m : m === 'naive' ? 'naive' : 'hybrid');

export default async function handler(request: ApiRequest, response: ApiResponse): Promise<void> {
  if (request.method !== 'GET' && request.method !== 'POST') {
    sendMethodNotAllowed(response, ['GET', 'POST']);
    return;
  }
  try {
    // Pro members reach the portfolio picks with their session; everything else here is admins and RAG keys.
    if (request.method === 'POST' && !headerValue(request, 'x-rag-key')) {
      const early = readJsonBody(request) ?? {};
      if (early.action === 'portfolio_fit' || early.action === 'tree_status') {
        await proPicks(request, response, early);
        return;
      }
    }
  } catch (error) {
    response.status(500).json({ error: error instanceof Error ? error.message : 'Portfolio picks failed.' });
    return;
  }
  const who = await authorize(request, response);
  if (!who) return;

  try {
    if (request.method === 'GET') {
      response.status(200).json(await ragStats());
      return;
    }
    const body = readJsonBody(request) ?? {};
    const action = body.action;
    if (action === 'ask' || action === 'search') {
      const question = typeof body.question === 'string' ? body.question.trim().slice(0, 500) : '';
      if (question.length < 3) {
        response.status(400).json({ error: 'Ask a question.' });
        return;
      }
      const k = Math.min(Math.max(Number(body.k) || 6, 1), 12);
      const tickers = Array.isArray(body.tickers) ? body.tickers.filter((t): t is string => typeof t === 'string').slice(0, 10) : undefined;
      const mode = action === 'ask' && body.mode === undefined ? 'naive' : modeOf(body.mode);
      response.status(200).json(await askRag(question, k, mode, { answer: action === 'ask', tickers }));
      return;
    }
    if (action === 'ask_aws' || action === 'compare') {
      const question = typeof body.question === 'string' ? body.question.trim().slice(0, 500) : '';
      if (question.length < 3) {
        response.status(400).json({ error: 'Ask a question.' });
        return;
      }
      const k = Math.min(Math.max(Number(body.k) || 6, 1), 12);
      const tickers = Array.isArray(body.tickers) ? body.tickers.filter((t): t is string => typeof t === 'string').slice(0, 10) : undefined;
      const awsMode: AwsMode = body.aws_mode === 'generate' || body.aws_mode === 'vectors' ? body.aws_mode : 'retrieve';
      response
        .status(200)
        .json(action === 'ask_aws' ? await askAws(question, { k, mode: awsMode, tickers }) : await compareRag(question, k, body.mode === undefined ? 'rerank' : modeOf(body.mode), awsMode, tickers));
      return;
    }
    if (action === 'tree_status') {
      response.status(200).json(await treeStatus());
      return;
    }
    if (action === 'portfolio_fit') {
      const input = fitInput(body);
      if (!input) {
        response.status(400).json({ error: 'Describe the goal, e.g. "long-term growth with a few small bets".' });
        return;
      }
      response.status(200).json(await portfolioFit({ ...input, userId: who.userId, judge: body.judge !== false }));
      return;
    }
    if (action === 'aws_status') {
      response.status(200).json(await awsRagStatus());
      return;
    }
    if (action === 'inspect') {
      const id = Number(body.id);
      if (!Number.isInteger(id) || id < 1) {
        response.status(400).json({ error: 'Give a chunk id.' });
        return;
      }
      response.status(200).json(await inspectChunk(id));
      return;
    }
    if (action === 'signals') {
      const ticker = typeof body.ticker === 'string' && body.ticker.trim() ? body.ticker.trim().slice(0, 10) : undefined;
      response.status(200).json({ stocks: await filingSignals({ ticker, limit: Number(body.limit) || 25 }) });
      return;
    }

    if (who.via !== 'admin') {
      response.status(403).json({ error: 'A RAG key can search and read. Sign in as an admin for that.' });
      return;
    }
    if (action === 'golden_build') {
      response.status(200).json(await buildGolden({ deadlineMs: 240_000 }));
      return;
    }
    if (action === 'eval_start') {
      const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 60) : undefined;
      const runId = await startEval({ label, trigger: 'manual' });
      response.status(200).json(await stepEval(runId, { deadlineMs: 240_000 }));
      return;
    }
    if (action === 'eval_step') {
      const runId = Number(body.run_id);
      if (!Number.isInteger(runId) || runId < 1) {
        response.status(400).json({ error: 'Give a run_id.' });
        return;
      }
      response.status(200).json(await stepEval(runId, { deadlineMs: 240_000 }));
      return;
    }
    if (action === 'eval_overview') {
      response.status(200).json(await evalOverview());
      return;
    }
    if (action === 'eval_results') {
      const runId = Number(body.run_id);
      response.status(200).json({ results: Number.isInteger(runId) && runId > 0 ? await evalResults(runId) : [] });
      return;
    }
    if (action === 'golden_review') {
      const id = Number(body.id);
      const status = body.status === 'approved' || body.status === 'rejected' ? body.status : null;
      if (!Number.isInteger(id) || !status) {
        response.status(400).json({ error: 'Give an id and status approved or rejected.' });
        return;
      }
      await reviewGolden(id, status);
      response.status(200).json({ ok: true });
      return;
    }
    if (action === 'ingest') {
      const result = await runRagIngest({ deadlineMs: 240_000, maxFilings: 8 });
      response.status(200).json({ ...result, stats: await ragStats() });
      return;
    }
    if (action === 'build_tree') {
      const tickers = Array.isArray(body.tickers) ? body.tickers.filter((t): t is string => typeof t === 'string').slice(0, 50) : undefined;
      const result = await buildTree({ deadlineMs: 240_000, tickers });
      response.status(200).json({ ...result, status: await treeStatus() });
      return;
    }
    if (action === 'sync_aws') {
      response.status(200).json(await syncRagToAws({ deadlineMs: 240_000 }));
      return;
    }
    if (action === 'create_key') {
      const key = `3xr_${randomBytes(24).toString('base64url')}`;
      const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 60) : 'VS Code';
      const { error } = await supabaseAdmin.from('rag_api_keys').insert({ user_id: who.userId, label, key_hash: hash(key), key_hint: key.slice(-4) });
      if (error) throw error;
      response.status(200).json({ key, label });
      return;
    }
    if (action === 'list_keys') {
      const { data, error } = await supabaseAdmin
        .from('rag_api_keys')
        .select('id, label, key_hint, created_at, last_used_at, revoked_at')
        .eq('user_id', who.userId)
        .order('created_at', { ascending: false });
      if (error) throw error;
      response.status(200).json({ keys: data ?? [] });
      return;
    }
    if (action === 'revoke_key') {
      const { error } = await supabaseAdmin.from('rag_api_keys').update({ revoked_at: new Date().toISOString() }).eq('id', Number(body.id)).eq('user_id', who.userId);
      if (error) throw error;
      response.status(200).json({ revoked: true });
      return;
    }
    response.status(400).json({ error: 'Unknown action.' });
  } catch (error) {
    response.status(500).json({ error: error instanceof Error ? error.message : 'RAG failed.' });
  }
}
