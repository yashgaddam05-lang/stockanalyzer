import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Award, Check, Copy, Flame, Lock, Share2, Trophy, Users } from 'lucide-react';
import { getProgress, logActivity } from '@/lib/api';
import type { ProgressState } from '@/lib/api';
import { useDocumentTitle } from '@/components/marketing/useDocumentTitle';
import { inviteUrl } from '@/components/growth/referral';
import { shareCard } from '@/components/growth/share-card';
import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

const NEXT_STEP: Record<string, { to: string; label: string }> = {
  first_sim: { to: '/app/simulator', label: 'Open the simulator' },
  sim_10: { to: '/app/simulator', label: 'Try another mix' },
  best_mix: { to: '/app/simulator', label: 'Find a best mix' },
  first_portfolio: { to: '/app/portfolios', label: 'Create a portfolio' },
  first_paper: { to: '/app/paper', label: 'Start a paper account' },
  join_league: { to: '/app/leagues', label: 'Join a league' },
  create_league: { to: '/app/leagues', label: 'Start a league' },
  league_podium: { to: '/app/leagues', label: 'See your leagues' },
};

function Days({ active }: { active: string[] }) {
  const set = new Set(active);
  const days = Array.from({ length: 30 }, (_, i) => new Date(Date.now() - (29 - i) * 86400_000).toISOString().slice(0, 10));
  return (
    <div className="flex flex-wrap gap-1" aria-label={`Active on ${active.length} of the last 30 days`}>
      {days.map((d) => (
        <span key={d} title={d} className={cn('h-4 w-4 rounded-sm', set.has(d) ? 'bg-neutral-900' : 'bg-neutral-200')} />
      ))}
    </div>
  );
}

export default function ProgressPage() {
  useDocumentTitle('My progress · 3x Hunter');
  const [data, setData] = useState<ProgressState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [sharing, setSharing] = useState(false);

  useEffect(() => {
    getProgress()
      .then(setData)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : 'Could not load your progress.'));
  }, []);

  if (error) return <p className="text-[14px] text-red-700">{error}</p>;
  if (!data)
    return (
      <div className="mx-auto max-w-5xl space-y-6">
        <Skeleton className="h-10 w-64" />
        <Skeleton className="h-40 w-full" />
        <Skeleton className="h-80 w-full" />
      </div>
    );

  const link = inviteUrl(data.code);
  const earned = data.achievements.filter((a) => a.earned);
  const pctToNext = data.next ? (data.xp - data.floor) / (data.next - data.floor) : 1;
  const c = data.counts;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      logActivity('invite_copied');
      setTimeout(() => setCopied(false), 2000);
    } catch {
      window.prompt('Copy your invite link', link);
    }
  };

  const share = async () => {
    setSharing(true);
    try {
      await shareCard({
        kind: 'progress',
        kicker: `Level ${data.level} investor`,
        title: `${earned.length} badges on 3x Hunter`,
        big: `${c.currentStreak}`,
        bigLabel: c.currentStreak === 1 ? 'day streak' : 'day streak',
        lines: [
          `${data.xp} XP earned`,
          `${c.simulations} portfolio simulations run`,
          c.bestLeagueRank ? `Best league finish: #${c.bestLeagueRank}` : `${c.leaguesJoined} Campus Leagues joined`,
        ],
        invite: link,
      });
    } finally {
      setSharing(false);
    }
  };

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <div className="space-y-2 pt-2">
        <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight text-neutral-900 sm:text-3xl">
          <Award className="h-7 w-7" aria-hidden="true" /> My progress
        </h1>
        <p className="max-w-2xl text-sm text-muted-foreground">Everything you have done on 3x Hunter: your streak, badges, leagues and the friends you brought in.</p>
      </div>

      <div className="grid gap-4 md:grid-cols-3">
        <Card className="space-y-3 p-5">
          <p className="text-[12px] font-medium uppercase tracking-wider text-neutral-500">Level</p>
          <p className="text-4xl font-semibold tracking-tight tabular-nums text-neutral-900">{data.level}</p>
          <div className="h-2 overflow-hidden rounded-full bg-neutral-200" role="progressbar" aria-valuenow={Math.round(pctToNext * 100)} aria-valuemin={0} aria-valuemax={100} aria-label="Progress to next level">
            <div className="h-full bg-neutral-900" style={{ width: `${Math.round(pctToNext * 100)}%` }} />
          </div>
          <p className="text-[12px] text-neutral-500 tabular-nums">{data.next ? `${data.xp} / ${data.next} XP to level ${data.level + 1}` : `${data.xp} XP · top level`}</p>
        </Card>
        <Card className="space-y-3 p-5">
          <p className="flex items-center gap-1.5 text-[12px] font-medium uppercase tracking-wider text-neutral-500">
            <Flame className="h-4 w-4" aria-hidden="true" /> Streak
          </p>
          <p className="text-4xl font-semibold tracking-tight tabular-nums text-neutral-900">
            {c.currentStreak} <span className="text-lg font-normal text-neutral-500">{c.currentStreak === 1 ? 'day' : 'days'}</span>
          </p>
          <Days active={data.activeDays} />
          <p className="text-[12px] text-neutral-500">Best: {c.bestStreak} days · {c.visitDays} days active in total</p>
        </Card>
        <Card className="space-y-3 p-5">
          <p className="flex items-center gap-1.5 text-[12px] font-medium uppercase tracking-wider text-neutral-500">
            <Users className="h-4 w-4" aria-hidden="true" /> Friends invited
          </p>
          <p className="text-4xl font-semibold tracking-tight tabular-nums text-neutral-900">{c.invites}</p>
          <div className="flex gap-2">
            <button type="button" onClick={() => void copy()} className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-neutral-900 px-3 py-2 text-[13px] font-semibold text-white hover:bg-neutral-800">
              {copied ? <Check className="h-4 w-4" aria-hidden="true" /> : <Copy className="h-4 w-4" aria-hidden="true" />} {copied ? 'Copied' : 'Copy invite link'}
            </button>
          </div>
          <p className="break-all text-[12px] text-neutral-500">{link}</p>
        </Card>
      </div>

      <Card className="flex flex-wrap items-center justify-between gap-3 p-5">
        <div>
          <p className="text-[15px] font-semibold text-neutral-900">Show it off</p>
          <p className="text-[13px] text-neutral-600">Makes a story-size image of your progress with your invite link on it, ready for TikTok, Instagram or Snapchat.</p>
        </div>
        <button
          type="button"
          onClick={() => void share()}
          disabled={sharing}
          className="flex items-center gap-1.5 rounded-lg border border-border px-4 py-2 text-[13px] font-semibold text-neutral-900 hover:border-neutral-400 disabled:opacity-50"
        >
          <Share2 className="h-4 w-4" aria-hidden="true" /> {sharing ? 'Making card…' : 'Share my progress'}
        </button>
      </Card>

      <Card className="space-y-4 p-6">
        <h2 className="flex items-center gap-2 text-[15px] font-semibold text-neutral-900">
          <Trophy className="h-4 w-4" aria-hidden="true" /> Badges <span className="font-normal text-neutral-500">{earned.length} of {data.achievements.length}</span>
        </h2>
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {data.achievements.map((a) => {
            const next = NEXT_STEP[a.id];
            return (
              <li key={a.id} className={cn('space-y-2 rounded-xl border p-4', a.earned ? 'border-neutral-900' : 'border-border')}>
                <div className="flex items-start justify-between gap-2">
                  <p className={cn('text-[14px] font-semibold', a.earned ? 'text-neutral-900' : 'text-neutral-600')}>{a.title}</p>
                  {a.earned ? (
                    <span className="rounded bg-neutral-900 px-1.5 py-0.5 text-[11px] font-semibold text-white">+{a.points} XP</span>
                  ) : (
                    <Lock className="h-4 w-4 text-neutral-400" aria-label="Not earned yet" />
                  )}
                </div>
                <p className="text-[13px] text-neutral-600">{a.detail}</p>
                {!a.earned && (
                  <>
                    <div className="h-1.5 overflow-hidden rounded-full bg-neutral-200">
                      <div className="h-full bg-neutral-500" style={{ width: `${Math.round(a.progress * 100)}%` }} />
                    </div>
                    <div className="flex items-center justify-between text-[12px] text-neutral-500">
                      <span>{a.label ?? `${a.points} XP`}</span>
                      {next && (
                        <Link to={next.to} className="font-medium text-neutral-900 underline underline-offset-2">
                          {next.label}
                        </Link>
                      )}
                    </div>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      </Card>

      <Card className="grid grid-cols-2 gap-4 p-6 text-center sm:grid-cols-4">
        {[
          ['Simulations', c.simulations],
          ['Leagues', c.leaguesJoined],
          ['Portfolios', c.portfolios],
          ['Cards shared', c.shares],
        ].map(([k, v]) => (
          <div key={k as string}>
            <p className="text-2xl font-semibold tabular-nums text-neutral-900">{v}</p>
            <p className="text-[12px] text-neutral-500">{k}</p>
          </div>
        ))}
      </Card>
    </div>
  );
}
