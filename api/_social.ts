// Social autoposting: twice a day, pick the hottest stock-market story, have Claude write an X post and an Instagram
// caption, render a branded 1080x1350 card, and publish both through Zernio (https://docs.zernio.com).
// Every post is one row in social_posts with the model, tokens, AI cost, the X fee and each platform's status, which the
// admin Social panel reads. Off until ZERNIO_API_KEY is set and the admin turns the switch on (app_settings 'social').
//
// Env: ZERNIO_API_KEY (sk_...), APP_URL (default https://3xhunter.com; the card image URL Instagram fetches).
import { supabaseAdmin, hasServiceRole } from './_supabase.js';
import { searchNews, type NewsItem } from './_yahoo.js';
import { completeChat, type Usage } from './_llm.js';
import { costOf } from './_ai.js';

const ZERNIO = 'https://zernio.com/api/v1';
const WRITER_MODELS = ['anthropic/claude-sonnet-5.5', 'anthropic/claude-haiku-5.5'];
/** X's per-post API fee, passed through by Zernio at cost (zernio.com/pricing, Dec 2026). No links in our posts. */
const X_POST_FEE = 0.015;
const QUERIES = ['stock market today', 'stocks moving', 'S&P 500', 'Nasdaq', 'Federal Reserve', 'earnings'];

export const siteUrl = () => (process.env.APP_URL || 'https://3xhunter.com').replace(/\/$/, '');
export const socialConfigured = () => Boolean(process.env.ZERNIO_API_KEY);

export type Slot = 'morning' | 'evening' | 'manual';
export type PlatformResult = { platform: string; status: string; url?: string | null; error?: string | null };
export type SocialPost = {
  id: number;
  created_at: string;
  slot: string;
  status: 'draft' | 'publishing' | 'published' | 'partial' | 'failed' | 'skipped';
  kicker: string | null;
  headline: string | null;
  x_text: string | null;
  ig_caption: string | null;
  source_title: string | null;
  source_url: string | null;
  source_publisher: string | null;
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  ai_cost_usd: number;
  x_fee_usd: number;
  zernio_post_id: string | null;
  platforms: PlatformResult[];
  error: string | null;
  published_at: string | null;
};

// ---------- Switch ----------

export async function socialEnabled(): Promise<boolean> {
  const { data } = await supabaseAdmin.from('app_settings').select('value').eq('key', 'social').maybeSingle();
  return (data?.value as { enabled?: boolean } | undefined)?.enabled === true;
}

export async function setSocialEnabled(enabled: boolean): Promise<void> {
  await supabaseAdmin.from('app_settings').upsert({ key: 'social', value: { enabled }, updated_at: new Date().toISOString() });
}

// ---------- Zernio ----------

class ZernioError extends Error {}

async function zernio<T>(path: string, init: RequestInit = {}): Promise<{ status: number; data: T }> {
  const res = await fetch(`${ZERNIO}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${process.env.ZERNIO_API_KEY}`, 'Content-Type': 'application/json', ...init.headers },
    signal: AbortSignal.timeout(60_000),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; message?: string };
  if (!res.ok) throw new ZernioError(`Zernio ${res.status}: ${data?.error ?? data?.message ?? res.statusText}`.slice(0, 300));
  return { status: res.status, data };
}

type ZAccount = { _id: string; platform: string; username?: string; isActive?: boolean };

export async function connectedAccounts(): Promise<{ twitter?: ZAccount; instagram?: ZAccount }> {
  const { data } = await zernio<{ accounts?: ZAccount[] }>('/accounts');
  const live = (data.accounts ?? []).filter((a) => a.isActive !== false);
  return { twitter: live.find((a) => a.platform === 'twitter'), instagram: live.find((a) => a.platform === 'instagram') };
}

type ZEntry = { platform: string; status: string; platformPostUrl?: string; publishedUrl?: string; errorMessage?: string; error?: string };
type ZPost = { _id?: string; id?: string; status: string; publishedAt?: string; platforms?: ZEntry[] };

const FINAL = new Set(['published', 'partial', 'failed']);

function fromZernio(post: ZPost): Pick<SocialPost, 'status' | 'platforms' | 'x_fee_usd' | 'published_at' | 'error'> {
  const platforms: PlatformResult[] = (post.platforms ?? []).map((p) => ({
    platform: p.platform,
    status: p.status,
    url: p.platformPostUrl ?? p.publishedUrl ?? null,
    error: p.errorMessage ?? p.error ?? null,
  }));
  const xPublished = platforms.some((p) => p.platform === 'twitter' && p.status === 'published');
  const status = (FINAL.has(post.status) ? post.status : 'publishing') as SocialPost['status'];
  const failed = platforms.filter((p) => p.status === 'failed' && p.error);
  return {
    status,
    platforms,
    x_fee_usd: xPublished ? X_POST_FEE : 0,
    published_at: post.publishedAt ?? (status === 'published' || status === 'partial' ? new Date().toISOString() : null),
    error: failed.length ? failed.map((p) => `${p.platform}: ${p.error}`).join(' · ').slice(0, 500) : null,
  };
}

// ---------- Story + copy ----------

async function candidateStories(): Promise<NewsItem[]> {
  const since = Date.now() - 18 * 3600_000;
  const batches = await Promise.all(QUERIES.map((q) => searchNews(q, 10).catch(() => [])));
  const seen = new Set<string>();
  const fresh = batches
    .flat()
    .filter((n) => Date.parse(n.published_at) > since)
    .filter((n) => {
      const key = n.title.toLowerCase().slice(0, 70);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => b.published_at.localeCompare(a.published_at));
  // Never post the same story twice in a week.
  const { data } = await supabaseAdmin
    .from('social_posts')
    .select('source_url, source_title')
    .gte('created_at', new Date(Date.now() - 7 * 86400_000).toISOString());
  const used = new Set(((data ?? []) as { source_url: string | null; source_title: string | null }[]).flatMap((r) => [r.source_url, r.source_title?.toLowerCase().slice(0, 70)]));
  return fresh.filter((n) => !used.has(n.url) && !used.has(n.title.toLowerCase().slice(0, 70))).slice(0, 15);
}

const SYSTEM = `You write the social posts for 3x Hunter (3xhunter.com), a stock research app that scores stocks 0-100 for 3x potential.
Pick the ONE story from the list that retail investors will care about most right now: big moves, earnings surprises, the Fed, market-wide shifts. Prefer stories with a clear ticker and a number.
Rules:
- Facts only from the chosen headline. Never invent numbers, quotes or price targets.
- Educational, not advice: never say buy, sell or hold. No hype words like "moon" or "guaranteed".
- X post: under 260 characters, no links, lead with the news, use $TICKER cashtags, at most 2 hashtags, end with a question or a sharp take.
- Instagram caption: 3-5 short lines, plain language, then "Full breakdown: link in bio.", then 5-8 hashtags. End with "Not financial advice."
- Card kicker: 2-4 words in caps (e.g. "MARKET MOVER", "EARNINGS"). Card headline: under 80 characters.
Return only JSON: {"pick": <story number>, "kicker": "...", "headline": "...", "x": "...", "instagram": "..."}`;

type Written = { pick: number; kicker: string; headline: string; x: string; instagram: string };

function parseWritten(text: string): Written | null {
  const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  try {
    const w = JSON.parse(json) as Written;
    if (typeof w.x !== 'string' || typeof w.instagram !== 'string' || typeof w.headline !== 'string') return null;
    return w;
  } catch {
    return null;
  }
}

/** Picks a story and writes the copy. Saves a draft row (status 'skipped' with the reason if it could not). */
export async function createDraft(slot: Slot): Promise<SocialPost> {
  const stories = await candidateStories();
  if (!stories.length) return insertRow({ slot, status: 'skipped', error: 'No fresh market stories in the last 18 hours.' });
  const list = stories.map((s, i) => `${i + 1}. ${s.title} (${s.publisher}${s.tickers.length ? `; ${s.tickers.join(', ')}` : ''})`).join('\n');
  const ask = `${slot === 'evening' ? 'Evening post: favour what moved today.' : 'Morning post: favour what will move today.'}\n\nStories:\n${list}`;
  // Two tries: reasoning models (incl. the free fallbacks) sometimes spend the budget thinking or wrap the JSON in prose.
  let total: Usage = {};
  let w: Written | null = null;
  let text = '';
  for (let attempt = 0; attempt < 2 && !w; attempt++) {
    let usage: Usage = {};
    try {
      text = await completeChat({
        tier: 'member',
        models: WRITER_MODELS,
        system: [{ text: SYSTEM }],
        messages: attempt === 0 ? [{ role: 'user', content: ask }] : [{ role: 'user', content: ask }, { role: 'assistant', content: text.slice(0, 2000) || '(no reply)' }, { role: 'user', content: 'Reply with the JSON object only, nothing else.' }],
        maxTokens: 4000,
        effort: 'low',
        onUsage: (u) => (usage = u),
      });
    } catch (error) {
      if (attempt === 1) return insertRow({ slot, status: 'failed', error: `Writer failed: ${(error as Error).message}`.slice(0, 500), ...costFields(total) });
      continue;
    }
    total = { model: usage.model ?? total.model, inputTokens: (total.inputTokens ?? 0) + (usage.inputTokens ?? 0), outputTokens: (total.outputTokens ?? 0) + (usage.outputTokens ?? 0), costUsd: (total.costUsd ?? 0) + costOf(usage) };
    w = parseWritten(text);
  }
  const cost = costFields(total);
  const story = w ? stories[Math.max(0, Math.min(stories.length - 1, Number(w.pick) - 1))] : null;
  if (!w || !story) return insertRow({ slot, status: 'failed', error: `Writer returned no usable JSON. Reply began: ${text.slice(0, 200) || '(empty)'}`, ...cost });
  return insertRow({
    slot,
    status: 'draft',
    kicker: w.kicker.slice(0, 40),
    headline: w.headline.slice(0, 120),
    x_text: w.x.replace(/https?:\/\/\S+/g, '').trim().slice(0, 280),
    ig_caption: w.instagram.slice(0, 2200),
    source_title: story.title,
    source_url: story.url,
    source_publisher: story.publisher,
    ...cost,
  });
}

function costFields(u: Usage) {
  return { model: u.model ?? null, input_tokens: u.inputTokens ?? null, output_tokens: u.outputTokens ?? null, ai_cost_usd: Number(costOf(u).toFixed(6)) };
}

async function insertRow(row: Partial<SocialPost>): Promise<SocialPost> {
  const { data, error } = await supabaseAdmin.from('social_posts').insert(row).select('*').single();
  if (error) throw new Error(`social_posts insert failed: ${error.message}`);
  return data as SocialPost;
}

async function updateRow(id: number, patch: Partial<SocialPost>): Promise<SocialPost> {
  const { data, error } = await supabaseAdmin.from('social_posts').update(patch).eq('id', id).select('*').single();
  if (error) throw new Error(`social_posts update failed: ${error.message}`);
  return data as SocialPost;
}

// ---------- Publish ----------

export async function publishDraft(id: number): Promise<SocialPost> {
  const { data } = await supabaseAdmin.from('social_posts').select('*').eq('id', id).maybeSingle();
  const row = data as SocialPost | null;
  if (!row) throw new Error('Post not found.');
  if (row.status !== 'draft') return row;
  if (!socialConfigured()) return updateRow(id, { status: 'failed', error: 'ZERNIO_API_KEY is not set in Vercel.' });
  try {
    const accounts = await connectedAccounts();
    const targets = [
      accounts.twitter && { platform: 'twitter', accountId: accounts.twitter._id },
      accounts.instagram && { platform: 'instagram', accountId: accounts.instagram._id, customContent: row.ig_caption },
    ].filter(Boolean);
    if (!targets.length) return updateRow(id, { status: 'failed', error: 'No Instagram or X account is connected in Zernio.' });
    await updateRow(id, { status: 'publishing' });
    const { data: res } = await zernio<{ post: ZPost }>('/posts', {
      method: 'POST',
      headers: { 'Idempotency-Key': `3xh-social-${id}` },
      body: JSON.stringify({
        content: row.x_text,
        publishNow: true,
        mediaItems: [{ type: 'image', url: `${siteUrl()}/api/social?card=${id}` }],
        platforms: targets,
        metadata: { socialPostId: id },
      }),
    });
    return updateRow(id, { zernio_post_id: res.post._id ?? res.post.id ?? null, ...fromZernio(res.post) });
  } catch (error) {
    return updateRow(id, { status: 'failed', error: (error as Error).message.slice(0, 500) });
  }
}

/** Pulls the latest status for posts still publishing (Instagram finishes asynchronously). */
export async function syncPending(): Promise<number> {
  if (!socialConfigured()) return 0;
  const { data } = await supabaseAdmin.from('social_posts').select('id, zernio_post_id').eq('status', 'publishing').not('zernio_post_id', 'is', null).limit(20);
  const rows = (data ?? []) as { id: number; zernio_post_id: string }[];
  await Promise.all(
    rows.map(async (r) => {
      try {
        const { data: res } = await zernio<{ post: ZPost }>(`/posts/${encodeURIComponent(r.zernio_post_id)}`);
        await updateRow(r.id, fromZernio(res.post));
      } catch (error) {
        console.warn('social sync failed', r.id, (error as Error).message);
      }
    }),
  );
  return rows.length;
}

/** Republishes only the platforms that failed. */
export async function retryPost(id: number): Promise<SocialPost> {
  const { data } = await supabaseAdmin.from('social_posts').select('*').eq('id', id).maybeSingle();
  const row = data as SocialPost | null;
  if (!row) throw new Error('Post not found.');
  if (!row.zernio_post_id) return publishDraft((await updateRow(id, { status: 'draft', error: null })).id);
  try {
    const { data: res } = await zernio<{ post: ZPost }>(`/posts/${encodeURIComponent(row.zernio_post_id)}/retry`, { method: 'POST', body: '{}' });
    const next = fromZernio(res.post);
    return updateRow(id, { ...next, x_fee_usd: Math.max(Number(row.x_fee_usd), next.x_fee_usd) });
  } catch (error) {
    return updateRow(id, { error: (error as Error).message.slice(0, 500) });
  }
}

/** The scheduled run: sync anything in flight, then write and publish one post if the switch is on. */
export async function runSocial(slot: Slot): Promise<{ ran: boolean; reason?: string; post?: SocialPost }> {
  if (!hasServiceRole) return { ran: false, reason: 'no service role' };
  await syncPending();
  if (!(await socialEnabled())) return { ran: false, reason: 'switched off in admin' };
  if (!socialConfigured()) return { ran: false, reason: 'ZERNIO_API_KEY not set' };
  const draft = await createDraft(slot);
  if (draft.status !== 'draft') return { ran: true, post: draft };
  return { ran: true, post: await publishDraft(draft.id) };
}

// ---------- Card image ----------

type El = { type: string; props: { style?: Record<string, unknown>; children?: unknown } };
const el = (type: string, style: Record<string, unknown>, children?: unknown): El => ({ type, props: { style, children } });

/** 1080x1350 PNG (Instagram's best-performing 4:5 feed size). */
export async function renderCard(post: Pick<SocialPost, 'kicker' | 'headline' | 'source_publisher' | 'created_at'>): Promise<ArrayBuffer> {
  const { ImageResponse } = await import('@vercel/og');
  const date = new Date(post.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' });
  const tree = el('div', { width: '100%', height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', padding: '96px 88px', background: 'linear-gradient(160deg, #0b0f14 0%, #121a24 60%, #1d2a3a 100%)', color: '#f5f7fa' }, [
    el('div', { display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 34, color: '#8fa3b8' }, [
      el('div', { display: 'flex', fontSize: 40, color: '#F29A2E', letterSpacing: 2 }, '3x HUNTER'),
      el('div', { display: 'flex' }, date),
    ]),
    el('div', { display: 'flex', flexDirection: 'column', gap: 40 }, [
      el('div', { display: 'flex', fontSize: 38, letterSpacing: 6, color: '#F29A2E' }, (post.kicker ?? 'MARKET NEWS').toUpperCase()),
      el('div', { display: 'flex', fontSize: 84, lineHeight: 1.12, color: '#ffffff' }, post.headline ?? ''),
      el('div', { display: 'flex', width: 160, height: 8, background: '#F29A2E', borderRadius: 4 }),
    ]),
    el('div', { display: 'flex', flexDirection: 'column', gap: 12, fontSize: 30, color: '#8fa3b8' }, [
      el('div', { display: 'flex' }, post.source_publisher ? `Source: ${post.source_publisher}` : ''),
      el('div', { display: 'flex' }, 'Scores, research and alerts at 3xhunter.com'),
      el('div', { display: 'flex' }, 'Not financial advice'),
    ]),
  ]);
  const res = new ImageResponse(tree as unknown as ConstructorParameters<typeof ImageResponse>[0], { width: 1080, height: 1350 });
  return res.arrayBuffer();
}
