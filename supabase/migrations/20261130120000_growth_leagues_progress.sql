-- Growth layer: activity events (streaks + achievements), invite codes and referrals, Campus Leagues.
-- All tables are server-only: RLS on, no policies. API routes read/write them with the service role
-- after authenticating the caller, so no user can read another user's rows directly.

create table if not exists public.user_events (
  id bigserial primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  event text not null check (event in (
    'visit', 'simulation_run', 'best_mix_found', 'simulator_saved', 'simulator_download',
    'card_shared', 'league_joined', 'league_created', 'invite_copied'
  )),
  meta jsonb not null default '{}'::jsonb,
  day date not null default (now() at time zone 'utc')::date,
  created_at timestamptz not null default now()
);
create index if not exists user_events_user_idx on public.user_events (user_id, event);
create index if not exists user_events_created_idx on public.user_events (created_at);
-- One visit row per user per day keeps streaks cheap and the table small.
create unique index if not exists user_events_one_visit_per_day on public.user_events (user_id, day) where event = 'visit';
alter table public.user_events enable row level security;

create table if not exists public.referral_codes (
  user_id uuid primary key references auth.users(id) on delete cascade,
  code text not null unique check (code ~ '^[A-Z0-9]{6,10}$'),
  created_at timestamptz not null default now()
);
alter table public.referral_codes enable row level security;

create table if not exists public.referrals (
  referred_id uuid primary key references auth.users(id) on delete cascade,
  referrer_id uuid not null references auth.users(id) on delete cascade,
  source text not null default 'link' check (source in ('link', 'league')),
  created_at timestamptz not null default now(),
  check (referred_id <> referrer_id)
);
create index if not exists referrals_referrer_idx on public.referrals (referrer_id);
alter table public.referrals enable row level security;

create table if not exists public.leagues (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (code ~ '^[A-Z0-9]{6}$'),
  name text not null check (char_length(name) between 2 and 60),
  school text check (school is null or char_length(school) <= 80),
  owner_id uuid not null references auth.users(id) on delete cascade,
  starting_cash numeric not null default 10000,
  max_picks int not null default 5 check (max_picks between 1 and 10),
  ends_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists leagues_owner_idx on public.leagues (owner_id);
alter table public.leagues enable row level security;

create table if not exists public.league_members (
  league_id uuid not null references public.leagues(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  display_name text not null check (char_length(display_name) between 2 and 30),
  -- [{ticker, entry}] equal-weight picks, entry = last refreshed price when joined
  picks jsonb not null,
  joined_at timestamptz not null default now(),
  primary key (league_id, user_id)
);
create index if not exists league_members_user_idx on public.league_members (user_id);
alter table public.league_members enable row level security;
