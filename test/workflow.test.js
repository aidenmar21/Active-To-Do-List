'use strict';
/**
 * End-to-end workflow through the real HTTP server (demo provider, no network).
 * Verifies the app plumbing: add → categorize → execute → ready, overrides, re-runs,
 * checklist state, done/delete, restart recovery, and safe markdown rendering.
 * NOTE: demo categories come from keyword rules — this does NOT measure AI quality.
 * Run `npm run smoke` with a real key for that.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp } = require('../server');
const { createDemoProvider } = require('../lib/demo');
const { loadConfig } = require('../lib/config');
const { renderMarkdown } = require('../public/markdown');
const SAMPLES = require('../lib/samples');

function tmpConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wajo-test-'));
  // Hermetic: never pick up the real key/URL from .env.
  return { ...loadConfig({ WAJO_API_KEY: '', WAJO_BASE_URL: '', WAJO_PROTOCOL: 'openai' }), dataFile: path.join(dir, 'tasks.json'), concurrency: 3 };
}

async function start(config = tmpConfig(), provider = createDemoProvider({ delayMs: 5 })) {
  const app = createApp({ config, provider });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, p, body) => {
    const res = await fetch(base + p, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const waitIdle = async (ms = 5000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const { body } = await call('GET', '/api/tasks');
      if (app.idle() && body.tasks.every((t) => !['queued', 'categorizing', 'working'].includes(t.status))) return body.tasks;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('Timed out waiting for tasks to finish');
  };
  const close = () => new Promise((r) => { app.server.closeAllConnections?.(); app.server.close(r); });
  return { app, base, call, waitIdle, close, config };
}

test('mixed task list flows through all three buckets', async () => {
  const s = await start();
  try {
    const { status, body } = await s.call('POST', '/api/tasks', { titles: SAMPLES.map((x) => x.title) });
    assert.equal(status, 201);
    assert.equal(body.tasks.length, SAMPLES.length);
    assert.equal(body.tasks[0].title, SAMPLES[0].title, 'first line stays on top');

    const tasks = await s.waitIdle();
    const byTitle = new Map(tasks.map((t) => [t.title, t]));
    const counts = { ai_do: 0, ai_assist: 0, you_do: 0 };
    for (const sample of SAMPLES) {
      const t = byTitle.get(sample.title);
      assert.equal(t.status, 'ready', `${t.title} should be ready`);
      assert.equal(t.category, sample.expected, `${t.title} → ${t.category}`);
      counts[t.category]++;
      assert.ok(t.reason, 'has a reason');
      assert.ok(t.result, 'has a result');
      if (t.category !== 'you_do') assert.ok(t.result.deliverable.length > 20, 'AI buckets produce a deliverable');
      // Wajo checks off only what it fully completed; everything else stays on your list.
      assert.equal(t.done, t.category === 'ai_do', `${t.title} done=${t.done}`);
      assert.equal(t.doneBy, t.category === 'ai_do' ? 'wajo' : null);
      if (t.category === 'ai_assist') assert.ok(t.result.steps.length >= 2, 'assist tasks list the user’s remaining steps');
      assert.equal(t.stepsDone.length, t.result.steps.length);
    }
    assert.ok(counts.ai_do && counts.ai_assist && counts.you_do, 'every bucket is used');
  } finally { await s.close(); }
});

test('status endpoint reports demo mode and never leaks a key', async () => {
  const s = await start({ ...tmpConfig(), wajo: { ...tmpConfig().wajo, apiKey: 'sk-secret-123' } });
  try {
    const { body } = await s.call('GET', '/api/status');
    assert.equal(body.mode, 'demo');
    assert.ok(!JSON.stringify(body).includes('sk-secret-123'));
    const t = await s.call('POST', '/api/status/test');
    assert.equal(t.body.ok, true);
    assert.ok(!JSON.stringify(t.body).includes('sk-secret-123'));
  } finally { await s.close(); }
});

test('a key without a base URL stays in demo mode (key is never sent to a guessed host)', async () => {
  const base = tmpConfig();
  const app = createApp({ config: { ...base, wajo: { ...base.wajo, apiKey: 'k', baseUrl: '' } } });
  assert.equal(app.statusInfo().mode, 'demo');
  assert.equal(app.statusInfo().keyConfigured, true);
  assert.equal(app.statusInfo().baseUrlConfigured, false);
  const live = createApp({ config: { ...base, dataFile: base.dataFile + '2', wajo: { ...base.wajo, apiKey: 'k', baseUrl: 'http://127.0.0.1:1/v1' } } });
  assert.equal(live.statusInfo().mode, 'live');
});

test('bulk paste strips bullets/numbers and ignores blank lines', async () => {
  const s = await start();
  try {
    const { body } = await s.call('POST', '/api/tasks', { title: '- Walk the dog\n\n2. Write a haiku\n[ ] Email Bob\n   ' });
    assert.deepEqual(body.tasks.map((t) => t.title), ['Walk the dog', 'Write a haiku', 'Email Bob']);
    await s.waitIdle();
    const empty = await s.call('POST', '/api/tasks', { title: '   ' });
    assert.equal(empty.status, 400);
  } finally { await s.close(); }
});

test('moving a task to another bucket re-runs it for that bucket', async () => {
  const s = await start();
  try {
    const { body } = await s.call('POST', '/api/tasks', { title: 'Email my landlord about the broken heater' });
    const id = body.tasks[0].id;
    let [t] = await s.waitIdle();
    assert.equal(t.category, 'ai_assist');

    const r = await s.call('POST', `/api/tasks/${id}/rerun`, { category: 'ai_do', notes: 'Landlord is Mr. Patel' });
    assert.equal(r.status, 202);
    [t] = await s.waitIdle();
    assert.equal(t.category, 'ai_do');
    assert.equal(t.manual, true);
    assert.equal(t.notes, 'Landlord is Mr. Patel');
    assert.equal(t.status, 'ready');

    const bad = await s.call('POST', `/api/tasks/${id}/rerun`, { category: 'nope' });
    assert.equal(bad.status, 400);
  } finally { await s.close(); }
});

test('checklist, done, edit and delete', async () => {
  const s = await start();
  try {
    const { body } = await s.call('POST', '/api/tasks', { title: 'Book a dentist appointment' });
    const id = body.tasks[0].id;
    const [t] = await s.waitIdle();
    const n = t.result.steps.length;

    let r = await s.call('PATCH', `/api/tasks/${id}`, { stepsDone: [true, ...Array(n - 1).fill(false), true, true] });
    assert.equal(r.body.task.stepsDone.length, n, 'extra entries are trimmed');
    assert.equal(r.body.task.stepsDone[0], true);

    r = await s.call('PATCH', `/api/tasks/${id}`, { done: true, title: '  Book dentist for Tuesday  ' });
    assert.equal(r.body.task.done, true);
    assert.equal(r.body.task.doneBy, 'you');
    assert.ok(r.body.task.completedAt);
    assert.equal(r.body.task.title, 'Book dentist for Tuesday');

    r = await s.call('PATCH', `/api/tasks/${id}`, { title: '   ' });
    assert.equal(r.status, 400);

    r = await s.call('DELETE', '/api/tasks?done=true');
    assert.equal(r.body.removed, 1);
    r = await s.call('GET', `/api/tasks/${id}`);
    assert.equal(r.status, 404);
  } finally { await s.close(); }
});

test('optional due date and time can be set, validated and cleared', async () => {
  const s = await start();
  try {
    const { body } = await s.call('POST', '/api/tasks', { title: 'Walk the dog' });
    const id = body.tasks[0].id;
    assert.equal(body.tasks[0].dueDate, null);
    await s.waitIdle();

    let r = await s.call('PATCH', `/api/tasks/${id}`, { dueDate: '2026-12-05' });
    assert.equal(r.status, 200);
    assert.equal(r.body.task.dueDate, '2026-12-05');
    assert.equal(r.body.task.dueTime, null, 'date-only is allowed');

    r = await s.call('PATCH', `/api/tasks/${id}`, { dueTime: '15:30' });
    assert.equal(r.body.task.dueTime, '15:30');
    assert.equal(r.body.task.dueDate, '2026-12-05', 'setting time keeps the date');

    assert.equal((await s.call('PATCH', `/api/tasks/${id}`, { dueDate: 'next tuesday' })).status, 400);
    assert.equal((await s.call('PATCH', `/api/tasks/${id}`, { dueTime: '25:00' })).status, 400);

    r = await s.call('PATCH', `/api/tasks/${id}`, { dueDate: null });
    assert.equal(r.body.task.dueDate, null);
    assert.equal(r.body.task.dueTime, null, 'removing the date removes the time');
  } finally { await s.close(); }
});

test('the due date is passed to Wajo so drafts can mention it', async () => {
  const seen = [];
  const spy = { name: 'spy', live: true, model: 'x', complete: async (a) => { seen.push(a.user); return createDemoProvider({ delayMs: 0 }).complete(a); } };
  const s = await start(tmpConfig(), spy);
  try {
    const { body } = await s.call('POST', '/api/tasks', { title: 'Email Bob' });
    await s.waitIdle();
    await s.call('PATCH', `/api/tasks/${body.tasks[0].id}`, { dueDate: '2026-12-05', dueTime: '09:00' });
    seen.length = 0;
    await s.call('POST', `/api/tasks/${body.tasks[0].id}/rerun`, {});
    await s.waitIdle();
    assert.ok(seen.some((u) => u.includes('Due: 2026-12-05 09:00')));
  } finally { await s.close(); }
});

test('provider failures become a retryable error state', async () => {
  let fail = true;
  const flaky = { name: 'flaky', live: true, model: 'x', complete: async (a) => { if (fail) throw new Error('Wajo API error 503: down'); return createDemoProvider({ delayMs: 0 }).complete(a); } };
  const s = await start(tmpConfig(), flaky);
  try {
    const { body } = await s.call('POST', '/api/tasks', { title: 'Write a haiku' });
    let [t] = await s.waitIdle();
    assert.equal(t.status, 'error');
    assert.match(t.error, /503/);
    fail = false;
    await s.call('POST', `/api/tasks/${body.tasks[0].id}/rerun`, {});
    [t] = await s.waitIdle();
    assert.equal(t.status, 'ready');
    assert.equal(t.error, null);
  } finally { await s.close(); }
});

test('tasks interrupted by a restart are picked up again, and data persists', async () => {
  const config = tmpConfig();
  fs.mkdirSync(path.dirname(config.dataFile), { recursive: true });
  fs.writeFileSync(config.dataFile, JSON.stringify({ version: 1, tasks: [
    { id: 'a', title: 'Walk the dog', notes: '', createdAt: new Date().toISOString(), status: 'working', done: false, category: null, result: null, stepsDone: [] },
    { id: 'b', title: 'Write a haiku', notes: '', createdAt: new Date().toISOString(), status: 'ready', done: true, category: 'ai_do', result: { summary: '', deliverable: 'old', steps: [], needs_from_you: [] }, stepsDone: [] },
  ] }));
  const s = await start(config);
  try {
    const tasks = await s.waitIdle();
    assert.equal(tasks.find((t) => t.id === 'a').status, 'ready');
    assert.equal(tasks.find((t) => t.id === 'b').result.deliverable, 'old', 'finished tasks are untouched');
    const onDisk = JSON.parse(fs.readFileSync(config.dataFile, 'utf8'));
    assert.equal(onDisk.tasks.find((t) => t.id === 'a').status, 'ready');
  } finally { await s.close(); }
});

test('deleting a task mid-run does not resurrect it', async () => {
  const slow = createDemoProvider({ delayMs: 80 });
  const s = await start(tmpConfig(), slow);
  try {
    const { body } = await s.call('POST', '/api/tasks', { title: 'Write a haiku' });
    await s.call('DELETE', `/api/tasks/${body.tasks[0].id}`);
    const tasks = await s.waitIdle();
    assert.equal(tasks.length, 0);
  } finally { await s.close(); }
});

test('every change bumps a revision so the UI can ignore stale snapshots', async () => {
  const s = await start();
  try {
    const { body } = await s.call('POST', '/api/tasks', { title: 'Write a haiku' });
    const created = body.tasks[0];
    const [done] = await s.waitIdle();
    assert.ok(done.rev > created.rev, `ready (rev ${done.rev}) is newer than the POST snapshot (rev ${created.rev})`);
  } finally { await s.close(); }
});

test('static files are served, path traversal is blocked', async () => {
  const s = await start();
  try {
    const ok = await fetch(s.base + '/');
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /<title>To-Do<\/title>/);
    const bad = await fetch(s.base + '/..%2fserver.js');
    assert.ok([403, 404].includes(bad.status));
  } finally { await s.close(); }
});

test('markdown renderer escapes HTML and blocks javascript: links', () => {
  const html = renderMarkdown('# Hi\n<img src=x onerror=alert(1)>\n[click](javascript:alert(1))\n[ok](https://example.com)\n**bold** and `code`\n\n| a | b |\n|---|---|\n| 1 | <b>2</b> |');
  assert.ok(!html.includes('<img'));
  assert.ok(!html.includes('<b>2'));
  assert.ok(!/href="javascript/i.test(html));
  assert.match(html, /<a href="https:\/\/example.com"/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<table>/);
});
