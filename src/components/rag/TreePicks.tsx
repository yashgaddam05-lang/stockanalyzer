import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, Layers, Loader2, RefreshCw } from 'lucide-react';
import { ApiError, buildRagTree, getPortfolios, getRagTreeStatus, ragPortfolioFit } from '@/lib/api';
import type { RagPortfolioFit, RagRisk, RagTreeStatus } from '@/lib/api';
import { Button } from '@/components/ui/button';

const message = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : 'Something went wrong.');
const cost = (c: number) => (c === 0 ? '$0' : c < 0.01 ? `$${c.toPrecision(2)}` : `$${c.toFixed(3)}`);
const ROLE_STYLE: Record<string, string> = {
  core: 'bg-emerald-50 text-emerald-800',
  growth: 'bg-sky-50 text-sky-800',
  speculative: 'bg-amber-50 text-amber-800',
};
const GOALS = [
  'Long-term growth with a couple of small high-risk bets',
  'Steady companies with strong balance sheets and little dilution',
  'Near-term catalysts: launches, approvals, contract wins',
];

/** "[3]" markers in Claude's text become small superscripts; everything else stays plain text. */
function Cited({ text }: { text: string }) {
  return (
    <>
      {text.split(/(\[\d+\])/g).map((part, i) =>
        /^\[\d+\]$/.test(part) ? <sup key={i} className="text-neutral-500">{part}</sup> : <span key={i}>{part}</span>,
      )}
    </>
  );
}

/** Hierarchical RAG: stock profiles (L1) -> filing sections (L2) -> chunks (L3) -> Claude picks and sizes positions. */
export function TreePicks({ admin = false }: { admin?: boolean }) {
  const [status, setStatus] = useState<RagTreeStatus | null>(null);
  const [portfolios, setPortfolios] = useState<{ id: string; name: string }[]>([]);
  const [goal, setGoal] = useState(GOALS[0]);
  const [risk, setRisk] = useState<RagRisk>('balanced');
  const [picks, setPicks] = useState(5);
  const [portfolioId, setPortfolioId] = useState('');
  const [result, setResult] = useState<RagPortfolioFit | null>(null);
  const [busy, setBusy] = useState<'fit' | 'build' | null>(null);
  const [log, setLog] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadStatus = useCallback(() => getRagTreeStatus().then(setStatus).catch(() => undefined), []);
  useEffect(() => {
    void loadStatus();
    getPortfolios()
      .then((r) => setPortfolios(r.portfolios.map((p) => ({ id: p.id, name: p.name }))))
      .catch(() => undefined);
  }, [loadStatus]);

  const build = async () => {
    setBusy('build');
    setError(null);
    let built = 0;
    let spent = 0;
    try {
      // Each call works ~4 minutes; keep going until no stale stock is left (or a round builds nothing).
      for (let round = 0; round < 10; round++) {
        const r = await buildRagTree();
        built += r.built.length;
        spent += r.costUsd;
        setStatus(r.status);
        setLog(`built ${built} stocks · ${cost(spent)}${r.failed.length ? ` · failed: ${r.failed.join(', ')}` : ''} · ${r.remaining} left`);
        if (r.remaining === 0 || r.built.length === 0) break;
      }
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(null);
    }
  };

  const run = async () => {
    setBusy('fit');
    setError(null);
    try {
      setResult(await ragPortfolioFit(goal, risk, picks, portfolioId || null));
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(null);
    }
  };

  const chunkById = new Map((result?.chunks ?? []).map((c) => [c.n, c]));
  const totalMs = result ? Object.values(result.ms).reduce((a, b) => a + b, 0) : 0;

  return (
    <div className="space-y-3 rounded-lg border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 font-semibold">
          <Layers className="h-4 w-4" /> {admin ? 'Hierarchical RAG: portfolio picks' : 'Find picks for a goal'}
        </h3>
        <div className="flex items-center gap-2 text-xs text-neutral-500">
          {status && (
            <span>
              {status.stocks} of {status.indexedStocks} stocks profiled · {status.sections} sections · {status.chunks} chunks
              {status.stale.length > 0 && ` · ${status.stale.length} stale`}
            </span>
          )}
          {admin && <Button size="sm" variant="outline" onClick={build} disabled={busy !== null}>
            {busy === 'build' ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
            {status && status.stocks === 0 ? 'Build tree' : 'Update tree'}
          </Button>}
        </div>
      </div>
      <p className="text-xs text-neutral-500">
        Three levels: a profile of each stock with 0-10 scores (L1), a summary of each filing section (L2), and the excerpts (L3).
        The goal is matched against every profile first, then only the best stocks' sections are read, then only those sections'
        excerpts. Claude picks and sizes positions from that evidence. Research, not investment advice.
      </p>
      {log && <p className="font-mono text-xs text-neutral-600">{log}</p>}

      <div className="flex flex-wrap gap-2">
        <input
          className="min-w-[260px] flex-1 rounded-md border px-3 py-2 text-sm"
          value={goal}
          onChange={(e) => setGoal(e.target.value)}
          aria-label="Portfolio goal"
          list="tree-goals"
        />
        <datalist id="tree-goals">{GOALS.map((g) => <option key={g} value={g} />)}</datalist>
        <select className="rounded-md border px-2 text-sm" value={risk} onChange={(e) => setRisk(e.target.value as RagRisk)} aria-label="Risk appetite">
          <option value="conservative">Conservative</option>
          <option value="balanced">Balanced</option>
          <option value="aggressive">Aggressive</option>
        </select>
        <select className="rounded-md border px-2 text-sm" value={picks} onChange={(e) => setPicks(Number(e.target.value))} aria-label="Number of picks">
          {[3, 4, 5, 6, 8].map((n) => <option key={n} value={n}>{n} picks</option>)}
        </select>
        <select className="rounded-md border px-2 text-sm" value={portfolioId} onChange={(e) => setPortfolioId(e.target.value)} aria-label="Portfolio to add to">
          <option value="">New portfolio</option>
          {portfolios.map((p) => <option key={p.id} value={p.id}>Add to: {p.name}</option>)}
        </select>
        <Button onClick={run} disabled={busy !== null || goal.trim().length < 3 || status?.stocks === 0}>
          {busy === 'fit' ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Find picks'}
        </Button>
      </div>
      {status?.stocks === 0 && (
        <p className="text-xs text-amber-700">
          {admin ? 'The tree is empty: click Build tree first (about 2 minutes per 10 stocks).' : 'The stock profiles are being rebuilt. Try again in a few minutes.'}
        </p>
      )}
      {error && <p className="text-sm text-red-600">{error}</p>}

      {result && (
        <div className="space-y-4">
          <p className="text-xs text-neutral-500 tabular-nums">
            {result.judged ? (result.model ?? '').replace(/^.*\//, '') : 'no judge: top fits by score'} · {(totalMs / 1000).toFixed(1)}s
            (L1 {result.ms.level1} ms, L2 {result.ms.level2} ms, L3 {result.ms.level3} ms, judge {(result.ms.judge / 1000).toFixed(1)}s){admin && ` · ${cost(result.costUsd)}`}
            {result.held.length > 0 && ` · already holds ${result.held.map((h) => h.ticker).join(', ')}`}
            {result.credits ? ` · ${result.credits} credits` : ''}
          </p>

          <div className="grid gap-2 md:grid-cols-2">
            {result.picks.map((p) => {
              const s = result.stocks.find((x) => x.ticker === p.ticker);
              return (
                <div key={p.ticker} className="space-y-1 rounded-md border p-3">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="font-semibold">
                      {p.ticker} <span className="font-normal text-neutral-500">{s?.company}</span>
                    </span>
                    <span className="flex items-center gap-2 text-xs">
                      <span className={`rounded px-1.5 py-0.5 ${ROLE_STYLE[p.role]}`}>{p.role}</span>
                      <b className="tabular-nums">{p.weight_pct}%</b>
                    </span>
                  </div>
                  <p className="text-sm"><Cited text={p.why} /></p>
                  {p.risk && <p className="text-xs text-neutral-600">Risk: <Cited text={p.risk} /></p>}
                  {s && <p className="text-xs text-neutral-500 tabular-nums">fit {s.fit} · goal match {s.semantic} · quality {s.quality} · 3x {s.three_x ?? '–'} · {s.style}</p>}
                </div>
              );
            })}
          </div>
          {result.overBudget && (
            <p className="rounded bg-amber-50 px-2 py-1 text-xs text-amber-800">
              Today's AI budget is used up, so these picks are ranked by score only (no AI write-up, no credits charged). Full picks return at midnight UTC.
            </p>
          )}
          {result.note && <p className="rounded bg-neutral-50 p-2 text-sm"><Cited text={result.note} /></p>}

          <details className="text-xs">
            <summary className="cursor-pointer font-medium">L1 · stock profiles ranked ({result.stocks.length})</summary>
            <table className="mt-2 w-full tabular-nums">
              <thead className="text-left text-neutral-500">
                <tr><th>#</th><th>Stock</th><th>Sector</th><th>Fit</th><th>Goal</th><th>Quality</th><th>3x</th><th /></tr>
              </thead>
              <tbody>
                {result.stocks.slice(0, 15).map((s) => (
                  <tr key={s.ticker} className={s.shortlisted ? 'bg-emerald-50' : ''}>
                    <td>{s.rank}</td><td>{s.ticker}</td><td>{s.sector ?? '–'}</td><td>{s.fit}</td><td>{s.semantic}</td><td>{s.quality}</td><td>{s.three_x ?? '–'}</td>
                    <td className="text-neutral-500">{s.held ? 'held' : s.shortlisted ? 'shortlisted' : s.sector_penalty ? 'sector held' : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
          <details className="text-xs">
            <summary className="cursor-pointer font-medium">L2 · sections read ({result.sections.filter((s) => s.chosen).length} of {result.sections.length})</summary>
            <ul className="mt-2 space-y-1">
              {result.sections.filter((s) => s.chosen).map((s) => (
                <li key={`${s.doc_id}-${s.section}`} className="rounded bg-neutral-50 px-2 py-1">
                  <b>{s.ticker}</b> · {s.title} · {s.section ?? '–'} <span className="text-neutral-500">({s.chunks} chunks, sim {s.similarity.toFixed(3)})</span>
                  <div className="text-neutral-600">{s.summary}</div>
                </li>
              ))}
            </ul>
          </details>
          <details className="text-xs">
            <summary className="cursor-pointer font-medium">L3 · excerpts cited ({result.chunks.length})</summary>
            <ol className="mt-2 space-y-1">
              {[...chunkById.values()].map((c) => (
                <li key={c.n} className="rounded bg-neutral-50 px-2 py-1">
                  [{c.n}] <b>{c.ticker}</b> · {c.title} · {c.section ?? '–'} <span className="text-neutral-500">#{c.id} · {c.similarity.toFixed(3)}</span>
                  {c.url && (
                    <a href={c.url} target="_blank" rel="noreferrer" className="ml-1 inline-flex text-neutral-500 hover:text-neutral-900" aria-label="Open filing">
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                  <div className="text-neutral-600">{c.text.slice(0, 320)}…</div>
                </li>
              ))}
            </ol>
          </details>
          {result.passed.length > 0 && (
            <p className="text-xs text-neutral-500">Passed: {result.passed.map((p) => `${p.ticker} (${p.reason})`).join(' · ')}</p>
          )}
        </div>
      )}
    </div>
  );
}
