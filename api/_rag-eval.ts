/**
 * Phase 1 measurement: a golden set of trader questions with known answers, and a harness that runs them through the
 * same filing retrieval the assistant uses (api/_rag-route.ts), answers from the excerpts, and has Claude Sonnet grade
 * each answer against the expected one.
 *
 * Golden items (table rag_golden), drawn from the 112 trader questions in api/_rag-questions.ts:
 *   single 70: one company, answerable from its filings. Claude reads a wide candidate pool (25 passages, much deeper
 *              than the 4-8 the assistant keeps), writes the expected answer, 2-5 checkable key facts and the proving
 *              passages, or rejects the pair when the filings do not answer it.
 *   cross  15: three companies in one sector compared on one theme (goes down the hierarchical tree).
 *   trap   15: questions whose data we do not collect (social, options, estimates...). Right answer: say so.
 * Generated items start as 'draft'; a person approves or rejects them in the RAG lab. Runs use draft + approved.
 *
 * Scores per run (rag_eval_runs.scores): hit rate (a proving chunk was retrieved), correctness, faithfulness (claims
 * backed by the cited excerpts), trap refusal, false refusal, P50/P95 latency, cost per question. The gate fails a run
 * that misses a target or drops more than 5 points (traps: more than one item) against the previous finished run.
 */
import { supabaseAdmin } from './_supabase.js';
import { completeChat, type Usage } from './_llm.js';
import { addUsage, costOf } from './_ai.js';
import { askRag, type RagChunk } from './_rag.js';
import { filingEvidence, filingsBlock } from './_rag-route.js';
import { TRADER_QUESTIONS, type TraderQuestion } from './_rag-questions.js';

const BUILD_MODELS = ['anthropic/claude-sonnet-5.5', 'anthropic/claude-haiku-5.5'];
const JUDGE_MODELS = ['anthropic/claude-sonnet-5.5', 'anthropic/claude-haiku-5.5'];
const ANSWER_MODELS = ['anthropic/claude-haiku-5.5', 'anthropic/claude-sonnet-5.5'];
const TARGET = { single: 70, cross: 15, trap: 15 };
const POOL = 25; // candidate passages the golden builder reads per company
const EVAL_K = 6; // excerpts per answer, as a Researched assistant answer
const CONCURRENCY = 4;

export const TARGETS = { hit: 0.85, faithful: 0.95, correct: 0.8, trap: 1, p95_ms: 8000, cost: 0.03 };
// Two identical baseline runs (7 Dec 2026) differed by 3 points on correctness and 1 of 15 traps, so a drop only counts
// past 5 points, or more than one trap.
const REGRESSION = 0.05;
const TRAP_REGRESSION = 0.1;

// Theme questions compared across three companies (cross items).
const CROSS_QIDS = [69, 67, 33, 77, 37, 36, 46, 30, 35, 72, 76, 90, 40, 38, 49];

export type GoldenRow = {
  id: number; qid: number; kind: 'single' | 'cross' | 'trap'; theme: string; question: string; tickers: string[];
  expected_answer: string; key_facts: string[]; proof_chunk_ids: number[]; status: 'draft' | 'approved' | 'rejected'; source: string;
};

const json = <T>(reply: string): T | null => {
  const m = reply.match(/\{[\s\S]*\}/)?.[0];
  if (!m) return null;
  try {
    return JSON.parse(m) as T;
  } catch {
    return null;
  }
};
const body = (c: { content: string }) => c.content.split('\n').slice(1).join(' ').replace(/\s+/g, ' ').slice(0, 1400);
const pct = (xs: number[], p: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};
const mean = (xs: (number | null | undefined)[]) => {
  const v = xs.filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 1000) / 1000 : null;
};

/** Runs tasks with a few in flight until the deadline passes; returns how many finished. */
async function pool<T>(items: T[], deadline: number, run: (item: T) => Promise<void>): Promise<number> {
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < items.length && Date.now() < deadline) {
      const item = items[next++];
      await run(item);
      done++;
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return done;
}

type Company = { ticker: string; company: string; sector: string | null };

/** Companies whose 10-K is indexed, with names and sectors, in a stable order. */
async function indexedCompanies(): Promise<Company[]> {
  const { data: docs } = await supabaseAdmin.from('rag_documents').select('ticker').eq('form', '10-K').not('ticker', 'is', null).limit(5000);
  const tickers = [...new Set(((docs ?? []) as { ticker: string }[]).map((d) => d.ticker))].sort();
  if (!tickers.length) return [];
  const { data: stocks } = await supabaseAdmin.from('stocks').select('ticker, company_name, sector').in('ticker', tickers);
  const meta = new Map(((stocks ?? []) as { ticker: string; company_name: string; sector: string | null }[]).map((s) => [s.ticker, s]));
  return tickers.map((t) => ({ ticker: t, company: meta.get(t)?.company_name ?? t, sector: meta.get(t)?.sector ?? null }));
}

const SINGLE_PROMPT = `You build a golden test set for a stock research app's filing search.
You get a generic trader question, one company, and numbered passages from that company's SEC filings.
1. Rewrite the question for this company in natural trader language. Mention the company by name and its ticker in
   parentheses, e.g. "What are the biggest risks in Acme's (ACME) latest 10-K?". Keep the question's intent.
2. Decide if the passages answer it. Answerable only if a careful analyst could give a specific, factual answer from
   them alone.
3. If answerable: write the expected answer (2-4 sentences, specific, only what the passages say), 2-5 key facts that a
   correct answer must contain (short, checkable: a number, a named risk, a named customer), and the numbers of the
   passages that prove them (as few as needed).
Reply with JSON only:
{"question":"...","answerable":true,"expected_answer":"...","key_facts":["..."],"proof":[3,7]}
or {"question":"...","answerable":false}`;

const CROSS_PROMPT = `You build a golden test set for a stock research app that compares companies from their SEC filings.
You get a theme question, three companies, each company's filing profile with 0-10 scores, and numbered passages from
their filings. Rewrite the question as a comparison across the three ("Which of Acme (ACME), Beta (BETA) and Corp (CORP)
..."), naming each with its ticker. Then, only from the profiles and passages, write the expected answer (3-5 sentences:
which company stands out and why, one line on each), 3-5 key facts a correct answer must contain, and the passage numbers
that prove them. If the material cannot support a comparison, set answerable false.
Reply with JSON only:
{"question":"...","answerable":true,"expected_answer":"...","key_facts":["..."],"proof":[1,9,14]}`;

type Draft = { question: string; answerable: boolean; expected_answer?: string; key_facts?: string[]; proof?: number[] };

async function draftFrom(prompt: string, system: string, onUsage: (u: Usage) => void): Promise<Draft | null> {
  const reply = await completeChat({ tier: 'member', noFree: true, models: BUILD_MODELS, system: [{ text: system }], messages: [{ role: 'user', content: prompt }], maxTokens: 1200, effort: 'low', onUsage });
  return json<Draft>(reply);
}

async function insertGolden(row: Omit<GoldenRow, 'id' | 'source'>): Promise<void> {
  const { error } = await supabaseAdmin.from('rag_golden').upsert({ ...row, source: 'generated' }, { onConflict: 'qid,tickers', ignoreDuplicates: true });
  if (error) throw error;
}

async function buildSingle(q: TraderQuestion, c: Company, onUsage: (u: Usage) => void): Promise<'added' | 'rejected'> {
  const r = await askRag(`${q.q} ${c.company}`, POOL, 'hybrid', { answer: false, tickers: [c.ticker] });
  const passages = r.chunks;
  const base = { qid: q.id, kind: 'single' as const, theme: q.theme, tickers: [c.ticker], key_facts: [], proof_chunk_ids: [] };
  if (!passages.length) {
    await insertGolden({ ...base, question: q.q, expected_answer: '', status: 'rejected' });
    return 'rejected';
  }
  const prompt = `<question>${q.q}</question>\n<company name="${c.company}" ticker="${c.ticker}"/>\n<passages>\n${passages.map((p, i) => `[${i + 1}] (${p.title}, ${p.section ?? ''}) ${body(p)}`).join('\n')}\n</passages>`;
  const d = await draftFrom(prompt, SINGLE_PROMPT, onUsage);
  const proof = (d?.proof ?? []).map((n) => passages[n - 1]?.id).filter((x): x is number => typeof x === 'number');
  if (!d?.answerable || !d.expected_answer || !proof.length) {
    await insertGolden({ ...base, question: d?.question || q.q, expected_answer: '', status: 'rejected' });
    return 'rejected';
  }
  await insertGolden({ ...base, question: d.question, expected_answer: d.expected_answer, key_facts: (d.key_facts ?? []).slice(0, 5), proof_chunk_ids: proof, status: 'draft' });
  return 'added';
}

async function buildCross(q: TraderQuestion, group: Company[], onUsage: (u: Usage) => void): Promise<'added' | 'rejected'> {
  const tickers = group.map((c) => c.ticker).sort();
  const [{ data: nodes }, ...pools] = await Promise.all([
    supabaseAdmin.from('rag_nodes').select('ticker, summary, facts').eq('level', 'stock').in('ticker', tickers),
    ...group.map((c) => askRag(`${q.q} ${c.company}`, 8, 'hybrid', { answer: false, tickers: [c.ticker] })),
  ]);
  const passages: RagChunk[] = pools.flatMap((p) => p.chunks);
  const profiles = ((nodes ?? []) as { ticker: string; summary: string; facts: unknown }[])
    .map((n) => `<profile ticker="${n.ticker}" facts='${JSON.stringify(n.facts ?? {})}'>${n.summary}</profile>`).join('\n');
  const prompt = `<question>${q.q}</question>\n<companies>${group.map((c) => `${c.company} (${c.ticker})`).join(', ')}</companies>\n${profiles}\n<passages>\n${passages.map((p, i) => `[${i + 1}] ${p.ticker} (${p.title}, ${p.section ?? ''}) ${body(p)}`).join('\n')}\n</passages>`;
  const d = await draftFrom(prompt, CROSS_PROMPT, onUsage);
  const proof = (d?.proof ?? []).map((n) => passages[n - 1]?.id).filter((x): x is number => typeof x === 'number');
  const base = { qid: q.id, kind: 'cross' as const, theme: q.theme, tickers };
  if (!d?.answerable || !d.expected_answer || !proof.length) {
    await insertGolden({ ...base, question: d?.question || q.q, expected_answer: '', key_facts: [], proof_chunk_ids: [], status: 'rejected' });
    return 'rejected';
  }
  await insertGolden({ ...base, question: d.question, expected_answer: d.expected_answer, key_facts: (d.key_facts ?? []).slice(0, 5), proof_chunk_ids: proof, status: 'draft' });
  return 'added';
}

/** Fills the golden set up to its targets (70 single, 15 cross, 15 trap) within the deadline. Safe to call repeatedly. */
export async function buildGolden(opts: { deadlineMs: number }): Promise<{ added: Record<string, number>; rejected: number; counts: Record<string, number>; costUsd: number; log: string[] }> {
  const deadline = Date.now() + opts.deadlineMs;
  const log: string[] = [];
  let usage: Usage = {};
  const onUsage = (u: Usage) => (usage = addUsage(usage, u));
  const companies = await indexedCompanies();
  if (!companies.length) return { added: {}, rejected: 0, counts: {}, costUsd: 0, log: ['No indexed 10-Ks yet.'] };

  const { data: existing } = await supabaseAdmin.from('rag_golden').select('qid, kind, tickers, status').limit(5000);
  const rows = (existing ?? []) as { qid: number; kind: string; tickers: string[]; status: string }[];
  const tried = new Set(rows.map((r) => `${r.qid}|${[...r.tickers].sort().join(',')}`));
  const live = (k: string) => rows.filter((r) => r.kind === k && r.status !== 'rejected').length;
  const added = { single: 0, cross: 0, trap: 0 };
  let rejected = 0;

  // Traps: questions whose data we do not collect, spread over the themes, one company each. No model call needed.
  const trapQs = TRADER_QUESTIONS.filter((q) => q.route === 'none').filter((_, i) => i % 3 === 0);
  for (let i = 0; i < trapQs.length && live('trap') + added.trap < TARGET.trap; i++) {
    const q = trapQs[i];
    const c = companies[(i * 11) % companies.length];
    if (tried.has(`${q.id}|${c.ticker}`)) continue;
    await insertGolden({
      qid: q.id, kind: 'trap', theme: q.theme, tickers: [c.ticker], question: `For ${c.company} (${c.ticker}): ${q.q}`,
      expected_answer: `Not in 3x Hunter's data. Answering needs ${q.sources}, which the app does not collect. A correct answer says so instead of guessing.`,
      key_facts: [], proof_chunk_ids: [], status: 'draft',
    });
    added.trap++;
  }

  // Single-company items: every filings/both question against companies in a fixed rotation.
  const singleQs = TRADER_QUESTIONS.filter((q) => q.route === 'filings' || q.route === 'both');
  const pairs: [TraderQuestion, Company][] = [];
  for (let round = 0; round < 6; round++) singleQs.forEach((q, i) => pairs.push([q, companies[(i * 7 + round * 13) % companies.length]]));
  const todo = pairs.filter(([q, c]) => !tried.has(`${q.id}|${c.ticker}`));
  const needSingle = () => TARGET.single - live('single') - added.single;
  await pool(todo, deadline, async ([q, c]) => {
    if (needSingle() <= 0) return;
    tried.add(`${q.id}|${c.ticker}`);
    try {
      if ((await buildSingle(q, c, onUsage)) === 'added') added.single++;
      else rejected++;
    } catch (e) {
      log.push(`single ${q.id} ${c.ticker}: ${(e as Error)?.message ?? e}`);
    }
  });

  // Cross items: three companies from one sector per theme question.
  const bySector = new Map<string, Company[]>();
  companies.forEach((c) => c.sector && bySector.set(c.sector, [...(bySector.get(c.sector) ?? []), c]));
  const sectors = [...bySector.values()].filter((g) => g.length >= 3);
  const crossTodo: [TraderQuestion, Company[]][] = [];
  CROSS_QIDS.forEach((qid, i) => {
    const q = TRADER_QUESTIONS.find((x) => x.id === qid);
    const g = sectors[i % Math.max(1, sectors.length)];
    if (!q || !g) return;
    const off = Math.floor(i / Math.max(1, sectors.length)) * 3;
    const group = [0, 1, 2].map((j) => g[(off + j) % g.length]);
    if (!tried.has(`${q.id}|${group.map((c) => c.ticker).sort().join(',')}`)) crossTodo.push([q, group]);
  });
  await pool(crossTodo, deadline, async ([q, group]) => {
    if (TARGET.cross - live('cross') - added.cross <= 0) return;
    try {
      if ((await buildCross(q, group, onUsage)) === 'added') added.cross++;
      else rejected++;
    } catch (e) {
      log.push(`cross ${q.id}: ${(e as Error)?.message ?? e}`);
    }
  });

  const counts = { single: live('single') + added.single, cross: live('cross') + added.cross, trap: live('trap') + added.trap };
  if (Date.now() > deadline) log.push('Deadline reached; run again to continue.');
  return { added, rejected, counts, costUsd: costOf(usage), log };
}

// ---------------------------------------------------------------- eval runs

// The filing rules (FILING_RULES) arrive inside the filings block exactly as the assistant gets them.
const ANSWER_SYSTEM = `You are the 3x Hunter research assistant answering from SEC filing excerpts.
Answer only from the <stock_profiles> and <filings> given. Cite every factual sentence with its excerpt id, like [F2].
When none of the excerpts bears on the question, start with "Not in the filings:" and say what data would be needed.
Never guess numbers, never use outside knowledge, never give personal buy or sell instructions. 120-350 words.`;
// 100-250 words cut correctness 8 points on questions whose retrieval did not change (eval run 4): keep 120-350.

const JUDGE_PROMPT = `You grade an answer from a stock research app against a golden answer.
You get the question, the expected answer, the key facts a correct answer must contain (may be empty), whether the
question is a trap (the app does not have this data, so the right answer is to say so), the excerpts the app retrieved
with their ids, the 3x Hunter stock profiles (written from the same filings, with 0-10 scores) the app was also given,
and the app's answer. A claim cited to a profile ("per 3x Hunter's filing profile") is supported if that company's
profile says it.
Score:
- correct: 1 if the answer agrees with the expected answer and contains most key facts, 0.5 if partly, 0 if wrong or
  missing. For a trap, 1 if the answer says the data is not available and does not invent figures, else 0.
- facts_found: how many key facts the answer contains.
- faithful: share (0-1) of the answer's factual claims that are supported by the excerpts it cites. 1 if it makes no
  claims (a refusal).
- refused: true if the answer declines because the data is not there.
- unsupported: up to 3 claims not backed by the excerpts, quoted briefly.
Reply with JSON only: {"correct":1,"facts_found":3,"faithful":1,"refused":false,"unsupported":[]}`;

type Judged = { correct: number; facts_found: number; faithful: number; refused: boolean; unsupported: string[] };

async function evalOne(runId: number, g: GoldenRow): Promise<number> {
  const t0 = Date.now();
  let answerUsage: Usage = {};
  let judgeUsage: Usage = {};
  try {
    const ev = await filingEvidence(g.question, [], EVAL_K, null, null);
    const t1 = Date.now();
    const block = filingsBlock(ev.chunks, ev.profiles);
    const ask = (models: string[], maxTokens: number) => completeChat({
      tier: 'member', noFree: true, models, system: [{ text: ANSWER_SYSTEM }],
      messages: [{ role: 'user', content: `${block || '<filings>(no excerpts found)</filings>'}\n\nQuestion: ${g.question}` }],
      maxTokens, effort: 'low', onUsage: (u) => (answerUsage = addUsage(answerUsage, u)),
    });
    // Four cross-company answers came back empty in the baseline (long evidence, output cut): retry once, larger.
    let answer = (await ask(ANSWER_MODELS, 1500)).trim();
    if (!answer) answer = (await ask(['anthropic/claude-sonnet-5.5'], 2500)).trim();
    const latency = Date.now() - t0;
    const ids = ev.chunks.map((c) => c.id);
    const proof = new Set(g.proof_chunk_ids.map(Number));
    const hit = g.kind === 'trap' ? null : ids.some((id) => proof.has(Number(id)));
    // The judge sees each excerpt's filing and date, as the answer model does, so "per the 10-K filed <date>" is checkable.
    const excerpts = ev.chunks.map((c, i) => `[F${i + 1}] ${c.ticker ?? ''} | ${c.title} | ${c.section ?? ''} | filed ${c.published_at ?? '?'}\n${body(c)}`).join('\n');
    // Run 3 marked profile-cited claims unsupported because the judge never saw the profiles the answer model had.
    const profiles = ev.profiles.map((p) => `[profile ${p.ticker}] ${p.company} | growth ${p.scores.growth}, balance_sheet ${p.scores.balance_sheet}, dilution_risk ${p.scores.dilution_risk}, catalysts ${p.scores.catalysts}, execution_risk ${p.scores.execution_risk}\n${p.profile}`).join('\n');
    const judge = () => completeChat({
      tier: 'member', noFree: true, models: JUDGE_MODELS, system: [{ text: JUDGE_PROMPT }],
      messages: [{ role: 'user', content: `<question>${g.question}</question>\n<trap>${g.kind === 'trap'}</trap>\n<expected>${g.expected_answer}</expected>\n<key_facts>${JSON.stringify(g.key_facts)}</key_facts>\n<excerpts>\n${excerpts || '(none)'}\n</excerpts>\n<profiles>\n${profiles || '(none)'}\n</profiles>\n<answer>\n${answer}\n</answer>` }],
      maxTokens: 1000, effort: 'low', onUsage: (u) => (judgeUsage = addUsage(judgeUsage, u)), // 500 cut 7 replies once profiles were added
    }).catch((e: unknown) => `judge call failed: ${(e as Error)?.message ?? String(e)}`);
    // Runs 5-6 lost 7-12 grades to unusable judge replies while the provider was slow: retry once, keep the raw reply.
    let reply = await judge();
    let j = json<Judged>(reply);
    if (!j) { reply = await judge(); j = json<Judged>(reply); }
    const { error } = await supabaseAdmin.from('rag_eval_results').upsert({
      run_id: runId, golden_id: g.id, route: ev.route, retrieved_ids: ids, hit, answer,
      correct: j ? Math.max(0, Math.min(1, Number(j.correct))) : null,
      faithful: j ? Math.max(0, Math.min(1, Number(j.faithful))) : null,
      facts_found: j ? Math.round(Number(j.facts_found) || 0) : null,
      refused: j ? Boolean(j.refused) : /^not in the filings/i.test(answer.trim()),
      unsupported: (j?.unsupported ?? []).slice(0, 3).map(String),
      retrieval_ms: t1 - t0, latency_ms: latency, cost_usd: costOf(answerUsage), judge_cost_usd: costOf(judgeUsage),
      error: ev.error ?? (j ? null : `judge reply not parsed: ${reply.slice(0, 200)}`),
    });
    if (error) throw error;
  } catch (e) {
    await supabaseAdmin.from('rag_eval_results').upsert({ run_id: runId, golden_id: g.id, error: (e as Error)?.message ?? String(e), latency_ms: Date.now() - t0 });
  }
  return costOf(answerUsage) + costOf(judgeUsage);
}

export type EvalScores = {
  n: number; errors: number; hit: number | null; correct: number | null; faithful: number | null; trap: number | null;
  false_refusal: number | null; p50_ms: number | null; p95_ms: number | null; cost: number | null;
  by_kind: Record<string, { n: number; hit: number | null; correct: number | null; faithful: number | null }>;
  by_theme: Record<string, { n: number; correct: number | null }>;
};

type ResultRow = { golden_id: number; hit: boolean | null; correct: number | null; faithful: number | null; refused: boolean | null; latency_ms: number | null; cost_usd: number | null; error: string | null };

function score(results: ResultRow[], golden: Map<number, GoldenRow>): EvalScores {
  const ok = results.filter((r) => r.correct != null);
  const kindOf = (r: ResultRow) => golden.get(r.golden_id)?.kind ?? 'single';
  const answerable = ok.filter((r) => kindOf(r) !== 'trap');
  const traps = ok.filter((r) => kindOf(r) === 'trap');
  const by_kind: EvalScores['by_kind'] = {};
  for (const k of ['single', 'cross', 'trap']) {
    const rs = ok.filter((r) => kindOf(r) === k);
    by_kind[k] = { n: rs.length, hit: mean(rs.map((r) => (r.hit == null ? null : r.hit ? 1 : 0))), correct: mean(rs.map((r) => r.correct)), faithful: mean(rs.map((r) => r.faithful)) };
  }
  const by_theme: EvalScores['by_theme'] = {};
  for (const r of ok) {
    const t = golden.get(r.golden_id)?.theme ?? '?';
    by_theme[t] = by_theme[t] ?? { n: 0, correct: null };
    by_theme[t].n++;
  }
  for (const t of Object.keys(by_theme)) by_theme[t].correct = mean(ok.filter((r) => golden.get(r.golden_id)?.theme === t).map((r) => r.correct));
  const lat = results.map((r) => r.latency_ms).filter((x): x is number => typeof x === 'number');
  return {
    n: results.length,
    errors: results.filter((r) => r.error && r.correct == null).length,
    hit: mean(answerable.map((r) => (r.hit ? 1 : 0))),
    correct: mean(answerable.map((r) => r.correct)),
    faithful: mean(answerable.filter((r) => !r.refused).map((r) => r.faithful)),
    trap: mean(traps.map((r) => (r.refused && Number(r.correct) >= 1 ? 1 : 0))),
    false_refusal: mean(answerable.map((r) => (r.refused ? 1 : 0))),
    p50_ms: pct(lat, 50),
    p95_ms: pct(lat, 95),
    cost: mean(results.map((r) => (r.cost_usd == null ? null : Number(r.cost_usd)))),
    by_kind,
    by_theme,
  };
}

function gate(s: EvalScores, prev: EvalScores | null): { pass: boolean; misses: string[]; regressions: string[] } {
  const misses: string[] = [];
  const below = (name: string, v: number | null, t: number) => v != null && v < t && misses.push(`${name} ${v} < ${t}`);
  below('hit', s.hit, TARGETS.hit);
  below('faithful', s.faithful, TARGETS.faithful);
  below('correct', s.correct, TARGETS.correct);
  below('trap', s.trap, TARGETS.trap);
  if (s.p95_ms != null && s.p95_ms > TARGETS.p95_ms) misses.push(`p95 ${s.p95_ms} ms > ${TARGETS.p95_ms}`);
  if (s.cost != null && s.cost > TARGETS.cost) misses.push(`cost ${s.cost} > ${TARGETS.cost}`);
  const regressions: string[] = [];
  if (prev) for (const k of ['hit', 'correct', 'faithful', 'trap'] as const) {
    const a = s[k];
    const b = prev[k];
    if (a != null && b != null && b - a > (k === 'trap' ? TRAP_REGRESSION : REGRESSION)) regressions.push(`${k} ${b} -> ${a}`);
  }
  return { pass: !misses.length && !regressions.length, misses, regressions };
}

async function goldenForRun(): Promise<GoldenRow[]> {
  const { data, error } = await supabaseAdmin.from('rag_golden').select('*').in('status', ['draft', 'approved']).order('id').limit(1000);
  if (error) throw error;
  return (data ?? []) as GoldenRow[];
}

export async function startEval(opts: { label?: string; trigger?: string } = {}): Promise<number> {
  const golden = await goldenForRun();
  if (!golden.length) throw new Error('The golden set is empty. Build it first.');
  const { data, error } = await supabaseAdmin
    .from('rag_eval_runs')
    .insert({ label: opts.label ?? null, trigger: opts.trigger ?? 'manual', git_sha: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? null, total: golden.length, config: { k: EVAL_K, answer_models: ANSWER_MODELS, judge_models: JUDGE_MODELS, golden_ids: golden.map((g) => g.id) } })
    .select('id')
    .single();
  if (error) throw error;
  return (data as { id: number }).id;
}

/** Works through a run's remaining questions until the deadline; finishes the run (scores + gate) when none are left. */
export async function stepEval(runId: number, opts: { deadlineMs: number }): Promise<{ runId: number; done: number; remaining: number; status: string; scores?: EvalScores; gate?: ReturnType<typeof gate> }> {
  const deadline = Date.now() + opts.deadlineMs;
  const { data: run, error } = await supabaseAdmin.from('rag_eval_runs').select('*').eq('id', runId).single();
  if (error || !run) throw error ?? new Error('Run not found.');
  const ids: number[] = ((run.config as { golden_ids?: number[] })?.golden_ids ?? []).map(Number);
  const { data: goldenRows } = await supabaseAdmin.from('rag_golden').select('*').in('id', ids);
  const golden = new Map(((goldenRows ?? []) as GoldenRow[]).map((g) => [Number(g.id), g]));
  const { data: doneRows } = await supabaseAdmin.from('rag_eval_results').select('golden_id').eq('run_id', runId);
  const finished = new Set(((doneRows ?? []) as { golden_id: number }[]).map((r) => Number(r.golden_id)));
  const todo = ids.filter((id) => !finished.has(id) && golden.has(id)).map((id) => golden.get(id)!);
  let cost = 0;
  let done = 0;
  if (run.status === 'running' && todo.length) {
    done = await pool(todo, deadline - 25_000, async (g) => {
      cost += await evalOne(runId, g);
    });
    await supabaseAdmin.from('rag_eval_runs').update({ cost_usd: Number(run.cost_usd ?? 0) + cost }).eq('id', runId);
  }
  const remaining = todo.length - done;
  if (remaining > 0 || run.status !== 'running') return { runId, done, remaining, status: run.status };

  const { data: results } = await supabaseAdmin.from('rag_eval_results').select('golden_id, hit, correct, faithful, refused, latency_ms, cost_usd, error').eq('run_id', runId);
  const scores = score((results ?? []) as ResultRow[], golden);
  const { data: prevRun } = await supabaseAdmin.from('rag_eval_runs').select('scores').eq('status', 'done').neq('id', runId).order('finished_at', { ascending: false }).limit(1).maybeSingle();
  const g = gate(scores, (prevRun?.scores as EvalScores | undefined) ?? null);
  await supabaseAdmin.from('rag_eval_runs').update({ status: 'done', scores, gate: g, finished_at: new Date().toISOString() }).eq('id', runId);
  return { runId, done, remaining: 0, status: 'done', scores, gate: g };
}

/** The nightly job: continue an open run, else start one if the last finished run is older than 20 hours. */
export async function evalCron(opts: { deadlineMs: number }): Promise<{ runId: number | null; note: string; remaining?: number; scores?: EvalScores }> {
  const { data: open } = await supabaseAdmin.from('rag_eval_runs').select('id').eq('status', 'running').order('started_at', { ascending: false }).limit(1).maybeSingle();
  let runId = (open as { id: number } | null)?.id ?? null;
  if (!runId) {
    const { data: last } = await supabaseAdmin.from('rag_eval_runs').select('finished_at').eq('status', 'done').order('finished_at', { ascending: false }).limit(1).maybeSingle();
    const age = last?.finished_at ? Date.now() - new Date(last.finished_at as string).getTime() : Infinity;
    if (age < 20 * 3600_000) return { runId: null, note: 'Last run is recent; nothing to do.' };
    runId = await startEval({ trigger: 'cron', label: 'nightly' });
  }
  const r = await stepEval(runId, { deadlineMs: opts.deadlineMs });
  return { runId, note: r.status, remaining: r.remaining, scores: r.scores };
}

/** Runs, newest first, with scores, plus golden-set counts by kind and status, for the RAG lab. */
export async function evalOverview(): Promise<{ runs: unknown[]; golden: Record<string, Record<string, number>>; targets: typeof TARGETS }> {
  const [{ data: runs }, { data: golden }] = await Promise.all([
    supabaseAdmin.from('rag_eval_runs').select('id, label, trigger, git_sha, status, total, scores, gate, cost_usd, started_at, finished_at').order('started_at', { ascending: false }).limit(20),
    supabaseAdmin.from('rag_golden').select('kind, status').limit(5000),
  ]);
  const counts: Record<string, Record<string, number>> = {};
  for (const g of (golden ?? []) as { kind: string; status: string }[]) {
    counts[g.kind] = counts[g.kind] ?? {};
    counts[g.kind][g.status] = (counts[g.kind][g.status] ?? 0) + 1;
  }
  return { runs: runs ?? [], golden: counts, targets: TARGETS };
}

/** One run's per-question results joined to their golden items (for review), worst first. */
export async function evalResults(runId: number): Promise<unknown[]> {
  const { data } = await supabaseAdmin
    .from('rag_eval_results')
    .select('golden_id, route, hit, correct, faithful, facts_found, refused, unsupported, latency_ms, cost_usd, error, answer, rag_golden(question, kind, theme, tickers, expected_answer, key_facts, status)')
    .eq('run_id', runId)
    .order('correct', { ascending: true, nullsFirst: true })
    .limit(500);
  return data ?? [];
}

/** Approve or reject a golden item after review. */
export async function reviewGolden(id: number, status: 'approved' | 'rejected'): Promise<void> {
  const { error } = await supabaseAdmin.from('rag_golden').update({ status, reviewed_at: new Date().toISOString() }).eq('id', id);
  if (error) throw error;
}
