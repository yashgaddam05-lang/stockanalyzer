#!/usr/bin/env node
// 3x Hunter RAG as an MCP server, so VS Code (Copilot agent mode or the Claude Code extension) can search SEC filings.
// Zero dependencies: MCP over stdio is newline-delimited JSON-RPC 2.0. It calls the live API at 3xhunter.com/api/rag
// with a personal key made in Admin -> RAG lab -> "VS Code access" (sent as X-RAG-Key; the key can read, never write).
// Env: THREEX_RAG_KEY (required), THREEX_API_URL (default https://3xhunter.com).

import { createInterface } from 'node:readline';

const API = (process.env.THREEX_API_URL || 'https://3xhunter.com').replace(/\/$/, '');
const KEY = (process.env.THREEX_RAG_KEY || '').trim();

const TOOLS = [
  {
    name: 'search_filings',
    description:
      'Search the indexed SEC filings (10-K and 10-Q Risk Factors and MD&A) and 3x Hunter research briefs. Returns the best excerpts with company, filing, section, similarity and a chunk id. No answer is written: read the excerpts and cite them as [n]. Use for questions about a company\'s risks, strategy, results, dilution, regulation, suppliers or competition.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'What to look for, in plain words.' },
        tickers: { type: 'array', items: { type: 'string' }, description: 'Only search these companies, e.g. ["RXRX"]. Leave out to search every company (names in the question are detected).' },
        mode: { type: 'string', enum: ['hybrid', 'rerank', 'naive'], description: 'hybrid (default, ~1 s): meaning + keywords. rerank: Claude grades 20 candidates first (slower, best). naive: meaning only.' },
        k: { type: 'integer', minimum: 1, maximum: 12, description: 'Excerpts to return, default 6.' },
      },
      required: ['question'],
    },
  },
  {
    name: 'ask_filings',
    description: 'Ask a question and get 3x Hunter\'s cited answer, written only from the filing excerpts it retrieved, plus the sources. Slower than search_filings.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        mode: { type: 'string', enum: ['hybrid', 'rerank', 'naive'] },
      },
      required: ['question'],
    },
  },
  {
    name: 'inspect_chunk',
    description: 'Show one stored chunk in full: its text, the overlap it shares with the chunks before and after it, its 384-number embedding (stats and the first 24 numbers), where it sits in its filing, and the 5 most similar chunks anywhere in the index.',
    inputSchema: { type: 'object', properties: { id: { type: 'integer', description: 'Chunk id from search_filings.' } }, required: ['id'] },
  },
  {
    name: 'stock_signals',
    description: 'Rank stocks by where reading their filings pays off for a 3x thesis: 3x score, offerings (dilution), cash runway, 8-K event pace, activist 13Ds, insider Form 4s, upcoming catalysts, and what is already indexed. Give a ticker for one stock.',
    inputSchema: {
      type: 'object',
      properties: { ticker: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 100 } },
    },
  },
  { name: 'rag_stats', description: 'What is indexed: documents, chunks, 10-K/10-Q filings, research briefs, last indexed time.', inputSchema: { type: 'object', properties: {} } },
];

async function api(method, body) {
  if (!KEY) throw new Error('THREEX_RAG_KEY is not set. Create a key in 3x Hunter: Admin -> RAG lab -> VS Code access, then restart the MCP server.');
  const res = await fetch(`${API}/api/rag`, {
    method,
    headers: { 'X-RAG-Key': KEY, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `3x Hunter API returned HTTP ${res.status}`);
  return data;
}

const body = (content) => content.split('\n').slice(1).join(' ').replace(/\s+/g, ' ').trim();

function formatExcerpts(r) {
  const lines = [
    `Mode: ${r.mode}. Companies: ${r.tickers?.length ? r.tickers.join(', ') : 'all'}. ${r.candidates} candidates, ${r.chunks.length} kept. Search ${r.ms.search} ms${r.ms.rerank > 5 ? `, rerank ${r.ms.rerank} ms` : ''}.`,
    '',
  ];
  r.chunks.forEach((c, i) => {
    const v = r.vectors?.chunks?.find((x) => x.id === c.id);
    const score = c.rerank_score != null ? ` · rerank ${c.rerank_score}/10` : '';
    lines.push(`[${i + 1}] ${c.title} · ${c.section ?? ''} · chunk ${c.id} · cosine ${(v?.similarity ?? c.similarity).toFixed(3)}${score}`);
    if (c.url) lines.push(`    ${c.url}`);
    lines.push(`    ${body(c.content)}`, '');
  });
  return lines.join('\n');
}

async function callTool(name, args = {}) {
  switch (name) {
    case 'search_filings': {
      const r = await api('POST', { action: 'search', question: args.question, tickers: args.tickers, mode: args.mode || 'hybrid', k: args.k || 6 });
      return formatExcerpts(r);
    }
    case 'ask_filings': {
      const r = await api('POST', { action: 'ask', question: args.question, mode: args.mode || 'hybrid', k: 6 });
      return `${r.answer}\n\nSources:\n${r.chunks.map((c, i) => `[${i + 1}] ${c.title} · ${c.section ?? ''}${c.url ? ` · ${c.url}` : ''}`).join('\n')}\n\nModel ${r.model ?? 'n/a'} · $${(r.costUsd ?? 0).toFixed(4)}`;
    }
    case 'inspect_chunk': {
      const r = await api('POST', { action: 'inspect', id: args.id });
      const d = r.document;
      return [
        `Chunk ${r.chunk.id}: part ${r.chunk.ord + 1} of ${d.chunk_count} in ${d.title} (${r.chunk.section ?? 'no section'}), ${r.chunk.chars} characters.`,
        `Sections in this filing: ${d.sections.map((s) => `${s.section} (${s.chunks} chunks)`).join('; ')}`,
        '',
        r.chunk.content,
        '',
        `Overlap with the previous chunk (${r.overlap.withPrevious.length} chars): "${r.overlap.withPrevious.slice(0, 200)}"`,
        `Overlap with the next chunk (${r.overlap.withNext.length} chars): "${r.overlap.withNext.slice(0, 200)}"`,
        '',
        `Embedding: ${r.stats.dims} numbers (gte-small), min ${r.stats.min}, max ${r.stats.max}, mean ${r.stats.mean}, length ${r.stats.norm}.`,
        `First 24: [${r.vector.slice(0, 24).join(', ')}, ...]`,
        '',
        'Nearest chunks by cosine similarity:',
        ...r.neighbors.map((n) => `  ${n.similarity.toFixed(3)} · chunk ${n.id} · ${n.title} · ${n.section ?? ''} · ${n.preview}`),
      ].join('\n');
    }
    case 'stock_signals': {
      const r = await api('POST', { action: 'signals', ticker: args.ticker, limit: args.limit || 20 });
      return r.stocks
        .map((s, i) => `${i + 1}. ${s.ticker} (${s.company}, ${s.sector ?? ''}) · RAG value ${s.rag_value} · 3x ${s.three_x_score ?? '-'} · indexed: ${s.indexed.length ? s.indexed.join(', ') : 'not yet'}\n   ${s.why.join('; ') || 'no stand-out filing signals'}\n   10-K ${s.filings.tenK} · 10-Q ${s.filings.tenQ} · 8-K/180d ${s.filings.eightK180d} · offerings/365d ${s.filings.offerings365d} · 13D ${s.filings.activist13d} · Form 4/90d ${s.filings.insiderForm4_90d}`)
        .join('\n');
    }
    case 'rag_stats': {
      const r = await api('GET');
      return `${r.documents} documents (${r.filings} filings, ${r.research} research briefs), ${r.chunks} chunks. Last indexed ${r.latest ?? 'never'}.`;
    }
    default:
      throw new Error(`Unknown tool ${name}`);
  }
}

function send(msg) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined) return; // notifications (initialized, cancelled) need no reply
  try {
    if (method === 'initialize') {
      return send({
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: '3xhunter-rag', version: '1.0.0' },
          instructions: 'Search 3x Hunter\'s indexed SEC filings. Prefer search_filings and cite excerpts as [n]; use stock_signals to pick which stocks to research. Educational research, not investment advice.',
        },
      });
    }
    if (method === 'ping') return send({ id, result: {} });
    if (method === 'tools/list') return send({ id, result: { tools: TOOLS } });
    if (method === 'tools/call') {
      try {
        const text = await callTool(params?.name, params?.arguments);
        return send({ id, result: { content: [{ type: 'text', text }] } });
      } catch (error) {
        return send({ id, result: { content: [{ type: 'text', text: String(error?.message || error) }], isError: true } });
      }
    }
    send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (error) {
    send({ id, error: { code: -32603, message: String(error?.message || error) } });
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ id: null, error: { code: -32700, message: 'Parse error' } });
  }
  void handle(msg);
});
