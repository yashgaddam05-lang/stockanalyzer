import {
  getQueryValue,
  readJsonBody,
  resolveAuth,
  sendMethodNotAllowed,
  sendUnauthorized,
  supabaseAdmin,
  type ApiRequest,
  type ApiResponse,
} from '../_supabase.js';
import {
  connectedAccounts,
  createDraft,
  publishDraft,
  renderCard,
  retryPost,
  setSocialEnabled,
  socialConfigured,
  socialEnabled,
  syncPending,
  type SocialPost,
} from '../_social.js';

// GET  /api/social?card=<id>                     -> the post's 1080x1350 PNG card (public: Instagram fetches it)
// GET  /api/social                               -> admins: posts, month totals, switch and Zernio connection
// POST /api/social { action: 'preview' }         -> admins: write a draft now (AI cost, nothing published)
// POST /api/social { action: 'publish', id }     -> admins: publish a draft to Instagram + X
// POST /api/social { action: 'retry', id }       -> admins: republish the platforms that failed
// POST /api/social { action: 'discard', id }     -> admins: drop a draft
// POST /api/social { action: 'switch', enabled } -> admins: turn the twice-daily schedule on or off
// Post rows are readable only by admins (RLS: is_app_admin); writes use the service role after the admin check.
export default async function handler(request: ApiRequest, response: ApiResponse): Promise<void> {
  const card = getQueryValue(request, 'card');
  if (request.method === 'GET' && card !== null) return sendCard(card, response);
  if (request.method !== 'GET' && request.method !== 'POST') {
    sendMethodNotAllowed(response, ['GET', 'POST']);
    return;
  }
  const auth = await resolveAuth(request);
  if (auth.kind !== 'user') {
    sendUnauthorized(response, auth.kind === 'invalid' ? 'Your session expired. Sign in again.' : undefined);
    return;
  }
  // Same admin gate as /api/admin: the RPC raises for anyone not in app_admins.
  const { error: notAdmin } = await auth.db.rpc('admin_ai_stats');
  if (notAdmin) {
    response.status(403).json({ error: 'Admins only.' });
    return;
  }

  try {
    if (request.method === 'GET') {
      await syncPending();
      const { data, error } = await auth.db.from('social_posts').select('*').order('created_at', { ascending: false }).limit(100);
      if (error) throw error;
      const posts = (data ?? []) as SocialPost[];
      let accounts: { twitter: string | null; instagram: string | null } | null = null;
      let zernioError: string | null = null;
      if (socialConfigured()) {
        try {
          const a = await connectedAccounts();
          accounts = { twitter: a.twitter?.username ?? (a.twitter ? 'connected' : null), instagram: a.instagram?.username ?? (a.instagram ? 'connected' : null) };
        } catch (e) {
          zernioError = (e as Error).message;
        }
      }
      response.status(200).json({ posts, month: monthTotals(posts), enabled: await socialEnabled(), configured: socialConfigured(), accounts, zernioError });
      return;
    }

    const body = readJsonBody(request) ?? {};
    const id = Number(body.id);
    switch (body.action) {
      case 'preview':
        response.status(200).json({ post: await createDraft('manual') });
        return;
      case 'publish':
        response.status(200).json({ post: await publishDraft(id) });
        return;
      case 'retry':
        response.status(200).json({ post: await retryPost(id) });
        return;
      case 'discard': {
        await supabaseAdmin.from('social_posts').update({ status: 'skipped', error: 'Discarded by admin.' }).eq('id', id).eq('status', 'draft');
        response.status(200).json({ ok: true });
        return;
      }
      case 'switch':
        await setSocialEnabled(body.enabled === true);
        response.status(200).json({ enabled: await socialEnabled() });
        return;
      default:
        response.status(400).json({ error: 'Unknown action.' });
    }
  } catch (error) {
    console.error('social route failed', (error as Error)?.message ?? error);
    response.status(500).json({ error: (error as Error)?.message ?? 'Social request failed.' });
  }
}

function monthTotals(posts: SocialPost[]) {
  const start = new Date();
  start.setUTCDate(1);
  start.setUTCHours(0, 0, 0, 0);
  const month = posts.filter((p) => Date.parse(p.created_at) >= start.getTime());
  const byModel = new Map<string, { posts: number; tokens: number; cost: number }>();
  for (const p of month) {
    if (!p.model) continue;
    const m = byModel.get(p.model) ?? { posts: 0, tokens: 0, cost: 0 };
    m.posts += 1;
    m.tokens += (p.input_tokens ?? 0) + (p.output_tokens ?? 0);
    m.cost += Number(p.ai_cost_usd);
    byModel.set(p.model, m);
  }
  return {
    published: month.filter((p) => p.status === 'published').length,
    partial: month.filter((p) => p.status === 'partial').length,
    failed: month.filter((p) => p.status === 'failed').length,
    ai_cost_usd: month.reduce((s, p) => s + Number(p.ai_cost_usd), 0),
    x_fees_usd: month.reduce((s, p) => s + Number(p.x_fee_usd), 0),
    tokens: month.reduce((s, p) => s + (p.input_tokens ?? 0) + (p.output_tokens ?? 0), 0),
    by_model: [...byModel].map(([model, v]) => ({ model, ...v })),
  };
}

async function sendCard(raw: string, response: ApiResponse): Promise<void> {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    response.status(400).json({ error: 'Bad card id.' });
    return;
  }
  const { data } = await supabaseAdmin.from('social_posts').select('kicker, headline, source_publisher, created_at, status').eq('id', id).maybeSingle();
  if (!data || !data.headline || data.status === 'skipped') {
    response.status(404).json({ error: 'Not found.' });
    return;
  }
  const png = Buffer.from(await renderCard(data as Pick<SocialPost, 'kicker' | 'headline' | 'source_publisher' | 'created_at'>));
  response.setHeader?.('Content-Type', 'image/png');
  response.setHeader?.('Cache-Control', 'public, max-age=86400, immutable');
  (response as unknown as { send: (b: Buffer) => void }).send(png);
}
