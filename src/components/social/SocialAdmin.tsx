import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, ExternalLink, Loader2, Megaphone, RotateCcw } from 'lucide-react';
import { ApiError, getSocialAdmin, socialAction } from '@/lib/api';
import type { SocialAdminData, SocialPost } from '@/lib/api';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const usd = (n: number, digits = 4) => `$${Number(n).toFixed(digits)}`;
const shortModel = (m: string | null) => (m ? m.replace(/^.*\//, '').replace(/:.*$/, '') : '--');

const STATUS_STYLE: Record<SocialPost['status'], string> = {
  published: 'bg-emerald-50 text-emerald-800',
  partial: 'bg-amber-100 text-amber-900',
  failed: 'bg-red-50 text-red-800',
  publishing: 'bg-sky-50 text-sky-800',
  draft: 'bg-neutral-100 text-neutral-700',
  skipped: 'bg-neutral-100 text-neutral-500',
};

const PLATFORM_LABEL: Record<string, string> = { twitter: 'X', instagram: 'Instagram' };

/** Admin-only: every auto-post to Instagram and X, failures first, with the model, tokens and cost behind each one. */
export function SocialAdmin() {
  const [d, setD] = useState<SocialAdminData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState<number | null>(null);

  const load = useCallback(() => {
    getSocialAdmin()
      .then((x) => {
        setD(x);
        setError(null);
      })
      .catch((e: unknown) => setError(e instanceof ApiError ? e.message : 'Could not load social posts.'));
  }, []);
  useEffect(load, [load]);

  async function act(key: string, fn: () => Promise<unknown>) {
    setBusy(key);
    setError(null);
    try {
      await fn();
      load();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'That did not work.');
    } finally {
      setBusy(null);
    }
  }

  if (!d) return error ? <p className="text-[13px] text-red-700">{error}</p> : <Skeleton className="h-64 w-full" />;

  const failed = d.posts.filter((p) => p.status === 'failed' || p.status === 'partial').slice(0, 5);
  const m = d.month;
  const connection = !d.configured
    ? 'Zernio is not connected: add ZERNIO_API_KEY in Vercel production.'
    : d.zernioError
      ? `Zernio error: ${d.zernioError}`
      : `X: ${d.accounts?.twitter ? `@${d.accounts.twitter}` : 'not connected'} · Instagram: ${d.accounts?.instagram ? `@${d.accounts.instagram}` : 'not connected'}`;

  return (
    <Card className="space-y-5 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="flex items-center gap-2 text-lg font-semibold tracking-tight text-neutral-900">
            <Megaphone className="h-5 w-5" aria-hidden="true" />
            Social posts (Instagram + X)
          </h2>
          <p className="text-[13px] text-neutral-600">
            Two market-news posts a day (8am and 6pm ET) through Zernio. Every post shows the model that wrote it, its tokens and what it cost.
          </p>
          <p className={`text-[12px] ${d.configured && !d.zernioError ? 'text-neutral-500' : 'text-amber-800'}`}>{connection}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className={`rounded-md px-2 py-1 text-[12px] font-semibold ${d.enabled ? 'bg-emerald-50 text-emerald-800' : 'bg-neutral-100 text-neutral-700'}`}>
            {d.enabled ? 'Schedule is ON' : 'Schedule is OFF'}
          </span>
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void act('switch', () => socialAction('switch', { enabled: !d.enabled }))}>
            {d.enabled ? 'Turn off' : 'Turn on'}
          </Button>
          <Button size="sm" disabled={busy !== null} onClick={() => void act('preview', () => socialAction('preview'))} className="gap-1.5">
            {busy === 'preview' && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
            Write a draft now
          </Button>
        </div>
      </div>
      {error && <p className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-[13px] text-red-800">{error}</p>}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
        {(
          [
            ['Published (month)', m.published + m.partial],
            ['Failed (month)', m.failed],
            ['AI cost (month)', usd(m.ai_cost_usd, 2)],
            ['X fees (month)', usd(m.x_fees_usd, 2)],
            ['Total cost (month)', usd(m.ai_cost_usd + m.x_fees_usd, 2)],
            ['Tokens (month)', m.tokens.toLocaleString()],
          ] as [string, string | number][]
        ).map(([k, v]) => (
          <div key={k} className="rounded-lg border border-border p-3">
            <p className="text-[11px] font-medium uppercase tracking-wider text-neutral-500">{k}</p>
            <p className="text-lg font-bold tabular-nums text-neutral-900">{v}</p>
          </div>
        ))}
      </div>

      {m.by_model.length > 0 && (
        <p className="text-[12px] text-neutral-600">
          By model this month:{' '}
          {m.by_model.map((x) => `${shortModel(x.model)} · ${x.posts} posts · ${x.tokens.toLocaleString()} tokens · ${usd(x.cost, 2)}`).join('  |  ')}
        </p>
      )}

      {failed.length > 0 && (
        <div className="space-y-2 rounded-lg border border-red-200 bg-red-50/60 p-3">
          <p className="flex items-center gap-2 text-[13px] font-semibold text-red-900">
            <AlertTriangle className="h-4 w-4" aria-hidden="true" /> Needs attention
          </p>
          {failed.map((p) => (
            <div key={p.id} className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-red-900">
              <span>
                #{p.id} · {when(p.created_at)} · {p.error ?? 'Failed with no error message.'}
              </span>
              <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void act(`retry-${p.id}`, () => socialAction('retry', { id: p.id }))} className="gap-1.5">
                {busy === `retry-${p.id}` ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />}
                Retry
              </Button>
            </div>
          ))}
        </div>
      )}

      <div className="overflow-x-auto">
        <table className="w-full text-[13px]">
          <thead className="border-y border-border bg-neutral-50 text-left text-[11px] uppercase tracking-wider text-neutral-500">
            <tr>
              <th className="px-3 py-2 font-medium">When</th>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2 font-medium">Post</th>
              <th className="px-3 py-2 font-medium">Where</th>
              <th className="px-3 py-2 font-medium">Model</th>
              <th className="px-3 py-2 font-medium">Tokens (in/out)</th>
              <th className="px-3 py-2 font-medium">AI cost</th>
              <th className="px-3 py-2 font-medium">X fee</th>
            </tr>
          </thead>
          <tbody>
            {d.posts.length === 0 && (
              <tr>
                <td colSpan={8} className="px-3 py-6 text-center text-neutral-500">
                  No posts yet. Write a draft to see one before turning the schedule on.
                </td>
              </tr>
            )}
            {d.posts.map((p) => (
              <PostRow
                key={p.id}
                p={p}
                open={open === p.id}
                busy={busy}
                onToggle={() => setOpen(open === p.id ? null : p.id)}
                onPublish={() => void act(`publish-${p.id}`, () => socialAction('publish', { id: p.id }))}
                onDiscard={() => void act(`discard-${p.id}`, () => socialAction('discard', { id: p.id }))}
              />
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-[11px] text-neutral-500">
        AI cost is the real model cost reported for each post. X fee is X&apos;s API charge passed through by Zernio ($0.015 per post without a link).
        Instagram posts are free on Zernio&apos;s first two accounts.
      </p>
    </Card>
  );
}

function PostRow({
  p,
  open,
  busy,
  onToggle,
  onPublish,
  onDiscard,
}: {
  p: SocialPost;
  open: boolean;
  busy: string | null;
  onToggle: () => void;
  onPublish: () => void;
  onDiscard: () => void;
}) {
  return (
    <>
      <tr className="cursor-pointer border-b border-border align-top hover:bg-neutral-50" onClick={onToggle}>
        <td className="whitespace-nowrap px-3 py-2">
          {when(p.created_at)}
          <span className="block text-[11px] capitalize text-neutral-500">{p.slot}</span>
        </td>
        <td className="px-3 py-2">
          <span className={`rounded-md px-2 py-0.5 text-[11px] font-semibold capitalize ${STATUS_STYLE[p.status]}`}>{p.status}</span>
        </td>
        <td className="max-w-[340px] px-3 py-2">
          <span className="line-clamp-2 text-neutral-900">{p.headline ?? p.error ?? '--'}</span>
        </td>
        <td className="px-3 py-2">
          <div className="flex flex-col gap-0.5">
            {p.platforms.map((x) =>
              x.url ? (
                <a key={x.platform} href={x.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="inline-flex items-center gap-1 text-sky-700 hover:underline">
                  {PLATFORM_LABEL[x.platform] ?? x.platform} <ExternalLink className="h-3 w-3" aria-hidden="true" />
                </a>
              ) : (
                <span key={x.platform} className={x.status === 'failed' ? 'text-red-700' : 'text-neutral-600'}>
                  {PLATFORM_LABEL[x.platform] ?? x.platform}: {x.status}
                </span>
              ),
            )}
            {p.platforms.length === 0 && <span className="text-neutral-400">--</span>}
          </div>
        </td>
        <td className="whitespace-nowrap px-3 py-2">{shortModel(p.model)}</td>
        <td className="whitespace-nowrap px-3 py-2 tabular-nums">{p.input_tokens != null ? `${p.input_tokens.toLocaleString()} / ${(p.output_tokens ?? 0).toLocaleString()}` : '--'}</td>
        <td className="px-3 py-2 tabular-nums">{usd(p.ai_cost_usd)}</td>
        <td className="px-3 py-2 tabular-nums">{usd(p.x_fee_usd, 3)}</td>
      </tr>
      {open && (
        <tr className="border-b border-border bg-neutral-50/60">
          <td colSpan={8} className="px-3 py-4">
            <div className="grid gap-4 md:grid-cols-[220px_1fr]">
              {p.headline && <img src={`/api/social?card=${p.id}`} alt="Post card" className="w-full max-w-[220px] rounded-md border border-border" loading="lazy" />}
              <div className="space-y-3 text-[13px]">
                {p.x_text && (
                  <div>
                    <p className="text-[11px] font-medium uppercase tracking-wider text-neutral-500">X post</p>
                    <p className="whitespace-pre-wrap text-neutral-900">{p.x_text}</p>
                  </div>
                )}
                {p.ig_caption && (
                  <div>
                    <p className="text-[11px] font-medium uppercase tracking-wider text-neutral-500">Instagram caption</p>
                    <p className="whitespace-pre-wrap text-neutral-900">{p.ig_caption}</p>
                  </div>
                )}
                {p.source_url && (
                  <p className="text-[12px] text-neutral-600">
                    Story:{' '}
                    <a href={p.source_url} target="_blank" rel="noreferrer" className="text-sky-700 hover:underline">
                      {p.source_title}
                    </a>{' '}
                    ({p.source_publisher})
                  </p>
                )}
                {p.error && <p className="text-[12px] text-red-700">{p.error}</p>}
                {p.platforms.filter((x) => x.error).map((x) => (
                  <p key={x.platform} className="text-[12px] text-red-700">
                    {PLATFORM_LABEL[x.platform] ?? x.platform}: {x.error}
                  </p>
                ))}
                {p.status === 'draft' && (
                  <div className="flex gap-2">
                    <Button size="sm" disabled={busy !== null} onClick={onPublish} className="gap-1.5">
                      {busy === `publish-${p.id}` && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                      Publish to Instagram + X
                    </Button>
                    <Button size="sm" variant="outline" disabled={busy !== null} onClick={onDiscard}>
                      Discard
                    </Button>
                  </div>
                )}
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
