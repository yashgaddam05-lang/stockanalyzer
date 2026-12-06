import { useEffect, useState } from 'react';
import { ExternalLink, Loader2, X } from 'lucide-react';
import { ApiError, inspectRagChunk } from '@/lib/api';
import type { RagChunkDetail } from '@/lib/api';
import { VectorStrip } from './VectorStrip';

const body = (content: string) => content.split('\n').slice(1).join('\n');

/**
 * One stored chunk, opened up: where it sits in its filing, the text it shares with its neighbours (the overlap),
 * its header line, its 384-number embedding, and the chunks anywhere in the index whose vectors are closest.
 */
export function ChunkInspector({ id, onClose }: { id: number; onClose: () => void }) {
  const [current, setCurrent] = useState(id);
  const [detail, setDetail] = useState<RagChunkDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setCurrent(id), [id]);
  useEffect(() => {
    let live = true;
    setDetail(null);
    setError(null);
    inspectRagChunk(current)
      .then((d) => live && setDetail(d))
      .catch((e) => live && setError(e instanceof ApiError || e instanceof Error ? e.message : 'Could not load the chunk.'));
    return () => {
      live = false;
    };
  }, [current]);

  const d = detail;
  const text = d ? body(d.chunk.content) : '';
  const head = d ? d.chunk.content.split('\n')[0] : '';
  const startShared = d?.overlap.withPrevious ?? '';
  const endShared = d?.overlap.withNext ?? '';
  const middle = d ? text.slice(startShared.length, text.length - endShared.length) : '';

  return (
    <section aria-label="Chunk inspector" className="space-y-4 rounded-md border-2 border-[hsl(var(--ink))] bg-white p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="font-semibold">Inside chunk {current}</p>
          {d && (
            <p className="text-neutral-600">
              Part {d.chunk.ord + 1} of {d.document.chunk_count} in {d.document.title} · {d.chunk.section ?? 'no section'} · {d.chunk.chars.toLocaleString()} characters
            </p>
          )}
        </div>
        <button type="button" onClick={onClose} className="rounded p-1 hover:bg-neutral-100" aria-label="Close inspector">
          <X className="h-4 w-4" />
        </button>
      </div>
      {error && <p className="rounded-md bg-red-50 p-3 text-red-800">{error}</p>}
      {!d && !error && (
        <p className="flex items-center gap-2 text-neutral-500">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading…
        </p>
      )}
      {d && (
        <>
          <div>
            <p className="mb-1 font-medium">1. Chunking: where this piece sits in the filing</p>
            <div className="flex h-3 w-full overflow-hidden rounded-sm bg-neutral-100" aria-hidden="true">
              {Array.from({ length: d.document.chunk_count }, (_, i) => (
                <span key={i} className={i === d.chunk.ord ? 'bg-[#C8104F]' : 'border-r border-white bg-neutral-300'} style={{ flex: 1 }} />
              ))}
            </div>
            <p className="mt-1 text-xs text-neutral-500">
              {d.document.sections.map((s) => `${s.section ?? 'No section'}: ${s.chunks} chunks`).join(' · ')}. Each chunk is about 1,400 characters, cut at a
              sentence end, and the next one starts 200 characters back so no sentence is lost on a boundary.
            </p>
          </div>

          <div>
            <p className="mb-1 font-medium">2. The text, exactly as stored and embedded</p>
            <div className="max-h-72 overflow-auto whitespace-pre-wrap rounded-md bg-neutral-50 p-3 text-xs leading-relaxed text-neutral-800">
              <span className="font-mono font-semibold text-[#C8104F]">{head}</span>
              {'\n'}
              {startShared && <mark className="bg-amber-100" title="Also the end of the previous chunk">{startShared}</mark>}
              {middle}
              {endShared && <mark className="bg-sky-100" title="Also the start of the next chunk">{endShared}</mark>}
            </div>
            <p className="mt-1 text-xs text-neutral-500">
              Pink line: the header added to every chunk, so it still says which company, filing and section it came from.{' '}
              <mark className="bg-amber-100">Amber</mark>: shared with the previous chunk ({startShared.length} characters).{' '}
              <mark className="bg-sky-100">Blue</mark>: shared with the next chunk ({endShared.length} characters).
            </p>
            <div className="mt-1 flex gap-3 text-xs">
              {d.previous && (
                <button type="button" className="underline" onClick={() => setCurrent(d.previous!.id)}>
                  ← Previous chunk
                </button>
              )}
              {d.next && (
                <button type="button" className="underline" onClick={() => setCurrent(d.next!.id)}>
                  Next chunk →
                </button>
              )}
              {d.document.url && (
                <a href={d.document.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline">
                  Open filing <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>
          </div>

          <div>
            <p className="mb-1 font-medium">3. The embedding: {d.stats.dims} numbers from gte-small</p>
            <VectorStrip values={d.vector} label={`Embedding of chunk ${d.chunk.id}`} height={28} />
            <p className="mt-1 text-xs text-neutral-500 tabular-nums">
              Each bar is one number: pink above zero, blue below. Smallest {d.stats.min}, largest {d.stats.max}, average {d.stats.mean}, length {d.stats.norm}{' '}
              (normalised to 1, so cosine similarity is just multiply-and-add).
            </p>
            <p className="mt-1 break-all font-mono text-xs text-neutral-600">[{d.vector.slice(0, 16).join(', ')}, … {d.stats.dims - 16} more]</p>
          </div>

          <div>
            <p className="mb-1 font-medium">4. Nearest chunks anywhere in the index</p>
            <ul className="space-y-1">
              {d.neighbors.map((n) => (
                <li key={n.id} className="flex gap-2 text-xs">
                  <span className="w-12 shrink-0 font-semibold tabular-nums">{n.similarity.toFixed(3)}</span>
                  <button type="button" className="text-left hover:underline" onClick={() => setCurrent(n.id)}>
                    <b>{n.title}</b> · {n.section} · <span className="text-neutral-500">{n.preview}…</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </>
      )}
    </section>
  );
}
