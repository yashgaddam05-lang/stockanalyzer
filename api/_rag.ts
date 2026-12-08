// Naive RAG over SEC 10-K text and the shared research briefs.
//
// Ingest (nightly cron + the Admin "Ingest" button):
//   document -> plain text -> fixed-size chunks with a header line -> gte-small vectors (rag-embed Edge Function)
//   -> rag_documents + rag_chunks in Supabase.
// Ask (Admin "RAG lab"):
//   question -> vector -> rag_match (top k by cosine similarity, nothing else) -> chunks pasted into the prompt -> Claude.
// "Naive" on purpose: no keyword search, no ticker filter, no reranking. It is the baseline later versions must beat.

import { supabaseAdmin, supabaseUrl } from './_supabase.js';
import { completeChat, type Usage } from './_llm.js';
import { addUsage, costOf } from './_ai.js';

const CHUNK_CHARS = 1400; // ~350 tokens; gte-small reads at most 512 tokens
const OVERLAP_CHARS = 200; // carried into the next chunk so a sentence on the boundary survives in one piece
const EMBED_BATCH = 2; // texts per rag-embed call: ~0.9s CPU, safely under the free plan's ~2s per request
const EMBED_PARALLEL = 3;
const SECTION_MAX_CHARS = 120_000; // cap per 10-K section (~85 chunks)
// ~5 KB per chunk and ~110 chunks per 10-K: 250 filings keep the database near 400 MB, under the Free plan's 500 MB.
// Raise RAG_MAX_FILINGS after moving to Supabase Pro.
const MAX_FILINGS = Number(process.env.RAG_MAX_FILINGS ?? 200); // 10-Ks + 10-Qs; ~0.9 MB each keeps the Free plan under 500 MB
const TENQ_MIN_SCORE = 50; // stocks scoring at least this also get their latest 10-Q (fresher risks and results)
const TENQ_MIN_VALUE = 60; // ...as do stocks whose RAG value is at least this (fast-moving dilution and event stories)
// Tried 14 x 550 to cut latency (eval run 4): 7 golden questions lost their proving passage (hit 0.96 -> 0.88). Keep 20 x 700.
const RERANK_CANDIDATES = 20; // hybrid hands the reranker this many (rag_hybrid's maximum)
const RERANK_SNIPPET = 700; // characters of each candidate the reranker reads
const RERANK_TIMEOUT_MS = 3500; // typical rerank is 1-2.5 s
const RERANK_MODELS = ['anthropic/claude-haiku-5.5'];
const ANSWER_MODELS = ['anthropic/claude-haiku-5.5', 'anthropic/claude-sonnet-5.5'];

export type RagChunk = {
  id: number;
  doc_id: number;
  ticker: string | null;
  section: string | null;
  content: string;
  similarity: number;
  title: string;
  url: string | null;
  published_at: string | null;
  /** Hybrid only: place in the vector list and the keyword list (null = not in that list), and the fused RRF score. */
  vec_rank?: number | null;
  kw_rank?: number | null;
  score?: number;
  /** Rerank only: place in the hybrid candidate list (1-based) and the 0-10 relevance score the reranker gave. */
  hybrid_rank?: number;
  rerank_score?: number | null;
};

export type RagMode = 'naive' | 'hybrid' | 'rerank';

function anonKey(): string {
  return process.env.SUPABASE_ANON_KEY ?? process.env.VITE_SUPABASE_ANON_KEY ?? process.env.DATABASE_ANON_KEY ?? '';
}

async function edge(name: string, body: unknown, timeoutMs: number): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(`${supabaseUrl}/functions/v1/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${anonKey()}` },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/** Text -> 384-number unit vectors. Batches of 2, three in flight, up to three retries (HTTP 546 = CPU limit hit). */
export async function embed(texts: string[]): Promise<number[][]> {
  const batches: string[][] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH) batches.push(texts.slice(i, i + EMBED_BATCH));
  const out: number[][][] = new Array(batches.length);
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const i = next++;
      for (let attempt = 0; ; attempt++) {
        const res = await edge('rag-embed', { texts: batches[i] }, 30_000).catch(() => null);
        const data = res?.ok ? ((await res.json()) as { embeddings?: number[][] }) : null;
        if (data?.embeddings?.length === batches[i].length) {
          out[i] = data.embeddings;
          break;
        }
        if (attempt >= 3) throw new Error(`Embedding failed (HTTP ${res?.status ?? 'timeout'}).`);
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(EMBED_PARALLEL, batches.length) }, worker));
  return out.flat();
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', mdash: '—', ndash: '–', hellip: '…' };

/** Filing HTML -> readable text, one block per line. Drops inline XBRL headers, scripts, styles and tables of numbers. */
export function htmlToText(html: string): string {
  return html
    .replace(/<ix:header[\s\S]*?<\/ix:header>/gi, ' ')
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|tr|li|h[1-6]|table)>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#(x?)([0-9a-f]+);/gi, (_, hex: string, n: string) => String.fromCodePoint(parseInt(n, hex ? 16 : 10)))
    .replace(/&([a-z]+);/gi, (m, name: string) => ENTITIES[name.toLowerCase()] ?? m)
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n[ \n]*/g, '\n')
    .trim();
}

/**
 * The text between a heading and the next one, e.g. "Item 1A" up to "Item 1B". A 10-K names each item twice (table of
 * contents, then the real section), so take the longest span: the table-of-contents entry is a few characters long.
 */
export function extractSection(text: string, start: RegExp, end: RegExp): string {
  let best = '';
  const starts = [...text.matchAll(new RegExp(start.source, 'gi'))];
  for (const m of starts) {
    const from = m.index ?? 0;
    const rest = text.slice(from + m[0].length);
    const stop = rest.search(new RegExp(end.source, 'i'));
    const span = text.slice(from, from + m[0].length + (stop < 0 ? Math.min(rest.length, SECTION_MAX_CHARS) : stop));
    if (span.length > best.length) best = span;
  }
  return best.slice(0, SECTION_MAX_CHARS).trim();
}

const RISK = { name: 'Item 1A Risk Factors', start: /\n\s*item\s*1a\.?\s*[-–—:]?\s*risk factors/, end: /\n\s*item\s*(1b|1c|2)\.?\s/ };
const SECTIONS: Record<'10-K' | '10-Q', { name: string; start: RegExp; end: RegExp }[]> = {
  '10-K': [RISK, { name: "Item 7 Management's Discussion and Analysis", start: /\n\s*item\s*7\.?\s*[-–—:]?\s*management/, end: /\n\s*item\s*(7a|8)\.?\s/ }],
  // A 10-Q puts MD&A in Part I Item 2 and any updated risk factors in Part II Item 1A.
  '10-Q': [{ name: "Item 2 Management's Discussion and Analysis", start: /\n\s*item\s*2\.?\s*[-–—:]?\s*management/, end: /\n\s*item\s*(3|4)\.?\s/ }, RISK],
};

/** Fixed-size chunks that break at a sentence or line end when one is close, with a small overlap. */
export function chunkText(text: string): string[] {
  const chunks: string[] = [];
  let at = 0;
  while (at < text.length) {
    let end = Math.min(at + CHUNK_CHARS, text.length);
    if (end < text.length) {
      const window = text.slice(at + CHUNK_CHARS - 300, end);
      const cut = Math.max(window.lastIndexOf('. '), window.lastIndexOf('\n'));
      if (cut > 0) end = at + CHUNK_CHARS - 300 + cut + 1;
    }
    const piece = text.slice(at, end).trim();
    if (piece.length > 80) chunks.push(piece);
    if (end >= text.length) break;
    const back = end - OVERLAP_CHARS;
    const space = text.indexOf(' ', back);
    at = Math.max(space > 0 && space < end ? space + 1 : back, at + 1); // start the overlap on a whole word
  }
  return chunks;
}

type Part = { section: string | null; text: string };

async function store(doc: { source: string; ticker: string | null; form: string | null; title: string; url: string | null; published_at: string | null; source_key: string }, parts: Part[]): Promise<number> {
  const rows: { section: string | null; content: string }[] = [];
  for (const part of parts) {
    const header = [doc.ticker, doc.form ? `${doc.form} filed ${doc.published_at}` : doc.title, part.section].filter(Boolean).join(' · ');
    chunkText(part.text).forEach((c, i, all) => rows.push({ section: part.section, content: `${header} · part ${i + 1} of ${all.length}\n${c}` }));
  }
  if (!rows.length) throw new Error('No text found to index.');
  const vectors = await embed(rows.map((r) => r.content));
  const { data: saved, error } = await supabaseAdmin
    .from('rag_documents')
    .upsert({ ...doc, chunk_count: rows.length }, { onConflict: 'source_key' })
    .select('id')
    .single();
  if (error) throw error;
  const docId = (saved as { id: number }).id;
  await supabaseAdmin.from('rag_chunks').delete().eq('doc_id', docId);
  for (let i = 0; i < rows.length; i += 100) {
    const batch = rows.slice(i, i + 100).map((r, j) => ({
      doc_id: docId,
      ticker: doc.ticker,
      section: r.section,
      ord: i + j,
      content: r.content,
      embedding: JSON.stringify(vectors[i + j]),
    }));
    const { error: insertError } = await supabaseAdmin.from('rag_chunks').insert(batch);
    if (insertError) throw insertError;
  }
  return rows.length;
}

async function known(keys: string[]): Promise<Set<string>> {
  const have = new Set<string>();
  // Batches keep the request URL short; one long `in (...)` list fails.
  for (let i = 0; i < keys.length; i += 150) {
    const { data, error } = await supabaseAdmin.from('rag_documents').select('source_key').in('source_key', keys.slice(i, i + 150));
    if (error) throw error;
    for (const r of (data ?? []) as { source_key: string }[]) have.add(r.source_key);
  }
  return have;
}

/** Research briefs: already plain text, one document each. */
async function ingestResearch(deadline: number, log: string[]): Promise<number> {
  const { data } = await supabaseAdmin.from('market_research').select('id, ticker, slot, created_at, content').order('created_at', { ascending: false }).limit(200);
  const rows = (data ?? []) as { id: number; ticker: string | null; slot: string; created_at: string; content: string | null }[];
  const have = await known(rows.map((r) => `research:${r.id}`));
  let done = 0;
  for (const r of rows) {
    if (Date.now() > deadline) break;
    if (have.has(`research:${r.id}`) || !r.content?.trim()) continue;
    const day = r.created_at.slice(0, 10);
    try {
      const n = await store(
        { source: 'research', ticker: r.ticker, form: null, title: `${r.ticker ?? 'Market'} research brief, ${day}`, url: null, published_at: day, source_key: `research:${r.id}` },
        [{ section: 'Research brief', text: r.content }],
      );
      log.push(`research ${r.ticker ?? 'market'} ${day}: ${n} chunks`);
      done++;
    } catch (error) {
      log.push(`research ${r.ticker ?? 'market'} ${day}: failed (${(error as Error).message})`);
    }
  }
  return done;
}

type Filing = { ticker: string; form: '10-K' | '10-Q'; accession_no: string; filed_at: string; primary_doc_url: string | null };

/**
 * Latest 10-K per active stock, highest RAG value first (see filingSignals), then by 3x score, plus the latest 10-Q for
 * stocks scoring TENQ_MIN_SCORE or with RAG value TENQ_MIN_VALUE or more. Risk Factors and MD&A only.
 */
async function ingestFilings(deadline: number, max: number, log: string[]): Promise<number> {
  const { data: stocks } = await supabaseAdmin
    .from('stocks')
    .select('ticker, three_x_score')
    .eq('is_active', true)
    .order('three_x_score', { ascending: false, nullsFirst: false })
    .order('market_cap', { ascending: false, nullsFirst: false })
    .limit(600);
  const byScore = (stocks ?? []) as { ticker: string; three_x_score: number | null }[];
  // Order by RAG value (dilution, short runway, 8-K pace, activists, catalysts on top of the 3x score): the stocks
  // whose filing text says the most go first. Everything else follows in 3x-score order.
  const signals = await filingSignals({ limit: 100 }).catch((e) => {
    log.push(`Signals unavailable, indexing by 3x score: ${e instanceof Error ? e.message : String(e)}`);
    return [] as StockSignal[];
  });
  const value = new Map(signals.map((s) => [s.ticker, s.rag_value]));
  const ranked = [...byScore].sort((a, b) => (value.get(b.ticker) ?? -1) - (value.get(a.ticker) ?? -1));
  const tickers = ranked.map((s) => s.ticker);
  // One query per form, each limited to recent filings: together they pass PostgREST's 1,000-row page limit, which
  // silently cut off older 10-Ks. A 10-K is yearly (look back ~15 months), a 10-Q quarterly (~4 months).
  const since = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const lists = await Promise.all(
    ([['10-K', 460], ['10-Q', 120]] as const).map(async ([form, days]) => {
      const { data, error } = await supabaseAdmin
        .from('sec_filings')
        .select('ticker, form, accession_no, filed_at, primary_doc_url')
        .eq('form', form)
        .gte('filed_at', since(days))
        .in('ticker', tickers)
        .order('filed_at', { ascending: false })
        .limit(1000);
      if (error) throw error;
      return (data ?? []) as Filing[];
    }),
  );
  const latest = new Map<string, Filing>();
  for (const f of lists.flat()) {
    const key = `${f.ticker}:${f.form}`;
    if (!latest.has(key) && f.primary_doc_url) latest.set(key, f);
  }
  const queue: Filing[] = [];
  for (const s of ranked) {
    const k = latest.get(`${s.ticker}:10-K`);
    if (k) queue.push(k);
    const q = latest.get(`${s.ticker}:10-Q`);
    if (q && ((s.three_x_score ?? 0) >= TENQ_MIN_SCORE || (value.get(s.ticker) ?? 0) >= TENQ_MIN_VALUE)) queue.push(q);
  }
  const have = await known(queue.map((f) => f.accession_no));
  const { count: indexed } = await supabaseAdmin.from('rag_documents').select('id', { count: 'exact', head: true }).eq('source', 'sec');
  const room = Math.max(0, MAX_FILINGS - (indexed ?? 0));
  if (!room) log.push(`Filing cap of ${MAX_FILINGS} reached (database size on the Free plan); raise RAG_MAX_FILINGS after upgrading.`);
  let done = 0;
  for (const f of queue) {
    if (done >= Math.min(max, room) || Date.now() > deadline) break;
    if (have.has(f.accession_no)) continue;
    const res = await edge('rag-sec', { url: f.primary_doc_url }, 30_000).catch(() => null);
    if (!res?.ok) {
      log.push(`${f.ticker} ${f.form}: download failed (HTTP ${res?.status ?? 'timeout'})`);
      continue;
    }
    const text = '\n' + htmlToText(await res.text());
    const parts = SECTIONS[f.form].map((s) => ({ section: s.name, text: extractSection(text, s.start, s.end) })).filter((p) => p.text.length > 500);
    if (!parts.length) {
      log.push(`${f.ticker} ${f.form}: sections not found, skipped`);
      continue;
    }
    try {
      const n = await store(
        { source: 'sec', ticker: f.ticker, form: f.form, title: `${f.ticker} ${f.form} filed ${f.filed_at}`, url: f.primary_doc_url, published_at: f.filed_at, source_key: f.accession_no },
        parts,
      );
      log.push(`${f.ticker} ${f.form}: ${n} chunks`);
      done++;
    } catch (error) {
      log.push(`${f.ticker} ${f.form}: failed (${(error as Error).message})`);
    }
  }
  return done;
}

export async function runRagIngest(opts: { deadlineMs: number; maxFilings: number }): Promise<{ research: number; filings: number; log: string[] }> {
  const deadline = Date.now() + opts.deadlineMs;
  const log: string[] = [];
  const research = await ingestResearch(deadline, log);
  const filings = await ingestFilings(deadline, opts.maxFilings, log);
  return { research, filings, log };
}

export async function ragStats(): Promise<{ documents: number; chunks: number; filings: number; research: number; latest: string | null }> {
  const count = async (table: string, source?: string) => {
    let q = supabaseAdmin.from(table).select('id', { count: 'exact', head: true });
    if (source) q = q.eq('source', source);
    return (await q).count ?? 0;
  };
  const { data } = await supabaseAdmin.from('rag_documents').select('created_at').order('created_at', { ascending: false }).limit(1);
  return {
    documents: await count('rag_documents'),
    chunks: await count('rag_chunks'),
    filings: await count('rag_documents', 'sec'),
    research: await count('rag_documents', 'research'),
    latest: ((data ?? [])[0] as { created_at: string } | undefined)?.created_at ?? null,
  };
}

const SYSTEM = `You answer questions about companies for 3x Hunter, an educational stock research app.
Answer ONLY from the numbered excerpts provided. Cite each fact with its excerpt number like [2].
If the excerpts do not contain the answer, say so plainly instead of guessing. Keep it under 200 words.
This is research, not investment advice.`;

// Names people use for indexed companies, beyond the ticker and the first word of the company name.
const ALIASES: Record<string, string[]> = { google: ['GOOG', 'GOOGL'], alphabet: ['GOOG', 'GOOGL'], facebook: ['META'], instagram: ['META'], lilly: ['LLY'] };
// Uppercase words that are also tickers but almost always mean something else in a question.
const NOT_TICKERS = new Set(['AI', 'A', 'I', 'IT', 'ON', 'ALL', 'ARE', 'CAN', 'BE', 'NOW', 'SO', 'OR', 'AN', 'US', 'CEO', 'CFO', 'EPS', 'ETF', 'IPO', 'SEC', 'MD']);
// Words that appear in nearly every filing ("the Company ...") or only shape the question; they add noise to keyword search.
// First words of company names that are ordinary words too ("Advanced Micro Devices" must not match "advanced chips").
const GENERIC_NAMES = new Set(['advanced', 'american', 'general', 'first', 'united', 'international', 'global', 'national', 'applied', 'eli', 'new', 'digital', 'super']);
const FILLER = /\b(compan(y|ies)|corporation|inc|business|which|what|how|does|do|did|say|says|said|describe|describes|tell|me|about|their|its|the|a|an|of|for|in|on|to|is|are)\b/gi;

/** Companies named in the question, by ticker ("NVDA") or by name ("Nvidia", "Apple's"), limited to companies we have indexed. */
export async function detectTickers(question: string): Promise<string[]> {
  const { data: docs } = await supabaseAdmin.from('rag_documents').select('ticker').not('ticker', 'is', null).limit(5000);
  const indexed = new Set(((docs ?? []) as { ticker: string }[]).map((d) => d.ticker));
  const { data: rows } = await supabaseAdmin.from('stocks').select('ticker, company_name').in('ticker', [...indexed]);
  const found = new Set<string>();
  for (const word of question.match(/\b[A-Z]{2,5}\b/g) ?? []) if (indexed.has(word) && !NOT_TICKERS.has(word)) found.add(word);
  const lower = question.toLowerCase();
  for (const r of (rows ?? []) as { ticker: string; company_name: string | null }[]) {
    const name = (r.company_name ?? '').toLowerCase().replace(/^the\s+/, '').split(/[\s.,(]+/)[0];
    if (name.length >= 3 && !GENERIC_NAMES.has(name) && new RegExp(`\\b${name.replace(/[^a-z0-9]/g, '')}\\b`).test(lower)) found.add(r.ticker);
  }
  for (const [alias, tickers] of Object.entries(ALIASES)) {
    if (new RegExp(`\\b${alias}\\b`).test(lower)) tickers.filter((t) => indexed.has(t)).forEach((t) => found.add(t));
  }
  return [...found];
}

/** The question minus filler words, for the keyword half of hybrid. */
function keywordText(question: string): string {
  const stripped = question.replace(FILLER, ' ').replace(/\s+/g, ' ').trim();
  return stripped.length >= 3 ? stripped : question;
}

const RERANK_SYSTEM = `You rank search results for a stock research assistant.
For each numbered passage, score 0-10 how directly it helps answer the question:
10 = states the answer, 6 = clearly relevant detail, 3 = same topic but does not answer, 0 = unrelated.
Judge only relevance, not writing quality. Reply with JSON only, every passage scored, no prose:
{"scores":[[1,7],[2,0],...]}`;

/**
 * Second opinion on the candidates: retrieval ranks by vector distance and word overlap, which can't tell a passage that
 * answers the question from one that merely shares its words. A model reads the question and each candidate together and
 * scores relevance. Returns the candidates re-sorted, or null if the reply can't be parsed (the caller keeps hybrid order).
 */
async function rerank(question: string, candidates: RagChunk[], onUsage: (u: Usage) => void): Promise<Map<number, number> | null> {
  const list = candidates
    .map((c, i) => `[${i + 1}] ${c.content.slice(0, RERANK_SNIPPET).replace(/\s+/g, ' ')}`)
    .join('\n\n');
  const reply = await completeChat({
    tier: 'member',
    noFree: true, // a failed rerank keeps hybrid order, better than a free model's scores
    models: RERANK_MODELS,
    system: [{ text: RERANK_SYSTEM }],
    messages: [{ role: 'user', content: `Question: ${question}\n\nPassages:\n${list}` }],
    maxTokens: 3000,
    effort: 'low',
    onUsage,
  });
  const json = reply.match(/\{[\s\S]*\}/)?.[0];
  if (!json) return null;
  try {
    const pairs = (JSON.parse(json) as { scores?: unknown }).scores;
    if (!Array.isArray(pairs)) return null;
    const scores = new Map<number, number>();
    for (const pair of pairs) {
      if (!Array.isArray(pair)) continue;
      const [n, score] = pair.map(Number);
      if (Number.isInteger(n) && n >= 1 && n <= candidates.length && Number.isFinite(score)) scores.set(n - 1, Math.max(0, Math.min(10, score)));
    }
    return scores.size >= Math.ceil(candidates.length / 2) ? scores : null;
  } catch {
    return null;
  }
}

/**
 * Picks k reranked chunks across companies. `sorted` is best score first, ties in hybrid order. Among chunks with the
 * same score, a company not yet picked goes ahead of a second chunk from one already picked; at most 2 per filing.
 * Why: a coarse scorer gives many chunks 10/10, and plain hybrid order then fills every slot with the first 3 companies.
 */
export function pickSpread<T extends { doc_id: number; ticker: string | null; rerank_score?: number | null }>(sorted: T[], k: number): T[] {
  const remaining = [...sorted];
  const picked: T[] = [];
  const perDoc = new Map<number, number>();
  const companies = new Set<string>();
  const company = (c: T) => c.ticker ?? `doc:${c.doc_id}`;
  const open = (c: T) => (perDoc.get(c.doc_id) ?? 0) < 2;
  while (picked.length < k && remaining.length) {
    const top = remaining[0].rerank_score ?? -1;
    const tier = remaining.filter((c) => (c.rerank_score ?? -1) === top);
    const next = tier.find((c) => open(c) && !companies.has(company(c))) ?? tier.find(open);
    if (!next) {
      // Every chunk at this score is from a filing that already has 2: move on to the next score.
      for (const c of tier) remaining.splice(remaining.indexOf(c), 1);
      continue;
    }
    remaining.splice(remaining.indexOf(next), 1);
    picked.push(next);
    perDoc.set(next.doc_id, (perDoc.get(next.doc_id) ?? 0) + 1);
    companies.add(company(next));
  }
  return picked;
}

/**
 * The RAG loop: embed the question, retrieve chunks, paste them into the prompt, ask Claude.
 * naive:  the k chunks nearest the question's vector. Nothing else.
 * hybrid: if the question names companies, search only their chunks. Run vector search and keyword search (top 40 each),
 *         merge them with reciprocal rank fusion, and when no company is named allow at most 2 chunks per document so
 *         the answer sees several companies instead of six slices of one filing.
 * rerank: hybrid, but take 20 candidates (up to 4 per filing), have a model score each one's relevance 0-10, and keep the
 *         best k. On a tied score a company not yet picked goes first; at most 2 per filing when no single company is named.
 */
/** pgvector comes back from PostgREST as the text "[0.01,-0.2,...]". */
export function parseVector(v: unknown): number[] {
  if (Array.isArray(v)) return v.map(Number);
  return typeof v === 'string' ? (JSON.parse(v) as number[]) : [];
}
const round4 = (xs: number[]) => xs.map((x) => Math.round(x * 10_000) / 10_000);
/** Vectors are unit length (gte-small, normalized), so cosine similarity is just the dot product. */
export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) dot += a[i] * b[i];
  return dot;
}

export type RagVectors = { question: number[]; chunks: { id: number; similarity: number; values: number[] }[] };

async function chunkVectors(ids: number[]): Promise<Map<number, number[]>> {
  if (!ids.length) return new Map();
  const { data, error } = await supabaseAdmin.from('rag_chunks').select('id, embedding').in('id', ids);
  if (error) throw error;
  return new Map(((data ?? []) as { id: number; embedding: unknown }[]).map((r) => [r.id, parseVector(r.embedding)]));
}

/**
 * opts.answer false: stop after retrieval (and rerank) and skip the answer call. Used by the VS Code tool, where the
 *   editor's own model reads the excerpts.
 * opts.tickers: search only these companies instead of the ones detected in the question (hybrid and rerank).
 */
export async function askRag(question: string, k = 6, mode: RagMode = 'naive', opts: { answer?: boolean; tickers?: string[] } = {}): Promise<{
  answer: string;
  mode: RagMode;
  tickers: string[];
  keywords: string | null;
  candidates: number;
  rerankFailed: boolean;
  /** Rerank only: every candidate the reranker saw, in hybrid order, with its score and whether it made the final 6. */
  considered: { id: number; title: string; section: string | null; hybrid_rank: number; rerank_score: number | null; kept: boolean; preview: string }[];
  chunks: RagChunk[];
  prompt: string;
  model: string | null;
  usage: Usage;
  costUsd: number;
  ms: { embed: number; search: number; rerank: number; answer: number };
  /** The question's 384 numbers and each kept chunk's, with their cosine similarity to the question. */
  vectors: RagVectors;
}> {
  const hybridLike = mode !== 'naive';
  const t0 = Date.now();
  const [[vector], tickers] = await Promise.all([embed([question]), hybridLike && !opts.tickers?.length ? detectTickers(question) : Promise.resolve((opts.tickers ?? []).map((t) => t.toUpperCase()))]);
  const t1 = Date.now();
  const keywords = hybridLike ? keywordText(question) : null;
  const oneCompany = tickers.length === 1;
  const { data, error } = hybridLike
    ? await supabaseAdmin.rpc('rag_hybrid', {
        query_text: keywords,
        query_embedding: JSON.stringify(vector),
        match_count: mode === 'rerank' ? RERANK_CANDIDATES : k,
        filter_tickers: tickers.length ? tickers : null,
        per_doc: oneCompany ? 99 : mode === 'rerank' ? 4 : 2,
      })
    : await supabaseAdmin.rpc('rag_match', { query_embedding: JSON.stringify(vector), match_count: k });
  if (error) throw error;
  const found = (data ?? []) as RagChunk[];
  const t2 = Date.now();

  let usage: Usage = {};
  let chunks = found;
  let rerankFailed = false;
  let considered: { id: number; title: string; section: string | null; hybrid_rank: number; rerank_score: number | null; kept: boolean; preview: string }[] = [];
  if (mode === 'rerank' && found.length) {
    // Capped: the reranker's slow tail added up to 6 s (eval run 5, 7 Dec 2026). Past the cap, keep hybrid order.
    const cap = new Promise<null>((resolve) => setTimeout(() => resolve(null), RERANK_TIMEOUT_MS));
    const scores = await Promise.race([rerank(question, found, (u) => (usage = addUsage(usage, u))).catch(() => null), cap]);
    rerankFailed = !scores;
    const scored = found.map((c, i) => ({ ...c, hybrid_rank: i + 1, rerank_score: scores?.get(i) ?? null }));
    // Highest score first; ties and unscored passages keep their hybrid order.
    scored.sort((a, b) => (b.rerank_score ?? -1) - (a.rerank_score ?? -1) || a.hybrid_rank - b.hybrid_rank);
    chunks = oneCompany ? scored.slice(0, k) : pickSpread(scored, k);
    const keptIds = new Set(chunks.map((c) => c.id));
    considered = found.map((c, i) => ({
      id: c.id,
      title: c.title,
      section: c.section,
      hybrid_rank: i + 1,
      rerank_score: scores?.get(i) ?? null,
      kept: keptIds.has(c.id),
      preview: c.content.split('\n').slice(1).join(' ').slice(0, 160),
    }));
  }
  const t3 = Date.now();

  const stored = await chunkVectors(chunks.map((c) => c.id));
  const vectors: RagVectors = {
    question: round4(vector),
    chunks: chunks.map((c) => {
      const values = stored.get(c.id) ?? [];
      return { id: c.id, similarity: Math.round(cosine(vector, values) * 10_000) / 10_000, values: round4(values) };
    }),
  };
  const context = chunks.map((c, i) => `[${i + 1}] ${c.content}`).join('\n\n');
  const prompt = `<excerpts>\n${context || '(no excerpts found)'}\n</excerpts>\n\nQuestion: ${question}`;
  let answerUsage: Usage = {};
  const answer = opts.answer === false ? '' : await completeChat({
    tier: 'member',
    models: ANSWER_MODELS,
    system: [{ text: SYSTEM }],
    messages: [{ role: 'user', content: prompt }],
    maxTokens: 1200,
    effort: 'low',
    onUsage: (u) => (answerUsage = u),
  });
  const total = addUsage(answerUsage, usage);
  return {
    answer: answer.trim(),
    mode,
    tickers,
    keywords,
    candidates: found.length,
    rerankFailed,
    considered,
    chunks,
    prompt,
    model: answerUsage.model ?? null,
    usage: total,
    costUsd: costOf(total),
    ms: { embed: t1 - t0, search: t2 - t1, rerank: t3 - t2, answer: Date.now() - t3 },
    vectors,
  };
}

/**
 * Everything about one stored chunk: its text, the chunks before and after it (to show the overlap), its 384 numbers,
 * where it sits in its document, and the 5 chunks anywhere in the index whose vectors are closest to it.
 */
export async function inspectChunk(id: number): Promise<{
  chunk: { id: number; ord: number; section: string | null; content: string; chars: number };
  document: { id: number; title: string; form: string | null; ticker: string | null; url: string | null; published_at: string | null; chunk_count: number; sections: { section: string | null; chunks: number }[] };
  previous: { id: number; content: string } | null;
  next: { id: number; content: string } | null;
  overlap: { withPrevious: string; withNext: string };
  vector: number[];
  stats: { dims: number; min: number; max: number; mean: number; norm: number };
  neighbors: { id: number; ticker: string | null; title: string; section: string | null; similarity: number; preview: string }[];
}> {
  const { data: row, error } = await supabaseAdmin.from('rag_chunks').select('id, doc_id, ord, section, content, embedding').eq('id', id).maybeSingle();
  if (error) throw error;
  if (!row) throw new Error('No chunk with that id.');
  const c = row as { id: number; doc_id: number; ord: number; section: string | null; content: string; embedding: unknown };
  const vector = parseVector(c.embedding);
  const [{ data: doc }, { data: siblings }, { data: near }] = await Promise.all([
    supabaseAdmin.from('rag_documents').select('id, title, form, ticker, url, published_at, chunk_count').eq('id', c.doc_id).single(),
    supabaseAdmin.from('rag_chunks').select('id, ord, section, content').eq('doc_id', c.doc_id).in('ord', [c.ord - 1, c.ord + 1]),
    supabaseAdmin.rpc('rag_match', { query_embedding: JSON.stringify(vector), match_count: 6 }),
  ]);
  const { data: sectionRows } = await supabaseAdmin.from('rag_chunks').select('section').eq('doc_id', c.doc_id);
  const sectionCounts = new Map<string | null, number>();
  for (const r of (sectionRows ?? []) as { section: string | null }[]) sectionCounts.set(r.section, (sectionCounts.get(r.section) ?? 0) + 1);
  const sib = (siblings ?? []) as { id: number; ord: number; section: string | null; content: string }[];
  const body = (text: string) => text.split('\n').slice(1).join('\n');
  const prev = sib.find((s) => s.ord === c.ord - 1 && s.section === c.section) ?? null;
  const next = sib.find((s) => s.ord === c.ord + 1 && s.section === c.section) ?? null;
  // The overlap is the longest tail of one chunk that starts the other (chunks share ~200 characters).
  const shared = (tail: string, head: string) => {
    for (let n = Math.min(tail.length, head.length, 400); n >= 20; n--) if (head.startsWith(tail.slice(-n))) return tail.slice(-n);
    return '';
  };
  const mine = body(c.content);
  const n = vector.length || 1;
  const mean = vector.reduce((a, b) => a + b, 0) / n;
  const r4 = (x: number) => Math.round(x * 10_000) / 10_000;
  return {
    chunk: { id: c.id, ord: c.ord, section: c.section, content: c.content, chars: c.content.length },
    document: { ...(doc as { id: number; title: string; form: string | null; ticker: string | null; url: string | null; published_at: string | null; chunk_count: number }), sections: [...sectionCounts].map(([section, chunks]) => ({ section, chunks })) },
    previous: prev && { id: prev.id, content: prev.content },
    next: next && { id: next.id, content: next.content },
    overlap: { withPrevious: prev ? shared(body(prev.content), mine) : '', withNext: next ? shared(mine, body(next.content)) : '' },
    vector: round4(vector),
    stats: { dims: vector.length, min: r4(Math.min(...vector)), max: r4(Math.max(...vector)), mean: r4(mean), norm: r4(Math.sqrt(cosine(vector, vector))) },
    neighbors: ((near ?? []) as RagChunk[])
      .filter((x) => x.id !== c.id)
      .slice(0, 5)
      .map((x) => ({ id: x.id, ticker: x.ticker, title: x.title, section: x.section, similarity: Math.round(x.similarity * 10_000) / 10_000, preview: body(x.content).slice(0, 160) })),
  };
}

export type StockSignal = {
  ticker: string;
  company: string;
  sector: string | null;
  three_x_score: number | null;
  market_cap_b: number | null;
  cash_runway_months: number | null;
  indexed: string[];
  filings: { tenK: number; tenQ: number; eightK180d: number; offerings365d: number; activist13d: number; insiderForm4_90d: number };
  upcoming_catalysts: number;
  rag_value: number;
  why: string[];
};

/**
 * What the filings can tell us about each stock, from filing metadata alone (no text needed): how often it files
 * material events, whether it is raising money (dilution), whether activists hold 13Ds, insider Form 4 activity, plus
 * what the RAG has indexed. rag_value ranks where reading the text pays off most for a 3x thesis.
 */
export async function filingSignals(opts: { ticker?: string; limit?: number } = {}): Promise<StockSignal[]> {
  const { data, error } = await supabaseAdmin.rpc('rag_filing_signals', { p_ticker: opts.ticker?.toUpperCase() ?? null, p_limit: Math.min(Math.max(opts.limit ?? 25, 1), 100) });
  if (error) throw error;
  return ((data ?? []) as Record<string, unknown>[]).map((row) => {
    const f = { tenK: Number(row.ten_k), tenQ: Number(row.ten_q), eightK180d: Number(row.eight_k_180d), offerings365d: Number(row.offerings_365d), activist13d: Number(row.activist_13d), insiderForm4_90d: Number(row.form4_90d) };
    const score = Number(row.three_x_score ?? 0);
    const runway = row.cash_runway_months == null ? null : Number(row.cash_runway_months);
    const why: string[] = [];
    if (score >= 55) why.push(`3x score ${score}`);
    if (f.offerings365d) why.push(`${f.offerings365d} offering filing${f.offerings365d > 1 ? 's' : ''} in a year: read for dilution terms`);
    if (runway != null && runway > 0 && runway < 36) why.push(`${runway} months of cash: read the going-concern and financing language`);
    if (f.eightK180d >= 6) why.push(`${f.eightK180d} material-event 8-Ks in 6 months`);
    if (f.activist13d) why.push(`${f.activist13d} activist 13D filing${f.activist13d > 1 ? 's' : ''}`);
    if (Number(row.upcoming_catalysts)) why.push(`${row.upcoming_catalysts} upcoming catalyst${Number(row.upcoming_catalysts) > 1 ? 's' : ''}`);
    // Weighting: the thesis first, then the text-heavy risks only filings explain.
    const ragValue = Math.round(score * 0.6 + Math.min(f.offerings365d, 5) * 4 + (runway != null && runway > 0 && runway < 36 ? 10 : 0) + Math.min(f.eightK180d, 12) + Math.min(f.activist13d, 3) * 3 + Math.min(Number(row.upcoming_catalysts), 3) * 2);
    return {
      ticker: String(row.ticker),
      company: String(row.company_name ?? ''),
      sector: (row.sector as string | null) ?? null,
      three_x_score: row.three_x_score == null ? null : score,
      market_cap_b: row.market_cap_b == null ? null : Number(row.market_cap_b),
      cash_runway_months: runway,
      indexed: (row.indexed as string[] | null) ?? [],
      filings: f,
      upcoming_catalysts: Number(row.upcoming_catalysts),
      rag_value: ragValue,
      why,
    };
  }).sort((a, b) => b.rag_value - a.rag_value).slice(0, Math.min(Math.max(opts.limit ?? 25, 1), 100));
}
