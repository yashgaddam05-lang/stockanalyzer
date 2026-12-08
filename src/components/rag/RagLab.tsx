import { useCallback, useEffect, useState } from 'react';
import { BookOpenText, ExternalLink, Loader2, Search } from 'lucide-react';
import { ApiError, askRag, getRagStats, ingestRag } from '@/lib/api';
import type { RagAnswer, RagMode, RagStats } from '@/lib/api';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { ChunkInspector } from './ChunkInspector';
import { VectorStrip, vectorScale } from './VectorStrip';
import { VsCodeAccess } from './VsCodeAccess';
import { AwsCompare } from './AwsCompare';
import { TreePicks } from './TreePicks';
import { EvalPanel } from './EvalPanel';

const EXAMPLES = [
  'What does Apple say about its dependence on suppliers?',
  'Which companies warn about AI regulation?',
  'What are the biggest risks for NVIDIA?',
  'How does Microsoft describe cloud competition?',
];

const message = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : 'Something went wrong.');
const shortModel = (m: string | null) => (m ? m.replace(/^.*\//, '').replace(/:.*$/, '') : '--');

/** Admin-only lab for the naive RAG: ask a question and see every step (embed, search, prompt, answer). */
export function RagLab() {
  const [stats, setStats] = useState<RagStats | null>(null);
  const [question, setQuestion] = useState('');
  const [k, setK] = useState(6);
  const [mode, setMode] = useState<RagMode>('hybrid');
  const [result, setResult] = useState<RagAnswer | null>(null);
  const [busy, setBusy] = useState<'ask' | 'ingest' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [inspectId, setInspectId] = useState<number | null>(null);

  const load = useCallback(() => {
    getRagStats().then(setStats).catch((e) => setError(message(e)));
  }, []);
  useEffect(load, [load]);

  const ask = async (q = question) => {
    if (q.trim().length < 3) return;
    setQuestion(q);
    setBusy('ask');
    setError(null);
    try {
      setInspectId(null);
      setResult(await askRag(q.trim(), k, mode));
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(null);
    }
  };

  const ingest = async () => {
    setBusy('ingest');
    setError(null);
    try {
      const r = await ingestRag();
      setStats(r.stats);
      setLog(r.log.length ? r.log : ['Nothing new to index.']);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(null);
    }
  };

  const top = Math.max(...(result?.chunks.map((c) => c.similarity) ?? [1]), 0.001);
  const hybridLike = result ? result.mode !== 'naive' : false;
  const MODE_LABEL: Record<RagMode, string> = { naive: 'Naive', hybrid: 'Hybrid', rerank: 'Hybrid + rerank' };

  return (
    <Card className="space-y-5 p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-semibold">
            <BookOpenText className="h-5 w-5" aria-hidden="true" /> RAG lab
          </h2>
          <p className="mt-1 max-w-2xl text-sm text-neutral-600">
            Questions answered only from indexed SEC filings (10-K and 10-Q Risk Factors and MD&amp;A) and our research briefs. Filings
            are indexed where the text says most first: dilution, short cash runway, 8-K pace and activists on top of the 3x score. Naive: vector search only. Hybrid: filter to the companies named, run vector and keyword search, and merge the two rankings. Ask the same
            question in each mode to compare. Rerank: hybrid finds 20 candidates, then Claude scores each 0-10 for how directly it
            answers the question, and the best 6 go to the answer.
          </p>
        </div>
        <Button variant="outline" onClick={ingest} disabled={busy !== null}>
          {busy === 'ingest' ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
          Index next filings
        </Button>
      </div>

      <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
        {[
          ['Filings indexed', stats?.filings],
          ['Research briefs', stats?.research],
          ['Chunks', stats?.chunks],
          ['Last indexed', stats?.latest ? new Date(stats.latest).toLocaleString() : stats ? 'Never' : undefined],
        ].map(([label, value]) => (
          <div key={String(label)} className="rounded-md border p-3">
            <dt className="text-neutral-500">{label}</dt>
            <dd className="mt-1 text-lg font-semibold tabular-nums">{value ?? '…'}</dd>
          </div>
        ))}
      </dl>
      <VsCodeAccess />
      <EvalPanel />
      <TreePicks admin />
      <AwsCompare />
      {log.length > 0 && (
        <ul className="max-h-32 overflow-y-auto rounded-md bg-neutral-50 p-3 font-mono text-xs text-neutral-700">
          {log.map((l, i) => (
            <li key={i}>{l}</li>
          ))}
        </ul>
      )}

      <form
        className="flex flex-wrap gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void ask();
        }}
      >
        <label htmlFor="rag-q" className="sr-only">
          Question
        </label>
        <input
          id="rag-q"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          placeholder="Ask about a company's risks, strategy or results"
          className="min-w-0 flex-1 rounded-md border px-3 py-2 text-base"
          maxLength={500}
        />
        <div role="radiogroup" aria-label="Retrieval mode" className="flex overflow-hidden rounded-md border text-sm">
          {(['naive', 'hybrid', 'rerank'] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={mode === m}
              onClick={() => setMode(m)}
              className={mode === m ? 'bg-[hsl(var(--ink))] px-3 py-2 font-medium text-white' : 'px-3 py-2 text-neutral-700 hover:bg-neutral-100'}
            >
              {m === 'naive' ? 'Naive' : m === 'hybrid' ? 'Hybrid' : 'Rerank'}
            </button>
          ))}
        </div>
        <label className="flex items-center gap-2 text-sm text-neutral-600">
          Top
          <select value={k} onChange={(e) => setK(Number(e.target.value))} className="rounded-md border px-2 py-2">
            {[3, 6, 9, 12].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
          chunks
        </label>
        <Button type="submit" disabled={busy !== null || question.trim().length < 3}>
          {busy === 'ask' ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Search className="mr-2 h-4 w-4" />}
          Ask
        </Button>
      </form>
      <div className="flex flex-wrap gap-2">
        {EXAMPLES.map((q) => (
          <button key={q} type="button" onClick={() => void ask(q)} disabled={busy !== null} className="rounded-full border px-3 py-1 text-xs text-neutral-700 hover:bg-neutral-100">
            {q}
          </button>
        ))}
      </div>
      {error && <p className="rounded-md bg-red-50 p-3 text-sm text-red-800">{error}</p>}

      {result && (
        <ol className="space-y-4 text-sm">
          <li>
            <p className="font-semibold">
              1. Read the question · {result.ms.embed} ms · {MODE_LABEL[result.mode]}
            </p>
            <p className="text-neutral-600">
              The question became a vector of 384 numbers with gte-small, the same model used on every chunk.
              {hybridLike && (
                <>
                  {' '}
                  Companies named: <b>{result.tickers.length ? result.tickers.join(', ') : 'none, so every company is searched (at most 2 chunks per filing)'}</b>.
                  Keyword search used: <b>{result.keywords}</b>.
                </>
              )}
            </p>
            {result.vectors?.question.length > 0 && (
              <div className="mt-2">
                <VectorStrip values={result.vectors.question} label="Question embedding" height={24} scale={vectorScale(result.vectors.question, ...result.vectors.chunks.map((c) => c.values))} />
                <p className="mt-1 text-xs text-neutral-500">
                  The question’s {result.vectors.question.length} numbers, one bar each (pink above zero, blue below). Every chunk below has its own strip on the same
                  scale; cosine similarity multiplies the two strips bar by bar and adds it up, so strips with the same pattern score near 1.
                </p>
              </div>
            )}
          </li>
          <li>
            <p className="font-semibold">
              {result.mode === 'rerank'
                ? `2. Find ${result.candidates} candidates, rerank, keep ${result.chunks.length} · search ${result.ms.search} ms · rerank ${(result.ms.rerank / 1000).toFixed(1)} s`
                : `2. Find the ${result.chunks.length} nearest chunks · ${result.ms.search} ms`}
            </p>
            <p className="mb-2 text-neutral-600">
              {result.mode === 'rerank'
                ? result.rerankFailed
                  ? 'The reranker’s reply could not be read, so these are in hybrid order.'
                  : 'Hybrid search found the candidates (up to 4 per filing). Claude then read the question with each one and scored it 0-10 for how directly it answers; the highest scores win. On a tied score a company not yet picked goes first, and no filing gives more than 2 when no single company is named.'
                : result.mode === 'hybrid'
                ? 'Top 40 by meaning and top 40 by keywords, merged with reciprocal rank fusion: each list adds 1/(60 + rank), so a chunk high on both wins.'
                : 'Ranked by cosine similarity only. No company filter, no keyword match, no reranking.'}
            </p>
            <ul className="space-y-2">
              {result.chunks.map((c, i) => (
                <li key={c.id} className="rounded-md border p-3">
                  <div className="mb-1 flex flex-wrap items-center gap-2">
                    <span className="font-semibold">[{i + 1}]</span>
                    <span className="font-medium">{c.title}</span>
                    {c.section && <span className="text-neutral-500">{c.section}</span>}
                    <span className="ml-auto flex items-center gap-2 tabular-nums text-neutral-600">
                      <span className="inline-block h-1.5 w-20 overflow-hidden rounded bg-neutral-200">
                        <span className="block h-full bg-[hsl(var(--ink))]" style={{ width: `${Math.max(5, (c.similarity / top) * 100)}%` }} />
                      </span>
                      {c.similarity.toFixed(3)}
                    </span>
                    {result.mode === 'rerank' && (
                      <span className="w-full text-xs text-neutral-500 tabular-nums">
                        Rerank score <b className="text-neutral-800">{c.rerank_score ?? '—'}</b>/10 · was #{c.hybrid_rank} in hybrid order · meaning rank{' '}
                        {c.vec_rank ?? '—'} · keyword rank {c.kw_rank ?? '—'}
                      </span>
                    )}
                    {result.mode === 'hybrid' && (
                      <span className="w-full text-xs text-neutral-500 tabular-nums">
                        Meaning rank {c.vec_rank ?? '—'} · keyword rank {c.kw_rank ?? '—'} · fused score {(c.score ?? 0).toFixed(4)}
                      </span>
                    )}
                  </div>
                  <p className="line-clamp-3 whitespace-pre-line text-neutral-700">{c.content.split('\n').slice(1).join('\n')}</p>
                  {(() => {
                    const v = result.vectors?.chunks.find((x) => x.id === c.id);
                    return v?.values.length ? (
                      <div className="mt-2 flex items-center gap-2">
                        <div className="min-w-0 flex-1">
                          <VectorStrip values={v.values} label={`Embedding of chunk ${c.id}`} height={12} scale={vectorScale(result.vectors.question, ...result.vectors.chunks.map((x) => x.values))} />
                        </div>
                        <span className="shrink-0 text-xs tabular-nums text-neutral-600">cosine {v.similarity.toFixed(3)}</span>
                      </div>
                    ) : null;
                  })()}
                  <div className="mt-1 flex gap-3 text-xs">
                    <button type="button" className="underline" onClick={() => setInspectId(c.id)}>
                      Inspect chunk {c.id}
                    </button>
                    {c.url && (
                      <a href={c.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline">
                        Open filing <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </div>
                </li>
              ))}
            </ul>
            {inspectId !== null && (
              <div className="mt-3">
                <ChunkInspector id={inspectId} onClose={() => setInspectId(null)} />
              </div>
            )}
          </li>
          {result.mode === 'rerank' && result.considered.length > 0 && (
            <li>
              <details>
                <summary className="cursor-pointer font-semibold">
                  All {result.considered.length} candidates the reranker scored ({result.considered.filter((c) => c.kept).length} kept)
                </summary>
                <div className="mt-2 overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b text-neutral-500">
                        <th className="py-1 pr-3 font-medium">Hybrid #</th>
                        <th className="py-1 pr-3 font-medium">Score</th>
                        <th className="py-1 pr-3 font-medium">Result</th>
                        <th className="py-1 pr-3 font-medium">Source</th>
                        <th className="py-1 font-medium">Starts with</th>
                      </tr>
                    </thead>
                    <tbody>
                      {result.considered.map((c) => (
                        <tr key={c.id} className={c.kept ? 'border-b' : 'border-b text-neutral-400'}>
                          <td className="py-1 pr-3 tabular-nums">{c.hybrid_rank}</td>
                          <td className="py-1 pr-3 tabular-nums">{c.rerank_score ?? '—'}/10</td>
                          <td className="py-1 pr-3 font-medium">{c.kept ? 'Kept' : 'Dropped'}</td>
                          <td className="py-1 pr-3">
                            {c.title} · {c.section}
                          </td>
                          <td className="py-1">{c.preview}…</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            </li>
          )}
          <li>
            <details>
              <summary className="cursor-pointer font-semibold">3. Paste them into the prompt ({result.prompt.length.toLocaleString()} characters)</summary>
              <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap rounded-md bg-neutral-50 p-3 text-xs">{result.prompt}</pre>
            </details>
          </li>
          <li>
            <p className="font-semibold">
              4. Claude answers from the excerpts only · {(result.ms.answer / 1000).toFixed(1)} s · {shortModel(result.model)} ·{' '}
              {result.usage.inputTokens ?? 0} in / {result.usage.outputTokens ?? 0} out · ${result.costUsd.toFixed(4)}
            </p>
            <div className="mt-2 whitespace-pre-line rounded-md border-l-4 border-[hsl(var(--ink))] bg-neutral-50 p-3 text-neutral-800">{result.answer}</div>
          </li>
        </ol>
      )}
    </Card>
  );
}
