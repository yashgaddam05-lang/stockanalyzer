-- Phase 1 (measurement): golden questions with known answers, eval runs, and one result row per question per run.
-- Service role only (RLS on, no policies): written and read by /api/rag admin actions and the nightly eval cron.

create table if not exists public.rag_golden (
  id bigint generated always as identity primary key,
  qid integer not null,                         -- trader question id in api/_rag-questions.ts
  kind text not null check (kind in ('single', 'cross', 'trap')),
  theme text not null,
  question text not null,
  tickers text[] not null default '{}',
  expected_answer text not null,
  key_facts text[] not null default '{}',
  proof_chunk_ids bigint[] not null default '{}',
  status text not null default 'draft' check (status in ('draft', 'approved', 'rejected')),
  source text not null default 'generated',     -- generated | manual | feedback
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  unique (qid, tickers)
);
alter table public.rag_golden enable row level security;

create table if not exists public.rag_eval_runs (
  id bigint generated always as identity primary key,
  label text,
  trigger text not null default 'manual',       -- manual | cron | deploy
  git_sha text,
  config jsonb not null default '{}',
  status text not null default 'running' check (status in ('running', 'done', 'failed')),
  total integer not null default 0,
  scores jsonb,
  gate jsonb,
  cost_usd numeric(12, 6) not null default 0,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);
alter table public.rag_eval_runs enable row level security;

create table if not exists public.rag_eval_results (
  run_id bigint not null references public.rag_eval_runs (id) on delete cascade,
  golden_id bigint not null references public.rag_golden (id) on delete cascade,
  route text,
  retrieved_ids bigint[] not null default '{}',
  hit boolean,                                  -- a proving chunk was retrieved (null for traps)
  answer text,
  correct numeric,                              -- 0, 0.5, 1 from the judge
  faithful numeric,                             -- share of claims backed by the cited excerpts
  facts_found integer,
  refused boolean,
  unsupported text[] not null default '{}',
  retrieval_ms integer,
  latency_ms integer,
  cost_usd numeric(12, 6),                      -- answer cost (what a user's question costs)
  judge_cost_usd numeric(12, 6),
  error text,
  created_at timestamptz not null default now(),
  primary key (run_id, golden_id)
);
alter table public.rag_eval_results enable row level security;

create index if not exists rag_eval_runs_started_idx on public.rag_eval_runs (started_at desc);
