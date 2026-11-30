import type { FanPoint, SimStats } from '@/lib/portfolio-sim';
import type { MixLine } from '@/components/simulator/mix-lines';

const cell = (v: string | number) => {
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const row = (...v: (string | number)[]) => v.map(cell).join(',');

/** One CSV a user can open in Excel or Sheets: settings, holdings, results under both odds, year by year. */
export function mixCsv(opts: {
  amount: number;
  weekly: number;
  years: number;
  lines: MixLine[];
  results: { label: string; stats: SimStats }[];
  fan: FanPoint[];
  fanLabel: string;
}): string {
  const { amount, weekly, years, lines, results, fan, fanLabel } = opts;
  const out: string[] = [];
  out.push(row('3x Hunter Portfolio Simulator'));
  out.push(row('Generated', new Date().toISOString().slice(0, 10)));
  out.push(row('Starting amount', amount), row('Added every week', weekly), row('Horizon (years)', years), '');
  out.push(row('Ticker', 'Weight %', 'Amount', 'Shares', 'Cost per share'));
  for (const l of lines) out.push(row(l.ticker, l.pct, l.dollars.toFixed(2), l.shares ?? '', l.price?.toFixed(2) ?? ''));
  out.push('', row('Odds', 'Bottom 10%', 'Middle', 'Top 10%', 'Chance of loss', 'Chance of 10x', 'Futures'));
  for (const r of results)
    out.push(
      row(
        r.label,
        Math.round(r.stats.p10),
        Math.round(r.stats.p50),
        Math.round(r.stats.p90),
        `${(r.stats.loss * 100).toFixed(1)}%`,
        `${(r.stats.tenX * 100).toFixed(1)}%`,
        r.stats.paths
      )
    );
  out.push('', row(`Year by year (${fanLabel})`, 'Put in', 'Bottom 10%', 'Middle', 'Top 10%'));
  for (const p of fan) out.push(row(p.year, Math.round(p.invested), Math.round(p.p10), Math.round(p.p50), Math.round(p.p90)));
  out.push('', row('Educational simulation, not investment advice. Scenario odds are estimates.'));
  return out.join('\n');
}

export function downloadText(filename: string, text: string, type = 'text/csv') {
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
