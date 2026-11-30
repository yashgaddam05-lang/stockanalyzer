import {
  getQueryValue,
  hasServiceRole,
  normalizeTicker,
  readJsonBody,
  resolveAuth,
  sendBadRequest,
  sendMethodNotAllowed,
  sendServerError,
  sendUnauthorized,
  supabaseAdmin,
  type ApiRequest,
  type ApiResponse,
} from '../_supabase.js';
import { creditReferral, currentPrices, logEvent, randomCode, scoreMembers, type MemberRow, type Pick } from '../_growth.js';

// Campus Leagues: friends pick stocks, each starts with virtual cash, a leaderboard ranks returns.
// Simulated only; picks are valued at the last refreshed price in the stocks table.
//
// GET  /api/leagues                     -> leagues I'm in, with my rank
// GET  /api/leagues?code=ABC123         -> one league + leaderboard (any signed-in user with the code)
// POST /api/leagues { action: 'create', name, school?, days, maxPicks, displayName, picks }
// POST /api/leagues { action: 'join', code, displayName, picks }
// POST /api/leagues { action: 'leave', code }

const MAX_JOINED = 10;
const MAX_CREATED = 5;
const MAX_MEMBERS = 300;

type LeagueRow = { id: string; code: string; name: string; school: string | null; owner_id: string; starting_cash: number | string; max_picks: number; ends_at: string; created_at: string };
const LEAGUE_COLUMNS = 'id, code, name, school, owner_id, starting_cash, max_picks, ends_at, created_at';

function cleanName(v: unknown, min: number, max: number): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(/\s+/g, ' ').trim();
  return s.length >= min && s.length <= max ? s : null;
}

async function parsePicks(v: unknown, max: number): Promise<{ picks: Pick[] } | { error: string }> {
  if (!Array.isArray(v) || v.length === 0) return { error: 'Pick at least one stock.' };
  const tickers = [...new Set(v.map((t) => normalizeTicker(t)).filter((t): t is string => Boolean(t)))];
  if (tickers.length === 0) return { error: 'Pick at least one stock.' };
  if (tickers.length > max) return { error: `This league allows up to ${max} picks.` };
  const { data, error } = await supabaseAdmin.from('stocks').select('ticker, current_price').in('ticker', tickers).neq('is_active', false);
  if (error) throw error;
  const price = new Map(((data ?? []) as { ticker: string; current_price: number | string }[]).map((r) => [r.ticker, Number(r.current_price)]));
  const missing = tickers.filter((t) => !(Number(price.get(t)) > 0));
  if (missing.length) return { error: `${missing.join(', ')} ${missing.length === 1 ? "isn't" : "aren't"} tracked with a live price. Pick another.` };
  return { picks: tickers.map((t) => ({ ticker: t, entry: price.get(t) as number })) };
}

function publicLeague(l: LeagueRow, players: number) {
  return {
    code: l.code,
    name: l.name,
    school: l.school,
    startingCash: Number(l.starting_cash),
    maxPicks: l.max_picks,
    endsAt: l.ends_at,
    createdAt: l.created_at,
    ended: Date.parse(l.ends_at) <= Date.now(),
    players,
  };
}

async function leaderboard(l: LeagueRow, userId: string) {
  const { data, error } = await supabaseAdmin.from('league_members').select('user_id, display_name, picks, joined_at').eq('league_id', l.id);
  if (error) throw error;
  const members = (data ?? []) as MemberRow[];
  const prices = await currentPrices(members.flatMap((m) => m.picks.map((p) => p.ticker)));
  const scored = scoreMembers(members, prices, Number(l.starting_cash));
  return {
    league: { ...publicLeague(l, members.length), isOwner: l.owner_id === userId },
    me: (() => {
      const m = scored.find((s) => s.userId === userId);
      return m ? { name: m.name, rank: m.rank, ret: m.ret, value: m.value, picks: m.picks, isMe: true } : null;
    })(),
    // Never expose user ids: names and picks only.
    standings: scored.map((s) => ({ name: s.name, rank: s.rank, ret: s.ret, value: s.value, picks: s.picks, isMe: s.userId === userId })),
  };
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
    response.status(503).json({ error: 'Leagues are not configured.' });
    return;
  }
  const userId = auth.userId;
  try {
    if (request.method === 'GET') {
      const code = getQueryValue(request, 'code')?.trim().toUpperCase();
      if (code) {
        const { data } = await supabaseAdmin.from('leagues').select(LEAGUE_COLUMNS).eq('code', code).maybeSingle();
        if (!data) {
          response.status(404).json({ error: 'No league with that code.' });
          return;
        }
        response.status(200).json(await leaderboard(data as LeagueRow, userId));
        return;
      }
      const mine = await supabaseAdmin.from('league_members').select('league_id').eq('user_id', userId);
      const ids = ((mine.data ?? []) as { league_id: string }[]).map((r) => r.league_id);
      if (ids.length === 0) {
        response.status(200).json({ leagues: [] });
        return;
      }
      const { data: ls } = await supabaseAdmin.from('leagues').select(LEAGUE_COLUMNS).in('id', ids).order('created_at', { ascending: false });
      const out = await Promise.all(
        ((ls ?? []) as LeagueRow[]).map(async (l) => {
          const b = await leaderboard(l, userId);
          return { ...b.league, rank: b.me?.rank ?? null, ret: b.me?.ret ?? null, leader: b.standings[0] ? { name: b.standings[0].name, ret: b.standings[0].ret } : null };
        })
      );
      response.status(200).json({ leagues: out });
      return;
    }

    const body = readJsonBody(request);
    if (!body) {
      sendBadRequest(response, 'Request body must be a JSON object.');
      return;
    }

    if (body.action === 'create') {
      const name = cleanName(body.name, 2, 60);
      const school = body.school ? cleanName(body.school, 2, 80) : null;
      const displayName = cleanName(body.displayName, 2, 30);
      const days = Number(body.days);
      const maxPicks = Number(body.maxPicks ?? 5);
      if (!name) return sendBadRequest(response, 'League name must be 2-60 characters.');
      if (!displayName) return sendBadRequest(response, 'Your display name must be 2-30 characters.');
      if (!Number.isInteger(days) || days < 7 || days > 180) return sendBadRequest(response, 'Length must be 7-180 days.');
      if (!Number.isInteger(maxPicks) || maxPicks < 1 || maxPicks > 10) return sendBadRequest(response, 'Picks per player must be 1-10.');
      const created = await supabaseAdmin.from('leagues').select('id', { count: 'exact', head: true }).eq('owner_id', userId);
      if ((created.count ?? 0) >= MAX_CREATED) {
        response.status(409).json({ error: `You can run up to ${MAX_CREATED} leagues.` });
        return;
      }
      const parsed = await parsePicks(body.picks, maxPicks);
      if ('error' in parsed) return sendBadRequest(response, parsed.error);
      let league: LeagueRow | null = null;
      for (let i = 0; i < 5 && !league; i++) {
        const { data, error } = await supabaseAdmin
          .from('leagues')
          .insert({ code: randomCode(6), name, school, owner_id: userId, max_picks: maxPicks, ends_at: new Date(Date.now() + days * 86400_000).toISOString() })
          .select(LEAGUE_COLUMNS)
          .single();
        if (!error) league = data as LeagueRow;
        else if (error.code !== '23505') throw error;
      }
      if (!league) throw new Error('Could not allocate a league code.');
      const m = await supabaseAdmin.from('league_members').insert({ league_id: league.id, user_id: userId, display_name: displayName, picks: parsed.picks });
      if (m.error) throw m.error;
      await logEvent(userId, 'league_created', { players: 1 });
      await logEvent(userId, 'league_joined', { owner: true });
      response.status(201).json(await leaderboard(league, userId));
      return;
    }

    const code = typeof body.code === 'string' ? body.code.trim().toUpperCase() : '';
    const { data: found } = await supabaseAdmin.from('leagues').select(LEAGUE_COLUMNS).eq('code', code).maybeSingle();
    if (!found) {
      response.status(404).json({ error: 'No league with that code.' });
      return;
    }
    const league = found as LeagueRow;

    if (body.action === 'join') {
      if (Date.parse(league.ends_at) <= Date.now()) {
        response.status(409).json({ error: 'This league has ended.' });
        return;
      }
      const displayName = cleanName(body.displayName, 2, 30);
      if (!displayName) return sendBadRequest(response, 'Your display name must be 2-30 characters.');
      const [joined, players, already] = await Promise.all([
        supabaseAdmin.from('league_members').select('league_id', { count: 'exact', head: true }).eq('user_id', userId),
        supabaseAdmin.from('league_members').select('user_id', { count: 'exact', head: true }).eq('league_id', league.id),
        supabaseAdmin.from('league_members').select('user_id').eq('league_id', league.id).eq('user_id', userId).maybeSingle(),
      ]);
      if (already.data) {
        response.status(409).json({ error: "You're already in this league." });
        return;
      }
      if ((joined.count ?? 0) >= MAX_JOINED) {
        response.status(409).json({ error: `You can be in up to ${MAX_JOINED} leagues.` });
        return;
      }
      if ((players.count ?? 0) >= MAX_MEMBERS) {
        response.status(409).json({ error: 'This league is full.' });
        return;
      }
      const parsed = await parsePicks(body.picks, league.max_picks);
      if ('error' in parsed) return sendBadRequest(response, parsed.error);
      const ins = await supabaseAdmin.from('league_members').insert({ league_id: league.id, user_id: userId, display_name: displayName, picks: parsed.picks });
      if (ins.error) {
        if (ins.error.code === '23505') {
          response.status(409).json({ error: "You're already in this league." });
          return;
        }
        throw ins.error;
      }
      await logEvent(userId, 'league_joined', {});
      // A brand-new account that joined through a friend's league counts as that friend's invite.
      await creditReferral(userId, league.owner_id, 'league');
      response.status(200).json(await leaderboard(league, userId));
      return;
    }

    if (body.action === 'leave') {
      if (league.owner_id === userId) {
        response.status(409).json({ error: "You started this league, so you can't leave it." });
        return;
      }
      await supabaseAdmin.from('league_members').delete().eq('league_id', league.id).eq('user_id', userId);
      response.status(204).end();
      return;
    }

    sendBadRequest(response, 'Unknown action.');
  } catch {
    sendServerError(response);
  }
}
