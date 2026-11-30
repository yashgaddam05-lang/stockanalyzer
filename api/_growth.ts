// Growth layer shared by /api/progress and /api/leagues: events, streaks, achievements, invite codes.
// Tables are server-only (RLS on, no policies), so everything here uses the service-role client
// after the route has authenticated the caller.
import { supabaseAdmin } from './_supabase.js';

export const EVENTS = [
  'visit',
  'simulation_run',
  'best_mix_found',
  'simulator_saved',
  'simulator_download',
  'card_shared',
  'league_joined',
  'league_created',
  'invite_copied',
] as const;
export type GrowthEvent = (typeof EVENTS)[number];

export function isEvent(v: unknown): v is GrowthEvent {
  return typeof v === 'string' && (EVENTS as readonly string[]).includes(v);
}

/** Keeps meta small and flat: primitives only, at most 8 keys, 500 chars serialized. */
export function cleanMeta(v: unknown): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, x] of Object.entries(v).slice(0, 8)) {
    if (!/^[a-z_]{1,30}$/.test(k)) continue;
    if (typeof x === 'number' && Number.isFinite(x)) out[k] = x;
    else if (typeof x === 'boolean') out[k] = x;
    else if (typeof x === 'string') out[k] = x.slice(0, 60);
  }
  return JSON.stringify(out).length <= 500 ? out : {};
}

export async function logEvent(userId: string, event: GrowthEvent, meta: Record<string, unknown> = {}): Promise<void> {
  const row = { user_id: userId, event, meta: cleanMeta(meta) };
  // Visits are one per day (partial unique index); a duplicate is not an error.
  const { error } = await supabaseAdmin.from('user_events').insert(row);
  if (error && error.code !== '23505') throw error;
}

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function randomCode(len: number): string {
  let s = '';
  for (let i = 0; i < len; i++) s += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  return s;
}

export async function getOrCreateReferralCode(userId: string): Promise<string> {
  const found = await supabaseAdmin.from('referral_codes').select('code').eq('user_id', userId).maybeSingle();
  if (found.data?.code) return found.data.code as string;
  for (let i = 0; i < 5; i++) {
    const code = randomCode(7);
    const { error } = await supabaseAdmin.from('referral_codes').insert({ user_id: userId, code });
    if (!error) return code;
    if (error.code === '23505') {
      // Either the code collided or a parallel request created this user's code: re-read.
      const again = await supabaseAdmin.from('referral_codes').select('code').eq('user_id', userId).maybeSingle();
      if (again.data?.code) return again.data.code as string;
      continue;
    }
    throw error;
  }
  throw new Error('Could not create an invite code.');
}

/** Credits `referrerId` for a new user. Only accounts created in the last 14 days can be credited, once. */
export async function creditReferral(referredId: string, referrerId: string, source: 'link' | 'league'): Promise<boolean> {
  if (referredId === referrerId) return false;
  const existing = await supabaseAdmin.from('referrals').select('referred_id').eq('referred_id', referredId).maybeSingle();
  if (existing.data) return false;
  const { data } = await supabaseAdmin.auth.admin.getUserById(referredId);
  const created = data?.user?.created_at ? Date.parse(data.user.created_at) : 0;
  if (!created || Date.now() - created > 14 * 86400_000) return false;
  const { error } = await supabaseAdmin.from('referrals').insert({ referred_id: referredId, referrer_id: referrerId, source });
  return !error;
}

// ---------- streaks ----------

const dayMs = 86400_000;
const toDay = (d: string) => Date.parse(`${d}T00:00:00Z`) / dayMs;

export function streaks(days: string[]): { current: number; best: number; total: number } {
  const set = [...new Set(days)].map(toDay).sort((a, b) => a - b);
  let best = 0;
  let run = 0;
  for (let i = 0; i < set.length; i++) {
    run = i > 0 && set[i] - set[i - 1] === 1 ? run + 1 : 1;
    best = Math.max(best, run);
  }
  const today = Math.floor(Date.now() / dayMs);
  const last = set.at(-1);
  // A streak stays alive through today if the user came yesterday.
  const current = last !== undefined && today - last <= 1 ? run : 0;
  return { current, best, total: set.length };
}

// ---------- achievements ----------

export interface Achievement {
  id: string;
  title: string;
  detail: string;
  points: number;
  earned: boolean;
  /** 0-1 progress toward it when not earned. */
  progress: number;
  /** e.g. "3 / 7" */
  label?: string;
}

export interface ProgressCounts {
  visitDays: number;
  currentStreak: number;
  bestStreak: number;
  simulations: number;
  bestMixes: number;
  saves: number;
  shares: number;
  leaguesJoined: number;
  leaguesCreated: number;
  bestLeagueRank: number | null;
  invites: number;
  portfolios: number;
  paperAccounts: number;
}

function step(id: string, title: string, detail: string, points: number, have: number, need: number): Achievement {
  return { id, title, detail, points, earned: have >= need, progress: Math.min(1, have / need), label: need > 1 ? `${Math.min(have, need)} / ${need}` : undefined };
}

export function achievements(c: ProgressCounts): Achievement[] {
  return [
    step('first_visit', 'Showed up', 'Opened 3x Hunter for the first time', 10, c.visitDays, 1),
    step('streak_3', '3-day streak', 'Came back three days in a row', 20, c.bestStreak, 3),
    step('streak_7', 'Week streak', 'Seven days in a row', 50, c.bestStreak, 7),
    step('streak_30', 'Month streak', 'Thirty days in a row', 200, c.bestStreak, 30),
    step('first_sim', 'First simulation', 'Ran a mix through the Portfolio Simulator', 15, c.simulations, 1),
    step('sim_10', 'Scenario tester', 'Ran 10 simulations', 40, c.simulations, 10),
    step('best_mix', 'Optimizer', 'Let the simulator find a best mix', 25, c.bestMixes, 1),
    step('first_portfolio', 'Portfolio builder', 'Created a portfolio', 25, c.portfolios, 1),
    step('first_paper', 'Practice account', 'Started a paper account', 25, c.paperAccounts, 1),
    step('join_league', 'In the game', 'Joined a Campus League', 30, c.leaguesJoined, 1),
    step('create_league', 'Commissioner', 'Started your own league', 40, c.leaguesCreated, 1),
    {
      id: 'league_podium',
      title: 'Podium',
      detail: 'Top 3 in a league with at least 3 players',
      points: 100,
      earned: c.bestLeagueRank !== null && c.bestLeagueRank <= 3,
      progress: c.bestLeagueRank === null ? 0 : c.bestLeagueRank <= 3 ? 1 : 3 / c.bestLeagueRank,
      label: c.bestLeagueRank !== null ? `Best rank #${c.bestLeagueRank}` : undefined,
    },
    step('first_share', 'Went public', 'Shared a result card', 20, c.shares, 1),
    step('invite_1', 'Recruiter', 'A friend joined with your invite', 50, c.invites, 1),
    step('invite_5', 'Squad', 'Five friends joined with your invite', 150, c.invites, 5),
  ];
}

export const LEVELS = [0, 50, 150, 300, 500, 800, 1200];
export function level(xp: number): { level: number; next: number | null; floor: number } {
  let i = 0;
  while (i + 1 < LEVELS.length && xp >= LEVELS[i + 1]) i++;
  return { level: i + 1, floor: LEVELS[i], next: LEVELS[i + 1] ?? null };
}

// ---------- league scoring ----------

export type Pick = { ticker: string; entry: number };
export type MemberRow = { user_id: string; display_name: string; picks: Pick[]; joined_at: string };

export function scoreMembers(members: MemberRow[], prices: Map<string, number>, startingCash: number) {
  const scored = members.map((m) => {
    const rows = m.picks.map((p) => {
      const now = prices.get(p.ticker) ?? p.entry;
      return { ticker: p.ticker, entry: p.entry, price: now, ret: p.entry > 0 ? now / p.entry - 1 : 0 };
    });
    const ret = rows.length ? rows.reduce((s, r) => s + r.ret, 0) / rows.length : 0;
    return { userId: m.user_id, name: m.display_name, joinedAt: m.joined_at, picks: rows, ret, value: startingCash * (1 + ret) };
  });
  scored.sort((a, b) => b.ret - a.ret || a.joinedAt.localeCompare(b.joinedAt));
  return scored.map((s, i) => ({ ...s, rank: i + 1 }));
}

export async function currentPrices(tickers: string[]): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (tickers.length === 0) return map;
  const { data } = await supabaseAdmin.from('stocks').select('ticker, current_price').in('ticker', [...new Set(tickers)]);
  for (const r of (data ?? []) as { ticker: string; current_price: number | string | null }[]) {
    const p = Number(r.current_price);
    if (Number.isFinite(p) && p > 0) map.set(r.ticker, p);
  }
  return map;
}
