-- Hybrid RAG: keyword search (Postgres full text) next to vector search, merged with reciprocal rank fusion (RRF).
-- Optional ticker filter, and an optional cap on chunks per document so one filing can't take every slot.

alter table public.rag_chunks add column if not exists tsv tsvector generated always as (to_tsvector('english', content)) stored;
create index if not exists rag_chunks_tsv_idx on public.rag_chunks using gin (tsv);
create index if not exists rag_chunks_ticker_idx on public.rag_chunks (ticker);

create or replace function public.rag_hybrid(
  query_text text,
  query_embedding extensions.vector(384),
  match_count integer default 6,
  filter_tickers text[] default null,
  per_doc integer default 99
)
returns table (id bigint, doc_id bigint, ticker text, section text, content text, similarity double precision,
               title text, url text, published_at date, vec_rank integer, kw_rank integer, score double precision)
language sql stable
set search_path = public, extensions
set hnsw.iterative_scan = relaxed_order -- keep scanning the vector index when the ticker filter discards rows
as $$
  with q as (
    -- Any of the question's words (stemmed, stop words dropped), not all of them: "warn | ai | regul | compani".
    select to_tsquery('english', coalesce(nullif(array_to_string(tsvector_to_array(to_tsvector('english', query_text)), ' | '), ''), 'zzqqxx')) as tsq
  ),
  vec as (
    select c.id, row_number() over (order by c.embedding <=> query_embedding) as r
    from rag_chunks c
    where filter_tickers is null or c.ticker = any (filter_tickers)
    order by c.embedding <=> query_embedding
    limit 40
  ),
  kw as (
    select c.id, row_number() over (order by ts_rank_cd(c.tsv, q.tsq) desc) as r
    from rag_chunks c, q
    where c.tsv @@ q.tsq and (filter_tickers is null or c.ticker = any (filter_tickers))
    order by ts_rank_cd(c.tsv, q.tsq) desc
    limit 40
  ),
  fused as (
    -- RRF: each list contributes 1/(60 + rank). Being high in both lists beats being first in one.
    select coalesce(v.id, k.id) as id, v.r as vr, k.r as kr,
           coalesce(1.0 / (60 + v.r), 0) + coalesce(1.0 / (60 + k.r), 0) as score
    from vec v full join kw k on k.id = v.id
  ),
  ranked as (
    select f.*, row_number() over (partition by c.doc_id order by f.score desc) as dr
    from fused f join rag_chunks c on c.id = f.id
  )
  select c.id, c.doc_id, c.ticker, c.section, c.content,
         1 - (c.embedding <=> query_embedding) as similarity,
         d.title, d.url, d.published_at, r.vr::int, r.kr::int, r.score::float8
  from ranked r
  join rag_chunks c on c.id = r.id
  join rag_documents d on d.id = c.doc_id
  where r.dr <= greatest(per_doc, 1)
  order by r.score desc
  limit least(greatest(match_count, 1), 20);
$$;
revoke execute on function public.rag_hybrid(text, extensions.vector, integer, text[], integer) from public, anon, authenticated;
grant execute on function public.rag_hybrid(text, extensions.vector, integer, text[], integer) to service_role;
