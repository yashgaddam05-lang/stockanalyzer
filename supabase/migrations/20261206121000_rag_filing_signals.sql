-- Filing-metadata signals per active stock, for ranking where reading filing text pays off (see filingSignals in api/_rag.ts).
create or replace function public.rag_filing_signals(p_ticker text default null, p_limit integer default 25)
returns table (ticker text, company_name text, sector text, three_x_score integer, market_cap_b numeric, cash_runway_months numeric,
               ten_k bigint, ten_q bigint, eight_k_180d bigint, offerings_365d bigint, activist_13d bigint, form4_90d bigint,
               upcoming_catalysts bigint, indexed text[])
language sql stable
set search_path = public
as $$
  with s as (
    select * from stocks
    where is_active and (p_ticker is null or stocks.ticker = p_ticker)
    order by three_x_score desc nulls last, market_cap desc nulls last
    limit case when p_ticker is null then greatest(least(p_limit, 100), 1) * 3 else 1 end
  )
  select s.ticker, s.company_name, s.sector, s.three_x_score::int, round(s.market_cap / 1e9, 1), s.cash_runway_months::numeric,
    count(*) filter (where f.form = '10-K'),
    count(*) filter (where f.form = '10-Q'),
    count(*) filter (where f.form = '8-K' and f.filed_at > current_date - 180),
    count(*) filter (where f.form like '424B%' and f.filed_at > current_date - 365),
    count(*) filter (where f.form like 'SCHEDULE 13D%'),
    count(*) filter (where f.form = '4' and f.filed_at > current_date - 90),
    (select count(*) from catalysts c where c.ticker = s.ticker and c.event_date >= current_date),
    coalesce((select array_agg(distinct d.form order by d.form) from rag_documents d where d.ticker = s.ticker and d.source = 'sec'), '{}')
  from s left join sec_filings f on f.ticker = s.ticker
  group by s.ticker, s.company_name, s.sector, s.three_x_score, s.market_cap, s.cash_runway_months;
$$;
revoke execute on function public.rag_filing_signals(text, integer) from public, anon, authenticated;
grant execute on function public.rag_filing_signals(text, integer) to service_role;
