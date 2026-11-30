import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Loader2, X } from 'lucide-react';
import { createPortfolio, getPortfolios, importPositions } from '@/lib/api';
import type { PortfolioWithPositions } from '@/lib/supabase';
import { Dialog, DialogBody, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { MixLine } from '@/components/simulator/mix-lines';
import { usePlan } from '@/components/billing/usePlan';
import { track } from '@/lib/analytics';
import { logActivity } from '@/lib/api';

const money = (v: number) => `$${v.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;

type Load = { state: 'loading' } | { state: 'ready'; portfolios: PortfolioWithPositions[] } | { state: 'error'; message: string };

export function SaveMixDialog({
  open,
  onOpenChange,
  lines,
  defaultName,
  summary,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  lines: MixLine[];
  defaultName: string;
  summary: string;
}) {
  const { isPro, loading: planLoading } = usePlan();
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [target, setTarget] = useState<string>('new');
  const [name, setName] = useState(defaultName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ saved: number; skipped: string[]; portfolio: string } | null>(null);

  useEffect(() => {
    if (!open) return;
    setDone(null);
    setError(null);
    setName(defaultName);
    setTarget('new');
    setLoad({ state: 'loading' });
    getPortfolios()
      .then((r) => setLoad({ state: 'ready', portfolios: r.portfolios.filter((p) => p.source !== 'brokerage') }))
      .catch((e: unknown) => setLoad({ state: 'error', message: e instanceof Error ? e.message : 'Could not load your portfolios.' }));
  }, [open, defaultName]);

  const priced = lines.filter((l) => l.shares !== null);
  const unpriced = lines.filter((l) => l.shares === null);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      let id = target;
      let label = '';
      if (target === 'new') {
        const n = name.trim().slice(0, 60);
        if (!n) throw new Error('Give the portfolio a name.');
        const p = await createPortfolio(n);
        id = p.id;
        label = p.name;
      } else if (load.state === 'ready') {
        label = load.portfolios.find((p) => p.id === target)?.name ?? '';
      }
      const today = new Date().toISOString().slice(0, 10);
      const res = await importPositions(
        id,
        priced.map((l) => ({ ticker: l.ticker, shares: l.shares as number, cost_basis: l.price as number, opened_at: today }))
      );
      if (res.positions.length > 0) logActivity('simulator_saved', { positions: res.positions.length });
      setDone({
        saved: res.positions.length,
        skipped: [...unpriced.map((l) => `${l.ticker}: no live price`), ...res.skipped.map((s) => `${s.ticker}: ${s.reason}`)],
        portfolio: label,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Saving failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent className="max-w-lg">
        <DialogHeader className="relative pr-12">
          <DialogTitle>Save mix to a portfolio</DialogTitle>
          <DialogDescription>Adds each stock as a simulated position at today&apos;s last refreshed price, so you can track how the mix actually does.</DialogDescription>
          <DialogClose asChild>
            <Button variant="ghost" size="icon" className="absolute right-4 top-4 h-8 w-8" aria-label="Close dialog">
              <X className="h-4 w-4" aria-hidden="true" />
            </Button>
          </DialogClose>
        </DialogHeader>
        <DialogBody className="space-y-4">
          {done ? (
            <div className="space-y-3 text-[14px] text-neutral-700">
              <p>
                Saved <strong className="text-neutral-900">{done.saved}</strong> position{done.saved === 1 ? '' : 's'}
                {done.portfolio && (
                  <>
                    {' '}
                    to <strong className="text-neutral-900">{done.portfolio}</strong>
                  </>
                )}
                .
              </p>
              {done.skipped.length > 0 && (
                <ul className="list-disc space-y-0.5 pl-5 text-[13px] text-amber-800">
                  {done.skipped.map((s) => (
                    <li key={s}>{s}</li>
                  ))}
                </ul>
              )}
            </div>
          ) : (
            <>
              {load.state === 'loading' ? (
                <div className="flex h-10 items-center text-[13px] text-neutral-500">
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" /> Loading your portfolios…
                </div>
              ) : load.state === 'error' ? (
                <p role="alert" className="text-[13px] text-red-700">
                  {load.message}
                </p>
              ) : (
                <label className="block space-y-1.5">
                  <span className="text-[12px] font-medium text-neutral-600">Save to</span>
                  <select value={target} onChange={(e) => setTarget(e.target.value)} className="h-10 w-full rounded-md border border-input bg-secondary/50 px-2 text-sm">
                    <option value="new">New portfolio</option>
                    {load.portfolios.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.positions.length} positions)
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {target === 'new' && (
                <label className="block space-y-1.5">
                  <span className="text-[12px] font-medium text-neutral-600">Portfolio name</span>
                  <Input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
                </label>
              )}
              <div className="overflow-hidden rounded-lg border border-border">
                <table className="w-full text-[12px] tabular-nums">
                  <thead className="bg-neutral-50 text-left text-neutral-500">
                    <tr>
                      <th className="px-3 py-1.5 font-medium">Stock</th>
                      <th className="px-3 py-1.5 text-right font-medium">Amount</th>
                      <th className="px-3 py-1.5 text-right font-medium">Price</th>
                      <th className="px-3 py-1.5 text-right font-medium">Shares</th>
                    </tr>
                  </thead>
                  <tbody>
                    {lines.map((l) => (
                      <tr key={l.ticker} className="border-t border-border">
                        <td className="px-3 py-1.5 font-medium text-neutral-900">
                          {l.ticker} <span className="font-normal text-neutral-500">{l.pct}%</span>
                        </td>
                        <td className="px-3 py-1.5 text-right">{money(l.dollars)}</td>
                        <td className="px-3 py-1.5 text-right">{l.price ? money(l.price) : '—'}</td>
                        <td className="px-3 py-1.5 text-right">{l.shares ?? <span className="text-amber-700">no price</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="text-[12px] text-neutral-500">{summary} Simulated positions only: nothing is bought, and no brokerage is involved.</p>
              {error && (
                <p role="alert" className="text-[13px] text-red-700">
                  {error}
                </p>
              )}
            </>
          )}
        </DialogBody>
        <DialogFooter>
          {done ? (
            <>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                Close
              </Button>
              <Button asChild>
                <Link to="/app/portfolios">Open portfolios</Link>
              </Button>
            </>
          ) : !planLoading && !isPro ? (
            <div className="flex w-full flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-[13px] text-neutral-600">Saving simulated mixes to portfolios is part of Pro.</p>
              <Button asChild onClick={() => track('simulator_save_upgrade_click')}>
                <Link to="/app/billing">Upgrade to Pro</Link>
              </Button>
            </div>
          ) : (
            <Button onClick={() => void save()} disabled={busy || planLoading || load.state !== 'ready' || priced.length === 0}>
              {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
              Save {priced.length} position{priced.length === 1 ? '' : 's'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
