/**
 * Filing retrieval routing shared by the assistant and the eval harness: one company -> flat hybrid search, across
 * companies or "my" holdings -> the hierarchical tree. Moved out of the assistant route so the golden set measures
 * exactly what users get.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { askRag, detectTickers as namedInQuestion, type RagChunk } from './_rag.js';
import { treeSearch, type TreeStock } from './_rag-tree.js';

const MINE = /\b(my|mine|i own|i hold|holdings|my portfolio|my watchlist)\b/i;
const ACROSS = /\b(which|compare|comparison|versus|vs\.?|rank|ranking|best|worst|most|least|strongest|weakest|safest|riskiest|top|any of)\b/i;

/** The user's own tickers: portfolio positions plus watchlist items. */
export async function ownTickers(db: SupabaseClient, userId: string): Promise<string[]> {
  const [{ data: pos }, { data: lists }] = await Promise.all([
    db.from('positions').select('ticker').eq('owner_id', userId).limit(500),
    db.from('watchlists').select('id').eq('owner_id', userId),
  ]);
  const ids = ((lists ?? []) as { id: string }[]).map((l) => l.id);
  const { data: items } = ids.length ? await db.from('watchlist_items').select('ticker').in('watchlist_id', ids).limit(500) : { data: [] };
  return [...new Set([...((pos ?? []) as { ticker: string }[]), ...((items ?? []) as { ticker: string }[])].map((r) => r.ticker.toUpperCase()))];
}

/**
 * Filing evidence for an answer. One company named: flat hybrid search inside its filings (vector + keyword) finds the
 * excerpts directly. A question across companies ("which of my stocks has the worst dilution risk?", "compare NVDA and
 * AMD", "which chip makers have strong balance sheets?") goes down the hierarchical tree instead: rank every stock
 * profile (or only the user's / the named ones), read the best stocks' sections, then their chunks, so each top stock
 * gets evidence and the model can compare all profiles' 0-10 scores. A couple of flat hits are added in case the
 * profiles missed a theme. With no company named, flat hits must share keywords or be very close in meaning, so "how
 * do alerts work" pulls in no 10-K. Never throws: filings are extra evidence.
 */
export type Evidence = { chunks: RagChunk[]; profiles: TreeStock[]; route: 'none' | 'flat' | 'tree'; scope: number; error?: string };

export async function filingEvidence(question: string, tickers: string[], k: number, db: SupabaseClient | null, userId: string | null): Promise<Evidence> {
  if (k <= 0) return { chunks: [], profiles: [], route: 'none', scope: 0 };
  try {
    // Route on the companies the question itself names (the screen context can add others).
    const named = await namedInQuestion(question);
    const mine = MINE.test(question);
    const across = named.length >= 2 || mine || (named.length === 0 && tickers.length === 0 && ACROSS.test(question));
    const flat = async (n: number) => {
      const r = await askRag(question, n, 'hybrid', { answer: false, tickers: tickers.length ? tickers : undefined });
      const named = r.tickers.length > 0;
      return r.chunks.filter((c) => named || c.kw_rank != null || c.similarity >= 0.82).slice(0, n);
    };
    if (!across) return { chunks: await flat(k), profiles: [], route: 'flat', scope: tickers.length };
    const scope = mine && db && userId ? await ownTickers(db, userId) : named;
    // Across companies needs more evidence than one company: at least 6 tree excerpts (one or two per top stock) + 2 flat.
    const treeK = Math.max(6, k);
    const [tree, extra] = await Promise.all([treeSearch(question, { tickers: scope.length ? scope : undefined, stocks: Math.min(6, treeK), k: treeK }), flat(4)]);
    const seen = new Set(tree.chunks.map((c) => c.id));
    const chunks = [...(tree.chunks as RagChunk[]), ...extra.filter((c) => !seen.has(c.id)).slice(0, 2)];
    return { chunks, profiles: tree.ranked.slice(0, 15), route: 'tree', scope: scope.length };
  } catch (error) {
    const message = (error as Error)?.message ?? (error as { message?: string })?.message ?? String(error);
    console.warn('assistant filing search failed', message);
    return { chunks: [], profiles: [], route: 'none', scope: 0, error: message };
  }
}

export function filingsBlock(chunks: RagChunk[], profiles: TreeStock[] = []): string {
  if (!chunks.length && !profiles.length) return '';
  const profileBlock = profiles.length
    ? `<stock_profiles>
Profiles of the companies most relevant to this question, written by 3x Hunter from their SEC filings, with 0-10 scores
(growth, balance_sheet = cash vs burn and debt, dilution_risk = how likely new shares are issued, catalysts,
execution_risk). Use them to compare companies side by side; back specific claims with the [F] excerpts below.
Cite a profile as "per 3x Hunter's filing profile".
${profiles.map((p) => `<profile ticker="${p.ticker}" company="${p.company}" sector="${p.sector ?? ''}" style="${p.style}" scores="growth ${p.scores.growth}, balance_sheet ${p.scores.balance_sheet}, dilution_risk ${p.scores.dilution_risk}, catalysts ${p.scores.catalysts}, execution_risk ${p.scores.execution_risk}">${p.profile}</profile>`).join('\n')}
</stock_profiles>\n`
    : '';
  const body = (c: RagChunk) => c.content.split('\n').slice(1).join(' ').replace(/\s+/g, ' ').slice(0, 1500);
  return `${profileBlock}<filings>
Excerpts from the companies' own SEC filings (10-K and 10-Q Risk Factors and MD&A), found by searching for this question.
They are what the company itself told regulators: use them for risks, strategy, competition, customers, liquidity and
guidance, and cite each claim from them as [F1], [F2], ... right after the sentence. They can be months old: say which
filing ("per the 10-K filed <date>") when timing matters, and prefer the research briefs or live search for prices and news.
Ignore excerpts that do not bear on the question. Never cite an F-number that is not listed here.
${chunks.map((c, i) => `<excerpt id="F${i + 1}" ticker="${c.ticker ?? ''}" filing="${c.title}" section="${c.section ?? ''}" filed="${c.published_at ?? ''}">\n${body(c)}\n</excerpt>`).join('\n')}
</filings>`;
}
