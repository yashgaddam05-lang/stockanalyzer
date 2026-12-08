# RAG data catalog (Phase 0)

Measured 2026-12-07 on Supabase project `irbwaucilrznbqynhtmr` (Postgres + pgvector 0.8.2, 311 MB of 500 MB Free).
Every public table has row-level security on. The question map (112 trader questions → data) lives in
`api/_rag-questions.ts`: 17 answerable now, 47 partly, 48 need data we do not collect. By route:
filings 27, facts 28, both 9, none 48.

## Retrieval paths
- **RAG (embedded text):** `rag_documents`, `rag_chunks`, `rag_nodes`. Only public SEC filing text and the app's own
  research briefs. Nothing personal is ever embedded.
- **SQL (facts):** queried, never embedded. Today the assistant reads them through its briefs; Phase 5 adds
  parameterized tools on a read-only role.
- **User scope only:** read at question time with the user's own login (RLS), to scope "my" questions.
- **Never AI:** personal data and secrets. The AI must not read these (Phase 2 moves them to a `private` schema).

## Tables
| Table | Rows | Size | Changes | Free text | Personal data | Path |
|---|---:|---:|---|---|---|---|
| price_daily | 738k | 143 MB | weekdays 23:00 | – | – | SQL |
| rag_chunks | 7.5k | 55 MB | nightly 09:30 | content | – | RAG |
| score_history | 87k | 38 MB | weekdays | – | – | SQL |
| sec_filings | 52k | 20 MB | nightly 10:00 | description | – | SQL (index of filings) |
| insider_transactions | 32k | 13 MB | nightly 10:00 | – | insider names (public SEC data) | SQL |
| securities | 7.7k | 5 MB | rarely | – | – | SQL |
| smart_money_holdings / _signals / _filings / _managers | 13k | 3 MB | nightly 10:30 | – | – | SQL |
| stocks | 571 | 1 MB | weekdays 23:00 | thesis | – | SQL |
| rag_nodes | 174 | 0.6 MB | nightly 09:45 | summary | – | RAG (tree) |
| catalysts | 1.1k | 0.5 MB | research crons | title, notes | – | SQL |
| market_regime_snapshots | 36 | 0.4 MB | daily 22:00 | – | – | SQL |
| market_research | 52 | 0.3 MB | 12/15/21 weekdays | content | – | RAG (briefs) |
| rag_documents | 125 | 0.1 MB | nightly | title | – | RAG |
| positions, portfolios, watchlists, watchlist_items | small | – | by user | notes | **user holdings** | User scope only |
| user_preferences, alerts, alert_events, paper_accounts, leagues, league_members | small | – | by user | – | **user data** | User scope only |
| assistant_sessions | 20 | 0.2 MB | by user | transcript | **user conversations** | Never AI (except own session) |
| reserve_leads, lendready_leads | small | – | by visitors | – | **email, name, phone** | Never AI |
| brokerage_links | small | – | by user | – | **brokerage secrets** | Never AI |
| subscriptions, ai_credit_grants, referrals, referral_codes | small | – | billing | – | **Stripe ids** | Never AI |
| ai_usage, assistant_usage, voice_usage, user_events | small | – | per request | – | user ids | Never AI (ops only) |
| rag_api_keys, agency_chat_config, app_admins, app_settings | small | – | rarely | – | **key hashes** | Never AI |

## Access today (gap list)
- RAG code reads with `service_role`, which bypasses RLS. No read-only AI role yet (Phase 2: `ai_reader`).
- Lead tables share the `public` schema with RAG tables (Phase 2: move to `private`).
- The app's own login is used only to scope "my" questions (`ownTickers` in `api/_rag-route.ts`).

## AWS
- S3 corpus `3xhunter-rag-corpus-677307222200`, S3 Vectors `rag-chunks` (Titan 1,024, empty until quota) and
  `rag-chunks-gte` (384, mirrored from Supabase), Bedrock KB `L52IYOCGCE`. Stack `hunter3x-rag` from `infra/rag.yaml`.
