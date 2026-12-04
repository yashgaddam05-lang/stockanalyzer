// rag-embed: turns text into 384-number vectors with Supabase's built-in gte-small model (no API key, no per-token bill).
// POST { texts: string[] } (at most 4, each cut to 2,000 characters) -> { embeddings: number[][] }.
// verify_jwt is on: callers send the project's anon or service key as the bearer token.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// deno-lint-ignore no-explicit-any
const session = new (globalThis as any).Supabase.ai.Session("gte-small");
const MAX_TEXTS = 4; // ~0.45s CPU per 1,600-char text; the free plan stops a worker near 2s
const MAX_CHARS = 2000;

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("POST only", { status: 405 });
  let texts: unknown;
  try {
    texts = (await req.json())?.texts;
  } catch {
    return Response.json({ error: "Body must be JSON." }, { status: 400 });
  }
  if (!Array.isArray(texts) || !texts.length || texts.length > MAX_TEXTS || !texts.every((t) => typeof t === "string" && t.trim())) {
    return Response.json({ error: `texts must be 1-${MAX_TEXTS} non-empty strings.` }, { status: 400 });
  }
  const started = Date.now();
  const embeddings: number[][] = [];
  for (const text of texts as string[]) {
    // mean_pool + normalize: one unit-length vector per text, so cosine similarity is a plain dot product.
    const vector = await session.run(text.slice(0, MAX_CHARS), { mean_pool: true, normalize: true });
    embeddings.push(Array.from(vector as number[]));
  }
  return Response.json({ embeddings, ms: Date.now() - started });
});
