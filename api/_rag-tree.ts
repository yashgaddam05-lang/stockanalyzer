// Hierarchical RAG for portfolio picks.
//
// The flat index (rag_chunks) answers "what does filing X say about Y". It can't answer "which stocks suit this
// portfolio": that needs a view of each company as a whole, then the detail behind it. So the index gets two summary
// levels above the chunks (table rag_nodes):
//
//   L1 stock    one profile per ticker, written by Claude from its most typical and most telling chunks, with 0-10 scores
//   L2 section  one summary per filing section (10-K Item 1A, 10-Q Item 2, ...)
//   L3 chunk    the ~1,400-character excerpts already stored
//
// Build (buildTree): per stock, sample chunks -> one Claude call writes the stock profile and every section summary ->
// gte-small embeds them -> rag_nodes. Rebuilt when a newer filing for that stock is indexed.
// Retrieve (portfolioFit): goal -> vector -> rank every L1 profile (similarity + quality scores + 3x score, sector
// spread, what the portfolio already holds) -> shortlist -> best L2 sections of each shortlisted stock -> best L3
// chunks inside those sections -> Claude picks and sizes the positions, citing the chunks.

import { supabaseAdmin } from './_supabase.js';
import { completeChat, type Usage } from './_llm.js';
import { addUsage, costOf } from './_ai.js';
import { cosine, embed, filingSignals, parseVector } from './_rag.js';

const BUILD_MODELS = ['anthropic/claude-haiku-5.5', 'anthropic/claude-sonnet-5.5'];
const JUDGE_MODELS = ['anthropic/claude-sonnet-5.5', 'anthropic/claude-haiku-5.5'];
const SAMPLE_PER_SECTION = 3; // most typical chunks of each section (nearest its average vector)
const EXCERPT_CHARS = 650;
const BUILD_PARALLEL = 3;
const SHORTLIST_EXTRA = 3; // L1 keeps picks + this many for the deeper levels
const SECTIONS_PER_STOCK = 2;
const CHUNKS_PER_STOCK = 3;

// What a portfolio decision turns on. Chunks nearest these are added to each stock's sample, so the profile covers
// money, growth and events even when the section's typical text is boilerplate.
const LENSES = [
  'cash runway, liquidity, going concern, financing, at-the-market offering, dilution, convertible notes',
  'revenue growth, customers, backlog, margins, path to profitability, guidance',
  'upcoming milestones, product launch, FDA approval, certification, contract award, clinical trial results',
];

export type Risk = 'conservative' | 'balanced' | 'aggressive';
type Scores = { growth: number; balance_sheet: number; dilution_risk: number; catalysts: number; execution_risk: number };
type Facts = { company: string; sector: string | null; style: string; strengths: string[]; risks: string[]; catalysts: string[]; scores: Scores };

const BUILD_SYSTEM = `You summarize SEC filing excerpts for 3x Hunter, an educational stock research app.
You are building a two-level index: one profile of the company, and one summary per filing section.
Use only the excerpts. Be concrete: numbers, product names, dates, dollar amounts when the excerpts give them.
Reply with JSON only, no prose, in exactly this shape:
{"profile":"4-6 sentences: what the company does, where growth comes from, money position, the main risk",
 "style":"one of: profitable compounder | growth | turnaround | pre-revenue | cyclical | speculative",
 "strengths":["max 3, short"],"risks":["max 3, short"],"catalysts":["max 3, short, with dates if given"],
 "scores":{"growth":0-10,"balance_sheet":0-10,"dilution_risk":0-10,"catalysts":0-10,"execution_risk":0-10},
 "sections":[{"key":"S1","summary":"2-3 sentences on what this section says"}]}
Scores: growth = revenue/user momentum; balance_sheet = cash vs burn and debt (10 = fortress); dilution_risk = how likely
new shares are issued (10 = constant raises); catalysts = clear near-term events; execution_risk = how much can go wrong.
Write a summary for every section key you are given.`;

const clamp10 = (x: unknown) => Math.max(0, Math.min(10, Math.round(Number(x) || 0)));
const json = <T>(reply: string): T | null => {
  const m = reply.match(/\{[\s\S]*\}/)?.[0];
  if (!m) return null;
  try {
    return JSON.parse(m) as T;
  } catch {
    return null;
  }
};
const body = (content: string) => content.split('\n').slice(1).join(' ').replace(/\s+/g, ' ');

type Sample = { id: number; doc_id: number; section: string | null; form: string | null; title: string; content: string; chunks: number };

/** One stock: sample its chunks, have Claude write L1 + L2, embed, replace its nodes. */
async function buildStock(ticker: string, lensVectors: number[][], onUsage: (u: Usage) => void): Promise<{ sections: number }> {
  const [{ data: sampleRows, error }, { data: stock }] = await Promise.all([
    supabaseAdmin.rpc('rag_section_samples', { p_ticker: ticker, per_section: SAMPLE_PER_SECTION }),
    supabaseAdmin.from('stocks').select('company_name, sector, industry, three_x_score, cash_runway_months, revenue_growth_yoy, market_cap').eq('ticker', ticker).maybeSingle(),
  ]);
  if (error) throw error;
  const samples = (sampleRows ?? []) as Sample[];
  if (!samples.length) throw new Error('no filing chunks');

  // Sections, in filing order (newest first), keyed S1..Sn for the model.
  const sections: { key: string; doc_id: number; section: string | null; title: string; chunks: number }[] = [];
  for (const s of samples) {
    if (!sections.some((x) => x.doc_id === s.doc_id && x.section === s.section)) {
      sections.push({ key: `S${sections.length + 1}`, doc_id: s.doc_id, section: s.section, title: s.title, chunks: s.chunks });
    }
  }
  // Plus the 2 chunks nearest each lens, anywhere in this stock's sections.
  const lensHits = await Promise.all(
    lensVectors.map(async (v) => {
      const { data } = await supabaseAdmin.rpc('rag_match_scoped', {
        query_embedding: JSON.stringify(v),
        doc_ids: sections.map((s) => s.doc_id),
        sections: sections.map((s) => s.section),
        per_pair: 1,
      });
      return ((data ?? []) as { id: number; doc_id: number; section: string | null; content: string }[]).slice(0, 2);
    }),
  );
  const seen = new Set(samples.map((s) => s.id));
  const extra = lensHits.flat().filter((c) => !seen.has(c.id) && seen.add(c.id));
  const all = [...samples.map((s) => ({ id: s.id, doc_id: s.doc_id, section: s.section, content: s.content })), ...extra];
  const keyOf = (c: { doc_id: number; section: string | null }) => sections.find((s) => s.doc_id === c.doc_id && s.section === c.section)?.key ?? '?';

  const st = (stock ?? {}) as { company_name?: string; sector?: string | null; industry?: string | null; three_x_score?: number | null; cash_runway_months?: number | null; revenue_growth_yoy?: number | null; market_cap?: number | null };
  const company = st.company_name ?? ticker;
  const header = [
    `${ticker} (${company}), ${st.sector ?? 'unknown sector'}${st.industry ? `, ${st.industry}` : ''}.`,
    st.market_cap ? `Market cap about $${(st.market_cap / 1e9).toFixed(1)}B.` : '',
    st.revenue_growth_yoy != null ? `Revenue growth ${Math.round(Number(st.revenue_growth_yoy) * 100)}% a year.` : '',
    st.cash_runway_months ? `Cash runway about ${st.cash_runway_months} months.` : '',
  ].filter(Boolean).join(' ');
  const prompt = [
    header,
    '',
    'Sections:',
    ...sections.map((s) => `${s.key} = ${s.title}, ${s.section ?? 'no section'} (${s.chunks} chunks)`),
    '',
    'Excerpts (tagged with their section key):',
    ...all.map((c) => `[${keyOf(c)}] ${body(c.content).slice(0, EXCERPT_CHARS)}`),
  ].join('\n');

  const reply = await completeChat({ tier: 'member', models: BUILD_MODELS, system: [{ text: BUILD_SYSTEM }], messages: [{ role: 'user', content: prompt }], maxTokens: 2000, effort: 'low', onUsage });
  const out = json<{ profile?: string; style?: string; strengths?: string[]; risks?: string[]; catalysts?: string[]; scores?: Partial<Scores>; sections?: { key?: string; summary?: string }[] }>(reply);
  if (!out?.profile) throw new Error('summary reply was not JSON');
  const summaries = sections.map((s) => out.sections?.find((x) => x.key === s.key)?.summary?.trim() || `${s.title} ${s.section ?? ''}`.trim());
  // The company's name and sector go into the embedded text too, so "chip maker" or "biotech" queries match.
  const vectors = await embed([`${ticker} ${company}, ${st.sector ?? ''}. ${out.profile}`, ...sections.map((s, i) => `${ticker} ${s.section ?? ''}: ${summaries[i]}`)]);
  const list = (x: unknown) => (Array.isArray(x) ? x.filter((v): v is string => typeof v === 'string').slice(0, 3) : []);
  const facts: Facts = {
    company,
    sector: st.sector ?? null,
    style: typeof out.style === 'string' ? out.style : 'unknown',
    strengths: list(out.strengths),
    risks: list(out.risks),
    catalysts: list(out.catalysts),
    scores: { growth: clamp10(out.scores?.growth), balance_sheet: clamp10(out.scores?.balance_sheet), dilution_risk: clamp10(out.scores?.dilution_risk), catalysts: clamp10(out.scores?.catalysts), execution_risk: clamp10(out.scores?.execution_risk) },
  };

  await supabaseAdmin.from('rag_nodes').delete().eq('ticker', ticker);
  const { error: insertError } = await supabaseAdmin.from('rag_nodes').insert([
    { level: 'stock', ticker, summary: out.profile.trim(), facts, child_count: sections.length, source_chunk_ids: all.map((c) => c.id), embedding: JSON.stringify(vectors[0]) },
    ...sections.map((s, i) => ({
      level: 'section',
      ticker,
      doc_id: s.doc_id,
      section: s.section,
      summary: summaries[i],
      facts: { title: s.title },
      child_count: s.chunks,
      source_chunk_ids: all.filter((c) => c.doc_id === s.doc_id && c.section === s.section).map((c) => c.id),
      embedding: JSON.stringify(vectors[i + 1]),
    })),
  ]);
  if (insertError) throw insertError;
  return { sections: sections.length };
}

/** Stocks whose filings are indexed but whose summary nodes are missing or older than their newest filing. */
async function staleTickers(): Promise<{ stale: string[]; total: number }> {
  const [{ data: docs }, { data: nodes }] = await Promise.all([
    supabaseAdmin.from('rag_documents').select('ticker, created_at').eq('source', 'sec').not('ticker', 'is', null).limit(5000),
    supabaseAdmin.from('rag_nodes').select('ticker, built_at').eq('level', 'stock').limit(5000),
  ]);
  const newest = new Map<string, string>();
  for (const d of (docs ?? []) as { ticker: string; created_at: string }[]) if (!newest.has(d.ticker) || d.created_at > newest.get(d.ticker)!) newest.set(d.ticker, d.created_at);
  const built = new Map(((nodes ?? []) as { ticker: string; built_at: string }[]).map((n) => [n.ticker, n.built_at]));
  const stale = [...newest].filter(([t, at]) => !built.has(t) || built.get(t)! < at).map(([t]) => t);
  return { stale, total: newest.size };
}

export async function buildTree(opts: { deadlineMs: number; tickers?: string[] }): Promise<{ built: string[]; failed: string[]; remaining: number; costUsd: number; log: string[] }> {
  const deadline = Date.now() + opts.deadlineMs;
  const log: string[] = [];
  const queue = opts.tickers?.length ? opts.tickers.map((t) => t.toUpperCase()) : (await staleTickers()).stale;
  const lensVectors = await embed(LENSES);
  const built: string[] = [];
  const failed: string[] = [];
  let usage: Usage = {};
  let next = 0;
  const worker = async () => {
    // Leave ~25 s per stock: a summary call plus embeddings.
    while (next < queue.length && Date.now() < deadline - 25_000) {
      const ticker = queue[next++];
      try {
        const r = await buildStock(ticker, lensVectors, (u) => (usage = addUsage(usage, u)));
        built.push(ticker);
        log.push(`${ticker}: profile + ${r.sections} section summaries`);
      } catch (error) {
        failed.push(ticker);
        log.push(`${ticker}: failed (${error instanceof Error ? error.message : (error as { message?: string })?.message ?? JSON.stringify(error)})`);
      }
    }
  };
  await Promise.all(Array.from({ length: BUILD_PARALLEL }, worker));
  return { built, failed, remaining: Math.max(0, queue.length - next), costUsd: costOf(usage), log };
}

export async function treeStatus(): Promise<{ stocks: number; sections: number; chunks: number; indexedStocks: number; stale: string[]; builtAt: string | null }> {
  const [{ count: stocks }, { count: sections }, { count: chunks }, { data: last }, st] = await Promise.all([
    supabaseAdmin.from('rag_nodes').select('id', { count: 'exact', head: true }).eq('level', 'stock'),
    supabaseAdmin.from('rag_nodes').select('id', { count: 'exact', head: true }).eq('level', 'section'),
    supabaseAdmin.from('rag_chunks').select('id', { count: 'exact', head: true }),
    supabaseAdmin.from('rag_nodes').select('built_at').order('built_at', { ascending: false }).limit(1),
    staleTickers(),
  ]);
  return { stocks: stocks ?? 0, sections: sections ?? 0, chunks: chunks ?? 0, indexedStocks: st.total, stale: st.stale, builtAt: ((last ?? [])[0] as { built_at: string } | undefined)?.built_at ?? null };
}

// ---------- retrieval ----------

// How much each quality score counts, by risk appetite. Risks count inverted (10 - score).
const QUALITY_WEIGHTS: Record<Risk, Scores> = {
  conservative: { growth: 1, balance_sheet: 2.5, dilution_risk: 2, catalysts: 0.5, execution_risk: 2 },
  balanced: { growth: 1.5, balance_sheet: 1.5, dilution_risk: 1, catalysts: 1, execution_risk: 1 },
  aggressive: { growth: 2.5, balance_sheet: 0.5, dilution_risk: 0.5, catalysts: 2, execution_risk: 0.5 },
};
const FIT_WEIGHTS = { semantic: 0.4, quality: 0.35, threeX: 0.25 };
const MAX_PER_SECTOR = 2;
const HELD_SECTOR_PENALTY = 8;

function quality(s: Scores, risk: Risk): number {
  const w = QUALITY_WEIGHTS[risk];
  const total = w.growth + w.balance_sheet + w.dilution_risk + w.catalysts + w.execution_risk;
  const points = s.growth * w.growth + s.balance_sheet * w.balance_sheet + (10 - s.dilution_risk) * w.dilution_risk + s.catalysts * w.catalysts + (10 - s.execution_risk) * w.execution_risk;
  return Math.round((points / (total * 10)) * 100);
}

export type FitStock = {
  ticker: string;
  company: string;
  sector: string | null;
  style: string;
  profile: string;
  strengths: string[];
  risks: string[];
  catalysts: string[];
  scores: Scores;
  similarity: number;
  semantic: number;
  quality: number;
  three_x: number | null;
  rag_value: number | null;
  sector_penalty: number;
  fit: number;
  held: boolean;
  shortlisted: boolean;
  rank: number;
};
export type FitSection = { ticker: string; doc_id: number; title: string; section: string | null; summary: string; chunks: number; similarity: number; chosen: boolean };
export type FitChunk = { n: number; id: number; ticker: string; doc_id: number; title: string; section: string | null; url: string | null; similarity: number; text: string };
export type FitPick = { ticker: string; role: 'core' | 'growth' | 'speculative'; weight_pct: number; why: string; risk: string; cites: number[] };

const JUDGE_SYSTEM = `You are the portfolio analyst for 3x Hunter, an educational stock research app.
You get an investor's goal, their risk appetite, what they already hold, and a shortlist of stocks found by a
hierarchical search: each with a profile, 0-10 scores, a fit score, and numbered filing excerpts.
Pick the stocks that best serve the goal as new positions, and size them so the new money adds up to 100%.
Roles: core (steadier, larger weight), growth, speculative (small weight, high risk).
Spread risk: avoid stacking one sector or one failure mode. Prefer stocks already scoring well on fit unless the
excerpts give a concrete reason. Cite excerpts like [3] for every factual claim. Never invent numbers.
Reply with JSON only:
{"picks":[{"ticker":"X","role":"core|growth|speculative","weight_pct":30,"why":"1-2 sentences with [n]","risk":"1 sentence with [n]"}],
 "passed":[{"ticker":"Y","reason":"short"}],
 "note":"2-3 sentences on how the picks work together and what to watch. Research, not investment advice."}`;

export async function portfolioFit(opts: { goal: string; risk: Risk; picks: number; portfolioId?: string | null; userId: string; judge?: boolean }): Promise<{
  goal: string;
  risk: Risk;
  held: { ticker: string; sector: string | null }[];
  stocks: FitStock[];
  sections: FitSection[];
  chunks: FitChunk[];
  picks: FitPick[];
  passed: { ticker: string; reason: string }[];
  note: string;
  judged: boolean;
  model: string | null;
  costUsd: number;
  ms: { embed: number; level1: number; level2: number; level3: number; judge: number };
  tree: { stocks: number; sections: number; chunks: number };
}> {
  const t0 = Date.now();
  const [[goalVec], nodeRes, signals, heldRows] = await Promise.all([
    embed([opts.goal]),
    supabaseAdmin.from('rag_nodes').select('ticker, summary, facts, embedding').eq('level', 'stock').limit(1000),
    filingSignals({ limit: 100 }).catch(() => []),
    opts.portfolioId
      ? supabaseAdmin.from('positions').select('ticker').eq('portfolio_id', opts.portfolioId).eq('owner_id', opts.userId).limit(500)
      : Promise.resolve({ data: [] as { ticker: string }[] }),
  ]);
  if (nodeRes.error) throw nodeRes.error;
  const t1 = Date.now();

  // ----- L1: every stock profile -----
  const nodes = (nodeRes.data ?? []) as { ticker: string; summary: string; facts: Facts; embedding: unknown }[];
  if (!nodes.length) throw new Error('The stock tree is empty. Build it first.');
  const heldTickers = [...new Set(((heldRows.data ?? []) as { ticker: string }[]).map((r) => r.ticker.toUpperCase()))];
  const { data: stockRows } = await supabaseAdmin.from('stocks').select('ticker, sector, three_x_score').in('ticker', [...new Set([...nodes.map((n) => n.ticker), ...heldTickers])]);
  const stockInfo = new Map(((stockRows ?? []) as { ticker: string; sector: string | null; three_x_score: number | null }[]).map((r) => [r.ticker, r]));
  const held = heldTickers.map((t) => ({ ticker: t, sector: stockInfo.get(t)?.sector ?? null }));
  const heldSectors = new Set(held.map((h) => h.sector).filter(Boolean));
  const value = new Map(signals.map((s) => [s.ticker, s.rag_value]));

  const sims = nodes.map((n) => cosine(goalVec, parseVector(n.embedding)));
  const lo = Math.min(...sims);
  const hi = Math.max(...sims);
  let stocks: FitStock[] = nodes.map((n, i) => {
    const info = stockInfo.get(n.ticker);
    const sector = info?.sector ?? n.facts.sector ?? null;
    const semantic = hi > lo ? Math.round(((sims[i] - lo) / (hi - lo)) * 100) : 50;
    const q = quality(n.facts.scores, opts.risk);
    const threeX = info?.three_x_score ?? null;
    const penalty = sector && heldSectors.has(sector) ? HELD_SECTOR_PENALTY : 0;
    const fit = Math.round(FIT_WEIGHTS.semantic * semantic + FIT_WEIGHTS.quality * q + FIT_WEIGHTS.threeX * (threeX ?? 50) - penalty);
    return {
      ticker: n.ticker,
      company: n.facts.company,
      sector,
      style: n.facts.style,
      profile: n.summary,
      strengths: n.facts.strengths ?? [],
      risks: n.facts.risks ?? [],
      catalysts: n.facts.catalysts ?? [],
      scores: n.facts.scores,
      similarity: Math.round(sims[i] * 10_000) / 10_000,
      semantic,
      quality: q,
      three_x: threeX,
      rag_value: value.get(n.ticker) ?? null,
      sector_penalty: penalty,
      fit,
      held: heldTickers.includes(n.ticker),
      shortlisted: false,
      rank: 0,
    };
  });
  stocks.sort((a, b) => b.fit - a.fit);
  stocks = stocks.map((s, i) => ({ ...s, rank: i + 1 }));
  // Shortlist greedily by fit: skip what the portfolio already holds, at most MAX_PER_SECTOR per sector.
  const want = opts.picks + SHORTLIST_EXTRA;
  const perSector = new Map<string, number>();
  for (const s of stocks) {
    if (stocks.filter((x) => x.shortlisted).length >= want) break;
    if (s.held) continue;
    const key = s.sector ?? '?';
    if ((perSector.get(key) ?? 0) >= MAX_PER_SECTOR) continue;
    perSector.set(key, (perSector.get(key) ?? 0) + 1);
    s.shortlisted = true;
  }
  const shortlist = stocks.filter((s) => s.shortlisted);
  const t2 = Date.now();

  // ----- L2: sections of the shortlisted stocks -----
  const { data: sectionRows, error: secError } = await supabaseAdmin
    .from('rag_nodes')
    .select('ticker, doc_id, section, summary, facts, child_count, embedding')
    .eq('level', 'section')
    .in('ticker', shortlist.map((s) => s.ticker));
  if (secError) throw secError;
  const sections: FitSection[] = ((sectionRows ?? []) as { ticker: string; doc_id: number; section: string | null; summary: string; facts: { title?: string }; child_count: number; embedding: unknown }[])
    .map((r) => ({ ticker: r.ticker, doc_id: r.doc_id, title: r.facts.title ?? '', section: r.section, summary: r.summary, chunks: r.child_count, similarity: Math.round(cosine(goalVec, parseVector(r.embedding)) * 10_000) / 10_000, chosen: false }))
    .sort((a, b) => b.similarity - a.similarity);
  for (const s of shortlist) sections.filter((x) => x.ticker === s.ticker).slice(0, SECTIONS_PER_STOCK).forEach((x) => (x.chosen = true));
  const chosen = sections.filter((s) => s.chosen);
  const t3 = Date.now();

  // ----- L3: chunks inside the chosen sections -----
  const { data: chunkRows, error: chunkError } = await supabaseAdmin.rpc('rag_match_scoped', {
    query_embedding: JSON.stringify(goalVec),
    doc_ids: chosen.map((s) => s.doc_id),
    sections: chosen.map((s) => s.section),
    per_pair: 2,
  });
  if (chunkError) throw chunkError;
  const raw = (chunkRows ?? []) as { id: number; doc_id: number; ticker: string; section: string | null; content: string; similarity: number; title: string; url: string | null }[];
  const chunks: FitChunk[] = [];
  for (const s of shortlist) {
    for (const c of raw.filter((x) => x.ticker === s.ticker).slice(0, CHUNKS_PER_STOCK)) {
      chunks.push({ n: chunks.length + 1, id: c.id, ticker: c.ticker, doc_id: c.doc_id, title: c.title, section: c.section, url: c.url, similarity: Math.round(c.similarity * 10_000) / 10_000, text: body(c.content).slice(0, 900) });
    }
  }
  const t4 = Date.now();

  // ----- Judge: Claude reads the shortlist and its evidence -----
  let usage: Usage = {};
  let picks: FitPick[] = [];
  let passed: { ticker: string; reason: string }[] = [];
  let note = '';
  let judged = false;
  if (opts.judge !== false) {
    const brief = shortlist
      .map((s) => {
        const ev = chunks.filter((c) => c.ticker === s.ticker).map((c) => `[${c.n}] (${c.title}, ${c.section}) ${c.text.slice(0, 700)}`).join('\n');
        return [
          `## ${s.ticker} · ${s.company} · ${s.sector ?? 'unknown sector'} · ${s.style}`,
          `fit ${s.fit}/100 (goal match ${s.semantic}, quality ${s.quality}, 3x score ${s.three_x ?? 'n/a'})`,
          `scores: growth ${s.scores.growth}, balance sheet ${s.scores.balance_sheet}, dilution risk ${s.scores.dilution_risk}, catalysts ${s.scores.catalysts}, execution risk ${s.scores.execution_risk}`,
          `profile: ${s.profile}`,
          ev,
        ].join('\n');
      })
      .join('\n\n');
    const prompt = [
      `Goal: ${opts.goal}`,
      `Risk appetite: ${opts.risk}`,
      `Already holds: ${held.length ? held.map((h) => `${h.ticker} (${h.sector ?? '?'})`).join(', ') : 'nothing (new portfolio)'}`,
      `Pick up to ${opts.picks} stocks.`,
      '',
      brief,
    ].join('\n');
    try {
      const reply = await completeChat({ tier: 'member', models: JUDGE_MODELS, system: [{ text: JUDGE_SYSTEM }], messages: [{ role: 'user', content: prompt }], maxTokens: 2500, effort: 'low', onUsage: (u) => (usage = addUsage(usage, u)) });
      const out = json<{ picks?: Partial<FitPick>[]; passed?: { ticker?: string; reason?: string }[]; note?: string }>(reply);
      const allowed = new Set(shortlist.map((s) => s.ticker));
      picks = (out?.picks ?? [])
        .filter((p) => typeof p.ticker === 'string' && allowed.has(p.ticker.toUpperCase()))
        .slice(0, opts.picks)
        .map((p) => {
          const text = `${p.why ?? ''} ${p.risk ?? ''}`;
          return {
            ticker: p.ticker!.toUpperCase(),
            role: p.role === 'core' || p.role === 'speculative' ? p.role : 'growth',
            weight_pct: Math.max(0, Math.min(100, Math.round(Number(p.weight_pct) || 0))),
            why: String(p.why ?? ''),
            risk: String(p.risk ?? ''),
            cites: [...new Set([...text.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])).filter((n) => n >= 1 && n <= chunks.length))],
          };
        });
      passed = (out?.passed ?? []).filter((p) => typeof p.ticker === 'string').map((p) => ({ ticker: p.ticker!.toUpperCase(), reason: String(p.reason ?? '') }));
      note = typeof out?.note === 'string' ? out.note : '';
      judged = picks.length > 0;
    } catch {
      judged = false;
    }
  }
  if (!judged) {
    // No judge (or it failed): top fits, weighted by fit.
    const top = shortlist.slice(0, opts.picks);
    const sum = top.reduce((a, s) => a + s.fit, 0) || 1;
    picks = top.map((s) => ({ ticker: s.ticker, role: s.quality >= 60 ? 'core' : s.scores.execution_risk >= 7 ? 'speculative' : 'growth', weight_pct: Math.round((s.fit / sum) * 100), why: s.profile, risk: s.risks[0] ?? '', cites: chunks.filter((c) => c.ticker === s.ticker).map((c) => c.n) }));
  }
  const [{ count: secCount }, { count: chunkCount }] = await Promise.all([
    supabaseAdmin.from('rag_nodes').select('id', { count: 'exact', head: true }).eq('level', 'section'),
    supabaseAdmin.from('rag_chunks').select('id', { count: 'exact', head: true }),
  ]);
  return {
    goal: opts.goal,
    risk: opts.risk,
    held,
    stocks,
    sections,
    chunks,
    picks,
    passed,
    note,
    judged,
    model: usage.model ?? null,
    costUsd: costOf(usage),
    ms: { embed: t1 - t0, level1: t2 - t1, level2: t3 - t2, level3: t4 - t3, judge: Date.now() - t4 },
    tree: { stocks: nodes.length, sections: secCount ?? 0, chunks: chunkCount ?? 0 },
  };
}

// ---------- tree search for the assistant ----------

export type TreeStock = { ticker: string; company: string; sector: string | null; style: string; profile: string; scores: Scores; similarity: number };
export type TreeChunk = { id: number; doc_id: number; ticker: string | null; section: string | null; content: string; similarity: number; title: string; url: string | null; published_at: string | null };

/**
 * Hierarchical retrieval for a question that spans companies ("which of my stocks has the worst dilution risk?").
 * L1: rank every stock profile (or only `tickers`) by meaning. L2: the best sections of the top stocks.
 * L3: the closest chunks inside those sections. Returns all ranked profiles (for comparing scores) and the chunks.
 * No model call: embeddings and SQL only.
 */
export async function treeSearch(question: string, opts: { tickers?: string[]; stocks?: number; k?: number } = {}): Promise<{ ranked: TreeStock[]; chunks: TreeChunk[] }> {
  const top = opts.stocks ?? 5;
  const k = opts.k ?? 8;
  let nodeQuery = supabaseAdmin.from('rag_nodes').select('ticker, summary, facts, embedding').eq('level', 'stock').limit(1000);
  if (opts.tickers?.length) nodeQuery = nodeQuery.in('ticker', opts.tickers.map((t) => t.toUpperCase()));
  const [[vec], { data: nodeRows, error }] = await Promise.all([embed([question]), nodeQuery]);
  if (error) throw error;
  const ranked: TreeStock[] = ((nodeRows ?? []) as { ticker: string; summary: string; facts: Facts; embedding: unknown }[])
    .map((n) => ({
      ticker: n.ticker,
      company: n.facts.company,
      sector: n.facts.sector ?? null,
      style: n.facts.style,
      profile: n.summary,
      scores: n.facts.scores,
      similarity: Math.round(cosine(vec, parseVector(n.embedding)) * 10_000) / 10_000,
    }))
    .sort((a, b) => b.similarity - a.similarity);
  const chosenStocks = ranked.slice(0, top).map((s) => s.ticker);
  if (!chosenStocks.length) return { ranked, chunks: [] };

  const { data: secRows, error: secError } = await supabaseAdmin.from('rag_nodes').select('ticker, doc_id, section, embedding').eq('level', 'section').in('ticker', chosenStocks);
  if (secError) throw secError;
  const sections = ((secRows ?? []) as { ticker: string; doc_id: number; section: string | null; embedding: unknown }[])
    .map((r) => ({ ...r, sim: cosine(vec, parseVector(r.embedding)) }))
    .sort((a, b) => b.sim - a.sim);
  const chosen = chosenStocks.flatMap((t) => sections.filter((s) => s.ticker === t).slice(0, SECTIONS_PER_STOCK));
  if (!chosen.length) return { ranked, chunks: [] };

  const { data: chunkRows, error: chunkError } = await supabaseAdmin.rpc('rag_match_scoped', {
    query_embedding: JSON.stringify(vec),
    doc_ids: chosen.map((s) => s.doc_id),
    sections: chosen.map((s) => s.section),
    per_pair: 2,
  });
  if (chunkError) throw chunkError;
  const raw = (chunkRows ?? []) as TreeChunk[];
  // Round-robin across the stocks in L1 order, so every top stock gets evidence before any gets a second excerpt.
  const perStock = chosenStocks.map((t) => raw.filter((c) => c.ticker === t).slice(0, CHUNKS_PER_STOCK));
  const chunks: TreeChunk[] = [];
  for (let round = 0; chunks.length < k && perStock.some((l) => l.length > round); round++) {
    for (const list of perStock) if (list[round] && chunks.length < k) chunks.push(list[round]);
  }
  return { ranked, chunks };
}
