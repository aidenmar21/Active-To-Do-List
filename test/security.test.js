'use strict';
// Attacks against the local server: forged requests from other sites, DNS rebinding, path traversal, framing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { loadConfig } = require('../lib/config');
const { createApp } = require('../server');
const { renderMarkdown } = require('../public/markdown');

async function start() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wajo-sec-'));
  const config = { ...loadConfig({ WAJO_API_KEY: '', WAJO_BASE_URL: '', WAJO_PROTOCOL: 'openai' }), dataFile: path.join(dir, 'tasks.json') };
  const app = createApp({ config });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port;
  // Raw requests so we control Host/Origin and can send un-normalized paths.
  const raw = (method, p, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: `localhost:${port}`, ...headers } }, (res) => {
      let d = ''; res.on('data', (c) => d += c); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
    });
    req.on('error', reject); if (body) req.write(body); req.end();
  });
  return { app, port, raw, count: () => app.store.all().length, close: () => new Promise((r) => { app.server.closeAllConnections?.(); app.server.close(r); }) };
}

test('another website cannot add tasks (CSRF)', async () => {
  const s = await start();
  try {
    const body = JSON.stringify({ title: 'forged' });
    assert.equal((await s.raw('POST', '/api/tasks', { headers: { 'content-type': 'text/plain', origin: 'http://evil.example' }, body })).status, 403);
    assert.equal((await s.raw('POST', '/api/tasks', { headers: { 'content-type': 'text/plain', 'sec-fetch-site': 'cross-site' }, body })).status, 403);
    assert.equal((await s.raw('POST', '/api/tasks', { headers: { 'content-type': 'text/plain' }, body })).status, 415, 'non-JSON bodies are refused');
    assert.equal((await s.raw('POST', '/api/tasks', { headers: { 'content-type': 'application/json', origin: 'null' }, body })).status, 403, 'sandboxed iframes / file pages');
    assert.equal((await s.raw('POST', `/api/tasks`, { headers: { 'content-type': 'application/json', origin: `http://localhost:${s.port + 1}` }, body })).status, 403, 'another local app');
    assert.equal(s.count(), 0);
    const ok = await s.raw('POST', '/api/tasks', { headers: { 'content-type': 'application/json', origin: `http://localhost:${s.port}`, 'sec-fetch-site': 'same-origin' }, body });
    assert.equal(ok.status, 201, 'the app itself still works');
  } finally { await s.close(); }
});

test('DNS rebinding: requests for a foreign host name are refused', async () => {
  const s = await start();
  try {
    assert.equal((await s.raw('GET', '/api/tasks', { headers: { host: `evil.example:${s.port}` } })).status, 403);
    assert.equal((await s.raw('GET', '/', { headers: { host: 'evil.example' } })).status, 403);
    assert.equal((await s.raw('GET', '/api/tasks', { headers: { host: `127.0.0.1:${s.port}` } })).status, 200);
  } finally { await s.close(); }
});

test('static files: no path traversal, bad encodings are a 400, security headers are set', async () => {
  const s = await start();
  try {
    for (const p of ['/../.env', '/%2e%2e/.env', '/..%2f.env', '/%2e%2e%2fserver.js', '/public/../../.env']) {
      const r = await s.raw('GET', p);
      assert.ok([403, 404].includes(r.status), `${p} → ${r.status}`);
      assert.doesNotMatch(r.body, /WAJO_API_KEY|require\(/);
    }
    assert.equal((await s.raw('GET', '/%E0%A4%A')).status, 400);
    assert.equal((await s.raw('GET', '/index.html%00.css')).status, 400);
    const r = await s.raw('GET', '/');
    assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.match(r.headers['content-security-policy'], /script-src 'self'(;|$)/);
    assert.equal(r.headers['x-frame-options'], 'DENY');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.doesNotMatch(r.body, /<script>/, 'no inline scripts');
  } finally { await s.close(); }
});

test('status never reveals the API key', async () => {
  const s = await start();
  try { assert.doesNotMatch((await s.raw('GET', '/api/status')).body, /apiKey|Bearer/i); } finally { await s.close(); }
});

test('Fo replies cannot inject HTML or script links', () => {
  const evil = [
    '<img src=x onerror=alert(1)>',
    '[click](javascript:alert(1))',
    '[x](https://ok.example/" onmouseover="alert(1))',
    '**<script>alert(1)</script>**',
    '> <svg onload=alert(1)>',
    '| a | b |\n|---|---|\n| <iframe> | x |',
    '```\n</code></pre><script>alert(1)</script>\n```',
  ].join('\n\n');
  const html = renderMarkdown(evil);
  assert.doesNotMatch(html, /<(img|script|svg|iframe)/i);
  assert.doesNotMatch(html, /href="javascript:/i);
  assert.doesNotMatch(html, /"\s+onmouseover=/i);
});
