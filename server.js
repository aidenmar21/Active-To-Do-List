'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { loadConfig } = require('./lib/config');
const { createProvider } = require('./lib/provider');
const { createDemoProvider } = require('./lib/demo');
const { createStore } = require('./lib/store');
const { processTask, CATEGORIES } = require('./lib/agent');
const { demoCategorize } = require('./lib/demo');
const { createFoClient } = require('./lib/fo');
const { classifyForFo } = require('./lib/foPolicy');
const { createAuth } = require('./lib/auth');
const { createBlobBackend, createSync } = require('./lib/sync');
const { createGithubOidcVerifier } = require('./lib/ghOidc');

// On Vercel, lets work finish after the response is sent (same hook as @vercel/functions' waitUntil).
function waitUntil(promise) {
  const ctx = globalThis[Symbol.for('@vercel/request-context')]?.get?.();
  if (ctx?.waitUntil) ctx.waitUntil(promise); else promise.catch(() => {});
}
const HOSTED_REQUEST_BUDGET_MS = 60 * 1000;  // keep working this long after someone uses the app
const HOSTED_CRON_BUDGET_MS = 240 * 1000;    // and this long on each scheduled run (Vercel's limit is 300 s)
const MAX_CHAIN = 40;                         // back-to-back runs (~2½ hours) before waiting for the schedule
const STALE_MS = 5 * 60 * 1000;              // work another instance started but never finished

const FO_ACTIVE = ['working'];
const FO_LOCKED = ['working', 'complete', 'question', 'prepared']; // Fo has started; don't re-plan

/** Fo's reply asks the person something (so the task isn't finished yet). */
function looksLikeQuestion(text) {
  const tail = String(text || '').trim().slice(-300);
  if (/\b(anything else|help with anything|need anything else)\b[^?]*\?\s*$/i.test(tail)) return false;
  // Real content followed by an optional offer ("Want a different mood…?", "Would you like another…?") counts as done.
  const paras = String(text || '').trim().split(/\n\s*\n/);
  const last = paras[paras.length - 1];
  const body = paras.slice(0, -1).join('\n').trim();
  if (paras.length > 1 && body.length >= 40 && last.length < 300
    && /^\s*(want|would you like|do you want|if you('d| would) like|happy to|i can also|let me know if you('d| would) like)\b/i.test(last)
    && !/\b(before i|so i can|to proceed|confirm|approve|go-ahead)\b/i.test(last)) return false;
  return /\?\s*["”')\]]?\s*$/.test(tail) || /\b(waiting (for|on) your|please confirm|need your (ok|okay|go-ahead|approval|answer|input)|let me know (which|what|whether|if you'd like me to))\b/i.test(tail);
}

function foMessage(t, { approved }) {
  const lines = [`Please take care of this to-do from my list: "${t.title}".`];
  if (t.dueDate) lines.push(`It's due ${t.dueDate}${t.dueTime ? ' at ' + t.dueTime : ''}.`);
  if (t.notes) lines.push(`Details: ${t.notes}`);
  if (t.category === 'ai_assist' && t.categorizedBy === 'fo') {
    lines.push('I will do the final step myself. Prepare everything you can for me (steps, lists, drafts, plans) and reply with it here. Don\'t send, book, buy, or change anything.');
    return lines.join('\n');
  }
  lines.push(approved
    ? "I've reviewed this and I'm OK with you doing it."
    : "If anything is unclear, would spend money, or would speak for me in a way I haven't spelled out, ask me first instead of doing it.");
  return lines.join('\n');
}

// Not named "public": Vercel would serve that folder straight from its CDN, skipping the login check.
const PUBLIC = path.join(__dirname, 'web');
const MAX_SSE = 20;
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};
// Files the login page needs before you're logged in. Everything else (the app and all data) needs a session.
const LOGIN_FILES = new Set(['/login.html', '/login.js', '/styles.css', '/theme.js',
  '/favicon-32.png', '/apple-touch-icon.png', '/icon-192.png', '/icon-512.png', '/manifest.webmanifest']); // icons: phones fetch them without the login cookie
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Blocks other websites from driving the app (Fo acts for real, so a forged task is a real action):
 * - Host must be this computer → stops DNS-rebinding pages from reading or changing tasks.
 * - Changes must come from the app's own page → stops cross-site form/fetch requests (CSRF).
 * Extra host names can be allowed with ALLOWED_HOSTS=name1,name2.
 */
function rejectForeign(req, url) {
  const extra = String(process.env.ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  const hostOk = (h) => { try { const n = new URL(`http://${h}`).hostname.toLowerCase(); return LOCAL_HOSTS.has(n) || n.endsWith('.localhost') || extra.includes(n); } catch { return false; } };
  // DNS rebinding only threatens apps on this computer; on Vercel the public domain is routed by Vercel itself.
  if (!process.env.VERCEL && !hostOk(req.headers.host || '')) return 'Unknown host';
  if (!url.pathname.startsWith('/api/')) return null;
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return 'Cross-site requests are not allowed';
  const origin = req.headers.origin;
  if (origin && origin !== 'null') {
    let o; try { o = new URL(origin); } catch { return 'Bad origin'; }
    if (o.host !== req.headers.host) return 'Cross-site requests are not allowed';
  } else if (origin === 'null' && req.method !== 'GET' && req.method !== 'HEAD') return 'Cross-site requests are not allowed';
  return null;
}
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const PENDING = ['queued', 'categorizing', 'working'];
const MAX_TITLE = 500;
const MAX_NOTES = 4000;
const MAX_BATCH = 50;

function createApp({ config = loadConfig(), provider, fo, backend, githubVerifier } = {}) {
  // Live only when BOTH a key and a base URL are set — the key is never sent to a guessed host.
  const configured = !!(config.wajo.apiKey && config.wajo.baseUrl);
  if (!fo && !provider && configured && config.wajo.protocol === 'mcp') fo = createFoClient(config.wajo);
  provider = provider || (configured && config.wajo.protocol !== 'mcp' ? createProvider(config.wajo) : createDemoProvider());
  // Hosted: memory + private Vercel Blob (the file system there is wiped). Local: a JSON file.
  if (!backend && config.hosted && config.blobToken) backend = createBlobBackend({ token: config.blobToken, pathname: config.blobPath });
  const store = createStore(backend ? null : config.dataFile);
  const sync = backend ? createSync(store, backend, {
    onMerge: ({ changed: c, removed }) => { for (const t of c) broadcast('task', t); for (const id of removed) broadcast('removed', { id }); },
  }) : null;
  if (config.hosted && !sync) console.error('Hosted without BLOB_READ_WRITE_TOKEN: tasks will not be saved. Connect a Blob store to the project.');
  let workUntil = 0; // hosted: background work stops at this time and resumes on the next request or scheduled run
  const outOfTime = () => !!sync && Date.now() > workUntil;
  const persist = () => (sync ? sync.flush().catch((e) => console.error('[sync] save failed:', e.message)) : Promise.resolve());
  const auth = createAuth({ password: config.appPassword, secret: config.sessionSecret, secure: config.secureCookies });
  // Fail closed: a deployed app with no (or a weak) password serves nothing.
  const authProblem = auth.weak ? `APP_PASSWORD must be at least ${auth.MIN_PASSWORD} characters`
    : config.requireLogin && !auth.enabled ? 'Set APP_PASSWORD to use this app' : null;
  if (authProblem) console.error(`Login is not set up: ${authProblem}.`);
  const clients = new Set();

  // ---------- live updates (Server-Sent Events) ----------
  function broadcast(event, data) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) res.write(msg);
  }
  const changed = (task) => task && broadcast('task', task);

  // ---------- job queue ----------
  const queue = [];
  let running = 0;
  const jobIds = new Set(); // tasks queued or running in this instance

  function enqueue(id, opts = {}) {
    const runId = crypto.randomUUID();
    const t = store.update(id, { status: 'queued', error: null, runId });
    changed(t);
    jobIds.add(id);
    queue.push({ id, runId, ...opts });
    pump();
  }

  function pump() {
    while (running < config.concurrency && queue.length) {
      const job = queue.shift();
      running++;
      run(job).finally(() => { running--; jobIds.delete(job.id); pump(); });
    }
  }

  async function run({ id, runId, forcedCategory }) {
    const current = () => { const t = store.get(id); return t && t.runId === runId ? t : null; };
    const task = current();
    if (!task) return; // deleted or superseded by a newer run
    if (fo) {
      // Fo mode: Fo sorts the task itself (local rules only as a fallback), then plan when Fo acts.
      let cat = forcedCategory ? { category: forcedCategory, reason: '', by: 'you' } : null;
      if (!cat && fo.categorize) {
        changed(store.update(id, { status: 'categorizing' }));
        try { cat = { ...(await fo.categorize(task.title, task.notes)), by: 'fo' }; }
        catch (e) { console.error(`[task ${id}] Fo categorize:`, e.message); }
        if (!current()) return;
      }
      if (!cat) cat = { ...demoCategorize(task.title), by: 'rules' };
      changed(store.update(id, { status: 'ready', category: cat.category, reason: cat.reason, categorizedBy: cat.by, result: null, stepsDone: [], processedAt: new Date().toISOString(), provider: 'fo' }));
      planFo(id);
      return;
    }
    try {
      const due = task.dueDate ? `${task.dueDate}${task.dueTime ? ' ' + task.dueTime : ''}` : '';
      const out = await processTask(provider, { title: task.title, notes: task.notes, due }, {
        forcedCategory,
        onStage: (stage, cat) => {
          if (!current()) return;
          const patch = { status: stage };
          if (cat) Object.assign(patch, { category: cat.category, reason: cat.reason, confidence: cat.confidence ?? null, manual: !!cat.manual, fallback: !!cat.fallback });
          changed(store.update(id, patch));
        },
      });
      if (!current()) return;
      // Tasks Wajo fully completed get checked off by Wajo itself.
      const wajoDidIt = out.category === 'ai_do';
      changed(store.update(id, {
        ...(wajoDidIt ? { done: true, doneBy: 'wajo', completedAt: new Date().toISOString() } : {}),
        status: 'ready',
        category: out.category, reason: out.reason, confidence: out.confidence ?? null, manual: !!out.manual, fallback: !!out.fallback,
        result: out.result,
        stepsDone: out.result.steps.map(() => false),
        provider: provider.name,
        processedAt: new Date().toISOString(),
      }));
    } catch (err) {
      if (!current()) return;
      console.error(`[task ${id}]`, err.message);
      changed(store.update(id, { status: 'error', error: err.message || 'Something went wrong' }));
    }
  }

  // ---------- Fo: does tasks for real, 15 min after they're added ----------
  // auto    → starts by itself at startAt (createdAt + delay) unless switched off
  // confirm → waits for the person's OK (sensitive, or likely needs more input)
  // off     → in-person tasks; the person can switch Fo on
  const foInflight = new Set();
  let stopped = false;
  const setFo = (id, patch) => { const t = store.get(id); if (!t) return null; const u = store.update(id, { fo: { ...(t.fo || {}), ...patch } }); changed(u); return u; };

  function planFo(id) {
    const t = store.get(id);
    if (!t || !fo) return;
    if (t.fo && FO_LOCKED.includes(t.fo.status)) return;
    let plan = classifyForFo(t.title, t.notes);
    // Fo's own sort decides whether there's anything for it to do; the safety rules still decide auto vs. confirm.
    if (t.categorizedBy === 'fo') {
      if (t.category === 'you_do') plan = { mode: 'off', reason: t.reason || 'Only you can do this one.' };
      else if (t.category === 'ai_assist' && plan.mode !== 'auto') plan = { mode: 'auto', reason: 'Fo will prepare this for you; it won’t take the final step.' };
      else if (plan.mode === 'off') plan = { mode: 'auto', reason: 'Fo will start this on its own.' };
    }
    const wasOff = t.fo && t.fo.enabled === false && t.fo.status === 'off' && t.fo.userSet;
    const enabled = wasOff ? false : plan.mode !== 'off';
    setFo(id, {
      plan: plan.mode, reason: plan.reason, enabled, userSet: !!t.fo?.userSet,
      status: !enabled ? 'off' : plan.mode === 'confirm' ? 'awaiting_ok' : 'scheduled',
      startAt: new Date(Date.parse(t.createdAt) + config.foDelayMs).toISOString(),
      conversationId: null, progress: '', reply: '', error: null, history: t.fo?.history || [],
    });
  }

  /**
   * Mark the task as Fo's and make sure that claim is stored before Fo is asked anything. When hosted,
   * another instance (or the schedule) could be trying the same task; only the stored claim proceeds,
   * so Fo never gets the same to-do twice.
   */
  async function claim(id, patch) {
    const mine = crypto.randomUUID();
    setFo(id, { ...patch, status: 'working', claim: mine, claimedAt: new Date().toISOString() });
    if (!sync) return { ok: true, mine };
    try { await sync.flush(); } catch (e) {
      console.error('[fo] could not save claim:', e.message);
      return { ok: false, mine };
    }
    return { ok: store.get(id)?.fo?.claim === mine, mine };
  }

  async function startFo(id, { approved = false } = {}) {
    const t = store.get(id);
    if (!t || !fo || foInflight.has(id)) return;
    foInflight.add(id);
    const message = foMessage(t, { approved: approved || t.fo?.plan === 'confirm' });
    const prev = { status: t.fo?.status, progress: t.fo?.progress || '' };
    try {
      const c = await claim(id, { progress: 'Starting…', startedAt: new Date().toISOString(), error: null, nudged: false, conversationId: null,
        history: [...(t.fo?.history || []), { role: 'you', text: message, at: new Date().toISOString() }] });
      if (!c.ok) {
        // Lost the race (another run has it) → leave it. Couldn't save → undo; it's tried again next run.
        if (store.get(id)?.fo?.claim === c.mine) setFo(id, { ...prev, claim: null, history: t.fo?.history || [] });
        return;
      }
      const r = await fo.ask(message, { newConversation: true });
      if (r.conversationId) { setFo(id, { conversationId: r.conversationId }); await persist(); }
      await followFo(id, r);
    } catch (e) {
      setFo(id, { status: 'failed', error: e.message, progress: '' });
    } finally { foInflight.delete(id); await persist(); }
  }

  async function replyToFo(id, message) {
    const t = store.get(id);
    if (!t || !fo || foInflight.has(id)) return;
    foInflight.add(id);
    try {
      const c = await claim(id, { progress: 'Sending your answer…', error: null,
        history: [...(t.fo?.history || []), { role: 'you', text: message, at: new Date().toISOString() }] });
      if (!c.ok) {
        if (store.get(id)?.fo?.claim === c.mine) setFo(id, { status: t.fo.status, progress: '', claim: null, history: t.fo?.history || [] });
        return;
      }
      const r = await fo.ask(message, { conversationId: t.fo.conversationId });
      await followFo(id, r);
    } catch (e) {
      setFo(id, { status: 'failed', error: e.message, progress: '' });
    } finally { foInflight.delete(id); await persist(); }
  }

  /** Apply one Fo reply, then keep waiting while Fo says it's still working. */
  async function followFo(id, r) {
    let errors = 0;
    for (;;) {
      if (stopped || outOfTime()) return; // shutting down / out of time: still 'working', resumes next run
      const t = store.get(id);
      if (!t) return; // deleted meanwhile
      const conversationId = r.conversationId || t.fo?.conversationId || null;
      if (r.status === 'working') {
        setFo(id, { status: 'working', progress: r.progress || 'Working…', conversationId });
        try { r = await fo.poll(conversationId, config.foPollSeconds); errors = 0; }
        catch (e) {
          if (!e.retryable || ++errors > 5) { setFo(id, { status: 'failed', error: e.message, progress: '' }); return; }
          await new Promise((res) => setTimeout(res, 3000));
          r = { status: 'working', progress: t.fo?.progress, conversationId };
        }
        continue;
      }
      const history = [...(t.fo?.history || []), { role: 'fo', text: r.response || '', at: new Date().toISOString() }];
      // Fo sometimes finishes without writing anything back: ask once for the result, then treat as a failure.
      if (r.status === 'complete' && (/without a textual reply/i.test(r.response || '') || !String(r.response || '').trim())) {
        if (!t.fo?.nudged) {
          const ask = 'Please reply here with what you did or prepared, as text.';
          setFo(id, { nudged: true, progress: 'Asking Fo for its result…', conversationId, history: [...history, { role: 'you', text: ask, at: new Date().toISOString() }] });
          try { r = await fo.ask(ask, { conversationId }); } catch (e) { setFo(id, { status: 'failed', error: e.message, progress: '' }); return; }
          continue;
        }
        setFo(id, { status: 'failed', error: 'Fo finished but didn’t send back a result.', progress: '', conversationId, history }); return;
      }
      if (r.status === 'failed') { setFo(id, { status: 'failed', error: r.response || 'Fo couldn’t finish this.', progress: '', conversationId, history }); return; }
      if (looksLikeQuestion(r.response)) { setFo(id, { status: 'question', reply: r.response, progress: '', conversationId, history }); return; }
      if (t.category === 'ai_assist' && t.categorizedBy === 'fo') { setFo(id, { status: 'prepared', reply: r.response, progress: '', conversationId, history, finishedAt: new Date().toISOString() }); return; }
      setFo(id, { status: 'complete', reply: r.response, progress: '', conversationId, history, finishedAt: new Date().toISOString() });
      changed(store.update(id, { done: true, doneBy: 'fo', completedAt: new Date().toISOString() }));
      return;
    }
  }

  function foTick() {
    if (!fo) return;
    const now = Date.now();
    for (const t of store.all()) {
      const f = t.fo;
      if (!f || t.done || !f.enabled || f.status !== 'scheduled' || foInflight.has(t.id)) continue;
      if (Date.parse(f.startAt) <= now) startFo(t.id);
    }
  }
  // Local: a timer checks every few seconds. Hosted: each request and each scheduled run calls catchUp().
  const foTimer = fo && !sync ? setInterval(foTick, config.foTickMs) : null;
  foTimer?.unref?.();

  /**
   * Pick up anything unfinished: Fo turns in progress (by asking Fo for the reply — never re-sending the
   * task), and to-dos still waiting to be sorted. Locally this runs once at start; hosted, on every visit.
   */
  function catchUp() {
    const now = Date.now();
    const stale = (iso) => !iso || now - Date.parse(iso) > STALE_MS;
    if (fo) {
      for (const t of store.all()) {
        if (!t.fo || !FO_ACTIVE.includes(t.fo.status) || foInflight.has(t.id)) continue;
        if (t.fo.conversationId) {
          foInflight.add(t.id);
          followFo(t.id, { status: 'working', progress: t.fo.progress, conversationId: t.fo.conversationId })
            .catch((e) => setFo(t.id, { status: 'failed', error: e.message, progress: '' }))
            .finally(() => { foInflight.delete(t.id); return persist(); });
        } else if (!sync || stale(t.fo.claimedAt || t.fo.startedAt)) {
          // Claimed, but Fo's conversation was never recorded: we can't tell whether Fo got it, so don't resend.
          setFo(t.id, { status: 'failed', error: 'Interrupted before Fo started — check with Fo, or try again.', progress: '' });
        }
      }
      foTick();
    }
    for (const t of store.all()) {
      if (PENDING.includes(t.status) && !jobIds.has(t.id) && (!sync || stale(t.updatedAt))) {
        enqueue(t.id, { forcedCategory: t.manual ? t.category : undefined });
      }
    }
  }
  if (!sync) catchUp();

  /** Hosted: keep going until the work is done or the time budget runs out, then save. */
  async function settle() {
    while (!(running === 0 && queue.length === 0 && foInflight.size === 0) && Date.now() < workUntil + 15000) {
      await new Promise((r) => setTimeout(r, 300));
    }
    await persist();
  }
  async function hostedRun(budgetMs, { force = false } = {}) {
    workUntil = Math.max(workUntil, Date.now() + budgetMs);
    await sync.load({ force });
    catchUp();
    await settle();
  }

  // ---------- helpers ----------
  function send(res, status, body) {
    const write = () => {
      res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    // Hosted: a change is only confirmed once it's saved, so a reload (maybe on another instance) shows it.
    if (sync && store.isDirty()) return persist().then(write);
    write();
  }
  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > 1e6) { reject(Object.assign(new Error('Request too large'), { status: 413 })); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        // A JSON content type forces browsers to preflight cross-site requests, which this server never approves.
        if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return reject(Object.assign(new Error('Content-Type must be application/json'), { status: 415 }));
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { reject(Object.assign(new Error('Invalid JSON body'), { status: 400 })); }
      });
      req.on('error', reject);
    });
  }
  const cleanTitle = (s) => String(s ?? '').replace(/^\s*(?:[-*•]|\d+[.)]|\[[ xX]?\])\s+/, '').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE);

  function newTask(title, notes = '') {
    const now = new Date().toISOString();
    return { id: crypto.randomUUID(), title, notes: String(notes || '').slice(0, MAX_NOTES), createdAt: now, updatedAt: now, status: 'queued', done: false, doneBy: null, completedAt: null, dueDate: null, dueTime: null, category: null, reason: '', confidence: null, manual: false, result: null, stepsDone: [], error: null };
  }

  function statusInfo() {
    let host = '';
    try { host = new URL(config.wajo.baseUrl).host; } catch { /* ignore */ }
    if (fo) return { mode: 'live', provider: 'fo', model: 'Fo', host, keyConfigured: true, baseUrlConfigured: true, foDelayMinutes: config.foDelayMs / 60000, hosted: !!sync };
    return { hosted: !!sync, mode: provider.live ? 'live' : 'demo', provider: provider.name, model: provider.model, host: provider.live ? host : null, keyConfigured: !!config.wajo.apiKey, baseUrlConfigured: !!config.wajo.baseUrl };
  }

  async function login(req, res) {
    if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
    const wait = auth.lockedFor(req);
    if (wait) { res.setHeader('Retry-After', String(wait)); return send(res, 429, { error: `Too many wrong passwords. Try again in ${Math.ceil(wait / 60)} min.` }); }
    const body = await readBody(req);
    if (!auth.tryPassword(req, body.password)) return send(res, 401, { error: 'Wrong password' });
    res.setHeader('Set-Cookie', auth.cookieHeader(auth.issue()));
    return send(res, 200, { ok: true });
  }

  const gh = config.cronGithub?.repositoryId && config.cronGithub?.ownerId ? (githubVerifier || createGithubOidcVerifier(config.cronGithub)) : null;
  async function cronAllowed(req) {
    const header = String(req.headers.authorization || '');
    if (config.cronSecret) {
      const a = crypto.createHash('sha256').update(header).digest();
      const b = crypto.createHash('sha256').update(`Bearer ${config.cronSecret}`).digest();
      if (crypto.timingSafeEqual(a, b)) return true;
    }
    if (gh && /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(header)) {
      try { await gh.verify(header.slice(7)); return true; }
      catch (e) { console.warn('[cron] rejected GitHub token:', e.message); }
    }
    return false;
  }

  /** Start the next run (same secret Vercel's schedule uses). Only waits until it's been accepted. */
  async function chainNext(depth) {
    const host = config.selfUrl;
    if (!config.cronSecret || !host) return;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3000);
    try {
      await fetch(`${host}/api/cron`, { method: 'POST', signal: ctrl.signal, headers: { Authorization: `Bearer ${config.cronSecret}`, 'X-Chain-Depth': String(depth) } });
    } catch (e) {
      if (e.name !== 'AbortError') console.warn('[cron] could not start the next run:', e.message);
    } finally { clearTimeout(timer); }
  }

  async function cron(req, res) {
    if ((!config.cronSecret && !gh) || !sync) return send(res, 404, { error: 'Not found' });
    if (req.method !== 'POST' && req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
    if (!(await cronAllowed(req))) return send(res, 401, { error: 'Unauthorized' });
    await hostedRun(config.hostedCronBudgetMs ?? HOSTED_CRON_BUDGET_MS, { force: true });
    const count = (s) => store.all().filter((t) => t.fo?.status === s && !t.done).length;
    // The schedule only fires every 15 minutes (Vercel's free plan). While Fo still has something to start or
    // finish, hand straight over to a fresh run so work never sits waiting for the next tick.
    const depth = Math.max(0, parseInt(req.headers['x-chain-depth'], 10) || 0);
    const from = depth ? `handover #${depth}` : /vercel-cron/i.test(req.headers['user-agent'] || '') ? 'Vercel schedule' : 'GitHub/manual';
    console.log(`[cron] run (${from}): ${count('scheduled')} waiting to start, ${count('working')} with Fo`);
    if ((count('scheduled') || count('working')) && depth < (config.maxChain ?? MAX_CHAIN)) await chainNext(depth + 1);
    return send(res, 200, { ok: true, tasks: store.all().length, scheduled: count('scheduled'), working: count('working') + store.all().filter((t) => PENDING.includes(t.status)).length, waitingOnYou: count('awaiting_ok') + count('question'), finishedByFo: store.all().filter((t) => t.fo?.status === 'complete').length, failed: count('failed') });
  }

  // ---------- routes ----------
  async function api(req, res, url) {
    const parts = url.pathname.split('/').filter(Boolean); // ['api', 'tasks', id?, action?]
    const m = req.method;

    if (parts[1] === 'events' && m === 'GET') {
      if (sync) return send(res, 404, { error: 'Live updates use polling here' });
      if (clients.size >= MAX_SSE) return send(res, 429, { error: 'Too many open connections' });
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(`event: hello\ndata: ${JSON.stringify(statusInfo())}\n\n`);
      clients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => { clearInterval(ping); clients.delete(res); });
      return;
    }

    if (parts[1] === 'status') {
      if (m === 'GET' && parts.length === 2) return send(res, 200, statusInfo());
      if (m === 'POST' && parts[2] === 'test') {
        const started = Date.now();
        if (fo) { // handshake + tool list only — never sends Fo a task
          try { const tools = await fo.check(); return send(res, 200, { ok: true, ms: Date.now() - started, tools, ...statusInfo() }); }
          catch (err) { return send(res, 200, { ok: false, ms: Date.now() - started, error: err.message, ...statusInfo() }); }
        }
        try {
          const text = await provider.complete({ system: 'Reply with the JSON {"ok": true}.', user: 'Connection test.', json: true, phase: 'test' });
          return send(res, 200, { ok: true, ms: Date.now() - started, sample: String(text).slice(0, 200), ...statusInfo() });
        } catch (err) {
          return send(res, 200, { ok: false, ms: Date.now() - started, error: err.message, ...statusInfo() });
        }
      }
    }

    if (parts[1] !== 'tasks') return send(res, 404, { error: 'Not found' });
    const id = parts[2];

    if (!id) {
      if (m === 'GET') return send(res, 200, { tasks: store.all(), status: statusInfo() });
      if (m === 'POST') {
        const body = await readBody(req);
        let titles = Array.isArray(body.titles) ? body.titles : [body.title];
        if (typeof body.title === 'string' && body.title.includes('\n')) titles = body.title.split('\n');
        titles = titles.map(cleanTitle).filter(Boolean);
        if (!titles.length) return send(res, 400, { error: 'Task title is required' });
        if (titles.length > MAX_BATCH) return send(res, 400, { error: `Add at most ${MAX_BATCH} tasks at once` });
        const created = [];
        // Reverse so the first line ends up on top of the list.
        for (const title of [...titles].reverse()) created.unshift(store.add(newTask(title, titles.length === 1 ? body.notes : '')));
        for (const t of created) { changed(t); enqueue(t.id); }
        return send(res, 201, { tasks: created.map((t) => store.get(t.id)) });
      }
      if (m === 'DELETE' && url.searchParams.get('done') === 'true') {
        const ids = store.all().filter((t) => t.done).map((t) => t.id);
        for (const tid of ids) { store.remove(tid); broadcast('removed', { id: tid }); }
        return send(res, 200, { removed: ids.length });
      }
      return send(res, 405, { error: 'Method not allowed' });
    }

    const task = store.get(id);
    if (!task) return send(res, 404, { error: 'Task not found' });

    // Fo actions: start now / approve, answer Fo's question
    if (parts[3] === 'fo' && m === 'POST') {
      if (!fo) return send(res, 409, { error: 'Fo isn’t connected (demo mode)' });
      const body = await readBody(req);
      const f = task.fo || {};
      if (body.action === 'start') {
        if (foInflight.has(id) || f.status === 'working') return send(res, 409, { error: 'Fo is already working on this' });
        setFo(id, { enabled: true });
        startFo(id, { approved: true });
        return send(res, 202, { task: store.get(id) });
      }
      if (body.action === 'reply') {
        const msg = String(body.message || '').trim().slice(0, MAX_NOTES);
        if (!msg) return send(res, 400, { error: 'Write an answer for Fo' });
        if (!f.conversationId) return send(res, 409, { error: 'Fo hasn’t started this task yet' });
        if (foInflight.has(id) || f.status === 'working') return send(res, 409, { error: 'Fo is still working — wait for it to finish' });
        replyToFo(id, msg);
        return send(res, 202, { task: store.get(id) });
      }
      return send(res, 400, { error: 'Unknown action' });
    }

    if (parts[3] === 'rerun' && m === 'POST') {
      const body = await readBody(req);
      const forced = body.category;
      if (forced != null && !CATEGORIES.includes(forced)) return send(res, 400, { error: 'Unknown category' });
      const patch = { done: false, doneBy: null, completedAt: null };
      if (typeof body.notes === 'string') patch.notes = body.notes.slice(0, MAX_NOTES);
      if (forced) Object.assign(patch, { category: forced, manual: true, reason: 'You moved this task here.' });
      else Object.assign(patch, { manual: false });
      store.update(id, patch);
      enqueue(id, { forcedCategory: forced || undefined });
      return send(res, 202, { task: store.get(id) });
    }

    if (parts.length === 3) {
      if (m === 'GET') return send(res, 200, { task });
      if (m === 'DELETE') { store.remove(id); broadcast('removed', { id }); return send(res, 200, { ok: true }); }
      if (m === 'PATCH') {
        const body = await readBody(req);
        const patch = {};
        if (typeof body.title === 'string') { const t = cleanTitle(body.title); if (!t) return send(res, 400, { error: 'Title cannot be empty' }); patch.title = t; }
        if (typeof body.notes === 'string') patch.notes = body.notes.slice(0, MAX_NOTES);
        if (typeof body.done === 'boolean') { patch.done = body.done; patch.doneBy = body.done ? 'you' : null; patch.completedAt = body.done ? new Date().toISOString() : null; }
        if (Array.isArray(body.stepsDone)) patch.stepsDone = body.stepsDone.map(Boolean).slice(0, (task.result?.steps || []).length);
        // Optional due date/time, stored as local wall-clock strings (no timezone drift).
        if ('dueDate' in body || 'dueTime' in body) {
          const date = 'dueDate' in body ? body.dueDate : task.dueDate ?? null;
          let time = 'dueTime' in body ? body.dueTime : task.dueTime ?? null;
          if (date !== null && !(typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && !isNaN(Date.parse(date)))) return send(res, 400, { error: 'dueDate must be YYYY-MM-DD or null' });
          if (time !== null && !(typeof time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(time))) return send(res, 400, { error: 'dueTime must be HH:MM or null' });
          if (date === null) time = null; // a time needs a date
          patch.dueDate = date;
          patch.dueTime = time;
        }
        // The "Let Fo do this" switch in Details.
        if (typeof body.foEnabled === 'boolean') {
          if (!fo) return send(res, 409, { error: 'Fo isn’t connected (demo mode)' });
          const f = task.fo || {};
          if (!body.foEnabled && (f.status === 'working' || foInflight.has(id))) return send(res, 409, { error: 'Fo is already working on this' });
          if (body.foEnabled) {
            const status = ['complete', 'question', 'failed'].includes(f.status) ? f.status
              : f.plan === 'confirm' ? 'awaiting_ok' : 'scheduled';
            const startAt = new Date(Math.max(Date.parse(f.startAt || task.createdAt) || 0, Date.now() + (f.plan === 'off' ? 60000 : 0))).toISOString();
            patch.fo = { ...f, enabled: true, userSet: true, status, startAt };
          } else {
            patch.fo = { ...f, enabled: false, userSet: true, status: ['complete', 'question', 'failed'].includes(f.status) ? f.status : 'off' };
          }
        }
        const t = store.update(id, patch);
        changed(t);
        return send(res, 200, { task: t });
      }
    }
    return send(res, 405, { error: 'Method not allowed' });
  }

  function serveStatic(req, res, url) {
    let rel;
    try { rel = decodeURIComponent(url.pathname); } catch { res.writeHead(400, SECURITY_HEADERS); return res.end('Bad request'); }
    if (rel.includes('\0')) { res.writeHead(400, SECURITY_HEADERS); return res.end('Bad request'); }
    if (rel === '/') rel = '/index.html';
    const file = path.normalize(path.join(PUBLIC, rel));
    if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' }); return res.end('Not found'); }
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
  }

  const handler = async (req, res) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400, SECURITY_HEADERS); return res.end('Bad request'); }
    const blocked = rejectForeign(req, url);
    if (blocked) return send(res, 403, { error: blocked });
    try {
      // The schedule (Vercel Schedules, or GitHub Actions as a backup) calls this; it does no cookie login.
      if (url.pathname === '/api/cron') return await cron(req, res);
      if (authProblem) return send(res, 503, { error: authProblem });
      if (auth.enabled) {
        if (url.pathname === '/api/login') return await login(req, res);
        if (url.pathname === '/api/logout' && req.method === 'POST') { res.setHeader('Set-Cookie', auth.clearCookieHeader()); return send(res, 200, { ok: true }); }
        const session = auth.check(req);
        if (!session.ok) {
          if (LOGIN_FILES.has(url.pathname)) return serveStatic(req, res, url);
          if (url.pathname.startsWith('/api/')) return send(res, 401, { error: 'Log in first', login: true });
          res.writeHead(302, { ...SECURITY_HEADERS, Location: '/login.html', 'Cache-Control': 'no-store' });
          return res.end();
        }
        if (session.renew) res.setHeader('Set-Cookie', auth.cookieHeader(auth.issue()));
        if (url.pathname === '/login.html') { res.writeHead(302, { ...SECURITY_HEADERS, Location: '/', 'Cache-Control': 'no-store' }); return res.end(); }
      }
      if (url.pathname.startsWith('/api/')) {
        if (!sync) return await api(req, res, url);
        await sync.load();
        try { return await api(req, res, url); }
        finally { waitUntil(hostedRun(config.hostedRequestBudgetMs ?? HOSTED_REQUEST_BUDGET_MS).catch((e) => console.error('[hosted]', e.message))); }
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Method not allowed' });
      return serveStatic(req, res, url);
    } catch (err) {
      if (!res.headersSent) send(res, err.status || 500, { error: err.status ? err.message : 'Internal server error' });
      if (!err.status) console.error(err);
    }
  };
  const server = http.createServer(handler);

  server.on('close', () => { stopped = true; clearInterval(foTimer); });
  return { server, handler, store, sync, provider, fo, statusInfo, foTick, catchUp, hostedRun, idle: () => running === 0 && queue.length === 0 && foInflight.size === 0 };
}

if (require.main === module) {
  const config = loadConfig();
  const { server, statusInfo } = createApp({ config });
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${config.port} is already in use. Start on another port, e.g.:  PORT=4871 npm start`);
      process.exit(1);
    }
    throw err;
  });
  server.listen(config.port, config.host, () => {
    const s = statusInfo();
    console.log(`Wajo To-Do running at http://localhost:${config.port}${config.host === '127.0.0.1' ? '' : ` (listening on ${config.host})`}`);
    if (s.provider === 'fo') console.log(`Mode: LIVE — Fo at ${s.host}. Fo starts tasks ${s.foDelayMinutes} min after they're added; sensitive ones wait for your OK.`);
    else if (s.mode === 'live') console.log(`Mode: LIVE — Wajo API at ${s.host}, model: ${s.model}`);
    else if (s.keyConfigured) console.log('Mode: DEMO — WAJO_API_KEY is set but WAJO_BASE_URL is empty. Set it from Wajo\'s API docs in .env and restart.');
    else console.log('Mode: DEMO — no WAJO_API_KEY set; using the offline rule-based engine. See .env.example');
  });
}

// Vercel imports this file and calls the default export for every request.
let vercelApp = null;
function vercelHandler(req, res) {
  vercelApp = vercelApp || createApp();
  return vercelApp.handler(req, res);
}
module.exports = Object.assign(vercelHandler, { looksLikeQuestion, createApp });
