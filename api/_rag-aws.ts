// RAG on AWS: the same corpus as the Supabase pgvector RAG (api/_rag.ts), mirrored into a Bedrock Knowledge Base
// (infra/rag.yaml: S3 corpus -> Titan Text Embeddings V2, 1024-dim -> S3 Vectors). One S3 object per rag_chunks row,
// with chunking off, so both pipelines rank exactly the same units and a comparison measures retrieval, not chunking.
//
// Requests are SigV4-signed with the same keyless Vercel OIDC -> IAM role path as Bedrock and the agents (no AWS SDK).
//
// Env:
//   RAG_AWS_KB_ID           Bedrock knowledge base id (stack output KnowledgeBaseId)
//   RAG_AWS_DS_ID           its data source id (stack output DataSourceId)
//   RAG_AWS_BUCKET          corpus bucket (stack output CorpusBucket)
//   RAG_AWS_ROLE_ARN        role Vercel assumes (falls back to BEDROCK_ROLE_ARN, then AGENTS_ROLE_ARN)
//   RAG_AWS_REGION          default BEDROCK_REGION or us-east-1
//   RAG_AWS_GEN_MODEL       model for RetrieveAndGenerate (an inference-profile id or ARN); default us.anthropic.claude-haiku-5-5
//   RAG_AWS_VECTOR_BUCKET   S3 Vectors bucket; default the corpus bucket's name with rag-corpus -> rag-vectors
//
// Two AWS engines over the same chunks:
//   Bedrock KB   Titan V2 vectors, managed Retrieve / RetrieveAndGenerate (needs Bedrock model quota)
//   S3 Vectors   index rag-chunks-gte holds Supabase's own gte-small vectors, queried directly with QueryVectors
//                (no Bedrock model quota). 'retrieve' and 'generate' fall back to it when the KB is throttled.
import { randomUUID } from 'node:crypto';
import { Sha256 } from '@aws-crypto/sha256-js';
import { SignatureV4 } from '@smithy/signature-v4';
import { awsCredentialsProvider } from '@vercel/functions/oidc';
import { supabaseAdmin } from './_supabase.js';
import { askRag, embed, parseVector, type RagMode } from './_rag.js';
import { completeChat, type Usage } from './_llm.js';
import { costOf } from './_ai.js';

const region = () => process.env.RAG_AWS_REGION || process.env.BEDROCK_REGION || 'us-east-1';
const roleArn = () => process.env.RAG_AWS_ROLE_ARN || process.env.BEDROCK_ROLE_ARN || process.env.AGENTS_ROLE_ARN;
const kbId = () => process.env.RAG_AWS_KB_ID ?? '';
const dsId = () => process.env.RAG_AWS_DS_ID ?? '';
const bucket = () => process.env.RAG_AWS_BUCKET ?? '';
const genModel = () => process.env.RAG_AWS_GEN_MODEL || 'us.anthropic.claude-haiku-5-5';
const vectorBucket = () => process.env.RAG_AWS_VECTOR_BUCKET || bucket().replace('rag-corpus', 'rag-vectors');
const GTE_INDEX = 'rag-chunks-gte';
const VECTORS_MANIFEST = 'state/vectors.json';

// Same answer models and rules as the Supabase pipeline, so "retrieve" mode compares retrieval alone.
const ANSWER_MODELS = ['anthropic/claude-haiku-5.5', 'anthropic/claude-sonnet-5.5'];
const SYSTEM = `You answer questions about companies for 3x Hunter, an educational stock research app.
Answer ONLY from the numbered excerpts provided. Cite each fact with its excerpt number like [2].
If the excerpts do not contain the answer, say so plainly instead of guessing. Keep it under 200 words.
This is research, not investment advice.`; // same as api/_rag.ts

// Titan Text Embeddings V2 is $0.02 per million tokens; ~4 characters per token.
const TITAN_PER_MTOK = 0.02;

// Local scripts and tests can pass static keys instead of the Vercel OIDC role (e.g. from `aws configure export-credentials`).
const staticCreds = () =>
  process.env.RAG_AWS_ACCESS_KEY_ID && process.env.RAG_AWS_SECRET_ACCESS_KEY
    ? { accessKeyId: process.env.RAG_AWS_ACCESS_KEY_ID, secretAccessKey: process.env.RAG_AWS_SECRET_ACCESS_KEY, sessionToken: process.env.RAG_AWS_SESSION_TOKEN || undefined }
    : null;

export function ragAwsConfigured(): boolean {
  return Boolean(kbId() && (roleArn() || staticCreds()));
}

type Creds = { accessKeyId: string; secretAccessKey: string; sessionToken?: string; expiration?: Date };
let creds: { value: Creds; until: number } | null = null;
let credsPending: Promise<Creds> | null = null;
/** One STS call per hour, shared by every signer and every parallel request (a burst of refreshes hit EBUSY on DNS). */
function cachedRoleCredentials(): () => Promise<Creds> {
  const provider = awsCredentialsProvider({ roleArn: roleArn()!, clientConfig: { region: region() } });
  return async () => {
    if (creds && Date.now() < creds.until) return creds.value;
    credsPending ??= withRetry(() => provider() as Promise<Creds>).finally(() => (credsPending = null));
    const value = await credsPending;
    creds = { value, until: (value.expiration?.getTime() ?? Date.now() + 3_600_000) - 300_000 };
    return value;
  };
}

/** Retries network-level failures (DNS EBUSY/EAI_AGAIN, resets) and 5xx/429 with backoff. */
async function withRetry<T>(fn: () => Promise<T>, tries = 4): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      const out = await fn();
      if (out instanceof Response && (out.status >= 500 || out.status === 429) && attempt < tries) throw new Error(`HTTP ${out.status}`);
      return out;
    } catch (e) {
      if (attempt >= tries) throw e;
      await new Promise((r) => setTimeout(r, 300 * 2 ** attempt));
    }
  }
}

const signers = new Map<string, SignatureV4>();
function signer(service: string): SignatureV4 {
  let s = signers.get(service);
  if (!s) {
    const credentials = staticCreds() ?? cachedRoleCredentials();
    s = new SignatureV4({ service, region: region(), credentials, sha256: Sha256 });
    signers.set(service, s);
  }
  return s;
}

async function awsFetch(service: string, host: string, method: string, path: string, body?: string, headers: Record<string, string> = {}): Promise<Response> {
  const [pathname, query] = path.split('?');
  const signed = await signer(service).sign({
    method,
    protocol: 'https:',
    hostname: host,
    path: pathname,
    query: query ? Object.fromEntries(new URLSearchParams(query)) : undefined,
    headers: { host, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body,
  });
  return fetch(`https://${host}${path}`, { method, headers: signed.headers as Record<string, string>, body });
}

// Bedrock calls that need model quota can hang for a minute while throttled; past this they count as throttled.
const BEDROCK_QUERY_TIMEOUT_MS = 15_000;

async function bedrockJson<T>(api: 'agent' | 'agent-runtime', method: string, path: string, payload?: unknown, timeoutMs?: number): Promise<T> {
  const host = `bedrock-${api}.${region()}.amazonaws.com`;
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  const res = timeoutMs
    ? await Promise.race([
        awsFetch('bedrock', host, method, path, body),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Bedrock ${api} timed out after ${timeoutMs} ms (throttled)`)), timeoutMs)),
      ])
    : await awsFetch('bedrock', host, method, path, body);
  const text = await res.text();
  if (!res.ok) throw new Error(`Bedrock ${api} ${res.status}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

// ---------------------------------------------------------------- query

export type AwsChunk = {
  /** Supabase rag_chunks id this vector came from (same unit in both pipelines). */
  id: number | null;
  doc_id: number | null;
  ticker: string | null;
  section: string | null;
  title: string;
  url: string | null;
  content: string;
  score: number;
  s3: string | null;
};

type RetrievalResult = {
  content?: { text?: string };
  location?: { s3Location?: { uri?: string } };
  metadata?: Record<string, unknown>;
  score?: number;
};

function toChunk(r: RetrievalResult): AwsChunk {
  const m = r.metadata ?? {};
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
  const num = (v: unknown) => (v === undefined || v === null || v === '' ? null : Number(v));
  return {
    id: num(m.chunk_id),
    doc_id: num(m.doc_id),
    ticker: str(m.ticker),
    section: str(m.section),
    title: str(m.title) ?? '(untitled)',
    url: str(m.url),
    content: r.content?.text ?? '',
    score: Math.round((r.score ?? 0) * 10_000) / 10_000,
    s3: r.location?.s3Location?.uri ?? null,
  };
}

function tickerFilter(tickers: string[] | undefined): unknown {
  if (!tickers?.length) return undefined;
  const list = tickers.map((t) => t.toUpperCase());
  return list.length === 1 ? { equals: { key: 'ticker', value: list[0] } } : { in: { key: 'ticker', value: list } };
}

/** Bedrock Retrieve: the k nearest chunks (Titan V2 vectors in S3 Vectors). */
export async function retrieveAws(question: string, k = 6, tickers?: string[]): Promise<{ chunks: AwsChunk[]; ms: number }> {
  const t0 = Date.now();
  const filter = tickerFilter(tickers);
  const out = await bedrockJson<{ retrievalResults?: RetrievalResult[] }>('agent-runtime', 'POST', `/knowledgebases/${kbId()}/retrieve`, {
    retrievalQuery: { text: question },
    retrievalConfiguration: { vectorSearchConfiguration: { numberOfResults: k, ...(filter ? { filter } : {}) } },
  }, BEDROCK_QUERY_TIMEOUT_MS);
  return { chunks: (out.retrievalResults ?? []).map(toChunk), ms: Date.now() - t0 };
}

async function s3vectors<T>(op: string, payload: unknown): Promise<T> {
  const host = `s3vectors.${region()}.api.aws`;
  const body = JSON.stringify(payload);
  const res = await withRetry(() => awsFetch('s3vectors', host, 'POST', `/${op}`, body));
  const text = await res.text();
  if (!res.ok) throw new Error(`S3 Vectors ${op} ${res.status}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

/** S3 Vectors QueryVectors on the gte-small index: the question is embedded exactly as Supabase embeds it. */
export async function queryVectorsAws(question: string, k = 6, tickers?: string[]): Promise<{ chunks: AwsChunk[]; ms: number }> {
  const t0 = Date.now();
  const [vector] = await embed([question]);
  const list = (tickers ?? []).map((t) => t.toUpperCase());
  const filter = list.length === 1 ? { ticker: list[0] } : list.length > 1 ? { ticker: { $in: list } } : undefined;
  const out = await s3vectors<{ vectors?: { key: string; distance?: number; metadata?: Record<string, unknown> }[] }>('QueryVectors', {
    vectorBucketName: vectorBucket(),
    indexName: GTE_INDEX,
    topK: k,
    queryVector: { float32: vector },
    returnMetadata: true,
    returnDistance: true,
    ...(filter ? { filter } : {}),
  });
  const chunks = (out.vectors ?? []).map((v): AwsChunk => {
    const m = v.metadata ?? {};
    const str = (x: unknown) => (typeof x === 'string' && x ? x : null);
    return {
      id: Number(v.key),
      doc_id: m.doc_id === undefined ? null : Number(m.doc_id),
      ticker: str(m.ticker),
      section: str(m.section),
      title: str(m.title) ?? '(untitled)',
      url: str(m.url),
      content: str(m.text) ?? '',
      score: Math.round((1 - (v.distance ?? 1)) * 10_000) / 10_000,
      s3: null,
    };
  });
  return { chunks, ms: Date.now() - t0 };
}

const throttled = (e: unknown) => /\b429\b|Throttl|rate is too high|Too many requests|timed out/i.test(String((e as Error)?.message ?? e));

export type AwsMode = 'retrieve' | 'generate' | 'vectors';

export type AwsAnswer = {
  engine: 'aws';
  mode: AwsMode;
  /** Which AWS store and vectors answered: "Bedrock KB · Titan V2" or "S3 Vectors · gte-small". */
  store: string;
  /** Set when the requested mode could not run and another AWS path answered instead. */
  note?: string;
  answer: string;
  chunks: AwsChunk[];
  /** generate only: each cited span of the answer and the chunks behind it. */
  citations: { text: string; chunkIds: (number | null)[] }[];
  model: string | null;
  costUsd: number;
  ms: { retrieve: number; answer: number; total: number };
};

/**
 * mode 'retrieve': Bedrock Retrieve, then the same answer prompt and models as the Supabase pipeline (fair comparison).
 * mode 'generate': Bedrock RetrieveAndGenerate (retrieval + Claude + native citations in one call).
 * mode 'vectors': S3 Vectors QueryVectors on Supabase's gte-small vectors, then the same answer prompt.
 * While the Bedrock KB is throttled (no model quota), 'retrieve' and 'generate' answer through 'vectors' with a note.
 */
export async function askAws(question: string, opts: { k?: number; mode?: AwsMode; tickers?: string[] } = {}): Promise<AwsAnswer> {
  if (!ragAwsConfigured()) throw new Error('RAG on AWS is not configured (RAG_AWS_KB_ID, role).');
  const k = opts.k ?? 6;
  const t0 = Date.now();
  const queryCost = (question.length / 4 / 1e6) * TITAN_PER_MTOK;
  const fallback = (why: string) => answerFromVectors(question, k, opts.tickers, t0, `${why}; answered from S3 Vectors (gte-small) instead.`);

  if (opts.mode === 'vectors') return answerFromVectors(question, k, opts.tickers, t0);

  if (opts.mode === 'generate') {
    try {
      return await generateAws(question, k, opts.tickers, t0, queryCost);
    } catch (e) {
      if (throttled(e)) return fallback('Bedrock KB is throttled (account model quota is 0)');
      throw e;
    }
  }

  let retrieved: { chunks: AwsChunk[]; ms: number };
  try {
    retrieved = await retrieveAws(question, k, opts.tickers);
  } catch (e) {
    if (throttled(e)) return fallback('Bedrock KB is throttled (account model quota is 0)');
    throw e;
  }
  if (!retrieved.chunks.length) return fallback('Bedrock KB has no vectors yet');
  const answered = await answerChunks(question, retrieved.chunks);
  return {
    engine: 'aws',
    mode: 'retrieve',
    store: 'Bedrock KB · Titan V2',
    answer: answered.answer,
    chunks: retrieved.chunks,
    citations: [],
    model: answered.model,
    costUsd: queryCost + answered.costUsd,
    ms: { retrieve: retrieved.ms, answer: answered.ms, total: Date.now() - t0 },
  };
}

async function answerChunks(question: string, chunks: AwsChunk[]): Promise<{ answer: string; model: string | null; costUsd: number; ms: number }> {
  const context = chunks.map((c, i) => `[${i + 1}] ${c.content}`).join('\n\n');
  let usage: Usage = {};
  const t1 = Date.now();
  const answer = await completeChat({
    tier: 'member',
    models: ANSWER_MODELS,
    system: [{ text: SYSTEM }],
    messages: [{ role: 'user', content: `<excerpts>\n${context || '(no excerpts found)'}\n</excerpts>\n\nQuestion: ${question}` }],
    maxTokens: 1200,
    effort: 'low',
    onUsage: (u) => (usage = u),
  });
  return { answer: answer.trim(), model: usage.model ?? null, costUsd: costOf(usage), ms: Date.now() - t1 };
}

async function answerFromVectors(question: string, k: number, tickers: string[] | undefined, t0: number, note?: string): Promise<AwsAnswer> {
  const { chunks, ms } = await queryVectorsAws(question, k, tickers);
  const answered = await answerChunks(question, chunks);
  return {
    engine: 'aws',
    mode: 'vectors',
    store: 'S3 Vectors · gte-small',
    ...(note ? { note } : {}),
    answer: answered.answer,
    chunks,
    citations: [],
    model: answered.model,
    costUsd: answered.costUsd,
    ms: { retrieve: ms, answer: answered.ms, total: Date.now() - t0 },
  };
}

async function generateAws(question: string, k: number, tickers: string[] | undefined, t0: number, queryCost: number): Promise<AwsAnswer> {
  {
    const filter = tickerFilter(tickers);
    const model = genModel();
    const modelArn = model.startsWith('arn:') ? model : `arn:aws:bedrock:${region()}:${await accountId()}:inference-profile/${model}`;
    const out = await bedrockJson<{
      output?: { text?: string };
      citations?: { generatedResponsePart?: { textResponsePart?: { text?: string } }; retrievedReferences?: RetrievalResult[] }[];
    }>('agent-runtime', 'POST', '/retrieveAndGenerate', {
      input: { text: question },
      retrieveAndGenerateConfiguration: {
        type: 'KNOWLEDGE_BASE',
        knowledgeBaseConfiguration: {
          knowledgeBaseId: kbId(),
          modelArn,
          retrievalConfiguration: { vectorSearchConfiguration: { numberOfResults: k, ...(filter ? { filter } : {}) } },
          generationConfiguration: {
            promptTemplate: {
              textPromptTemplate: `${SYSTEM}\n\nExcerpts:\n$search_results$\n\nQuestion: $query$\n\n$output_format_instructions$`,
            },
            inferenceConfig: { textInferenceConfig: { maxTokens: 1200, temperature: 0 } },
          },
        },
      },
    }, BEDROCK_QUERY_TIMEOUT_MS);
    const seen = new Map<string, AwsChunk>();
    const citations = (out.citations ?? []).map((c) => {
      const refs = (c.retrievedReferences ?? []).map(toChunk);
      for (const r of refs) seen.set(r.s3 ?? `${r.id}`, r);
      return { text: c.generatedResponsePart?.textResponsePart?.text ?? '', chunkIds: refs.map((r) => r.id) };
    });
    const ms = Date.now() - t0;
    // RetrieveAndGenerate does not return token usage; estimate from the text it read and wrote (Haiku 5.5 list price).
    const chunks = [...seen.values()];
    const inTok = (chunks.reduce((n, c) => n + c.content.length, 0) + 1500) / 4;
    const outTok = (out.output?.text?.length ?? 0) / 4;
    return {
      engine: 'aws',
      mode: 'generate',
      store: 'Bedrock KB · Titan V2',
      answer: (out.output?.text ?? '').trim(),
      chunks,
      citations,
      model,
      costUsd: queryCost + (inTok * 0.1 + outTok * 0.5) / 1e6,
      ms: { retrieve: 0, answer: ms, total: ms },
    };
  }
}

let cachedAccount: string | null = null;
async function accountId(): Promise<string> {
  if (cachedAccount) return cachedAccount;
  const res = await awsFetch('sts', `sts.${region()}.amazonaws.com`, 'POST', '/', 'Action=GetCallerIdentity&Version=2011-06-15', {
    'content-type': 'application/x-www-form-urlencoded',
  });
  const m = /<Account>(\d+)<\/Account>/.exec(await res.text());
  if (!m) throw new Error('Could not read the AWS account id.');
  cachedAccount = m[1];
  return cachedAccount;
}

// ---------------------------------------------------------------- compare

/**
 * The same question through Supabase (hybrid or rerank) and AWS side by side: answers, chunks, overlap of the chunk ids
 * each one picked (both index the same rag_chunks rows), latency and cost.
 */
export async function compareRag(question: string, k = 6, supabaseMode: RagMode = 'rerank', awsMode: AwsMode = 'retrieve', tickers?: string[]) {
  const t0 = Date.now();
  const [sb, aws] = await Promise.allSettled([
    askRag(question, k, supabaseMode, { answer: true, tickers }).then((r) => ({ ...r, ms_total: Date.now() - t0 })),
    askAws(question, { k, mode: awsMode, tickers }),
  ]);
  const sbIds = sb.status === 'fulfilled' ? sb.value.chunks.map((c) => c.id) : [];
  const awsIds = aws.status === 'fulfilled' ? aws.value.chunks.map((c) => c.id).filter((id): id is number => id !== null) : [];
  const shared = sbIds.filter((id) => awsIds.includes(id));
  const sbDocs = new Set(sb.status === 'fulfilled' ? sb.value.chunks.map((c) => c.doc_id) : []);
  const awsDocs = new Set(aws.status === 'fulfilled' ? aws.value.chunks.map((c) => c.doc_id) : []);
  const sharedDocs = [...sbDocs].filter((d) => awsDocs.has(d));
  return {
    question,
    supabase:
      sb.status === 'fulfilled'
        ? {
            engine: 'supabase' as const,
            mode: sb.value.mode,
            answer: sb.value.answer,
            chunks: sb.value.chunks.map((c) => ({ id: c.id, doc_id: c.doc_id, ticker: c.ticker, section: c.section, title: c.title, url: c.url, score: c.rerank_score ?? c.score ?? c.similarity })),
            model: sb.value.model,
            costUsd: sb.value.costUsd,
            ms: sb.value.ms_total,
          }
        : { error: String((sb.reason as Error)?.message ?? sb.reason) },
    aws: aws.status === 'fulfilled' ? { ...aws.value, chunks: aws.value.chunks.map(({ content, ...rest }) => ({ ...rest, preview: content.slice(0, 200) })) } : { error: String((aws.reason as Error)?.message ?? aws.reason) },
    overlap: {
      sharedChunks: shared,
      chunkJaccard: sbIds.length + awsIds.length ? Math.round((shared.length / new Set([...sbIds, ...awsIds]).size) * 100) / 100 : 0,
      sharedDocs: sharedDocs.length,
      docJaccard: sbDocs.size + awsDocs.size ? Math.round((sharedDocs.length / new Set([...sbDocs, ...awsDocs]).size) * 100) / 100 : 0,
    },
  };
}

// ---------------------------------------------------------------- sync (Supabase -> S3 -> Bedrock ingestion)

const MANIFEST = 'state/exported.json';

export async function s3(method: 'GET' | 'PUT' | 'DELETE', key: string, body?: string): Promise<Response> {
  const host = `${bucket()}.s3.${region()}.amazonaws.com`;
  const path = '/' + key.split('/').map(encodeURIComponent).join('/');
  const headers: Record<string, string> = { 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' };
  if (body !== undefined) headers['content-type'] = key.endsWith('.json') ? 'application/json' : 'text/plain; charset=utf-8';
  const res = await withRetry(async () => {
    const signed = await signer('s3').sign({ method, protocol: 'https:', hostname: host, path, headers: { host, ...headers }, body });
    return fetch(`https://${host}${path}`, { method, headers: signed.headers as Record<string, string>, body });
  });
  if (method === 'GET') return res;
  // Always drain the body: an unread response keeps its socket open, and thousands of PUTs then hit EMFILE.
  const text = await res.text();
  return new Response(res.status === 204 || !text ? null : text, { status: res.status });
}

async function saveManifest(manifest: Record<string, number[]>): Promise<void> {
  const put = await s3('PUT', MANIFEST, JSON.stringify(manifest));
  if (!put.ok) throw new Error(`S3 manifest PUT ${put.status}`);
}

/** Bedrock metadata values must be string/number/boolean; empty strings are dropped. */
function metadataFile(attrs: Record<string, string | number | null>): string {
  const metadataAttributes: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(attrs)) if (v !== null && v !== '') metadataAttributes[k] = v;
  return JSON.stringify({ metadataAttributes });
}

type DocRow = { id: number; ticker: string | null; form: string | null; title: string; url: string | null; published_at: string | null; source: string };

/**
 * Pushes every Supabase document not yet in S3 (and removes ones deleted there), one object per chunk plus its
 * .metadata.json, then starts a Bedrock ingestion job. Incremental: a manifest in the bucket lists exported doc ids.
 */
export async function syncRagToAws(opts: { deadlineMs?: number; maxDocs?: number; ingest?: boolean } = {}): Promise<{
  exportedDocs: number;
  exportedChunks: number;
  deletedDocs: number;
  remainingDocs: number;
  ingestionJobId: string | null;
  log: string[];
}> {
  if (!ragAwsConfigured() || !bucket() || !dsId()) throw new Error('RAG on AWS is not configured (RAG_AWS_KB_ID, RAG_AWS_DS_ID, RAG_AWS_BUCKET).');
  const started = Date.now();
  const deadline = opts.deadlineMs ?? 240_000;
  const log: string[] = [];

  const mres = await s3('GET', MANIFEST);
  const manifest: Record<string, number[]> = mres.ok ? ((await mres.json()) as Record<string, number[]>) : {};

  const docs: DocRow[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabaseAdmin.from('rag_documents').select('id, ticker, form, title, url, published_at, source').order('id').range(from, from + 999);
    if (error) throw error;
    docs.push(...((data ?? []) as DocRow[]));
    if (!data || data.length < 1000) break;
  }
  const live = new Set(docs.map((d) => String(d.id)));

  // Documents removed in Supabase (re-ingested filings get new ids): delete their objects.
  let deletedDocs = 0;
  for (const [docId, chunkIds] of Object.entries(manifest)) {
    if (live.has(docId)) continue;
    if (Date.now() - started > deadline) break;
    await Promise.all(chunkIds.flatMap((id) => [s3('DELETE', `chunks/${id}.txt`), s3('DELETE', `chunks/${id}.txt.metadata.json`)]));
    delete manifest[docId];
    deletedDocs++;
  }

  const todo = docs.filter((d) => !manifest[String(d.id)]);
  let exportedDocs = 0;
  let exportedChunks = 0;
  for (const doc of todo.slice(0, opts.maxDocs ?? 10_000)) {
    if (Date.now() - started > deadline) {
      log.push('deadline reached; the next sync continues');
      break;
    }
    const { data, error } = await supabaseAdmin.from('rag_chunks').select('id, ord, section, content').eq('doc_id', doc.id).order('ord');
    if (error) throw error;
    const rows = (data ?? []) as { id: number; ord: number; section: string | null; content: string }[];
    for (let i = 0; i < rows.length; i += 8) {
      await Promise.all(
        rows.slice(i, i + 8).flatMap((c) => [
          s3('PUT', `chunks/${c.id}.txt`, c.content),
          s3(
            'PUT',
            `chunks/${c.id}.txt.metadata.json`,
            metadataFile({
              chunk_id: c.id,
              doc_id: doc.id,
              ord: c.ord,
              ticker: doc.ticker,
              form: doc.form,
              source: doc.source,
              section: c.section,
              title: doc.title.slice(0, 300),
              url: doc.url,
              published_at: doc.published_at,
            }),
          ),
        ]).map(async (p) => {
          const r = await p;
          if (!r.ok) throw new Error(`S3 PUT ${r.status}: ${(await r.text()).slice(0, 200)}`);
        }),
      );
    }
    manifest[String(doc.id)] = rows.map((r) => r.id);
    exportedDocs++;
    exportedChunks += rows.length;
    if (exportedDocs % 5 === 0) await saveManifest(manifest); // progress survives a timeout or crash
  }
  await saveManifest(manifest);
  log.push(`exported ${exportedDocs} docs (${exportedChunks} chunks), removed ${deletedDocs}`);

  const vec = await syncVectors(docs, live, started + deadline, log).catch((e: unknown) => {
    log.push(`vectors: ${(e as Error).message.slice(0, 200)}`);
    return { remaining: 0 };
  });

  let ingestionJobId: string | null = null;
  // Start a job when something changed, or when the last job never finished cleanly (e.g. embedding quota throttled it).
  let lastStatus: string | null = null;
  if (opts.ingest !== false && !exportedDocs && !deletedDocs) {
    const latest = (await awsRagStatus().catch(() => null))?.latestJob as { status?: string } | null | undefined;
    lastStatus = latest?.status ?? 'NONE';
  }
  if (opts.ingest !== false && (exportedDocs || deletedDocs || (lastStatus !== null && !['COMPLETE', 'IN_PROGRESS', 'STARTING'].includes(lastStatus)))) {
    try {
      const job = await bedrockJson<{ ingestionJob?: { ingestionJobId?: string } }>(
        'agent',
        'PUT',
        `/knowledgebases/${kbId()}/datasources/${dsId()}/ingestionjobs/`,
        { clientToken: randomUUID() }, // 33-256 chars
      );
      ingestionJobId = job.ingestionJob?.ingestionJobId ?? null;
      log.push(`ingestion job ${ingestionJobId} started`);
    } catch (e) {
      // One job at a time per data source; a running job picks the new objects up on the next sync.
      log.push(`ingestion not started: ${(e as Error).message.slice(0, 160)}`);
    }
  }
  return { exportedDocs, exportedChunks, deletedDocs, remainingDocs: Math.max(0, todo.length - exportedDocs, vec.remaining), ingestionJobId, log };
}

/**
 * Copies Supabase's own gte-small vectors (and the chunk text, as non-filterable metadata) into the S3 Vectors index
 * rag-chunks-gte, so AWS can answer with QueryVectors without any Bedrock model. Own manifest, same incremental rules.
 */
async function syncVectors(docs: DocRow[], live: Set<string>, deadlineAt: number, log: string[]): Promise<{ remaining: number }> {
  const mres = await s3('GET', VECTORS_MANIFEST);
  const manifest: Record<string, number[]> = mres.ok ? ((await mres.json()) as Record<string, number[]>) : {};
  const save = async () => {
    const r = await s3('PUT', VECTORS_MANIFEST, JSON.stringify(manifest));
    if (!r.ok) throw new Error(`S3 vectors manifest PUT ${r.status}`);
  };

  let removed = 0;
  for (const [docId, ids] of Object.entries(manifest)) {
    if (live.has(docId) || Date.now() > deadlineAt) continue;
    for (let i = 0; i < ids.length; i += 500) {
      await s3vectors('DeleteVectors', { vectorBucketName: vectorBucket(), indexName: GTE_INDEX, keys: ids.slice(i, i + 500).map(String) });
    }
    delete manifest[docId];
    removed++;
  }

  const todo = docs.filter((d) => !manifest[String(d.id)]);
  let done = 0;
  let vectors = 0;
  for (const doc of todo) {
    if (Date.now() > deadlineAt) break;
    const { data, error } = await supabaseAdmin.from('rag_chunks').select('id, section, content, embedding').eq('doc_id', doc.id);
    if (error) throw error;
    const rows = (data ?? []) as { id: number; section: string | null; content: string; embedding: unknown }[];
    for (let i = 0; i < rows.length; i += 100) {
      await s3vectors('PutVectors', {
        vectorBucketName: vectorBucket(),
        indexName: GTE_INDEX,
        vectors: rows.slice(i, i + 100).map((c) => {
          const metadata: Record<string, string | number> = { chunk_id: c.id, doc_id: doc.id, title: doc.title.slice(0, 300), text: c.content.slice(0, 8000), source: doc.source };
          if (doc.ticker) metadata.ticker = doc.ticker;
          if (doc.form) metadata.form = doc.form;
          if (c.section) metadata.section = c.section;
          if (doc.url) metadata.url = doc.url;
          return { key: String(c.id), data: { float32: parseVector(c.embedding) }, metadata };
        }),
      });
    }
    manifest[String(doc.id)] = rows.map((r) => r.id);
    done++;
    vectors += rows.length;
    if (done % 10 === 0) await save();
  }
  await save();
  log.push(`vectors: loaded ${done} docs (${vectors} vectors) into S3 Vectors, removed ${removed}`);
  return { remaining: Math.max(0, todo.length - done) };
}

/** What the KB holds: latest ingestion job and its counts. */
export async function awsRagStatus(): Promise<{ configured: boolean; kbId: string | null; latestJob: unknown }> {
  if (!ragAwsConfigured() || !dsId()) return { configured: false, kbId: null, latestJob: null };
  const out = await bedrockJson<{ ingestionJobSummaries?: unknown[] }>('agent', 'POST', `/knowledgebases/${kbId()}/datasources/${dsId()}/ingestionjobs/`, {
    maxResults: 1,
    sortBy: { attribute: 'STARTED_AT', order: 'DESCENDING' },
  });
  return { configured: true, kbId: kbId(), latestJob: out.ingestionJobSummaries?.[0] ?? null };
}
