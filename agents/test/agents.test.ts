import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseInput } from '../src/input.js';
import { normalizeTicker, screen, slimStock } from '../src/data.js';

test('parseInput rejects bad bodies', () => {
  assert.equal(parseInput({ body: 'not json' }), 'Body must be JSON');
  assert.equal(parseInput({ body: '{}' }), 'messages is required');
  assert.equal(parseInput({ body: JSON.stringify({ messages: [{ role: 'assistant', content: 'hi' }] }) }), 'last message must be from the user');
});

test('parseInput clamps and cleans', () => {
  const r = parseInput({
    body: Buffer.from(JSON.stringify({ messages: [{ role: 'system', content: 'x' }, { role: 'user', content: 'NVDA?' }], maxTokens: 999999, effort: 'max' })).toString('base64'),
    isBase64Encoded: true,
  });
  assert.ok(typeof r !== 'string');
  assert.deepEqual(r.messages, [{ role: 'user', content: 'NVDA?' }]);
  assert.equal(r.maxTokens, 32000);
  assert.equal(r.effort, 'medium');
});

test('normalizeTicker', () => {
  assert.equal(normalizeTicker(' nvda '), 'NVDA');
  assert.equal(normalizeTicker('brk.b'), 'BRK.B');
  assert.equal(normalizeTicker('x; drop table'), 'XDROPTABLE');
});

test('slimStock drops noisy fields', () => {
  assert.deepEqual(slimStock({ ticker: 'A', id: '1', created_at: 'x', three_x_score: 50, notes: null }), { ticker: 'A', three_x_score: 50 });
});

test('screen ranks by score within a sector', async () => {
  const rows = [
    { ticker: 'AAA', sector: 'Tech', three_x_score: 40 },
    { ticker: 'BBB', sector: 'Tech', three_x_score: 70 },
    { ticker: 'CCC', sector: 'Health', three_x_score: 90 },
  ];
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(rows), { status: 200 })) as typeof fetch;
  try {
    const out = await screen({ sector: 'tech', limit: 5 });
    assert.deepEqual(out.map((r) => r.ticker), ['BBB', 'AAA']);
  } finally {
    globalThis.fetch = original;
  }
});
