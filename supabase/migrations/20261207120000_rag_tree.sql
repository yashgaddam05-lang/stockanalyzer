-- Hierarchical RAG: two summary levels above the chunks.
--   level 'stock'   one per ticker: a profile Claude wrote from that stock's filing excerpts, plus 0-10 scores
--   level 'section' one per filing section (e.g. AAPL 10-K Item 1A): a short summary of that section
--   (level 'chunk' is rag_chunks itself)
-- Retrieval walks down: rank stock profiles, then sections inside the best stocks, then chunks inside the best sections.

create table if not exists public.rag_nodes (
  id bigint generated always as identity primary key,
  level text not null check (level in ('stock', 'section')),
  ticker text not null,
  doc_id bigint references public.rag_documents (id) on delete cascade, -- section nodes only
  section text,                                                          -- section nodes only
  summary text not null,
  facts jsonb not null default '{}'::jsonb,   -- stock: scores, strengths, risks, catalysts
  child_count integer not null default 0,     -- stock: sections under it; section: chunks under it
  source_chunk_ids bigint[] not null default '{}',
  embedding extensions.vector(384) not null,
  built_at timestamptz not null default now()
);
create unique index if not exists rag_nodes_stock_key on public.rag_nodes (ticker) where level = 'stock';
create unique index if not exists rag_nodes_section_key on public.rag_nodes (doc_id, section) where level = 'section';
create index if not exists rag_nodes_level_idx on public.rag_nodes (level, ticker);
alter table public.rag_nodes enable row level security;

-- Chunks nearest the query, only inside the given (doc, section) pairs, at most per_pair from each.
create or replace function public.rag_match_scoped(
  query_embedding extensions.vector(384),
  doc_ids bigint[],
  sections text[],
  per_pair integer default 2
)
returns table (id bigint, doc_id bigint, ticker text, section text, content text, similarity double precision, title text, url text, published_at date)
language sql stable
set search_path = public, extensions
as $$
  with pairs as (select * from unnest(doc_ids, sections) as p(doc_id, section)),
  ranked as (
    select c.id, c.doc_id, c.ticker, c.section, c.content, 1 - (c.embedding <=> query_embedding) as similarity,
           row_number() over (partition by c.doc_id, c.section order by c.embedding <=> query_embedding) as r
    from rag_chunks c join pairs p on p.doc_id = c.doc_id and p.section is not distinct from c.section
  )
  select r.id, r.doc_id, r.ticker, r.section, r.content, r.similarity, d.title, d.url, d.published_at
  from ranked r join rag_documents d on d.id = r.doc_id
  where r.r <= greatest(per_pair, 1)
  order by r.similarity desc;
$$;
revoke execute on function public.rag_match_scoped(extensions.vector, bigint[], text[], integer) from public, anon, authenticated;
grant execute on function public.rag_match_scoped(extensions.vector, bigint[], text[], integer) to service_role;

-- The chunks most typical of each section of one stock's filings (closest to the section's average vector).
-- Feeds the summary pass: what a section mostly says, without reading all of it.
create or replace function public.rag_section_samples(p_ticker text, per_section integer default 4)
returns table (id bigint, doc_id bigint, section text, form text, title text, content text, chunks integer)
language sql stable
set search_path = public, extensions
as $$
  with secs as (
    select c.doc_id, c.section, avg(c.embedding) as centroid, count(*)::int as n
    from rag_chunks c join rag_documents d on d.id = c.doc_id
    where c.ticker = p_ticker and d.source = 'sec'
    group by c.doc_id, c.section
  ),
  ranked as (
    select c.id, c.doc_id, c.section, c.content, s.n,
           row_number() over (partition by c.doc_id, c.section order by c.embedding <=> s.centroid) as r
    from rag_chunks c join secs s on s.doc_id = c.doc_id and s.section is not distinct from c.section
  )
  select r.id, r.doc_id, r.section, d.form, d.title, r.content, r.n
  from ranked r join rag_documents d on d.id = r.doc_id
  where r.r <= greatest(per_section, 1)
  order by d.published_at desc, r.doc_id, r.section, r.r;
$$;
revoke execute on function public.rag_section_samples(text, integer) from public, anon, authenticated;
grant execute on function public.rag_section_samples(text, integer) to service_role;
