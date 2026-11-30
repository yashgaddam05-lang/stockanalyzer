import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Area, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Dices, Download, FolderPlus, Loader2, Plus, Share2, Sparkles, X } from 'lucide-react';
import { ASSUMPTIONS_UPDATED, PRESETS, STRESS_SHIFT, TICKERS, UNIVERSE, regimesFor } from '@/lib/portfolio-sim';
import type { FanPoint, SimMode, SimStats, Weights } from '@/lib/portfolio-sim';
import type { SimRequest } from '@/lib/portfolio-sim.worker';
import { useDocumentTitle } from '@/components/marketing/useDocumentTitle';
import { track } from '@/lib/analytics';
import { getProgress, logActivity } from '@/lib/api';
import { shareCard } from '@/components/growth/share-card';
import { inviteUrl } from '@/components/growth/referral';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { SaveMixDialog } from '@/components/simulator/SaveMixDialog';
import { useMixLines } from '@/components/simulator/mix-lines';
import { usePlan } from '@/components/billing/usePlan';
import { downloadText, mixCsv } from '@/components/simulator/export-mix';

interface ModeResult {
  stats: SimStats;
  fan: FanPoint[];
}
interface Result {
  weights: Weights;
  optimistic: ModeResult;
  stress: ModeResult;
}
type WorkerMsg =
  | ({ id: number; type: 'result' } & Result)
  | { id: number; type: 'progress'; done: number; total: number }
  | { id: number; type: 'nofit' }
  | { id: number; type: 'error'; message: string };

type Request = SimRequest extends infer R ? (R extends { id: number } ? Omit<R, 'id'> : never) : never;

const usd = (v: number) => {
  const a = Math.abs(v);
  if (a >= 1e6) return `$${(v / 1e6).toFixed(a >= 1e7 ? 1 : 2)}M`;
  if (a >= 1e3) return `$${Math.round(v / 1e3).toLocaleString()}k`;
  return `$${Math.round(v)}`;
};
const pct = (v: number) => `${(v * 100).toFixed(v < 0.1 ? 1 : 0)}%`;
const byTicker = Object.fromEntries(UNIVERSE.map((s) => [s.ticker, s]));
const MODES: { id: SimMode; label: string; detail: string }[] = [
  { id: 'optimistic', label: 'Base odds', detail: 'Scenario odds as estimated' },
  {
    id: 'stress',
    label: 'Stress test',
    detail: `${Math.round(STRESS_SHIFT * 100)} points of odds moved to each stock's bear case; crashes hit everything together`,
  },
];

function useSimWorker() {
  const ref = useRef<Worker | null>(null);
  const seq = useRef(0);
  const get = useCallback(() => {
    if (!ref.current) ref.current = new Worker(new URL('../lib/portfolio-sim.worker.ts', import.meta.url), { type: 'module' });
    return ref.current;
  }, []);
  useEffect(() => () => ref.current?.terminate(), []);
  /** Sends a request; a newer request supersedes older ones (their replies are ignored). */
  const run = useCallback(
    (req: Request, onMsg: (m: WorkerMsg) => void) => {
      const id = ++seq.current;
      const w = get();
      const handler = (e: MessageEvent<WorkerMsg>) => {
        if (e.data.id !== id) return;
        if (id !== seq.current) {
          w.removeEventListener('message', handler);
          return;
        }
        onMsg(e.data);
        if (e.data.type !== 'progress') w.removeEventListener('message', handler);
      };
      w.addEventListener('message', handler);
      w.postMessage({ ...req, id });
    },
    [get]
  );
  return run;
}

function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: 'good' | 'bad' }) {
  return (
    <div className="rounded-xl border border-border p-4">
      <p className="text-[11px] font-medium uppercase tracking-wider text-neutral-500">{label}</p>
      <p className={cn('mt-1 text-2xl font-semibold tracking-tight tabular-nums', tone === 'bad' ? 'text-red-700' : tone === 'good' ? 'text-emerald-700' : 'text-neutral-900')}>
        {value}
      </p>
      {sub && <p className="mt-0.5 text-[12px] text-neutral-500">{sub}</p>}
    </div>
  );
}

function FanChart({ fan }: { fan: FanPoint[] }) {
  const data = fan.map((p) => ({ year: p.year, band: [p.p10, p.p90] as [number, number], p50: p.p50, p10: p.p10, p90: p.p90, invested: p.invested }));
  const log = fan[0].p10 > 0;
  const last = data[data.length - 1];
  return (
    <div
      className="h-72 w-full"
      role="img"
      aria-label={`Portfolio value by year. After ${last.year} years: bottom 10% ${usd(last.p10)}, middle ${usd(last.p50)}, top 10% ${usd(last.p90)}.`}
    >
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={data} margin={{ top: 8, right: 8, bottom: 4, left: 0 }}>
          <CartesianGrid vertical={false} stroke="#e5e5e5" />
          <XAxis dataKey="year" tickFormatter={(v: number) => `Y${v}`} tick={{ fontSize: 12, fill: '#525252' }} tickLine={false} axisLine={{ stroke: '#d4d4d4' }} />
          <YAxis scale={log ? 'log' : 'linear'} domain={log ? ['auto', 'auto'] : [0, 'auto']} allowDataOverflow tickFormatter={(v: number) => usd(v)} tick={{ fontSize: 12, fill: '#525252' }} tickLine={false} axisLine={false} width={60} />
          <Line dataKey="invested" stroke="#a3a3a3" strokeDasharray="4 4" strokeWidth={1.5} dot={false} isAnimationActive={false} />
          <Tooltip
            formatter={(v: number | [number, number], name: string) =>
              Array.isArray(v) ? [`${usd(v[0])} to ${usd(v[1])}`, 'Bottom 10% to top 10%'] : [usd(v), name === 'p50' ? 'Middle' : name === 'invested' ? 'Put in' : name]
            }
            labelFormatter={(y: number) => `Year ${y}`}
            contentStyle={{ fontSize: 12, borderRadius: 8, borderColor: '#e5e5e5' }}
          />
          <Area dataKey="band" stroke="none" fill="#171717" fillOpacity={0.1} isAnimationActive={false} />
          <Line dataKey="p50" stroke="#171717" strokeWidth={2} dot={false} isAnimationActive={false} />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

export default function SimulatorPage() {
  useDocumentTitle('Portfolio Simulator · 3x Hunter');
  const run = useSimWorker();

  const [amount, setAmount] = useState(100000);
  const [weekly, setWeekly] = useState(0);
  const [years, setYears] = useState(10);
  const [mode, setMode] = useState<SimMode>('optimistic');
  const [rows, setRows] = useState<{ ticker: string; pct: number }[]>(() =>
    Object.entries(PRESETS[0].weights).map(([ticker, pct]) => ({ ticker, pct }))
  );
  const [result, setResult] = useState<Result | null>(null);
  const [busy, setBusy] = useState<null | 'eval' | 'opt'>(null);
  const [progress, setProgress] = useState(0);
  const [note, setNote] = useState<string | null>(null);

  const [maxStocks, setMaxStocks] = useState(7);
  const [floorPct, setFloorPct] = useState(103);
  const [onlyMine, setOnlyMine] = useState(false);

  const lastLogged = useRef(0);
  const total = rows.reduce((s, r) => s + (r.pct || 0), 0);
  const weights = useMemo(() => {
    const w: Weights = {};
    for (const r of rows) if (r.pct > 0) w[r.ticker] = (w[r.ticker] ?? 0) + r.pct;
    return w;
  }, [rows]);
  const key = JSON.stringify(weights);

  // Re-simulate whenever the mix or horizon changes (debounced).
  useEffect(() => {
    if (total !== 100 || amount + weekly <= 0) return;
    const t = setTimeout(() => {
      setBusy('eval');
      run({ type: 'evaluate', weights, years, amount, weekly }, (m) => {
        if (m.type === 'result') {
          setResult(m);
          // At most one "simulation run" per minute counts toward badges.
          if (Date.now() - lastLogged.current > 60_000) {
            lastLogged.current = Date.now();
            logActivity('simulation_run', { stocks: Object.keys(m.weights).length, years, weekly: weekly > 0 });
          }
        }
        if (m.type === 'error') setNote(`Simulation failed: ${m.message}`);
        if (m.type !== 'progress') setBusy(null);
      });
    }, 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, years, total, run, amount, weekly]);

  const optimize = () => {
    const allowed = onlyMine ? rows.map((r) => r.ticker) : undefined;
    setBusy('opt');
    setProgress(0);
    setNote(null);
    track('simulator_optimize', { maxStocks, floorPct, mode, onlyMine });
    run(
      {
        type: 'optimize',
        maxStocks,
        floor: floorPct / 100,
        years,
        mode,
        allowed,
        amount,
        weekly,
        starts: total === 100 ? [weights, ...PRESETS.map((p) => p.weights)] : PRESETS.map((p) => p.weights),
      },
      (m) => {
        if (m.type === 'progress') return setProgress(m.done / m.total);
        setBusy(null);
        if (m.type === 'nofit') return setNote(`No mix of up to ${maxStocks} stocks keeps the bottom 10% above ${floorPct}% of your money under these odds. Lower the floor or allow more stocks.`);
        if (m.type === 'error') return setNote(`Search failed: ${m.message}`);
        setResult(m);
        logActivity('best_mix_found', { stocks: Object.keys(m.weights).length, max: maxStocks });
        setRows(
          Object.entries(m.weights)
            .sort((a, b) => b[1] - a[1])
            .map(([ticker, pct]) => ({ ticker, pct }))
        );
        setNote(`Found by testing thousands of mixes in 5% steps on one batch of futures, then re-checked on ${(45000).toLocaleString()} different ones.`);
      }
    );
  };

  const [saveOpen, setSaveOpen] = useState(false);
  const { isPro, loading: planLoading } = usePlan();
  // Save/download what is on screen: the mix the shown results belong to.
  const resultWeights = result?.weights ?? weights;
  // With weekly-only plans, a saved portfolio starts with the first year of deposits.
  const saveAmount = amount > 0 ? amount : weekly * 52;
  const lines = useMixLines(resultWeights, saveAmount);
  const preset = PRESETS.find((p) => JSON.stringify(p.weights) === JSON.stringify(resultWeights));
  const mixName = `${preset ? preset.label : 'Simulator mix'} · ${usd(saveAmount)}`;
  const stale = result !== null && JSON.stringify(result.weights) !== key;

  const download = () => {
    if (!result) return;
    track('simulator_download', { stocks: lines.length });
    logActivity('simulator_download', { stocks: lines.length });
    const csv = mixCsv({
      amount,
      weekly,
      years,
      lines,
      results: [
        { label: 'Base odds', stats: result.optimistic.stats },
        { label: 'Stress test', stats: result.stress.stats },
      ],
      fan: result[mode].fan,
      fanLabel: mode === 'stress' ? 'stress test' : 'base odds',
    });
    downloadText(`3x-hunter-simulation-${new Date().toISOString().slice(0, 10)}.csv`, csv);
  };

  const [sharing, setSharing] = useState(false);
  const shareResult = async () => {
    if (!result) return;
    setSharing(true);
    try {
      const code = await getProgress().then((p) => p.code).catch(() => null);
      const st = result[mode].stats;
      const top = Object.entries(result.weights).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([t, p]) => `${t} ${p}%`).join(' · ');
      await shareCard({
        kind: 'simulator',
        kicker: `Portfolio Simulator · ${years} years`,
        title: weekly > 0 ? `If I invest ${usd(weekly)} a week${amount > 0 ? ` on top of ${usd(amount)}` : ''}…` : `If I invest ${usd(amount)}…`,
        big: usd(st.p50),
        bigLabel: `typical outcome in ${years} years (${usd(st.invested)} put in)`,
        lines: [`Bad case: ${usd(st.p10)} · Great case: ${usd(st.p90)}`, top, mode === 'stress' ? 'Stress-tested odds' : 'Base odds, 45,000 simulated futures'],
        invite: code ? inviteUrl(code) : undefined,
      });
    } finally {
      setSharing(false);
    }
  };

  const shown = result?.[mode];
  const other = result?.[mode === 'optimistic' ? 'stress' : 'optimistic'];
  const s = shown?.stats;

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <div className="space-y-2 pt-2">
        <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight text-neutral-900 sm:text-3xl">
          <Dices className="h-7 w-7" aria-hidden="true" />
          Portfolio Simulator
        </h1>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Build a mix of stocks and see the range of outcomes across 45,000 simulated futures: the bad case (bottom 10%), the typical case and the great
          case (top 10%). Or let the simulator search for the mix with the highest upside that still protects your downside.
        </p>
      </div>

      <div className="grid gap-6 lg:grid-cols-[1fr_1.15fr]">
        {/* Inputs */}
        <div className="space-y-6">
          <Card className="space-y-4 p-6">
            <div className="grid grid-cols-2 gap-4">
              <label className="block space-y-1.5">
                <span className="text-[12px] font-medium text-neutral-600">Amount</span>
                <Input
                  type="number"
                  inputMode="numeric"
                  min={0}
                  step={100}
                  value={amount}
                  onChange={(e) => setAmount(Math.max(0, Math.min(100_000_000, Number(e.target.value) || 0)))}
                />
              </label>
              <label className="block space-y-1.5">
                <span className="text-[12px] font-medium text-neutral-600">Add every week</span>
                <Input
                  type="number"
                  inputMode="numeric"
                  min={0}
                  step={5}
                  value={weekly}
                  onChange={(e) => setWeekly(Math.max(0, Math.min(100_000, Number(e.target.value) || 0)))}
                />
              </label>
              <label className="col-span-2 block space-y-1.5">
                <span className="flex justify-between text-[12px] font-medium text-neutral-600">
                  <span>Horizon</span>
                  <span className="text-neutral-900">{years} years</span>
                </span>
                <input type="range" min={5} max={15} value={years} onChange={(e) => setYears(Number(e.target.value))} className="w-full accent-neutral-900" />
              </label>
            </div>
            <div className="flex flex-wrap gap-2 text-[12px]">
              <span className="self-center text-neutral-500">Starting small?</span>
              {[
                { a: 0, w: 10, label: '$10 a week' },
                { a: 0, w: 25, label: '$25 a week' },
                { a: 500, w: 50, label: '$500 + $50 a week' },
                { a: 100000, w: 0, label: '$100k lump sum' },
              ].map((o) => (
                <button
                  key={o.label}
                  type="button"
                  onClick={() => {
                    setAmount(o.a);
                    setWeekly(o.w);
                  }}
                  className={cn('rounded-full border px-3 py-1 font-medium', amount === o.a && weekly === o.w ? 'border-neutral-900 bg-neutral-900 text-white' : 'border-border text-neutral-700 hover:border-neutral-400')}
                >
                  {o.label}
                </button>
              ))}
            </div>

            <div className="space-y-2">
              <span className="text-[12px] font-medium text-neutral-600">Start from</span>
              <div className="flex flex-wrap gap-2">
                {PRESETS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    title={p.detail}
                    onClick={() => {
                      setRows(Object.entries(p.weights).map(([ticker, pct]) => ({ ticker, pct })));
                      setNote(null);
                    }}
                    className={cn('rounded-lg border px-3 py-1.5 text-[13px] font-medium', key === JSON.stringify(p.weights) ? 'border-neutral-900 bg-neutral-900 text-white' : 'border-border text-neutral-700 hover:border-neutral-400')}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-baseline justify-between">
                <span className="text-[12px] font-medium text-neutral-600">Your mix</span>
                <span className={cn('text-[12px] font-semibold tabular-nums', total === 100 ? 'text-emerald-700' : 'text-red-700')}>
                  {total}% {total !== 100 && `(must total 100%)`}
                </span>
              </div>
              <ul className="space-y-2">
                {rows.map((r, i) => (
                  <li key={i} className="flex items-center gap-2">
                    <select
                      aria-label="Stock"
                      value={r.ticker}
                      onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, ticker: e.target.value } : x)))}
                      className="h-10 min-w-0 flex-1 rounded-md border border-input bg-secondary/50 px-2 text-sm"
                    >
                      {UNIVERSE.map((u) => (
                        <option key={u.ticker} value={u.ticker}>
                          {u.ticker} · {u.name}
                        </option>
                      ))}
                    </select>
                    <div className="relative w-24">
                      <Input
                        aria-label={`${r.ticker} weight in percent`}
                        type="number"
                        inputMode="numeric"
                        min={0}
                        max={100}
                        step={5}
                        value={r.pct}
                        onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, pct: Math.max(0, Math.min(100, Math.round(Number(e.target.value) || 0))) } : x)))}
                        className="pr-7 text-right tabular-nums"
                      />
                      <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-sm text-neutral-500">%</span>
                    </div>
                    <button
                      type="button"
                      aria-label={`Remove ${r.ticker}`}
                      onClick={() => setRows(rows.filter((_, j) => j !== i))}
                      className="rounded-md p-2 text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </li>
                ))}
              </ul>
              <button
                type="button"
                onClick={() => {
                  const next = TICKERS.find((t) => !rows.some((r) => r.ticker === t)) ?? TICKERS[0];
                  setRows([...rows, { ticker: next, pct: Math.max(0, 100 - total) }]);
                }}
                className="flex items-center gap-1.5 text-[13px] font-medium text-neutral-700 hover:text-neutral-900"
              >
                <Plus className="h-4 w-4" aria-hidden="true" /> Add a stock
              </button>
            </div>
          </Card>

          <Card className="space-y-4 p-6">
            <h2 className="flex items-center gap-2 text-[15px] font-semibold text-neutral-900">
              <Sparkles className="h-4 w-4" aria-hidden="true" /> Find the best mix
            </h2>
            <p className="text-[13px] text-neutral-600">
              Searches for the mix with the highest top 10% while the bottom 10% stays above your floor, using the {mode === 'stress' ? 'stress-test' : 'base'} odds.
            </p>
            <div className="grid grid-cols-2 gap-4">
              <label className="block space-y-1.5">
                <span className="text-[12px] font-medium text-neutral-600">Up to</span>
                <select value={maxStocks} onChange={(e) => setMaxStocks(Number(e.target.value))} className="h-10 w-full rounded-md border border-input bg-secondary/50 px-2 text-sm">
                  {[3, 4, 5, 6, 7, 8, 10, 12].map((n) => (
                    <option key={n} value={n}>
                      {n} stocks
                    </option>
                  ))}
                </select>
              </label>
              <label className="block space-y-1.5">
                <span className="text-[12px] font-medium text-neutral-600">Bottom 10% at least</span>
                <select value={floorPct} onChange={(e) => setFloorPct(Number(e.target.value))} className="h-10 w-full rounded-md border border-input bg-secondary/50 px-2 text-sm">
                  {[50, 75, 90, 100, 103, 110, 125, 150].map((n) => (
                    <option key={n} value={n}>
                      {usd((amount * n) / 100)} ({n}%)
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label className="flex items-center gap-2 text-[13px] text-neutral-700">
              <input type="checkbox" checked={onlyMine} onChange={(e) => setOnlyMine(e.target.checked)} className="accent-neutral-900" />
              Only use the stocks already in my mix
            </label>
            <button
              type="button"
              onClick={optimize}
              disabled={busy === 'opt'}
              className="flex w-full items-center justify-center gap-2 rounded-lg bg-neutral-900 px-4 py-2.5 text-[14px] font-semibold text-white hover:bg-neutral-800 disabled:opacity-60"
            >
              {busy === 'opt' ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Searching… {Math.round(progress * 100)}%
                </>
              ) : (
                'Find best mix'
              )}
            </button>
          </Card>
        </div>

        {/* Results */}
        <div className="space-y-6">
          <Card className="space-y-4 p-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-[15px] font-semibold text-neutral-900">
                {amount > 0 && usd(amount)}
                {amount > 0 && weekly > 0 && ' + '}
                {weekly > 0 && `${usd(weekly)} a week`} after {years} years
              </h2>
              <div className="flex rounded-lg border border-border p-0.5" role="tablist" aria-label="Odds">
                {MODES.map((m) => (
                  <button
                    key={m.id}
                    role="tab"
                    aria-selected={mode === m.id}
                    title={m.detail}
                    type="button"
                    onClick={() => setMode(m.id)}
                    className={cn('rounded-md px-3 py-1 text-[13px] font-medium', mode === m.id ? 'bg-neutral-900 text-white' : 'text-neutral-600 hover:text-neutral-900')}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>

            {note && <p className="rounded-lg bg-neutral-50 px-3 py-2 text-[13px] text-neutral-700">{note}</p>}

            {!s ? (
              <div className="flex h-72 items-center justify-center text-[13px] text-neutral-500">
                {total !== 100 ? 'Make your mix total 100% to simulate.' : <Loader2 className="h-5 w-5 animate-spin" aria-label="Simulating" />}
              </div>
            ) : (
              <div className={cn('space-y-4 transition-opacity', busy === 'eval' && 'opacity-60')}>
                <div className="grid grid-cols-3 gap-3">
                  <Stat
                    label="Bottom 10%"
                    value={usd(s.p10)}
                    tone={s.p10 < s.invested ? 'bad' : 'good'}
                    sub={`${s.p10 >= s.invested ? '+' : ''}${Math.round((s.p10 / s.invested - 1) * 100)}%`}
                  />
                  <Stat label="Middle" value={usd(s.p50)} sub={`${(s.p50 / s.invested).toFixed(1)}x what you put in`} />
                  <Stat label="Top 10%" value={usd(s.p90)} sub={`${(s.p90 / s.invested).toFixed(1)}x what you put in`} />
                </div>
                <div className="grid grid-cols-2 gap-3 text-[13px]">
                  <p className="rounded-lg bg-neutral-50 px-3 py-2">
                    <span className="font-semibold tabular-nums text-neutral-900">{pct(s.loss)}</span> <span className="text-neutral-600">chance of ending below the {usd(s.invested)} you put in</span>
                  </p>
                  <p className="rounded-lg bg-neutral-50 px-3 py-2">
                    <span className="font-semibold tabular-nums text-neutral-900">{pct(s.tenX)}</span> <span className="text-neutral-600">chance of reaching {usd(s.invested * 10)} (10x)</span>
                  </p>
                </div>
                <FanChart fan={shown.fan} />
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      track('simulator_save_open', { stocks: lines.length });
                      setSaveOpen(true);
                    }}
                    disabled={stale || busy !== null}
                    className="flex items-center gap-1.5 rounded-lg bg-neutral-900 px-3 py-2 text-[13px] font-semibold text-white hover:bg-neutral-800 disabled:opacity-50"
                  >
                    <FolderPlus className="h-4 w-4" aria-hidden="true" /> Save to portfolio{!isPro && !planLoading && <span className="ml-1 rounded bg-white/20 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider">Pro</span>}
                  </button>
                  <button
                    type="button"
                    onClick={download}
                    disabled={stale || busy !== null}
                    className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-[13px] font-semibold text-neutral-800 hover:border-neutral-400 disabled:opacity-50"
                  >
                    <Download className="h-4 w-4" aria-hidden="true" /> Download (CSV)
                  </button>
                  <button
                    type="button"
                    onClick={() => void shareResult()}
                    disabled={stale || busy !== null || sharing}
                    className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-[13px] font-semibold text-neutral-800 hover:border-neutral-400 disabled:opacity-50"
                  >
                    <Share2 className="h-4 w-4" aria-hidden="true" /> {sharing ? 'Making card…' : 'Share'}
                  </button>
                </div>
                <p className="text-[12px] text-neutral-500">
                  Line: middle outcome. Shaded: bottom 10% to top 10%. Dashed: what you put in.{weekly > 0 && ' Deposits are added at the start of each year.'}
                  {other && (
                    <>
                      {' '}
                      Under {mode === 'optimistic' ? 'the stress test' : 'the base odds'} this mix gives {usd(other.stats.p10)} / {usd(other.stats.p50)} / {usd(other.stats.p90)}.
                    </>
                  )}
                </p>
              </div>
            )}
          </Card>
        </div>
      </div>

      {result && (
        <SaveMixDialog
          open={saveOpen}
          onOpenChange={setSaveOpen}
          lines={lines}
          defaultName={mixName}
          summary={`Simulated ${years}-year range for this mix: ${usd(result.optimistic.stats.p10)} / ${usd(result.optimistic.stats.p50)} / ${usd(result.optimistic.stats.p90)} (base odds).`}
        />
      )}

      <Card className="space-y-3 p-6 text-[14px] leading-relaxed text-neutral-700">
        <h2 className="text-[15px] font-semibold text-neutral-900">How the simulation works</h2>
        <ol className="list-decimal space-y-1.5 pl-5">
          <li>Every stock has four possible {years}-year paths (bear, base, bull, moon), each with an annual growth rate and odds.</li>
          <li>
            In each simulated future, one market roll and one sector roll push related stocks toward the same scenario, so a bad market drags
            everything down together.
          </li>
          <li>Year-to-year swings are added, sized by each stock&apos;s volatility and shrinking 15% a year as companies mature.</li>
          <li>Your mix is bought once and held; no rebalancing, taxes or fees. Results are the 10th, 50th and 90th percentile of 45,000 futures.</li>
          <li>
            The best-mix search moves 5% at a time between stocks on one batch of futures, then every number shown is re-checked on a different batch it
            never saw.
          </li>
        </ol>
        <p>
          <strong className="text-neutral-900">Limits.</strong> The scenario odds are estimates, last updated {ASSUMPTIONS_UPDATED}, from earnings, analyst
          targets and news. They drive the answer more than anything else, and the search will favour whichever stocks they treat most generously. The
          base odds assume speculative stocks mostly move on their own; real sell-offs hit them together. Check the stress test before trusting any mix.
        </p>
        <details className="group">
          <summary className="cursor-pointer text-[13px] font-medium text-neutral-900">See every stock&apos;s scenarios ({mode === 'stress' ? 'stress test' : 'base odds'})</summary>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[560px] text-[12px] tabular-nums">
              <thead className="text-left text-neutral-500">
                <tr>
                  <th className="py-1.5 pr-3 font-medium">Stock</th>
                  <th className="py-1.5 pr-3 font-medium">Bear</th>
                  <th className="py-1.5 pr-3 font-medium">Base</th>
                  <th className="py-1.5 pr-3 font-medium">Bull</th>
                  <th className="py-1.5 pr-3 font-medium">Moon</th>
                  <th className="py-1.5 font-medium">Volatility</th>
                </tr>
              </thead>
              <tbody>
                {UNIVERSE.map((u) => (
                  <tr key={u.ticker} className={cn('border-t border-border', weights[u.ticker] && 'bg-neutral-50 font-medium')}>
                    <td className="py-1.5 pr-3">
                      {u.ticker} <span className="text-neutral-500">{byTicker[u.ticker].name}</span>
                    </td>
                    {regimesFor(u, mode).map(([g, p], i) => (
                      <td key={i} className="py-1.5 pr-3">
                        {g >= 0 ? '+' : ''}
                        {Math.round(g * 100)}%/yr <span className="text-neutral-500">({Math.round(p * 100)}%)</span>
                      </td>
                    ))}
                    <td className="py-1.5">{Math.round(u.vol * 100)}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
        <p className="text-[12px] text-neutral-500">Educational simulation, not investment advice. Past patterns and estimated odds do not guarantee future results.</p>
      </Card>
    </div>
  );
}
