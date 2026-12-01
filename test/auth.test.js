'use strict';
// Attacks on the login: bypass, brute force, forged/tampered/expired cookies, fail-closed config.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { loadConfig } = require('../lib/config');
const { createApp } = require('../server');
const { createAuth } = require('../lib/auth');

const PW = 'correct horse battery';

async function start(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wajo-auth-'));
  const config = { ...loadConfig({ WAJO_API_KEY: '', WAJO_BASE_URL: '', WAJO_PROTOCOL: 'openai' }), dataFile: path.join(dir, 'tasks.json'), appPassword: PW, sessionSecret: '', requireLogin: true, secureCookies: false, ...extra };
  const app = createApp({ config });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port;
  const raw = (method, p, { headers = {}, body, cookie } = {}) => new Promise((resolve, reject) => {
    const h = { host: `localhost:${port}`, ...headers };
    if (cookie) h.cookie = cookie;
    if (body !== undefined) { h['content-type'] = h['content-type'] || 'application/json'; }
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: h }, (res) => {
      let d = ''; res.on('data', (c) => d += c); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
    });
    req.on('error', reject); if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body)); req.end();
  });
  const login = async (password = PW, headers) => raw('POST', '/api/login', { body: { password }, headers });
  const cookieOf = (r) => String(r.headers['set-cookie'] || '').split(';')[0];
  return { app, raw, login, cookieOf, close: () => new Promise((r) => { app.server.closeAllConnections?.(); app.server.close(r); }) };
}

test('without logging in, nothing but the login page is reachable', async () => {
  const s = await start();
  try {
    let r = await s.raw('GET', '/');
    assert.equal(r.status, 302); assert.equal(r.headers.location, '/login.html');
    for (const p of ['/index.html', '/app.js', '/markdown.js']) assert.equal((await s.raw('GET', p)).status, 302, p);
    for (const [m, p] of [['GET', '/api/tasks'], ['GET', '/api/events'], ['GET', '/api/status'], ['POST', '/api/tasks'], ['DELETE', '/api/tasks?done=true']]) {
      r = await s.raw(m, p, m === 'POST' ? { body: { title: 'x' } } : {});
      assert.equal(r.status, 401, `${m} ${p}`);
    }
    for (const p of ['/login.html', '/login.js', '/styles.css']) assert.equal((await s.raw('GET', p)).status, 200, p);
    // path tricks around the allow-list
    for (const p of ['/login.html/../index.html', '/%2e%2e/index.html', '//index.html', '/login.html%2f..%2findex.html']) {
      r = await s.raw('GET', p);
      assert.ok([302, 403, 404].includes(r.status), `${p} → ${r.status}`);
      assert.doesNotMatch(r.body, /id="list"/, p);
    }
    assert.equal(s.app.store.all().length, 0);
  } finally { await s.close(); }
});

test('the right password logs the device in with a long-lived, locked-down cookie', async () => {
  const s = await start();
  try {
    assert.equal((await s.login('wrong password!!')).status, 401);
    const r = await s.login();
    assert.equal(r.status, 200);
    const sc = String(r.headers['set-cookie']);
    assert.match(sc, /HttpOnly/); assert.match(sc, /SameSite=Strict/); assert.match(sc, /Max-Age=34560000/); assert.match(sc, /Path=\//);
    assert.doesNotMatch(sc, new RegExp(PW), 'password never appears in the cookie');
    const cookie = s.cookieOf(r);
    assert.equal((await s.raw('GET', '/api/tasks', { cookie })).status, 200);
    assert.equal((await s.raw('GET', '/', { cookie })).status, 200);
    assert.equal((await s.raw('GET', '/login.html', { cookie })).status, 302, 'logged-in devices skip the login page');
    const out = await s.raw('POST', '/api/logout', { cookie, body: {} });
    assert.match(String(out.headers['set-cookie']), /Max-Age=0/);
  } finally { await s.close(); }
});

test('brute force is locked out, even if the next guess is right', async () => {
  const s = await start();
  try {
    for (let i = 0; i < 8; i++) assert.equal((await s.login(`guess-${i}-xxxxxxx`)).status, 401);
    const r = await s.login();
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers['retry-after']) > 0);
    // spoofed X-Forwarded-For does not reset the limit when not behind Vercel
    assert.equal((await s.login(PW, { 'x-forwarded-for': '9.9.9.9' })).status, 429);
  } finally { await s.close(); }
});

test('forged, tampered, expired and foreign cookies are rejected', async () => {
  const s = await start();
  try {
    const good = s.cookieOf(await s.login());
    const [name, token] = good.split('=');
    const [payload, sig] = token.split('.');
    const forgePayload = Buffer.from(JSON.stringify({ v: 1, iat: Math.floor(Date.now() / 1000), n: 'x' })).toString('base64url');
    const other = createAuth({ password: 'a different password' }).issue();
    const old = createAuth({ password: PW }).issue(Date.now() - 401 * 24 * 3600 * 1000);
    const future = createAuth({ password: PW }).issue(Date.now() + 3600 * 1000);
    const bad = [
      `${forgePayload}.${sig}`, `${payload}.${sig.slice(0, -2)}AA`, `${payload}.`, `.${sig}`, payload, 'x'.repeat(5000),
      other, old, future, `${payload}.${sig}.extra`, '', 'null', '{"v":1}',
    ];
    for (const t of bad) assert.equal((await s.raw('GET', '/api/tasks', { cookie: `${name}=${t}` })).status, 401, t.slice(0, 40));
    assert.equal((await s.raw('GET', '/api/tasks', { cookie: `wrong_name=${token}` })).status, 401);
    assert.equal((await s.raw('GET', '/api/tasks', { cookie: good })).status, 200);
  } finally { await s.close(); }
});

test('changing the password logs every device out', async () => {
  const a = await start();
  const cookie = a.cookieOf(await a.login());
  await a.close();
  const b = await start({ appPassword: 'a brand new password' });
  try { assert.equal((await b.raw('GET', '/api/tasks', { cookie })).status, 401); } finally { await b.close(); }
});

test('active devices get their cookie renewed so they stay logged in', async () => {
  const s = await start();
  try {
    const name = s.app && s.cookieOf(await s.login()).split('=')[0];
    const eightDaysOld = createAuth({ password: PW }).issue(Date.now() - 8 * 24 * 3600 * 1000);
    const r = await s.raw('GET', '/api/tasks', { cookie: `${name}=${eightDaysOld}` });
    assert.equal(r.status, 200);
    assert.match(String(r.headers['set-cookie']), /Max-Age=34560000/);
  } finally { await s.close(); }
});

test('login requests from other sites are refused; odd inputs do not crash', async () => {
  const s = await start();
  try {
    assert.equal((await s.login(PW, { origin: 'https://evil.example' })).status, 403);
    for (const password of [null, 123, ['x'], { a: 1 }, 'x'.repeat(100000)]) assert.equal((await s.raw('POST', '/api/login', { body: { password } })).status, 401);
    assert.equal((await s.raw('POST', '/api/login', { body: 'not json' })).status, 400);
    assert.equal((await s.raw('GET', '/api/login')).status, 405);
  } finally { await s.close(); }
});

test('fails closed: deployed with no password or a weak one serves nothing', async () => {
  for (const appPassword of ['', 'short']) {
    const s = await start({ appPassword });
    try {
      for (const p of ['/', '/login.html', '/api/tasks']) assert.equal((await s.raw('GET', p)).status, 503, `${JSON.stringify(appPassword)} ${p}`);
      assert.equal((await s.login(appPassword)).status, 503);
    } finally { await s.close(); }
  }
});

test('on HTTPS the cookie is Secure and uses the __Host- prefix', async () => {
  const s = await start({ secureCookies: true });
  try {
    const sc = String((await s.login()).headers['set-cookie']);
    assert.match(sc, /^__Host-wajo_session=/); assert.match(sc, /; Secure/);
  } finally { await s.close(); }
});
