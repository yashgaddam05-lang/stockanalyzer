import {
  hasServiceRole,
  readJsonBody,
  resolveAuth,
  sendBadRequest,
  sendMethodNotAllowed,
  sendServerError,
  sendUnauthorized,
  supabaseAdmin,
  getQueryValue,
  type ApiRequest,
  type ApiResponse,
} from '../_supabase.js';
import {
  achievements,
  cleanMeta,
  creditReferral,
  currentPrices,
  getOrCreateReferralCode,
  isEvent,
  level,
  logEvent,
  scoreMembers,
  streaks,
  type MemberRow,
} from '../_growth.js';

// GET  /api/progress                        -> the caller's streak, XP, level, achievements, invite code
// GET  /api/progress?scope=admin            -> growth funnel for admins (no personal data)
// POST /api/progress { event, meta? }       -> record an activity event
// POST /api/progress { action: 'claim_ref', code } -> credit the friend who invited this (new) account

async function bestLeagueRank(userId: string): Promise<{ joined: number; created: number; best: number | null }> {
  const mine = await supabaseAdmin.from('league_members').select('league_id').eq('user_id', userId);
  const ids = ((mine.data ?? []) as { league_id: string }[]).map((r) => r.league_id);
  const created = await supabaseAdmin.from('leagues').select('id', { count: 'exact', head: true }).eq('owner_id', userId);
  if (ids.length === 0) return { joined: 0, created: created.count ?? 0, best: null };
  const [{ data: leagues }, { data: members }] = await Promise.all([
    supabaseAdmin.from('leagues').select('id, starting_cash').in('id', ids),
    supabaseAdmin.from('league_members').select('league_id, user_id, display_name, picks, joined_at').in('league_id', ids),
  ]);
  const rows = (members ?? []) as (MemberRow & { league_id: string })[];
  const prices = await currentPrices(rows.flatMap((m) => m.picks.map((p) => p.ticker)));
  let best: number | null = null;
  for (const l of (leagues ?? []) as { id: string; starting_cash: number }[]) {
    const ms = rows.filter((m) => m.league_id === l.id);
    if (ms.length < 3) continue;
    const me = scoreMembers(ms, prices, Number(l.starting_cash)).find((s) => s.userId === userId);
    if (me && (best === null || me.rank < best)) best = me.rank;
  }
  return { joined: ids.length, created: created.count ?? 0, best };
}

async function handleMine(userId: string, response: ApiResponse): Promise<void> {
  const [events, refs, portfolios, paper, leagues, code] = await Promise.all([
    supabaseAdmin.from('user_events').select('event, day, created_at').eq('user_id', userId).order('created_at', { ascending: false }).limit(5000),
    supabaseAdmin.from('referrals').select('referred_id', { count: 'exact', head: true }).eq('referrer_id', userId),
    supabaseAdmin.from('portfolios').select('id', { count: 'exact', head: true }).eq('owner_id', userId),
    supabaseAdmin.from('paper_accounts').select('id', { count: 'exact', head: true }).eq('user_id', userId),
    bestLeagueRank(userId),
    getOrCreateReferralCode(userId),
  ]);
  if (events.error) throw events.error;
  const ev = (events.data ?? []) as { event: string; day: string; created_at: string }[];
  const count = (e: string) => ev.filter((x) => x.event === e).length;
  const s = streaks(ev.filter((x) => x.event === 'visit').map((x) => x.day));
  const counts = {
    visitDays: s.total,
    currentStreak: s.current,
    bestStreak: s.best,
    simulations: count('simulation_run'),
    bestMixes: count('best_mix_found'),
    saves: count('simulator_saved'),
    shares: count('card_shared'),
    leaguesJoined: leagues.joined,
    leaguesCreated: leagues.created,
    bestLeagueRank: leagues.best,
    invites: refs.count ?? 0,
    portfolios: portfolios.count ?? 0,
    paperAccounts: paper.count ?? 0,
  };
  const list = achievements(counts);
  const xp = list.filter((a) => a.earned).reduce((t, a) => t + a.points, 0);
  // Last 30 days of activity for the calendar strip.
  const since = new Date(Date.now() - 29 * 86400_000).toISOString().slice(0, 10);
  const activeDays = [...new Set(ev.filter((x) => x.day >= since).map((x) => x.day))].sort();
  response.status(200).json({
    code,
    counts,
    xp,
    ...level(xp),
    achievements: list,
    activeDays,
    recent: ev.filter((x) => x.event !== 'visit').slice(0, 12).map((x) => ({ event: x.event, at: x.created_at })),
  });
}

async function handleAdmin(userId: string, response: ApiResponse): Promise<void> {
  const admin = await supabaseAdmin.from('app_admins').select('user_id').eq('user_id', userId).maybeSingle();
  if (!admin.data) {
    response.status(403).json({ error: 'Admins only.' });
    return;
  }
  const since30 = new Date(Date.now() - 30 * 86400_000).toISOString();
  const since7 = new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 10);
  const [ev, refs, codes, leagues, members] = await Promise.all([
    supabaseAdmin.from('user_events').select('user_id, event, day').gte('created_at', since30).limit(100000),
    supabaseAdmin.from('referrals').select('referrer_id, source, created_at'),
    supabaseAdmin.from('referral_codes').select('user_id, code'),
    supabaseAdmin.from('leagues').select('id, name, school, created_at, ends_at'),
    supabaseAdmin.from('league_members').select('league_id, user_id'),
  ]);
  const rows = (ev.data ?? []) as { user_id: string; event: string; day: string }[];
  const byEvent: Record<string, number> = {};
  const usersByEvent: Record<string, Set<string>> = {};
  for (const r of rows) {
    byEvent[r.event] = (byEvent[r.event] ?? 0) + 1;
    (usersByEvent[r.event] ??= new Set()).add(r.user_id);
  }
  const active30 = new Set(rows.map((r) => r.user_id)).size;
  const active7 = new Set(rows.filter((r) => r.day >= since7).map((r) => r.user_id)).size;
  const codeOf = new Map(((codes.data ?? []) as { user_id: string; code: string }[]).map((c) => [c.user_id, c.code]));
  const refRows = (refs.data ?? []) as { referrer_id: string; source: string; created_at: string }[];
  const perReferrer = new Map<string, number>();
  for (const r of refRows) perReferrer.set(r.referrer_id, (perReferrer.get(r.referrer_id) ?? 0) + 1);
  const topReferrers = [...perReferrer.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([id, n]) => ({ code: codeOf.get(id) ?? '—', invites: n }));
  const ls = (leagues.data ?? []) as { id: string; name: string; school: string | null; created_at: string; ends_at: string }[];
  const ms = (members.data ?? []) as { league_id: string; user_id: string }[];
  const size = new Map<string, number>();
  for (const m of ms) size.set(m.league_id, (size.get(m.league_id) ?? 0) + 1);
  const schools = new Map<string, number>();
  for (const l of ls) if (l.school) schools.set(l.school, (schools.get(l.school) ?? 0) + (size.get(l.id) ?? 0));
  response.status(200).json({
    active7,
    active30,
    funnel: Object.fromEntries(Object.entries(usersByEvent).map(([k, v]) => [k, v.size])),
    events30: byEvent,
    referrals: { total: refRows.length, viaLeague: refRows.filter((r) => r.source === 'league').length, last30: refRows.filter((r) => r.created_at >= since30).length },
    topReferrers,
    leagues: {
      total: ls.length,
      active: ls.filter((l) => Date.parse(l.ends_at) > Date.now()).length,
      players: new Set(ms.map((m) => m.user_id)).size,
      biggest: ls
        .map((l) => ({ name: l.name, school: l.school, players: size.get(l.id) ?? 0 }))
        .sort((a, b) => b.players - a.players)
        .slice(0, 10),
    },
    topSchools: [...schools.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([school, players]) => ({ school, players })),
  });
}

export default async function handler(request: ApiRequest, response: ApiResponse): Promise<void> {
  if (request.method !== 'GET' && request.method !== 'POST') {
    sendMethodNotAllowed(response, ['GET', 'POST']);
    return;
  }
  const auth = await resolveAuth(request);
  if (auth.kind !== 'user') {
    sendUnauthorized(response, auth.kind === 'invalid' ? 'Your session expired. Sign in again.' : undefined);
    return;
  }
  if (!hasServiceRole) {
    response.status(503).json({ error: 'Progress tracking is not configured.' });
    return;
  }
  try {
    if (request.method === 'GET') {
      if (getQueryValue(request, 'scope') === 'admin') await handleAdmin(auth.userId, response);
      else await handleMine(auth.userId, response);
      return;
    }
    const body = readJsonBody(request);
    if (!body) {
      sendBadRequest(response, 'Request body must be a JSON object.');
      return;
    }
    if (body.action === 'claim_ref') {
      const code = typeof body.code === 'string' ? body.code.trim().toUpperCase() : '';
      if (!/^[A-Z0-9]{6,10}$/.test(code)) {
        sendBadRequest(response, 'Invalid invite code.');
        return;
      }
      const owner = await supabaseAdmin.from('referral_codes').select('user_id').eq('code', code).maybeSingle();
      const credited = owner.data ? await creditReferral(auth.userId, owner.data.user_id as string, 'link') : false;
      response.status(200).json({ credited });
      return;
    }
    if (!isEvent(body.event)) {
      sendBadRequest(response, 'Unknown event.');
      return;
    }
    await logEvent(auth.userId, body.event, cleanMeta(body.meta));
    response.status(204).end();
  } catch {
    sendServerError(response);
  }
}
