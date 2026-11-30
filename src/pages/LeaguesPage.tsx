import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Check, Copy, Loader2, Plus, Share2, Trophy, X } from 'lucide-react';
import { createLeague, getLeague, getMyLeagues, joinLeague, leaveLeague, logActivity } from '@/lib/api';
import type { LeagueDetail, MyLeague } from '@/lib/api';
import { useStocks } from '@/components/data/StocksProvider';
import { useDocumentTitle } from '@/components/marketing/useDocumentTitle';
import { shareCard } from '@/components/growth/share-card';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

const pct = (v: number) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}%`;
const usd = (v: number) => `$${Math.round(v).toLocaleString()}`;
const daysLeft = (iso: string) => Math.max(0, Math.ceil((Date.parse(iso) - Date.now()) / 86400_000));
const leagueLink = (code: string) => `${window.location.origin}/app/leagues?join=${code}`;
const NAME_KEY = 'tx_league_name';

function storedName(): string {
  try {
    return localStorage.getItem(NAME_KEY) ?? '';
  } catch {
    return '';
  }
}

function PickPicker({ picks, setPicks, max }: { picks: string[]; setPicks: (p: string[]) => void; max: number }) {
  const { stocks } = useStocks();
  const [q, setQ] = useState('');
  const matches = useMemo(() => {
    const s = q.trim().toUpperCase();
    if (!s) return [];
    return stocks
      .filter((x) => x.current_price > 0 && !picks.includes(x.ticker) && (x.ticker.startsWith(s) || x.company_name?.toUpperCase().includes(s)))
      .sort((a, b) => Number(b.ticker === s) - Number(a.ticker === s) || Number(b.ticker.startsWith(s)) - Number(a.ticker.startsWith(s)))
      .slice(0, 6);
  }, [q, stocks, picks]);
  return (
    <div className="space-y-2">
      <span className="text-[12px] font-medium text-neutral-600">
        Your picks ({picks.length} of {max}) · equal weight
      </span>
      {picks.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {picks.map((t) => (
            <span key={t} className="flex items-center gap-1 rounded-full bg-neutral-900 py-1 pl-3 pr-1.5 text-[13px] font-semibold text-white">
              {t}
              <button type="button" aria-label={`Remove ${t}`} onClick={() => setPicks(picks.filter((p) => p !== t))} className="rounded-full p-0.5 hover:bg-white/20">
                <X className="h-3.5 w-3.5" />
              </button>
            </span>
          ))}
        </div>
      )}
      {picks.length < max && (
        <div className="relative">
          <Input placeholder="Search a stock, e.g. NVDA or Apple" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search stocks to pick" />
          {matches.length > 0 && (
            <ul className="absolute z-10 mt-1 w-full overflow-hidden rounded-lg border border-border bg-white shadow-lg">
              {matches.map((m) => (
                <li key={m.ticker}>
                  <button
                    type="button"
                    onClick={() => {
                      setPicks([...picks, m.ticker]);
                      setQ('');
                    }}
                    className="flex w-full items-center justify-between px-3 py-2 text-left text-[13px] hover:bg-neutral-50"
                  >
                    <span>
                      <strong>{m.ticker}</strong> <span className="text-neutral-500">{m.company_name}</span>
                    </span>
                    <span className="tabular-nums text-neutral-600">${m.current_price.toFixed(2)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function CreateOrJoin({ onDone, initialCode }: { onDone: (d: LeagueDetail) => void; initialCode: string | null }) {
  const [mode, setMode] = useState<'join' | 'create'>(initialCode ? 'join' : 'join');
  const [code, setCode] = useState(initialCode ?? '');
  const [name, setName] = useState('');
  const [school, setSchool] = useState('');
  const [days, setDays] = useState(30);
  const [maxPicks, setMaxPicks] = useState(5);
  const [displayName, setDisplayName] = useState(storedName);
  const [picks, setPicks] = useState<string[]>([]);
  const [preview, setPreview] = useState<LeagueDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const c = code.trim().toUpperCase();
    setPreview(null);
    if (mode !== 'join' || !/^[A-Z0-9]{6}$/.test(c)) return;
    getLeague(c)
      .then((d) => {
        setPreview(d);
        if (d.me) onDone(d);
      })
      .catch(() => setPreview(null));
  }, [code, mode, onDone]);

  const max = mode === 'join' ? preview?.league.maxPicks ?? 5 : maxPicks;

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      try {
        localStorage.setItem(NAME_KEY, displayName.trim());
      } catch {
        /* ignore */
      }
      const d =
        mode === 'create'
          ? await createLeague({ name: name.trim(), school: school.trim() || undefined, days, maxPicks, displayName: displayName.trim(), picks })
          : await joinLeague(code.trim().toUpperCase(), displayName.trim(), picks);
      onDone(d);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="space-y-4 p-6">
      <div className="flex rounded-lg border border-border p-0.5" role="tablist">
        {(['join', 'create'] as const).map((m) => (
          <button
            key={m}
            role="tab"
            aria-selected={mode === m}
            type="button"
            onClick={() => setMode(m)}
            className={cn('flex-1 rounded-md px-3 py-1.5 text-[13px] font-semibold', mode === m ? 'bg-neutral-900 text-white' : 'text-neutral-600')}
          >
            {m === 'join' ? 'Join with a code' : 'Start a league'}
          </button>
        ))}
      </div>

      {mode === 'join' ? (
        <label className="block space-y-1.5">
          <span className="text-[12px] font-medium text-neutral-600">League code</span>
          <Input value={code} maxLength={6} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="e.g. K7Q2PX" className="font-mono uppercase tracking-widest" />
          {preview && (
            <span className="block text-[13px] text-neutral-700">
              <strong>{preview.league.name}</strong>
              {preview.league.school && ` · ${preview.league.school}`} · {preview.league.players} players · {preview.league.ended ? 'ended' : `${daysLeft(preview.league.endsAt)} days left`}
            </span>
          )}
        </label>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block space-y-1.5 sm:col-span-2">
            <span className="text-[12px] font-medium text-neutral-600">League name</span>
            <Input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="e.g. Econ Club Fall Cup" />
          </label>
          <label className="block space-y-1.5 sm:col-span-2">
            <span className="text-[12px] font-medium text-neutral-600">School or group (optional)</span>
            <Input value={school} maxLength={80} onChange={(e) => setSchool(e.target.value)} placeholder="e.g. UT Austin" />
          </label>
          <label className="block space-y-1.5">
            <span className="text-[12px] font-medium text-neutral-600">Length</span>
            <select value={days} onChange={(e) => setDays(Number(e.target.value))} className="h-10 w-full rounded-md border border-input bg-secondary/50 px-2 text-sm">
              {[7, 14, 30, 60, 90, 180].map((d) => (
                <option key={d} value={d}>
                  {d} days
                </option>
              ))}
            </select>
          </label>
          <label className="block space-y-1.5">
            <span className="text-[12px] font-medium text-neutral-600">Picks per player</span>
            <select value={maxPicks} onChange={(e) => setMaxPicks(Number(e.target.value))} className="h-10 w-full rounded-md border border-input bg-secondary/50 px-2 text-sm">
              {[1, 3, 5, 10].map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}

      <label className="block space-y-1.5">
        <span className="text-[12px] font-medium text-neutral-600">Name on the leaderboard</span>
        <Input value={displayName} maxLength={30} onChange={(e) => setDisplayName(e.target.value)} placeholder="Nickname is fine" />
      </label>

      <PickPicker picks={picks} setPicks={setPicks} max={max} />

      {error && (
        <p role="alert" className="text-[13px] text-red-700">
          {error}
        </p>
      )}
      <button
        type="button"
        onClick={() => void submit()}
        disabled={busy || picks.length === 0 || displayName.trim().length < 2 || (mode === 'create' ? name.trim().length < 2 : !preview)}
        className="flex w-full items-center justify-center gap-2 rounded-lg bg-neutral-900 px-4 py-2.5 text-[14px] font-semibold text-white hover:bg-neutral-800 disabled:opacity-50"
      >
        {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
        {mode === 'create' ? 'Start league' : 'Join league'}
      </button>
      <p className="text-[12px] text-neutral-500">Everyone starts with $10,000 of virtual money split equally across their picks at today&apos;s price. Highest return when the league ends wins. No real money.</p>
    </Card>
  );
}

function LeagueView({ detail, onBack, onLeft }: { detail: LeagueDetail; onBack: () => void; onLeft: () => void }) {
  const { league, me, standings } = detail;
  const [copied, setCopied] = useState(false);
  const [sharing, setSharing] = useState(false);
  const link = leagueLink(league.code);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      logActivity('invite_copied', { from: 'league' });
      setTimeout(() => setCopied(false), 2000);
    } catch {
      window.prompt('Copy the league link', link);
    }
  };

  const share = async () => {
    if (!me) return;
    setSharing(true);
    try {
      const best = [...me.picks].sort((a, b) => b.ret - a.ret)[0];
      await shareCard({
        kind: 'league',
        kicker: `Campus League${league.school ? ` · ${league.school}` : ''}`,
        title: `I'm #${me.rank} of ${league.players} in ${league.name}`,
        big: pct(me.ret),
        bigLabel: `${usd(me.value)} from $${league.startingCash.toLocaleString()} virtual`,
        lines: [`Picks: ${me.picks.map((p) => p.ticker).join(', ')}`, best ? `Best pick: ${best.ticker} ${pct(best.ret)}` : '', league.ended ? 'Final standings' : `${daysLeft(league.endsAt)} days left`].filter(Boolean),
        invite: `${link.replace(/^https?:\/\//, '')}`,
      });
    } finally {
      setSharing(false);
    }
  };

  return (
    <div className="space-y-6">
      <button type="button" onClick={onBack} className="flex items-center gap-1.5 text-[13px] font-medium text-neutral-600 hover:text-neutral-900">
        <ArrowLeft className="h-4 w-4" aria-hidden="true" /> All leagues
      </button>
      <Card className="space-y-4 p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="text-xl font-semibold tracking-tight text-neutral-900">{league.name}</h2>
            <p className="text-[13px] text-neutral-600">
              {league.school && `${league.school} · `}
              {league.players} players · {league.ended ? 'Ended' : `${daysLeft(league.endsAt)} days left`} · code <span className="font-mono font-semibold tracking-widest">{league.code}</span>
            </p>
          </div>
          {me && (
            <div className="text-right">
              <p className="text-[12px] uppercase tracking-wider text-neutral-500">Your rank</p>
              <p className="text-3xl font-semibold tabular-nums text-neutral-900">
                #{me.rank} <span className={cn('text-lg', me.ret >= 0 ? 'text-emerald-700' : 'text-red-700')}>{pct(me.ret)}</span>
              </p>
            </div>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => void copy()} className="flex items-center gap-1.5 rounded-lg bg-neutral-900 px-3 py-2 text-[13px] font-semibold text-white hover:bg-neutral-800">
            {copied ? <Check className="h-4 w-4" aria-hidden="true" /> : <Copy className="h-4 w-4" aria-hidden="true" />} {copied ? 'Link copied' : 'Invite friends'}
          </button>
          {me && (
            <button
              type="button"
              onClick={() => void share()}
              disabled={sharing}
              className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-[13px] font-semibold text-neutral-900 hover:border-neutral-400 disabled:opacity-50"
            >
              <Share2 className="h-4 w-4" aria-hidden="true" /> {sharing ? 'Making card…' : 'Share my rank'}
            </button>
          )}
          {me && !league.isOwner && (
            <button
              type="button"
              onClick={() => {
                if (window.confirm(`Leave ${league.name}? Your picks are removed from the leaderboard.`)) void leaveLeague(league.code).then(onLeft);
              }}
              className="ml-auto text-[13px] font-medium text-neutral-500 hover:text-red-700"
            >
              Leave league
            </button>
          )}
        </div>
      </Card>

      <Card className="overflow-hidden">
        <table className="w-full text-[13px] tabular-nums">
          <thead className="bg-neutral-50 text-left text-[12px] text-neutral-500">
            <tr>
              <th className="px-4 py-2 font-medium">#</th>
              <th className="px-4 py-2 font-medium">Player</th>
              <th className="hidden px-4 py-2 font-medium sm:table-cell">Picks</th>
              <th className="px-4 py-2 text-right font-medium">Value</th>
              <th className="px-4 py-2 text-right font-medium">Return</th>
            </tr>
          </thead>
          <tbody>
            {standings.map((s) => (
              <tr key={`${s.rank}-${s.name}`} className={cn('border-t border-border', s.isMe && 'bg-neutral-50 font-semibold')}>
                <td className="px-4 py-2.5">{s.rank <= 3 ? <Trophy className={cn('h-4 w-4', s.rank === 1 ? 'text-amber-500' : 'text-neutral-400')} aria-label={`Rank ${s.rank}`} /> : s.rank}</td>
                <td className="px-4 py-2.5 text-neutral-900">
                  {s.name}
                  {s.isMe && <span className="ml-1.5 text-[11px] font-normal text-neutral-500">you</span>}
                  <span className="block text-[11px] font-normal text-neutral-500 sm:hidden">{s.picks.map((p) => p.ticker).join(' · ')}</span>
                </td>
                <td className="hidden px-4 py-2.5 sm:table-cell">
                  <span className="flex flex-wrap gap-x-3 gap-y-0.5 text-[12px] font-normal">
                    {s.picks.map((p) => (
                      <span key={p.ticker}>
                        {p.ticker} <span className={p.ret >= 0 ? 'text-emerald-700' : 'text-red-700'}>{pct(p.ret)}</span>
                      </span>
                    ))}
                  </span>
                </td>
                <td className="px-4 py-2.5 text-right">{usd(s.value)}</td>
                <td className={cn('px-4 py-2.5 text-right', s.ret >= 0 ? 'text-emerald-700' : 'text-red-700')}>{pct(s.ret)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <p className="text-[12px] text-neutral-500">Values use the last refreshed price for each stock. Virtual money only; educational, not investment advice.</p>
    </div>
  );
}

export default function LeaguesPage() {
  useDocumentTitle('Campus Leagues · 3x Hunter');
  const [params, setParams] = useSearchParams();
  const joinCode = params.get('join')?.toUpperCase() ?? null;
  const openCode = params.get('code')?.toUpperCase() ?? null;
  const [mine, setMine] = useState<MyLeague[] | null>(null);
  const [detail, setDetail] = useState<LeagueDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadMine = useCallback(() => {
    getMyLeagues()
      .then((r) => setMine(r.leagues))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : 'Could not load leagues.'));
  }, []);
  useEffect(loadMine, [loadMine]);

  useEffect(() => {
    if (!openCode) {
      setDetail(null);
      return;
    }
    getLeague(openCode)
      .then(setDetail)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : 'Could not load that league.'));
  }, [openCode]);

  const open = useCallback(
    (d: LeagueDetail) => {
      setDetail(d);
      setParams({ code: d.league.code });
      loadMine();
    },
    [setParams, loadMine]
  );

  if (detail && openCode)
    return (
      <div className="mx-auto max-w-5xl">
        <LeagueView
          detail={detail}
          onBack={() => setParams({})}
          onLeft={() => {
            setParams({});
            loadMine();
          }}
        />
      </div>
    );

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <div className="space-y-2 pt-2">
        <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight text-neutral-900 sm:text-3xl">
          <Trophy className="h-7 w-7" aria-hidden="true" /> Campus Leagues
        </h1>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Pick stocks, compete with friends, your club or your whole campus with virtual money, and see who calls the market best. Start a league and send the link to
          your group chat.
        </p>
      </div>
      {error && <p className="text-[13px] text-red-700">{error}</p>}
      <div className="grid gap-6 lg:grid-cols-[1.1fr_1fr]">
        <div className="space-y-3">
          <h2 className="text-[15px] font-semibold text-neutral-900">Your leagues</h2>
          {!mine ? (
            <Skeleton className="h-32 w-full" />
          ) : mine.length === 0 ? (
            <Card className="space-y-2 p-6 text-[14px] text-neutral-600">
              <p>You&apos;re not in a league yet.</p>
              <p>Got a code from a friend? Enter it on the right. Or start one, pick your stocks and invite your group chat.</p>
            </Card>
          ) : (
            mine.map((l) => (
              <button key={l.code} type="button" onClick={() => setParams({ code: l.code })} className="block w-full text-left">
                <Card className="flex items-center justify-between gap-4 p-5 transition-colors hover:border-neutral-400">
                  <div>
                    <p className="text-[15px] font-semibold text-neutral-900">{l.name}</p>
                    <p className="text-[12px] text-neutral-500">
                      {l.school && `${l.school} · `}
                      {l.players} players · {l.ended ? 'Ended' : `${daysLeft(l.endsAt)} days left`}
                      {l.leader && ` · Leader: ${l.leader.name} ${pct(l.leader.ret)}`}
                    </p>
                  </div>
                  {l.rank !== null && (
                    <div className="text-right">
                      <p className="text-2xl font-semibold tabular-nums text-neutral-900">#{l.rank}</p>
                      {l.ret !== null && <p className={cn('text-[12px] font-semibold tabular-nums', l.ret >= 0 ? 'text-emerald-700' : 'text-red-700')}>{pct(l.ret)}</p>}
                    </div>
                  )}
                </Card>
              </button>
            ))
          )}
          <p className="flex items-center gap-1.5 pt-2 text-[13px] text-neutral-600">
            <Plus className="h-4 w-4" aria-hidden="true" /> Badges for joining, starting and finishing top 3 show up in{' '}
            <Link to="/app/progress" className="font-medium text-neutral-900 underline underline-offset-2">
              My progress
            </Link>
            .
          </p>
        </div>
        <CreateOrJoin onDone={open} initialCode={joinCode} />
      </div>
    </div>
  );
}
