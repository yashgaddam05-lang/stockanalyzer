-- Naive RAG: documents split into chunks, each chunk embedded (gte-small, 384 dims, via the rag-embed Edge Function).
-- Retrieval is pure vector similarity (cosine), top-k. Service role only: the API reads and writes, browsers never do.
create extension if not exists vector with schema extensions;

create table if not exists public.rag_documents (
  id bigint generated always as identity primary key,
  source text not null,                 -- sec | research
  ticker text,
  form text,                            -- 10-K for SEC filings
  title text not null,
  url text,
  published_at date,
  source_key text not null unique,      -- accession number or research id: never ingest the same thing twice
  chunk_count integer not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists public.rag_chunks (
  id bigint generated always as identity primary key,
  doc_id bigint not null references public.rag_documents (id) on delete cascade,
  ticker text,
  section text,
  ord integer not null,
  content text not null,
  embedding extensions.vector(384) not null
);
create index if not exists rag_chunks_doc_idx on public.rag_chunks (doc_id);
create index if not exists rag_chunks_embedding_idx on public.rag_chunks using hnsw (embedding extensions.vector_cosine_ops);

alter table public.rag_documents enable row level security;
alter table public.rag_chunks enable row level security;
revoke all on public.rag_documents, public.rag_chunks from anon, authenticated;

-- The whole of naive retrieval: the k chunks whose vectors point closest to the question's vector.
create or replace function public.rag_match(query_embedding extensions.vector(384), match_count integer default 6)
returns table (id bigint, doc_id bigint, ticker text, section text, content text, similarity double precision,
               title text, url text, published_at date)
language sql stable
set search_path = public, extensions
as $$
  select c.id, c.doc_id, c.ticker, c.section, c.content,
         1 - (c.embedding <=> query_embedding) as similarity,
         d.title, d.url, d.published_at
  from rag_chunks c join rag_documents d on d.id = c.doc_id
  order by c.embedding <=> query_embedding
  limit least(greatest(match_count, 1), 20);
$$;
revoke execute on function public.rag_match(extensions.vector, integer) from public, anon, authenticated;
grant execute on function public.rag_match(extensions.vector, integer) to service_role;
