import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, ClipboardCheck, Loader2, Play, RefreshCw, XCircle } from 'lucide-react';
import { ApiError, buildRagGolden, getRagEvalOverview, getRagEvalResults, reviewRagGolden, startRagEval, stepRagEval } from '@/lib/api';
import type { RagEvalOverview, RagEvalResult, RagEvalRun, RagEvalTargets } from '@/lib/api';
import { Button } from '@/components/ui/button';

const message = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : 'Something went wrong.');
const pctOf = (x: number | null | undefined) => (x == null ? '–' : `${Math.round(x * 100)}%`);
const usd = (x: number | null | undefined) => (x == null ? '–' : x < 0.01 ? `$${Number(x).toPrecision(2)}` : `$${Number(x).toFixed(3)}`);
const secs = (ms: number | null | undefined) => (ms == null ? '–' : `${(ms / 1000).toFixed(1)} s`);

type Metric = { key: string; label: string; value: string; ok: boolean | null; target: string };

function metrics(run: RagEvalRun, t: RagEvalTargets): Metric[] {
  const s = run.scores;
  if (!s) return [];
  const atLeast = (v: number | null, min: number) => (v == null ? null : v >= min);
  return [
    { key: 'hit', label: 'Right passage retrieved', value: pctOf(s.hit), ok: atLeast(s.hit, t.hit), target: `≥ ${pctOf(t.hit)}` },
    { key: 'correct', label: 'Correct answers', value: pctOf(s.correct), ok: atLeast(s.correct, t.correct), target: `≥ ${pctOf(t.correct)}` },
    { key: 'faithful', label: 'Claims backed by citations', value: pctOf(s.faithful), ok: atLeast(s.faithful, t.faithful), target: `≥ ${pctOf(t.faithful)}` },
    { key: 'trap', label: 'Traps refused', value: pctOf(s.trap), ok: atLeast(s.trap, t.trap), target: pctOf(t.trap) },
    { key: 'p95', label: 'P95 latency', value: secs(s.p95_ms), ok: s.p95_ms == null ? null : s.p95_ms <= t.p95_ms, target: `≤ ${secs(t.p95_ms)}` },
    { key: 'cost', label: 'Cost per question', value: usd(s.cost), ok: s.cost == null ? null : s.cost <= t.cost, target: `≤ ${usd(t.cost)}` },
  ];
}

/** Phase 1: the golden set of trader questions, scored runs against targets, and per-question review. */
export function EvalPanel() {
  const [overview, setOverview] = useState<RagEvalOverview | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [results, setResults] = useState<RagEvalResult[]>([]);
  const [busy, setBusy] = useState<'golden' | 'run' | null>(null);
  const [log, setLog] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const o = await getRagEvalOverview();
      setOverview(o);
      const latest = o.runs.find((r) => r.status === 'done');
      setSelected((cur) => cur ?? latest?.id ?? null);
    } catch (e) {
      setError(message(e));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (selected == null) return;
    getRagEvalResults(selected).then((r) => setResults(r.results)).catch((e) => setError(message(e)));
  }, [selected]);

  const buildGolden = async () => {
    setBusy('golden');
    setError(null);
    let spent = 0;
    try {
      for (let round = 0; round < 6; round++) {
        const r = await buildRagGolden();
        spent += r.costUsd;
        const added = Object.values(r.added).reduce((a, b) => a + b, 0);
        setLog(`golden set: ${r.counts.single ?? 0} single · ${r.counts.cross ?? 0} cross · ${r.counts.trap ?? 0} trap · ${r.rejected} rejected this round · ${usd(spent)}`);
        if (added === 0 || ((r.counts.single ?? 0) >= 70 && (r.counts.cross ?? 0) >= 15 && (r.counts.trap ?? 0) >= 15)) break;
      }
      await refresh();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(null);
    }
  };

  const runEval = async () => {
    setBusy('run');
    setError(null);
    try {
      let step = await startRagEval('manual');
      setLog(`run ${step.runId}: ${step.remaining} questions left`);
      for (let i = 0; i < 30 && step.status === 'running' && step.remaining > 0; i++) {
        step = await stepRagEval(step.runId);
        setLog(`run ${step.runId}: ${step.remaining} questions left`);
      }
      if (step.status === 'running') step = await stepRagEval(step.runId);
      setLog(`run ${step.runId}: ${step.status}${step.gate ? (step.gate.pass ? ' · gate passed' : ' · gate failed') : ''}`);
      setSelected(step.runId);
      await refresh();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(null);
    }
  };

  const review = async (id: number, status: 'approved' | 'rejected') => {
    try {
      await reviewRagGolden(id, status);
      setResults((rs) => rs.map((r) => (r.golden_id === id && r.rag_golden ? { ...r, rag_golden: { ...r.rag_golden, status } } : r)));
    } catch (e) {
      setError(message(e));
    }
  };

  const run = overview?.runs.find((r) => r.id === selected) ?? null;
  const golden = overview?.golden ?? {};
  const count = (k: string) => Object.entries(golden[k] ?? {}).filter(([s]) => s !== 'rejected').reduce((a, [, n]) => a + n, 0);
  const approved = Object.values(golden).reduce((a, g) => a + (g.approved ?? 0), 0);

  return (
    <div className="space-y-3 rounded-lg border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 font-semibold">
          <ClipboardCheck className="h-4 w-4" /> Answer quality: golden set
        </h3>
        <div className="flex flex-wrap items-center gap-2 text-xs text-neutral-500">
          <span>
            {count('single')} single · {count('cross')} cross-company · {count('trap')} traps · {approved} approved
          </span>
          <Button size="sm" variant="outline" onClick={buildGolden} disabled={busy !== null}>
            {busy === 'golden' ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />} Build golden set
          </Button>
          <Button size="sm" onClick={runEval} disabled={busy !== null || count('single') + count('cross') + count('trap') === 0}>
            {busy === 'run' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />} Run eval
          </Button>
        </div>
      </div>
      <p className="text-xs text-neutral-500">
        Trader questions with known answers, run through the same filing search the assistant uses. Claude Sonnet grades each
        answer against the expected one. Traps are questions we have no data for: the right answer says so. Runs nightly at
        11:00 UTC; a run fails its gate if it misses a target or drops more than 3 points.
      </p>
      {log && <p className="font-mono text-xs text-neutral-600">{log}</p>}
      {error && <p className="text-sm text-red-600">{error}</p>}

      {run && overview && run.scores && (
        <>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-medium">Run {run.id}</span>
            <span className="text-neutral-500">{new Date(run.finished_at ?? run.started_at).toLocaleString()} · {run.scores.n} questions · {run.trigger}{run.git_sha ? ` · ${run.git_sha}` : ''}</span>
            {run.gate && (
              <span className={`rounded px-2 py-0.5 text-xs font-medium ${run.gate.pass ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-700'}`}>
                {run.gate.pass ? 'Gate passed' : 'Gate failed'}
              </span>
            )}
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
            {metrics(run, overview.targets).map((m) => (
              <div key={m.key} className="rounded-md border p-2">
                <div className="text-xs text-neutral-500">{m.label}</div>
                <div className={`text-xl font-semibold ${m.ok == null ? '' : m.ok ? 'text-emerald-700' : 'text-red-600'}`}>{m.value}</div>
                <div className="text-xs text-neutral-500">target {m.target}</div>
              </div>
            ))}
          </div>
          {run.gate && (run.gate.misses.length > 0 || run.gate.regressions.length > 0) && (
            <p className="text-xs text-neutral-600">
              {run.gate.misses.length > 0 && <>Missed: {run.gate.misses.join('; ')}. </>}
              {run.gate.regressions.length > 0 && <>Dropped since last run: {run.gate.regressions.join('; ')}.</>}
            </p>
          )}
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="text-left text-neutral-500">
                <tr><th className="py-1 pr-2">By type</th><th className="pr-2 text-right">Questions</th><th className="pr-2 text-right">Retrieved</th><th className="pr-2 text-right">Correct</th><th className="text-right">Faithful</th></tr>
              </thead>
              <tbody>
                {Object.entries(run.scores.by_kind).map(([k, v]) => (
                  <tr key={k} className="border-t"><td className="py-1 pr-2">{k}</td><td className="pr-2 text-right">{v.n}</td><td className="pr-2 text-right">{pctOf(v.hit)}</td><td className="pr-2 text-right">{pctOf(v.correct)}</td><td className="text-right">{pctOf(v.faithful)}</td></tr>
                ))}
                {Object.entries(run.scores.by_theme).map(([k, v]) => (
                  <tr key={k} className="border-t text-neutral-600"><td className="py-1 pr-2">{k}</td><td className="pr-2 text-right">{v.n}</td><td className="pr-2 text-right"></td><td className="pr-2 text-right">{pctOf(v.correct)}</td><td></td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {overview && overview.runs.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-neutral-500">Runs:</span>
          {overview.runs.map((r) => (
            <button
              key={r.id}
              onClick={() => setSelected(r.id)}
              className={`rounded border px-2 py-1 ${r.id === selected ? 'border-neutral-900 font-medium' : ''}`}
            >
              {r.id} · {r.status === 'done' ? `${pctOf(r.scores?.correct)} correct` : r.status}
            </button>
          ))}
        </div>
      )}

      {results.length > 0 && (
        <div className="space-y-2">
          <div className="text-xs text-neutral-500">Worst first. Approve or reject each golden item after reading its expected answer.</div>
          {results.slice(0, 100).map((r) => (
            <details key={r.golden_id} className="rounded-md border p-2 text-sm">
              <summary className="flex cursor-pointer flex-wrap items-center gap-2">
                <span className={`rounded px-1.5 text-xs ${Number(r.correct) >= 1 ? 'bg-emerald-50 text-emerald-800' : Number(r.correct) > 0 ? 'bg-amber-50 text-amber-800' : 'bg-red-50 text-red-700'}`}>
                  {r.correct == null ? 'error' : Number(r.correct) >= 1 ? 'correct' : Number(r.correct) > 0 ? 'partial' : 'wrong'}
                </span>
                <span className="text-xs text-neutral-500">{r.rag_golden?.kind} · {r.route ?? '–'} · {r.hit == null ? '' : r.hit ? 'retrieved' : 'missed'} · {secs(r.latency_ms)}</span>
                <span className="min-w-0 flex-1">{r.rag_golden?.question}</span>
                {r.rag_golden?.status === 'approved' && <CheckCircle2 className="h-4 w-4 text-emerald-600" aria-label="Approved" />}
                {r.rag_golden?.status === 'rejected' && <XCircle className="h-4 w-4 text-red-500" aria-label="Rejected" />}
              </summary>
              <div className="mt-2 grid gap-3 md:grid-cols-2">
                <div>
                  <div className="text-xs font-medium text-neutral-500">Expected</div>
                  <p className="whitespace-pre-wrap">{r.rag_golden?.expected_answer}</p>
                  {(r.rag_golden?.key_facts.length ?? 0) > 0 && (
                    <ul className="mt-1 list-disc pl-5 text-xs text-neutral-600">{r.rag_golden!.key_facts.map((f) => <li key={f}>{f}</li>)}</ul>
                  )}
                </div>
                <div>
                  <div className="text-xs font-medium text-neutral-500">Answer · faithful {pctOf(r.faithful)} · {r.facts_found ?? 0} facts · {usd(r.cost_usd)}</div>
                  <p className="whitespace-pre-wrap">{r.answer ?? r.error}</p>
                  {r.unsupported.length > 0 && <p className="mt-1 text-xs text-red-600">Unsupported: {r.unsupported.join(' · ')}</p>}
                </div>
              </div>
              <div className="mt-2 flex gap-2">
                <Button size="sm" variant="outline" onClick={() => review(r.golden_id, 'approved')}>Approve item</Button>
                <Button size="sm" variant="outline" onClick={() => review(r.golden_id, 'rejected')}>Reject item</Button>
              </div>
            </details>
          ))}
        </div>
      )}
    </div>
  );
}
