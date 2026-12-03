// Read-only 3x Hunter data from the public site API. Agents never touch the database directly.
const base = () => (process.env.API_BASE || 'https://3xhunter.com').replace(/\/$/, '');

async function get<T>(path: string, timeoutMs = 8000): Promise<T | null> {
  try {
    const r = await fetch(`${base()}/api/${path}`, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': '3xhunter-agents/1' } });
    return r.ok ? ((await r.json()) as T) : null;
  } catch {
    return null;
  }
}

type StockRow = Record<string, unknown> & { ticker: string };
let stocksCache: { at: number; rows: StockRow[] } | null = null;

/** The full tracked-stock table (~570 rows), cached 10 minutes per warm Lambda. */
export async function allStocks(): Promise<StockRow[]> {
  if (stocksCache && Date.now() - stocksCache.at < 600_000) return stocksCache.rows;
  const rows = await get<StockRow[]>('stocks', 15000);
  if (rows?.length) stocksCache = { at: Date.now(), rows };
  return stocksCache?.rows ?? [];
}

export const normalizeTicker = (t: string) => t.trim().toUpperCase().replace(/[^A-Z0-9.-]/g, '').slice(0, 10);

/** Trims a row to the fields an analyst needs, so prompts stay small. */
export function slimStock(row: StockRow): Record<string, unknown> {
  const drop = /(^id$|_at$|raw|json|history|logo|description)/i;
  return Object.fromEntries(Object.entries(row).filter(([k, v]) => !drop.test(k) && v !== null && v !== ''));
}

export async function stockDossier(tickerIn: string) {
  const ticker = normalizeTicker(tickerIn);
  const [rows, history, catalysts, filings, smartMoney, news] = await Promise.all([
    allStocks(),
    get<{ entries?: unknown[] }>(`score-history?ticker=${ticker}`),
    get<{ catalysts?: unknown[] }>(`catalysts?ticker=${ticker}`),
    get<{ filings?: unknown[] }>(`filings?ticker=${ticker}`),
    get<Record<string, unknown>>(`smart-money?ticker=${ticker}`),
    get<{ items?: { title?: string; publisher?: string; published_at?: string }[] }>(`news?ticker=${ticker}&limit=6`),
  ]);
  const row = rows.find((r) => r.ticker === ticker);
  return {
    ticker,
    tracked: Boolean(row),
    stock: row ? slimStock(row) : null,
    scoreHistory: (history?.entries ?? []).slice(0, 12),
    catalysts: (catalysts?.catalysts ?? []).slice(0, 8),
    filings: (filings?.filings ?? []).slice(0, 8).map((f) => {
      const o = f as Record<string, unknown>;
      return { form: o.form_type ?? o.form, filed: o.filed_at ?? o.filing_date, title: o.title ?? o.description };
    }),
    smartMoney,
    headlines: (news?.items ?? []).slice(0, 6).map((n) => ({ title: n.title, publisher: n.publisher, at: n.published_at })),
  };
}

export async function marketSnapshot() {
  const [regime, news, catalysts] = await Promise.all([
    get<{ latest?: unknown }>('market-regime'),
    get<{ items?: { title?: string; publisher?: string }[] }>('news?limit=8'),
    get<{ catalysts?: unknown[] }>('catalysts?limit=10'),
  ]);
  return { regime: regime?.latest ?? null, headlines: (news?.items ?? []).slice(0, 8).map((n) => ({ title: n.title, publisher: n.publisher })), upcomingCatalysts: catalysts?.catalysts ?? [] };
}

export async function productKnowledge(): Promise<string> {
  return (await get<{ knowledge?: string }>('agent-knowledge'))?.knowledge ?? '';
}

export async function screen(opts: { sector?: string; minScore?: number; limit?: number }) {
  const rows = await allStocks();
  const sector = opts.sector?.toLowerCase();
  return rows
    .filter((r) => (!sector || String(r.sector ?? '').toLowerCase().includes(sector)) && Number(r.three_x_score ?? 0) >= (opts.minScore ?? 0))
    .sort((a, b) => Number(b.three_x_score ?? 0) - Number(a.three_x_score ?? 0))
    .slice(0, Math.min(opts.limit ?? 10, 25))
    .map((r) => ({ ticker: r.ticker, name: r.company_name, sector: r.sector, score: r.three_x_score, risk: r.risk_score, price: r.current_price }));
}
