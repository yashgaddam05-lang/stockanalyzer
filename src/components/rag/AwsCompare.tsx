import { useCallback, useEffect, useState } from 'react';
import { Cloud, ExternalLink, Loader2, RefreshCw } from 'lucide-react';
import { ApiError, compareRagAws, getRagAwsStatus, syncRagAws } from '@/lib/api';
import type { RagAwsSide, RagAwsStatus, RagCompare, RagMode } from '@/lib/api';
import { Button } from '@/components/ui/button';

const message = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : 'Something went wrong.');
const msOf = (ms: RagAwsSide['ms']) => (typeof ms === 'number' ? ms : ms?.total ?? 0);
const shortModel = (m: string | null | undefined) => (m ? m.replace(/^.*\//, '') : 'no model');

/** "$0.00042" for tiny answers, "free model" when a :free fallback answered (it really costs nothing). */
function costLabel(cost: number | undefined, model: string | null | undefined): string {
  const c = cost ?? 0;
  if (c === 0) return model?.endsWith(':free') ? 'free model' : '$0';
  return c < 0.01 ? `$${c.toPrecision(2)}` : `$${c.toFixed(3)}`;
}

/** The answers are markdown-light: **bold** spans and line breaks. Rendered as text, never as HTML. */
function Answer({ text }: { text: string }) {
  return (
    <div className="space-y-2 text-sm leading-relaxed">
      {text.split(/\n+/).map((line, i) => (
        <p key={i}>
          {line.split(/(\*\*[^*]+\*\*)/g).map((part, j) =>
            part.startsWith('**') && part.endsWith('**') && part.length > 4 ? <b key={j}>{part.slice(2, -2)}</b> : <span key={j}>{part}</span>,
          )}
        </p>
      ))}
    </div>
  );
}

function Side({ title, side, shared }: { title: string; side: RagAwsSide; shared: Set<number> }) {
  if (side.error) return <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700"><b>{title}:</b> {side.error}</div>;
  return (
    <div className="space-y-2 rounded-md border p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="font-semibold">{title}</h4>
        <span className="text-xs text-neutral-500 tabular-nums">
          {side.mode} · {shortModel(side.model)} · {(msOf(side.ms) / 1000).toFixed(1)}s · {costLabel(side.costUsd, side.model)}
        </span>
      </div>
      {side.store && <p className="text-xs text-neutral-500">{side.store}</p>}
      {side.note && <p className="rounded bg-amber-50 px-2 py-1 text-xs text-amber-800">{side.note}</p>}
      {side.answer ? <Answer text={side.answer} /> : <p className="text-sm text-neutral-500">(no answer)</p>}
      <ol className="space-y-1 text-xs">
        {(side.chunks ?? []).map((c, i) => (
          <li key={`${c.id}-${i}`} className={`rounded px-2 py-1 ${c.id !== null && shared.has(c.id) ? 'bg-emerald-50' : 'bg-neutral-50'}`}>
            [{i + 1}] {c.ticker ?? '—'} · {c.title} {c.section ? `· ${c.section}` : ''} <span className="text-neutral-500">#{c.id} · {c.score?.toFixed(3) ?? '–'}</span>
            {c.url && (
              <a href={c.url} target="_blank" rel="noreferrer" className="ml-1 inline-flex text-neutral-500 hover:text-neutral-900" aria-label="Open source">
                <ExternalLink className="h-3 w-3" />
              </a>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

/** RAG on AWS (Bedrock Knowledge Base over the same chunks) vs the Supabase pipeline, side by side. */
export function AwsCompare() {
  const [status, setStatus] = useState<RagAwsStatus | null>(null);
  const [question, setQuestion] = useState('What are the biggest risks for NVIDIA?');
  const [mode, setMode] = useState<RagMode>('rerank');
  const [awsMode, setAwsMode] = useState<'retrieve' | 'generate' | 'vectors'>('retrieve');
  const [result, setResult] = useState<RagCompare | null>(null);
  const [busy, setBusy] = useState<'compare' | 'sync' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [log, setLog] = useState<string | null>(null);

  const load = useCallback(() => {
    getRagAwsStatus().then(setStatus).catch((e) => setError(message(e)));
  }, []);
  useEffect(load, [load]);

  const run = async () => {
    if (question.trim().length < 3) return;
    setBusy('compare');
    setError(null);
    try {
      setResult(await compareRagAws(question, mode, awsMode));
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(null);
    }
  };
  const sync = async () => {
    setBusy('sync');
    setError(null);
    try {
      const r = await syncRagAws();
      setLog(`${r.log.join(' · ')}${r.remainingDocs ? ` · ${r.remainingDocs} docs left, sync again` : ''}`);
      load();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(null);
    }
  };

  const job = status?.latestJob;
  const shared = new Set(result?.overlap.sharedChunks ?? []);
  return (
    <section className="space-y-3 rounded-md border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 font-semibold">
          <Cloud className="h-4 w-4" /> RAG on AWS vs Supabase
        </h3>
        <div className="flex items-center gap-2 text-xs text-neutral-500">
          {status === null ? '…' : !status.configured ? 'Not configured' : `KB ${status.kbId} · last sync ${job?.status ?? 'never'}${job?.statistics ? ` · ${job.statistics.numberOfNewDocumentsIndexed ?? 0} new, ${job.statistics.numberOfDocumentsFailed ?? 0} failed` : ''}`}
          <Button size="sm" variant="outline" onClick={sync} disabled={busy !== null}>
            {busy === 'sync' ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />} Sync to AWS
          </Button>
        </div>
      </div>
      <p className="text-xs text-neutral-500">Bedrock Knowledge Base (Titan V2, 1024-dim) or S3 Vectors direct (gte-small, 384-dim); while the KB has no Bedrock quota, AWS answers from S3 Vectors. Same chunks as Supabase, so green rows are chunks both picked.</p>
      <div className="flex flex-wrap gap-2">
        <input value={question} onChange={(e) => setQuestion(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && run()} className="min-w-64 flex-1 rounded-md border px-3 py-2 text-sm" placeholder="Ask both pipelines…" aria-label="Question for both pipelines" />
        <select value={mode} onChange={(e) => setMode(e.target.value as RagMode)} className="rounded-md border px-2 text-sm" aria-label="Supabase mode">
          <option value="naive">Supabase naive</option>
          <option value="hybrid">Supabase hybrid</option>
          <option value="rerank">Supabase rerank</option>
        </select>
        <select value={awsMode} onChange={(e) => setAwsMode(e.target.value as 'retrieve' | 'generate' | 'vectors')} className="rounded-md border px-2 text-sm" aria-label="AWS mode">
          <option value="retrieve">AWS Retrieve + same prompt</option>
          <option value="generate">AWS RetrieveAndGenerate</option>
          <option value="vectors">AWS S3 Vectors (direct)</option>
        </select>
        <Button onClick={run} disabled={busy !== null}>
          {busy === 'compare' ? <Loader2 className="h-4 w-4 animate-spin" /> : null} Compare
        </Button>
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
      {log && <p className="font-mono text-xs text-neutral-600">{log}</p>}
      {result && (
        <>
          <p className="text-xs text-neutral-600">
            Overlap: {result.overlap.sharedChunks.length} shared chunks (Jaccard {result.overlap.chunkJaccard}) · {result.overlap.sharedDocs} shared documents (Jaccard {result.overlap.docJaccard})
          </p>
          <div className="grid gap-3 md:grid-cols-2">
            <Side title="Supabase pgvector" side={result.supabase} shared={shared} />
            <Side title="AWS Bedrock KB" side={result.aws} shared={shared} />
          </div>
        </>
      )}
    </section>
  );
}
