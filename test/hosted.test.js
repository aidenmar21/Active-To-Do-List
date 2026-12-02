'use strict';
/**
 * Hosted mode (Vercel): tasks live in shared storage, many short-lived instances, and a schedule calls
 * /api/cron. Uses a FAKE storage and a FAKE Fo — nothing real is stored or sent.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server');
const { loadConfig } = require('../lib/config');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Shared fake Blob: one JSON document with an ETag, conditional writes, optional latency. */
function fakeBlob({ latency = 3 } = {}) {
  let doc = null;
  let etag = null;
  let n = 0;
  return {
    writes: 0,
    get doc() { return doc && JSON.parse(doc); },
    async read(have) { await wait(latency); if (!doc) return null; if (have && have === etag) return { unchanged: true, etag }; return { data: JSON.parse(doc), etag }; },
    async write(json, ifMatch) {
      await wait(latency);
      if (doc && ifMatch !== etag) return { conflict: true };
      if (!doc && ifMatch) return { conflict: true };
      doc = json; etag = `e${++n}`; this.writes++;
      return { etag };
    },
  };
}

function fakeFo(script = () => [{ status: 'complete', response: 'Done: here it is.' }]) {
  const asks = [];
  const polls = [];
  const queues = new Map();
  let n = 0;
  return {
    asks, polls,
    async ask(message, opts = {}) {
      await wait(10);
      const conv = opts.conversationId || `conv-${++n}`;
      asks.push({ message, ...opts });
      const seq = [...script(message, asks.length)];
      queues.set(conv, seq);
      return { conversationId: conv, ...seq.shift() };
    },
    async poll(conv) { await wait(5); polls.push(conv); const q = queues.get(conv) || []; return { conversationId: conv, ...(q.shift() || { status: 'complete', response: 'Done: here it is.' }) }; },
    async check() { return ['ask_fo']; },
  };
}

async function instance(backend, fo, { delayMs = 50, cronSecret = 's3cret-for-tests', requestBudgetMs } = {}) {
  const config = { ...loadConfig({ WAJO_API_KEY: '', WAJO_BASE_URL: '', WAJO_PROTOCOL: 'openai' }), foDelayMs: delayMs, foTickMs: 15, foPollSeconds: 0, cronSecret, appPassword: '', requireLogin: false, hostedRequestBudgetMs: requestBudgetMs };
  const app = createApp({ config, fo, backend });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, p, body, headers = {}) => {
    const res = await fetch(base + p, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const cron = (secret = cronSecret) => call('POST', '/api/cron', null, { Authorization: `Bearer ${secret}` });
  return { app, call, cron, close: () => new Promise((r) => { app.server.closeAllConnections?.(); app.server.close(r); }) };
}

test('hosted: a to-do added on one instance is saved and shows up on another; deletes stick', async () => {
  const blob = fakeBlob();
  const a = await instance(blob, null);
  const b = await instance(blob, null);
  try {
    const r = await a.call('POST', '/api/tasks', { title: 'Plan a weekend trip' });
    assert.equal(r.status, 201);
    const id = r.body.tasks[0].id;
    assert.ok(blob.doc.tasks.some((t) => t.id === id), 'saved before the reply was sent');
    const list = await b.call('GET', '/api/tasks');
    assert.ok(list.body.tasks.some((t) => t.id === id), 'other instance sees it');
    assert.equal(list.body.status.hosted, true);
    assert.equal((await b.call('DELETE', `/api/tasks/${id}`)).status, 200);
    await a.app.sync.load({ force: true });
    assert.equal(a.app.store.get(id), undefined, 'deleted everywhere');
    assert.ok(!blob.doc.tasks.some((t) => t.id === id));
  } finally { await a.close(); await b.close(); }
});

test('hosted: two runs racing for the same due task send it to Fo exactly once', async () => {
  for (let round = 0; round < 5; round++) {
    const blob = fakeBlob({ latency: 1 + round });
    const fo = fakeFo();
    const a = await instance(blob, fo, { delayMs: 30 });
    const b = await instance(blob, fo, { delayMs: 30 });
    try {
      const id = (await a.call('POST', '/api/tasks', { title: 'Write a thank-you note to my neighbor' })).body.tasks[0].id;
      // Let it get sorted and scheduled, and make sure both instances have that copy.
      for (let i = 0; i < 100 && a.app.store.get(id)?.fo?.status !== 'scheduled'; i++) await wait(10);
      await a.app.sync.flush();
      await b.app.sync.load({ force: true });
      assert.equal(b.app.store.get(id).fo.status, 'scheduled');
      await wait(40); // now due
      await Promise.all([a.app.hostedRun(5000, { force: true }), b.app.hostedRun(5000, { force: true }), a.cron(), b.cron()]);
      assert.equal(fo.asks.length, 1, `round ${round}: Fo was asked ${fo.asks.length} times`);
      await b.app.sync.load({ force: true });
      const t = blob.doc.tasks.find((x) => x.id === id);
      assert.equal(t.fo.status, 'complete');
      assert.equal(t.done, true);
    } finally { await a.close(); await b.close(); }
  }
});

test('hosted: work cut off by the time limit is resumed later by polling, never by re-sending', async () => {
  const blob = fakeBlob();
  const replies = [{ status: 'working', progress: 'Drafting…' }, ...Array(30).fill({ status: 'working', progress: 'Still drafting…' }), { status: 'complete', response: 'Done: the plan is attached here.' }];
  const fo = fakeFo(() => replies);
  const a = await instance(blob, fo, { delayMs: 0, requestBudgetMs: 0 });
  try {
    const id = (await a.call('POST', '/api/tasks', { title: 'Plan a 3-day beginner workout routine' })).body.tasks[0].id;
    for (let i = 0; i < 100 && a.app.store.get(id)?.fo?.status !== 'scheduled'; i++) await wait(10);
    await a.app.hostedRun(60); // runs out of time while Fo is still working
    let t = blob.doc.tasks.find((x) => x.id === id);
    assert.equal(t.fo.status, 'working');
    assert.ok(t.fo.conversationId, 'the conversation is saved so it can be resumed');
  } finally { await a.close(); }

  const b = await instance(blob, fo, { delayMs: 0 }); // a fresh instance, like the next scheduled run
  try {
    const r = await b.cron();
    assert.equal(r.status, 200);
    assert.equal(fo.asks.length, 1, 'never sent twice');
    assert.ok(fo.polls.length > 0);
    const t = blob.doc.tasks[0];
    assert.equal(t.fo.status, 'complete');
    assert.equal(r.body.working, 0);
  } finally { await b.close(); }
});

test('hosted: /api/cron needs the secret, and is off without one', async () => {
  const blob = fakeBlob();
  const a = await instance(blob, null);
  const off = await instance(blob, null, { cronSecret: '' });
  try {
    assert.equal((await a.cron('wrong')).status, 401);
    assert.equal((await a.call('POST', '/api/cron')).status, 401);
    assert.equal((await a.cron()).status, 200);
    assert.equal((await off.cron('')).status, 404);
    assert.equal((await a.call('GET', '/api/events')).status, 404, 'no long-lived connections when hosted');
  } finally { await a.close(); await off.close(); }
});

test('GitHub schedule token: only a genuine token from this repo’s main-branch schedule is accepted', async () => {
  const crypto = require('crypto');
  const { createGithubOidcVerifier, ISSUER, WORKFLOW } = require('../lib/ghOidc');
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  let jwksFetches = 0;
  const fetchImpl = async () => { jwksFetches++; return { ok: true, json: async () => ({ keys: [jwk] }) }; };
  const v = createGithubOidcVerifier({ audience: 'active-to-do-list-cron', repositoryId: '111', ownerId: '222', fetchImpl });
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const good = { iss: ISSUER, aud: 'active-to-do-list-cron', exp: now + 300, nbf: now - 5, repository: 'me/app', repository_id: '111', repository_owner_id: '222', ref: 'refs/heads/main', workflow_ref: `me/app/${WORKFLOW}@refs/heads/main`, event_name: 'schedule' };
  const sign = (claims, { key = privateKey, kid = 'k1', alg = 'RS256' } = {}) => {
    const h = b64({ alg, kid, typ: 'JWT' }); const p = b64(claims);
    return `${h}.${p}.${crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key).toString('base64url')}`;
  };
  assert.equal((await v.verify(sign(good))).repository_id, '111');
  const bad = async (token, why) => assert.rejects(v.verify(token), undefined, why);
  await bad(sign({ ...good, repository_id: '999' }), 'a fork / other repo');
  await bad(sign({ ...good, repository_owner_id: '999' }), 'other owner');
  await bad(sign({ ...good, ref: 'refs/heads/evil' }), 'other branch');
  await bad(sign({ ...good, workflow_ref: `me/app/.github/workflows/other.yml@refs/heads/main` }), 'other workflow');
  await bad(sign({ ...good, event_name: 'pull_request' }), 'pull request run');
  await bad(sign({ ...good, aud: 'something-else' }), 'other audience');
  await bad(sign({ ...good, iss: 'https://evil.example' }), 'other issuer');
  await bad(sign({ ...good, exp: now - 600 }), 'expired');
  await bad(sign(good, { key: other.privateKey }), 'signed by someone else');
  await bad(sign(good, { kid: 'nope' }), 'unknown key');
  await bad(sign(good, { alg: 'none' }), 'alg none');
  const [h, , s] = sign(good).split('.');
  await bad(`${h}.${b64({ ...good, repository_id: '999' })}.${s}`, 'tampered claims');
  await bad('not-a-token', 'garbage');
  assert.ok(jwksFetches <= 2, 'keys are cached, not fetched per request');

  // Wired into /api/cron.
  const blob = fakeBlob();
  const config = { ...loadConfig({ WAJO_API_KEY: '', WAJO_BASE_URL: '', WAJO_PROTOCOL: 'openai' }), cronSecret: '', appPassword: '', requireLogin: false, cronGithub: { audience: 'active-to-do-list-cron', repositoryId: '111', ownerId: '222' } };
  const app = createApp({ config, backend: blob, githubVerifier: v });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${app.server.address().port}/api/cron`;
  try {
    assert.equal((await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${sign(good)}` } })).status, 200);
    assert.equal((await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${sign({ ...good, repository_id: '999' })}` } })).status, 401);
    assert.equal((await fetch(url, { method: 'POST' })).status, 401);
  } finally { app.server.closeAllConnections?.(); await new Promise((r) => app.server.close(r)); }
});

test('Blob backend: saves keep working when downloads report a different ETag than the storage API', async () => {
  // Mimics real Vercel Blob: put/head report one ETag, the download response another. Writes are checked
  // against the API one. (Using the download one is what made every save fail with "storage kept changing".)
  const blobPath = require.resolve('@vercel/blob');
  const saved = require.cache[blobPath];
  class BlobPreconditionFailedError extends Error {}
  class BlobNotFoundError extends Error {}
  let doc = null; let v = 0;
  const api = () => `"api-${v}"`;
  require.cache[blobPath] = { id: blobPath, filename: blobPath, loaded: true, exports: {
    BlobPreconditionFailedError, BlobNotFoundError,
    async head() { if (!doc) throw new BlobNotFoundError('not found'); return { etag: api() }; },
    async get() { if (!doc) return null; return { statusCode: 200, stream: new Response(doc).body, blob: { etag: `W/"cdn-${v}"` } }; },
    async put(_p, body, o) { if (o.ifMatch && o.ifMatch !== api()) throw new BlobPreconditionFailedError('Precondition failed: ETag mismatch.'); doc = body; v++; return { etag: api() }; },
  } };
  delete require.cache[require.resolve('../lib/sync')];
  try {
    const { createBlobBackend, createSync } = require('../lib/sync');
    const { createStore } = require('../lib/store');
    const backend = createBlobBackend({ token: 't', pathname: 'p.json' });
    const a = createStore(null); const sa = createSync(a, backend);
    const b = createStore(null); const sb = createSync(b, backend);
    a.add({ id: '1', title: 'first', createdAt: '1' });
    assert.equal(await sa.flush(), true);
    await sb.load({ force: true });
    b.update('1', { title: 'edited' });
    assert.equal(await sb.flush(), true, 'second instance can save after reading');
    a.add({ id: '2', title: 'second', createdAt: '2' });
    assert.equal(await sa.flush(), true, 'first instance can save again');
    const stored = JSON.parse(doc);
    assert.deepEqual(stored.tasks.map((t) => [t.id, t.title]).sort(), [['1', 'edited'], ['2', 'second']]);
  } finally {
    if (saved) require.cache[blobPath] = saved; else delete require.cache[blobPath];
    delete require.cache[require.resolve('../lib/sync')];
  }
});

test('hosted: a scheduled run hands over to the next one until Fo is finished, then stops', async () => {
  const blob = fakeBlob();
  const replies = [{ status: 'working', progress: 'Writing…' }, ...Array(12).fill({ status: 'working', progress: 'Still writing…' }), { status: 'complete', response: 'Done: here is the poem.' }];
  const fo = fakeFo(() => replies);
  const secret = 'a-long-enough-test-secret';
  const config = { ...loadConfig({ WAJO_API_KEY: '', WAJO_BASE_URL: '', WAJO_PROTOCOL: 'openai' }), foDelayMs: 0, foTickMs: 15, foPollSeconds: 0, cronSecret: secret, appPassword: '', requireLogin: false, hostedRequestBudgetMs: 0, hostedCronBudgetMs: 40, maxChain: 50 };
  const app = createApp({ config, fo, backend: blob });
  let cronHits = 0; let chained = 0;
  app.server.prependListener('request', (req) => { if (req.url === '/api/cron') { cronHits++; if (req.headers['x-chain-depth']) chained++; } });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  config.selfUrl = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const add = await fetch(`${config.selfUrl}/api/tasks`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Write a poem about winter' }) });
    const id = (await add.json()).tasks[0].id;
    for (let i = 0; i < 100 && app.store.get(id)?.fo?.status !== 'scheduled'; i++) await wait(10);
    await fetch(`${config.selfUrl}/api/cron`, { method: 'POST', headers: { Authorization: `Bearer ${secret}` } });
    for (let i = 0; i < 300 && blob.doc.tasks.find((x) => x.id === id)?.fo?.status !== 'complete'; i++) await wait(20);
    assert.equal(blob.doc.tasks.find((x) => x.id === id).fo.status, 'complete', 'finished with no page open, only the one schedule tick');
    assert.ok(chained >= 1, 'it handed over to a fresh run');
    await wait(300);
    const settled = cronHits;
    await wait(300);
    assert.equal(cronHits, settled, 'stops handing over once nothing is left');
    assert.equal(fo.asks.length, 1, 'never sent twice');
  } finally { app.server.closeAllConnections?.(); await new Promise((r) => app.server.close(r)); }
});

test('config: a CRON_SECRET shorter than 16 characters is ignored', () => {
  assert.equal(loadConfig({ CRON_SECRET: 'short' }).cronSecret, '');
  assert.equal(loadConfig({ CRON_SECRET: 'x'.repeat(20) }).cronSecret, 'x'.repeat(20));
});
