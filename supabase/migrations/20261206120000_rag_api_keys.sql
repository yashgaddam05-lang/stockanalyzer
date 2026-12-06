-- Personal API keys so tools outside the browser (the VS Code MCP server) can query the RAG.
-- Only a SHA-256 of each key is stored; the key itself is shown once when an admin creates it.
create table if not exists public.rag_api_keys (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  label text not null default 'VS Code',
  key_hash text not null unique,
  key_hint text not null, -- last 4 characters, to tell keys apart
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
alter table public.rag_api_keys enable row level security;
revoke all on public.rag_api_keys from anon, authenticated;
