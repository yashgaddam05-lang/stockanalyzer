import { useEffect, useState } from 'react';
import { TrendingUp } from 'lucide-react';
import { getGrowthAdmin } from '@/lib/api';
import type { GrowthAdminStats } from '@/lib/api';
import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';

const FUNNEL: [string, string][] = [
  ['visit', 'Opened the app'],
  ['simulation_run', 'Ran a simulation'],
  ['best_mix_found', 'Used best-mix search'],
  ['league_joined', 'Joined a league'],
  ['league_created', 'Started a league'],
  ['card_shared', 'Shared a card'],
  ['invite_copied', 'Copied an invite link'],
  ['simulator_saved', 'Saved a mix (Pro)'],
  ['simulator_download', 'Downloaded a CSV'],
];

/** Admin-only growth funnel: who did what in the last 30 days, invites, leagues and schools. */
export function GrowthAdmin() {
  const [s, setS] = useState<GrowthAdminStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    getGrowthAdmin()
      .then(setS)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : 'Could not load growth stats.'));
  }, []);
  if (error) return <p className="text-[13px] text-red-700">{error}</p>;
  if (!s) return <Skeleton className="h-64 w-full" />;
  const top = Math.max(1, s.funnel.visit ?? 0);
  return (
    <Card className="space-y-6 p-5">
      <h2 className="flex items-center gap-2 text-lg font-semibold tracking-tight text-neutral-900">
        <TrendingUp className="h-5 w-5" aria-hidden="true" /> Growth (last 30 days)
      </h2>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {[
          ['Active 7 days', s.active7],
          ['Active 30 days', s.active30],
          ['Friends invited', `${s.referrals.total} (${s.referrals.last30} new)`],
          ['League players', `${s.leagues.players} in ${s.leagues.active} live`],
        ].map(([k, v]) => (
          <div key={k as string} className="rounded-lg border border-border p-3">
            <p className="text-[11px] font-medium uppercase tracking-wider text-neutral-500">{k}</p>
            <p className="text-xl font-bold tabular-nums text-neutral-900">{v}</p>
          </div>
        ))}
      </div>
      <div className="space-y-2">
        <p className="text-[13px] font-semibold text-neutral-900">Funnel: people who did each thing</p>
        {FUNNEL.map(([k, label]) => {
          const n = s.funnel[k] ?? 0;
          return (
            <div key={k} className="grid grid-cols-[180px_1fr_60px] items-center gap-3 text-[13px]">
              <span className="text-neutral-600">{label}</span>
              <span className="h-2 overflow-hidden rounded-full bg-neutral-100">
                <span className="block h-full bg-neutral-900" style={{ width: `${Math.min(100, (n / top) * 100)}%` }} />
              </span>
              <span className="text-right tabular-nums text-neutral-900">{n}</span>
            </div>
          );
        })}
      </div>
      <div className="grid gap-6 md:grid-cols-3">
        <div className="space-y-2 text-[13px]">
          <p className="font-semibold text-neutral-900">Top inviters</p>
          {s.topReferrers.length === 0 ? <p className="text-neutral-500">None yet.</p> : s.topReferrers.map((r) => (
            <p key={r.code} className="flex justify-between"><span className="font-mono">{r.code}</span><span className="tabular-nums">{r.invites}</span></p>
          ))}
          <p className="text-[12px] text-neutral-500">{s.referrals.viaLeague} of {s.referrals.total} came through a league link.</p>
        </div>
        <div className="space-y-2 text-[13px]">
          <p className="font-semibold text-neutral-900">Biggest leagues</p>
          {s.leagues.biggest.length === 0 ? <p className="text-neutral-500">None yet.</p> : s.leagues.biggest.map((l) => (
            <p key={`${l.name}-${l.school}`} className="flex justify-between gap-2"><span className="truncate">{l.name}{l.school ? ` · ${l.school}` : ''}</span><span className="tabular-nums">{l.players}</span></p>
          ))}
        </div>
        <div className="space-y-2 text-[13px]">
          <p className="font-semibold text-neutral-900">Top schools</p>
          {s.topSchools.length === 0 ? <p className="text-neutral-500">None yet.</p> : s.topSchools.map((t) => (
            <p key={t.school} className="flex justify-between gap-2"><span className="truncate">{t.school}</span><span className="tabular-nums">{t.players}</span></p>
          ))}
        </div>
      </div>
    </Card>
  );
}
