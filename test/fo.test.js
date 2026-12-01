'use strict';
/**
 * Fo integration: the 15-minute auto start, the per-task switch, confirm-first for sensitive tasks,
 * Fo's progress/questions, and the MCP client's wire format. Uses a FAKE Fo — nothing real is sent.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createApp } = require('../server');
const { loadConfig } = require('../lib/config');
const { classifyForFo } = require('../lib/foPolicy');
const { createFoClient, parseRpcBody } = require('../lib/fo');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** A scripted fake Fo. `script(message, n)` returns the sequence of replies for that ask. */
function fakeFo(script = () => [{ status: 'complete', response: 'Done.' }]) {
  const asks = [];
  const queues = new Map();
  let n = 0;
  return {
    asks,
    async ask(message, opts = {}) {
      const conv = opts.conversationId || `conv-${++n}`;
      asks.push({ message, ...opts });
      const seq = [...script(message, asks.length)];
      queues.set(conv, seq);
      return { conversationId: conv, ...seq.shift() };
    },
    async poll(conv) { await wait(5); const q = queues.get(conv) || []; return { conversationId: conv, ...(q.shift() || { status: 'complete', response: 'Done.' }) }; },
    async check() { return ['ask_fo', 'get_fo_reply']; },
  };
}

async function start(fo, { delayMs = 60 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wajo-fo-'));
  const config = { ...loadConfig({ WAJO_API_KEY: '', WAJO_BASE_URL: '', WAJO_PROTOCOL: 'openai' }), dataFile: path.join(dir, 'tasks.json'), foDelayMs: delayMs, foTickMs: 15, foPollSeconds: 0 };
  const app = createApp({ config, fo });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, p, body) => {
    const res = await fetch(base + p, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const get = async (id) => (await call('GET', `/api/tasks/${id}`)).body.task;
  const until = async (id, pred, ms = 3000) => {
    const end = Date.now() + ms;
    for (;;) { const t = await get(id); if (pred(t)) return t; if (Date.now() > end) throw new Error('timeout: ' + JSON.stringify(t.fo)); await wait(10); }
  };
  const add = async (title) => (await call('POST', '/api/tasks', { title })).body.tasks[0].id;
  return { app, call, get, until, add, close: () => new Promise((r) => { app.server.closeAllConnections?.(); app.server.close(r); }) };
}

test('policy: writing/planning is automatic; money, messages, cancellations, vague ones confirm; in-person is off', () => {
  const m = (t) => classifyForFo(t).mode;
  assert.equal(m('Write a thank-you note to my neighbor'), 'auto');
  assert.equal(m('Plan a 3-day beginner workout routine'), 'auto');
  assert.equal(m('Research the best budget headphones'), 'auto');
  assert.equal(m('Pay the electricity bill'), 'confirm');
  assert.equal(m('Buy a birthday gift for mom'), 'confirm');
  assert.equal(m('Email my landlord about the heater'), 'confirm');
  assert.equal(m('Book a dentist appointment'), 'confirm');
  assert.equal(m('Cancel my gym membership'), 'confirm');
  assert.equal(m('Groceries'), 'confirm', 'too vague');
  assert.equal(m('Walk the dog'), 'off');
});

test('an automatic task waits for the delay, then Fo does it and checks it off', async () => {
  const fo = fakeFo(() => [{ status: 'working', progress: 'Writing the note…' }, { status: 'complete', response: 'Here is your note: Thanks so much!' }]);
  const s = await start(fo, { delayMs: 150 });
  try {
    const id = await s.add('Write a thank-you note to my neighbor');
    let t = await s.until(id, (x) => x.fo?.status === 'scheduled');
    assert.equal(t.fo.plan, 'auto');
    assert.ok(Date.parse(t.fo.startAt) - Date.parse(t.createdAt) === 150, 'starts exactly delay after it was added');
    await wait(60);
    assert.equal(fo.asks.length, 0, 'nothing is sent before the delay');
    t = await s.until(id, (x) => x.fo?.status === 'complete');
    assert.equal(fo.asks.length, 1);
    assert.equal(fo.asks[0].newConversation, true, 'each task gets its own Fo conversation');
    assert.match(fo.asks[0].message, /thank-you note/);
    assert.match(fo.asks[0].message, /ask me first/, 'automatic tasks tell Fo to ask before anything sensitive');
    assert.equal(t.done, true);
    assert.equal(t.doneBy, 'fo');
    assert.match(t.fo.reply, /Thanks so much/);
  } finally { await s.close(); }
});

test('the switch in Details stops Fo from doing a task', async () => {
  const fo = fakeFo();
  const s = await start(fo, { delayMs: 80 });
  try {
    const id = await s.add('Write a short poem about autumn');
    await s.until(id, (x) => x.fo?.status === 'scheduled');
    const r = await s.call('PATCH', `/api/tasks/${id}`, { foEnabled: false });
    assert.equal(r.body.task.fo.enabled, false);
    assert.equal(r.body.task.fo.status, 'off');
    await wait(200);
    assert.equal(fo.asks.length, 0, 'switched off → never sent');
    assert.equal((await s.get(id)).done, false);
  } finally { await s.close(); }
});

test('sensitive tasks wait for an OK, then go to Fo marked as approved', async () => {
  const fo = fakeFo();
  const s = await start(fo, { delayMs: 30 });
  try {
    const id = await s.add('Pay the electricity bill');
    const t = await s.until(id, (x) => x.fo?.status === 'awaiting_ok');
    assert.match(t.fo.reason, /money/);
    await wait(150);
    assert.equal(fo.asks.length, 0, 'never starts on its own, even after the delay');
    await s.call('POST', `/api/tasks/${id}/fo`, { action: 'start' });
    const done = await s.until(id, (x) => x.fo?.status === 'complete');
    assert.match(fo.asks[0].message, /I'm OK with you doing it/);
    assert.equal(done.done, true);
  } finally { await s.close(); }
});

test('in-person tasks are off by default; switching on schedules them', async () => {
  const fo = fakeFo();
  const s = await start(fo);
  try {
    const id = await s.add('Walk the dog');
    let t = await s.until(id, (x) => x.fo?.status === 'off');
    assert.equal(t.fo.enabled, false);
    t = (await s.call('PATCH', `/api/tasks/${id}`, { foEnabled: true })).body.task;
    assert.equal(t.fo.status, 'scheduled');
    assert.ok(Date.parse(t.fo.startAt) > Date.now(), 'gets a moment before starting, so it can be switched back off');
  } finally { await s.close(); }
});

test('when Fo asks a question the task stays open, and the answer continues the same conversation', async () => {
  const fo = fakeFo((msg, n) => (n === 1 ? [{ status: 'complete', response: 'Which date works best for you?' }] : [{ status: 'complete', response: 'Booked for Friday.' }]));
  const s = await start(fo, { delayMs: 10 });
  try {
    const id = await s.add('Write a plan for the team offsite agenda');
    let t = await s.until(id, (x) => x.fo?.status === 'question');
    assert.equal(t.done, false);
    const conv = t.fo.conversationId;
    await s.call('POST', `/api/tasks/${id}/fo`, { action: 'reply', message: 'Friday please' });
    t = await s.until(id, (x) => x.fo?.status === 'complete');
    assert.equal(fo.asks[1].conversationId, conv);
    assert.equal(fo.asks[1].message, 'Friday please');
    assert.equal(t.done, true);
    assert.deepEqual(t.fo.history.map((h) => h.role), ['you', 'fo', 'you', 'fo']);
  } finally { await s.close(); }
});

test('Fo failing shows an error and can be retried', async () => {
  let fail = true;
  const fo = fakeFo(() => [fail ? { status: 'failed', response: 'Your calendar isn’t connected.' } : { status: 'complete', response: 'All set.' }]);
  const s = await start(fo, { delayMs: 10 });
  try {
    const id = await s.add('Write my weekly summary');
    let t = await s.until(id, (x) => x.fo?.status === 'failed');
    assert.match(t.fo.error, /calendar/);
    assert.equal(t.done, false);
    fail = false;
    await s.call('POST', `/api/tasks/${id}/fo`, { action: 'start' });
    t = await s.until(id, (x) => x.fo?.status === 'complete');
    assert.equal(t.done, true);
  } finally { await s.close(); }
});

test('tasks you check off yourself before the delay are not sent', async () => {
  const fo = fakeFo();
  const s = await start(fo, { delayMs: 120 });
  try {
    const id = await s.add('Write a grocery list for the week');
    await s.until(id, (x) => x.fo?.status === 'scheduled');
    await s.call('PATCH', `/api/tasks/${id}`, { done: true });
    await wait(250);
    assert.equal(fo.asks.length, 0);
  } finally { await s.close(); }
});

test('cannot switch Fo off once it is already working', async () => {
  const fo = fakeFo(() => [{ status: 'working', progress: 'On it' }, { status: 'working', progress: 'Still on it' }, { status: 'working' }, { status: 'complete', response: 'ok' }]);
  fo.poll = async (conv) => { await wait(80); return { conversationId: conv, status: 'working', progress: 'Still on it' }; };
  const s = await start(fo, { delayMs: 10 });
  try {
    const id = await s.add('Write a long report on solar panels');
    await s.until(id, (x) => x.fo?.status === 'working');
    const r = await s.call('PATCH', `/api/tasks/${id}`, { foEnabled: false });
    assert.equal(r.status, 409);
  } finally { await s.close(); }
});

test('MCP client: handshake, SSE replies, Bearer key, and ask/poll arguments', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const msg = JSON.parse(raw);
      seen.push({ auth: req.headers.authorization, accept: req.headers.accept, msg });
      if (!msg.id) { res.writeHead(202); return res.end(); }
      let result = {};
      if (msg.method === 'initialize') result = { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'fake-fo' } };
      if (msg.method === 'tools/call' && msg.params.name === 'ask_fo') result = { structuredContent: { status: 'working', progress: 'On it', conversationId: 'c1' } };
      if (msg.method === 'tools/call' && msg.params.name === 'get_fo_reply') result = { content: [{ type: 'text', text: JSON.stringify({ status: 'complete', response: 'Finished', conversationId: 'c1' }) }] };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const client = createFoClient({ baseUrl: `http://127.0.0.1:${server.address().port}/fo`, apiKey: 'k123', authHeader: 'Authorization', authPrefix: 'Bearer ', timeoutMs: 5000 });
    const a = await client.ask('Do the thing', { newConversation: true });
    assert.deepEqual([a.status, a.progress, a.conversationId], ['working', 'On it', 'c1']);
    const b = await client.poll('c1', 0);
    assert.deepEqual([b.status, b.response], ['complete', 'Finished']);
    assert.deepEqual(seen.map((s) => s.msg.method), ['initialize', 'notifications/initialized', 'tools/call', 'tools/call']);
    assert.ok(seen.every((s) => s.auth === 'Bearer k123'));
    assert.match(seen[0].accept, /text\/event-stream/);
    assert.deepEqual(seen[2].msg.params.arguments, { message: 'Do the thing', newConversation: true });
    assert.deepEqual(seen[3].msg.params.arguments, { conversationId: 'c1', waitSeconds: 0 });
  } finally { await new Promise((r) => server.close(r)); }
});

test('config strips a pasted "Authorization: Bearer" label from the key', () => {
  for (const v of ['Authorization: Bearer abc123', 'Bearer abc123', 'x-api-key: abc123', '  abc123 ']) {
    assert.equal(loadConfig({ WAJO_API_KEY: v }).wajo.apiKey, 'abc123', v);
  }
  assert.equal(parseRpcBody('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n\n').result.ok, true);
});

test('optional follow-up offers count as done; real questions do not', () => {
  const { looksLikeQuestion } = require('../server');
  const haiku = 'Here it is:\n\nCrimson leaves let go,\ndrifting soft on cooling winds.\nThe geese write goodbye.\n\nWant a different mood, or one tailored to something specific?';
  assert.strictEqual(looksLikeQuestion(haiku), false);
  assert.strictEqual(looksLikeQuestion('Which email address should I send this to?'), true);
  assert.strictEqual(looksLikeQuestion('I drafted the email to your landlord below.\n\nDear Sam, the sink is leaking again.\n\nWant me to send it, or confirm any changes before I do?'), true);
});

test('Fo sorts tasks itself: do → checked off, prepare → stays open with prep, you-do → Fo stays out', async () => {
  const fo = fakeFo((msg) => [{ status: 'complete', response: /assemble/i.test(msg) ? 'Step 1: unpack the parts.\n\nStep 2: follow the guide.' : 'Here is your note.\n\nThanks so much!' }]);
  const cats = { 'Write a thank-you note to my neighbor': 'ai_do', 'Assemble the new bookshelf': 'ai_assist', 'Walk the dog': 'you_do' };
  fo.categorize = async (title) => ({ category: cats[title], reason: 'r' });
  const s = await start(fo, { delayMs: 30 });
  try {
    const [a, b, c] = [await s.add('Write a thank-you note to my neighbor'), await s.add('Assemble the new bookshelf'), await s.add('Walk the dog')];
    const ta = await s.until(a, (t) => t.fo?.status === 'complete');
    assert.equal(ta.done, true); assert.equal(ta.categorizedBy, 'fo');
    const tb = await s.until(b, (t) => t.fo?.status === 'prepared');
    assert.equal(tb.done, false, 'prepared tasks stay on the list');
    assert.equal(tb.category, 'ai_assist');
    assert.match(fo.asks.find((x) => /bookshelf/.test(x.message)).message, /Don't send, book, buy/);
    const tc = await s.get(c);
    assert.equal(tc.category, 'you_do'); assert.equal(tc.fo.enabled, false);
    assert.ok(!fo.asks.some((x) => /Walk the dog/.test(x.message)), 'never sent');
  } finally { await s.close(); }
});

test('if Fo finishes without a reply, the app asks once for the result in the same conversation', async () => {
  const fo = fakeFo((msg) => /reply here with what you did/.test(msg)
    ? [{ status: 'complete', response: 'Here are your interview questions and answers, ready to go.' }]
    : [{ status: 'complete', response: 'The run finished without a textual reply.' }]);
  const s = await start(fo, { delayMs: 20 });
  try {
    const id = await s.add('Write a thank-you note to my neighbor');
    const t = await s.until(id, (x) => x.fo?.status === 'complete');
    assert.match(t.fo.reply, /interview questions/);
    assert.equal(fo.asks[1].conversationId, fo.asks[0].conversationId || 'conv-1');
  } finally { await s.close(); }
});
