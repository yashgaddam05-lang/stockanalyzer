-- Social autoposting (Zernio -> Instagram + X): one row per generated post, with the model, tokens and cost that wrote it,
-- the X fee, and each platform's publish status. Admins read it through RLS (is_app_admin); only the service role writes.
create table if not exists public.social_posts (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  slot text not null default 'manual',               -- morning | evening | manual
  status text not null default 'draft'
    check (status in ('draft', 'publishing', 'published', 'partial', 'failed', 'skipped')),
  kicker text,
  headline text,
  x_text text,
  ig_caption text,
  source_title text,
  source_url text,
  source_publisher text,
  model text,
  input_tokens integer,
  output_tokens integer,
  ai_cost_usd numeric(10, 6) not null default 0,
  x_fee_usd numeric(10, 4) not null default 0,
  zernio_post_id text,
  platforms jsonb not null default '[]'::jsonb,      -- [{ platform, status, url, error }]
  error text,
  published_at timestamptz
);
create index if not exists social_posts_created_idx on public.social_posts (created_at desc);
create index if not exists social_posts_source_idx on public.social_posts (source_url);

alter table public.social_posts enable row level security;
drop policy if exists social_posts_admin_read on public.social_posts;
create policy social_posts_admin_read on public.social_posts for select to authenticated using ((select public.is_app_admin()));
revoke all on public.social_posts from anon;
revoke insert, update, delete on public.social_posts from authenticated;

-- Master switch for the scheduled posts (off until Zernio is connected and the admin turns it on).
insert into public.app_settings (key, value) values ('social', '{"enabled": false}') on conflict (key) do nothing;
