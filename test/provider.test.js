'use strict';
/**
 * Tests the REAL Wajo HTTP client + agent pipeline against a local stub server that imitates
 * realistic and broken LLM responses. This is the code path that runs once the API key is added.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { createProvider, parseJsonLoose, ProviderError } = require('../lib/provider');
const { processTask, categorize, execute } = require('../lib/agent');

/** Start a stub API. `handler(reqInfo)` returns {status, body, headers, delayMs} or a string body. */
async function stub(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      const info = { method: req.method, url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null };
      calls.push(info);
      const out = await handler(info, calls.length);
      const r = typeof out === 'string' ? { body: out } : out;
      if (r.delayMs) await new Promise((x) => setTimeout(x, r.delayMs));
      if (res.destroyed) return;
      res.writeHead(r.status || 200, { 'Content-Type': 'application/json', ...(r.headers || {}) });
      res.end(typeof r.body === 'string' ? r.body : JSON.stringify(r.body));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return { calls, url: `http://127.0.0.1:${port}/v1`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

const chat = (content) => ({ body: { choices: [{ message: { role: 'assistant', content } }] } });
const cfgFor = (url, extra = {}) => ({ apiKey: 'test-key', baseUrl: url, path: '/chat/completions', model: 'wajo-test', authHeader: 'Authorization', authPrefix: 'Bearer ', jsonMode: false, timeoutMs: 2000, maxRetries: 2, temperature: 0.3, ...extra });

test('sends an OpenAI-compatible request with auth header and model', async () => {
  const s = await stub(() => chat('{"category":"ai_do","reason":"r","confidence":0.9}'));
  try {
    const p = createProvider(cfgFor(s.url));
    await categorize(p, { title: 'Write a poem' });
    const c = s.calls[0];
    assert.equal(c.method, 'POST');
    assert.equal(c.url, '/v1/chat/completions');
    assert.equal(c.headers.authorization, 'Bearer test-key');
    assert.equal(c.body.model, 'wajo-test');
    assert.equal(c.body.messages[0].role, 'system');
    assert.match(c.body.messages[1].content, /Write a poem/);
    assert.equal(c.body.response_format, undefined, 'JSON mode is off by default');
  } finally { await s.close(); }
});

test('blank model is left out of the request', async () => {
  const s = await stub(() => chat('hi'));
  try {
    await createProvider(cfgFor(s.url, { model: '' })).complete({ system: 's', user: 'u' });
    assert.equal('model' in s.calls[0].body, false);
  } finally { await s.close(); }
});

test('custom auth header + JSON mode are configurable', async () => {
  const s = await stub(() => chat('{"category":"you_do","reason":"r"}'));
  try {
    const p = createProvider(cfgFor(s.url, { authHeader: 'x-api-key', authPrefix: '', jsonMode: true }));
    await categorize(p, { title: 'Walk the dog' });
    assert.equal(s.calls[0].headers['x-api-key'], 'test-key');
    assert.equal(s.calls[0].headers.authorization, undefined);
    assert.deepEqual(s.calls[0].body.response_format, { type: 'json_object' });
  } finally { await s.close(); }
});

test('parses clean, fenced and prose-wrapped JSON', () => {
  assert.deepEqual(parseJsonLoose('{"a":1}'), { a: 1 });
  assert.deepEqual(parseJsonLoose('```json\n{"a":2}\n```'), { a: 2 });
  assert.deepEqual(parseJsonLoose('Sure! Here you go:\n{"a":"has } brace","b":[1,2]}\nHope that helps.'), { a: 'has } brace', b: [1, 2] });
  assert.throws(() => parseJsonLoose('no json here'));
});

test('categorize handles fenced/prose output and normalizes category spellings', async () => {
  const replies = ['```json\n{"category":"AI-assist","reason":"Needs you to send it","confidence":0.82}\n```'];
  const s = await stub(() => chat(replies[0]));
  try {
    const r = await categorize(createProvider(cfgFor(s.url)), { title: 'Email landlord' });
    assert.equal(r.category, 'ai_assist');
    assert.equal(r.confidence, 0.82);
  } finally { await s.close(); }
});

test('invalid category → one retry with a nudge → safe fallback to ai_assist', async () => {
  const s = await stub(() => chat('{"category":"banana","reason":"?"}'));
  try {
    const r = await categorize(createProvider(cfgFor(s.url)), { title: 'Something odd' });
    assert.equal(s.calls.length, 2, 'retried exactly once');
    assert.match(s.calls[1].body.messages[1].content, /not valid JSON/);
    assert.equal(r.category, 'ai_assist');
    assert.equal(r.fallback, true);
  } finally { await s.close(); }
});

test('bad JSON first, good JSON on retry → succeeds', async () => {
  const s = await stub((_, n) => chat(n === 1 ? 'I think this is ai_do because...' : '{"category":"ai_do","reason":"ok"}'));
  try {
    const r = await categorize(createProvider(cfgFor(s.url)), { title: 'Write a poem' });
    assert.equal(r.category, 'ai_do');
    assert.equal(s.calls.length, 2);
  } finally { await s.close(); }
});

test('execute keeps free-text output instead of failing when the model ignores JSON', async () => {
  const s = await stub(() => chat('Dear Sam,\n\nThank you so much for watering my plants!'));
  try {
    const r = await execute(createProvider(cfgFor(s.url)), { title: 'Thank-you note' }, 'ai_do');
    assert.match(r.deliverable, /Thank you so much/);
    assert.deepEqual(r.steps, []);
  } finally { await s.close(); }
});

test('full pipeline: categorize then execute, returns structured result', async () => {
  const s = await stub((info) => {
    const sys = info.body.messages[0].content;
    if (/classify a to-do item/.test(sys)) return chat('{"category":"ai_assist","reason":"You need to send it.","confidence":0.9}');
    return chat(JSON.stringify({ summary: 'Drafted the email.', deliverable: '**Subject:** Heater\n\nHi Mr. Patel,', steps: ['Send it', 'Follow up Friday'], needs_from_you: ['Unit number'] }));
  });
  try {
    const stages = [];
    const out = await processTask(createProvider(cfgFor(s.url)), { title: 'Email landlord about heater' }, { onStage: (st) => stages.push(st) });
    assert.deepEqual(stages, ['categorizing', 'working']);
    assert.equal(out.category, 'ai_assist');
    assert.equal(out.result.steps.length, 2);
    assert.deepEqual(out.result.needs_from_you, ['Unit number']);
    assert.match(s.calls[1].body.messages[0].content, /prepare as much as possible/);
  } finally { await s.close(); }
});

test('forced category skips categorization', async () => {
  const s = await stub(() => chat('{"summary":"s","deliverable":"d","steps":[],"needs_from_you":[]}'));
  try {
    const out = await processTask(createProvider(cfgFor(s.url)), { title: 'x' }, { forcedCategory: 'ai_do' });
    assert.equal(s.calls.length, 1);
    assert.equal(out.category, 'ai_do');
    assert.equal(out.manual, true);
  } finally { await s.close(); }
});

test('401 is reported clearly and NOT retried', async () => {
  const s = await stub(() => ({ status: 401, body: { error: { message: 'Invalid API key' } } }));
  try {
    await assert.rejects(createProvider(cfgFor(s.url)).complete({ system: 's', user: 'u' }), (e) => e instanceof ProviderError && e.kind === 'auth' && /Invalid API key/.test(e.message));
    assert.equal(s.calls.length, 1);
  } finally { await s.close(); }
});

test('429 is retried, then succeeds', async () => {
  const s = await stub((_, n) => (n === 1 ? { status: 429, body: { error: { message: 'slow down' } } } : chat('hello')));
  try {
    const text = await createProvider(cfgFor(s.url)).complete({ system: 's', user: 'u' });
    assert.equal(text, 'hello');
    assert.equal(s.calls.length, 2);
  } finally { await s.close(); }
});

test('500s give up after maxRetries with a readable error', async () => {
  const s = await stub(() => ({ status: 503, body: 'upstream down' }));
  try {
    await assert.rejects(createProvider(cfgFor(s.url, { maxRetries: 1 })).complete({ system: 's', user: 'u' }), /503/);
    assert.equal(s.calls.length, 2);
  } finally { await s.close(); }
});

test('timeouts surface as a timeout error', async () => {
  const s = await stub(() => ({ delayMs: 500, ...chat('late') }));
  try {
    await assert.rejects(createProvider(cfgFor(s.url, { timeoutMs: 100, maxRetries: 0 })).complete({ system: 's', user: 'u' }), (e) => e.kind === 'timeout');
  } finally { await s.close(); }
});

test('unreachable host surfaces as a network error', async () => {
  await assert.rejects(createProvider(cfgFor('http://127.0.0.1:1/v1', { maxRetries: 0 })).complete({ system: 's', user: 'u' }), (e) => e.kind === 'network');
});

test('understands other common response shapes (Anthropic-style, plain text field)', async () => {
  const shapes = [{ content: [{ type: 'text', text: 'A' }] }, { output_text: 'B' }, { data: { text: 'C' } }];
  for (const [i, body] of shapes.entries()) {
    const s = await stub(() => ({ body }));
    try { assert.equal(await createProvider(cfgFor(s.url)).complete({ system: 's', user: 'u' }), 'ABC'[i]); }
    finally { await s.close(); }
  }
});
