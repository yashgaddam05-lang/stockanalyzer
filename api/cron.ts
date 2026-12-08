import { createHash, timingSafeEqual } from 'node:crypto';
import {
  getBearerToken,
  getQueryValue,
  sendBadRequest,
  sendMethodNotAllowed,
  sendServerError,
  supabaseUrl,
  type ApiRequest,
  type ApiResponse,
} from './_supabase.js';
import { logRefreshRun, runStockRefresh } from './_refresh-core.js';
import { runScheduledResearch } from './_research.js';
import { refreshPaperPrices } from './_paper.js';
import { runPaperAlerts, runWeeklyDigest } from './_paper-notify.js';
import { brokerageConfigured, syncStaleLinks } from './_brokerage.js';
import { syncVapi } from './_vapi.js';
import { runSocial } from './_social.js';
import { runRagIngest } from './_rag.js';
import { ragAwsConfigured, syncRagToAws } from './_rag-aws.js';
import { buildTree } from './_rag-tree.js';
import { evalCron } from './_rag-eval.js';

const JOBS = ['market', 'stocks', 'filings', 'smart-money', 'research', 'paper', 'paper-weekly', 'brokerage', 'vapi', 'social', 'rag', 'rag-aws', 'rag-tree', 'rag-eval'] as const;
type CronJob = (typeof JOBS)[number];

const EDGE_FUNCTIONS: Record<Exclude<CronJob, 'stocks' | 'research' | 'paper' | 'paper-weekly' | 'brokerage' | 'vapi' | 'social' | 'rag' | 'rag-aws' | 'rag-tree' | 'rag-eval'>, string> = {
  market: 'refresh-market',
  filings: 'refresh-filings',
  'smart-money': 'refresh-smart-money',
};

const EDGE_TIMEOUT_MS = 100_000;

function isCronJob(value: string | null): value is CronJob {
  return value !== null && (JOBS as readonly string[]).includes(value);
}

/** Constant-time comparison; hashing first equalizes lengths for timingSafeEqual. */
function secretsMatch(provided: string, expected: string): boolean {
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

function anonKey(): string | undefined {
  return process.env.SUPABASE_ANON_KEY
    ?? process.env.VITE_SUPABASE_ANON_KEY
    ?? process.env.DATABASE_ANON_KEY
    ?? process.env.database_anon_key;
}

type EdgeOutcome = { ok: boolean; result: unknown };

async function callEdgeFunction(job: Exclude<CronJob, 'stocks' | 'research' | 'paper' | 'paper-weekly' | 'brokerage' | 'vapi' | 'social' | 'rag' | 'rag-aws' | 'rag-tree' | 'rag-eval'>): Promise<EdgeOutcome> {
  const startedAt = new Date();
  const name = EDGE_FUNCTIONS[job];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EDGE_TIMEOUT_MS);
  let outcome: EdgeOutcome;
  try {
    const key = anonKey();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (key) headers.Authorization = `Bearer ${key}`;
    const res = await fetch(`${supabaseUrl}/functions/v1/${name}`, {
      method: 'POST',
      headers,
      body: '{}',
      signal: controller.signal,
    });
    const payload: unknown = await res.json().catch(() => null);
    outcome = res.ok
      ? { ok: true, result: payload }
      : { ok: false, result: { error: `${name} returned HTTP ${res.status}.` } };
  } catch (error) {
    const timedOut = controller.signal.aborted || (error instanceof Error && error.name === 'AbortError');
    outcome = { ok: false, result: { error: timedOut ? `${name} timed out.` : `${name} is unavailable.` } };
  } finally {
    clearTimeout(timer);
  }
  if (!outcome.ok) await logRefreshRun(`cron:${job}`, startedAt, 'failed', outcome.result as Record<string, unknown>);
  return outcome;
}

export default async function handler(request: ApiRequest, response: ApiResponse): Promise<void> {
  if (request.method !== 'GET') {
    sendMethodNotAllowed(response, ['GET']);
    return;
  }

  const secret = process.env.CRON_SECRET;
  if (!secret) {
    response.status(503).json({ error: 'Cron is not configured.' });
    return;
  }

  const token = getBearerToken(request);
  if (!token || !secretsMatch(token, secret)) {
    response.status(401).json({ error: 'Unauthorized.' });
    return;
  }

  const job = getQueryValue(request, 'job');
  if (!isCronJob(job)) {
    sendBadRequest(response, `job must be one of ${JOBS.join(', ')}.`);
    return;
  }

  if (!supabaseUrl) {
    sendServerError(response);
    return;
  }

  try {
    if (job === 'stocks') {
      const result = await runStockRefresh('cron');
      response.status(200).json({
        job,
        ok: result.ok,
        result: result.ok ? result.data : { error: result.error },
      });
      return;
    }
    if (job === 'paper') {
      const result = await refreshPaperPrices();
      const alerts = await runPaperAlerts().catch(() => null);
      response.status(200).json({ job, ok: result.failed.length === 0, result: { ...result, alerts } });
      return;
    }
    if (job === 'paper-weekly') {
      const result = await runWeeklyDigest();
      response.status(200).json({ job, ok: true, result });
      return;
    }
    if (job === 'vapi') {
      // Keeps the Vapi voice agent's prompt in step with the site's product knowledge.
      const result = await syncVapi();
      response.status(200).json({ job, ok: !result.error, result });
      return;
    }
    if (job === 'social') {
      // Twice-daily market-news post to Instagram + X through Zernio (off until switched on in admin).
      const slot = getQueryValue(request, 'slot') === 'evening' ? 'evening' : 'morning';
      const result = await runSocial(slot);
      response.status(200).json({ job, ok: true, result: { ran: result.ran, reason: result.reason, id: result.post?.id, status: result.post?.status } });
      return;
    }
    if (job === 'rag-tree') {
      // Nightly, after 'rag': rewrite the stock profiles + section summaries of stocks that got a new filing.
      const result = await buildTree({ deadlineMs: 270_000 }).catch((e: unknown) => ({ error: (e as Error)?.message ?? String(e) }));
      response.status('error' in result ? 500 : 200).json({ job, ok: !('error' in result), result });
      return;
    }
    if (job === 'rag-eval') {
      // Nightly golden-set eval (Phase 1) at 11:00 UTC. Vercel Hobby allows one run a day, so a call that leaves questions
      // over re-invokes this job (a new function, up to 8 hops) before it returns. Scores and the gate land in rag_eval_runs.
      const hop = Math.max(0, Number(getQueryValue(request, 'hop')) || 0);
      const result = await evalCron({ deadlineMs: 250_000 }).catch((e: unknown) => ({ error: (e as Error)?.message ?? String(e) }));
      let chained = false;
      if (!('error' in result) && (result.remaining ?? 0) > 0 && hop < 8) {
        const host = request.headers?.['x-forwarded-host'] ?? request.headers?.host;
        const origin = typeof host === 'string' ? `https://${host}` : 'https://3xhunter.com';
        // Wait only until the next invocation is accepted; it runs on its own.
        chained = await Promise.race([
          fetch(`${origin}/api/cron?job=rag-eval&hop=${hop + 1}`, { headers: { authorization: `Bearer ${secret}` } }).then(() => true, () => false),
          new Promise<boolean>((r) => setTimeout(() => r(true), 3000)),
        ]);
      }
      response.status('error' in result ? 500 : 200).json({ job, ok: !('error' in result), hop, chained, result: 'error' in result ? result : { runId: result.runId, note: result.note, remaining: result.remaining, scored: Boolean(result.scores) } });
      return;
    }
    if (job === 'rag-aws') {
      // On demand (no schedule): only the Supabase -> S3 -> Bedrock KB sync; the nightly 'rag' job also runs it.
      // Secret-gated, so the reason is safe to return (the generic 500 below hides it).
      const result = await syncRagToAws({ deadlineMs: 270_000 }).catch((e: unknown) => ({ error: (e as Error)?.message ?? String(e) }));
      response.status('error' in result ? 500 : 200).json({ job, ok: !('error' in result), result });
      return;
    }
    if (job === 'rag') {
      // Nightly naive-RAG indexing: new research briefs, then the next 10-Ks (Risk Factors + MD&A) not yet indexed.
      const result = await runRagIngest({ deadlineMs: 200_000, maxFilings: 25 });
      // Then mirror whatever is new into the Bedrock Knowledge Base (S3 export + ingestion job). Never fails the job.
      const aws = ragAwsConfigured()
        ? await syncRagToAws({ deadlineMs: 60_000 }).catch((e: unknown) => ({ error: (e as Error)?.message ?? String(e) }))
        : { skipped: 'not configured' };
      response.status(200).json({ job, ok: true, result: { research: result.research, filings: result.filings, log: result.log.slice(-30), aws } });
      return;
    }
    if (job === 'brokerage') {
      // Daily read-only refresh of connected brokerage accounts (SnapTrade).
      const result = brokerageConfigured() ? await syncStaleLinks(25) : { skipped: 'not configured' };
      response.status(200).json({ job, ok: true, result });
      return;
    }
    if (job === 'research') {
      // Shared research briefs; the slot only runs when the business is big enough for it (see activeSlots).
      const slot = getQueryValue(request, 'slot') ?? 'premarket';
      const result = await runScheduledResearch(slot, { deadlineMs: 270_000 });
      response.status(200).json({ job, ok: true, result });
      return;
    }
    const outcome = await callEdgeFunction(job);
    response.status(200).json({ job, ok: outcome.ok, result: outcome.result });
  } catch {
    sendServerError(response);
  }
}
