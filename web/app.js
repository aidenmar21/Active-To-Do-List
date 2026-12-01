(() => {
  'use strict';

  const PENDING = ['queued', 'categorizing', 'working'];
  const INFO = '<svg class="info" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="12" cy="7.8" r="1.2" fill="currentColor"/><path d="M12 11v6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';

  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  };

  const state = {
    tasks: new Map(),
    openId: null,
    lingering: new Map(),
    pendingDeletes: new Map(),
    foDrafts: {},
    showDone: store.get('showDone') === 'true',
    swiping: false,
    renderQueued: false,
    loaded: false,
  };

  // ---------------------------------------------------------------- helpers
  async function api(method, url, body) {
    const res = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
    let data = {};
    try { data = await res.json(); } catch { /* empty */ }
    if (res.status === 401 && data.login) { location.replace('/login.html'); throw new Error('Log in first'); }
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  function toast(msg, { action, onAction, error, ms = 3500 } = {}) {
    const el = document.createElement('div');
    el.className = 'toast' + (error ? ' error' : '');
    el.setAttribute('role', error ? 'alert' : 'status');
    const span = document.createElement('span');
    span.textContent = msg;
    el.append(span);
    if (action) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = action;
      b.onclick = () => { onAction?.(); el.remove(); };
      el.append(b);
    }
    $('#toasts').append(el);
    setTimeout(() => el.remove(), ms);
  }

  // ---------------------------------------------------------------- theme
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  const theme = () => document.documentElement.dataset.theme || (mq.matches ? 'dark' : 'light');
  function syncTheme() {
    $('#themeColor').setAttribute('content', theme() === 'dark' ? '#1f1d1a' : '#f7f4ee');
    $('#themeBtn').setAttribute('aria-label', theme() === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
  }
  $('#themeBtn').addEventListener('click', () => {
    const next = theme() === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    store.set('theme', next);
    syncTheme();
  });
  mq.addEventListener?.('change', syncTheme);
  syncTheme();

  function setStatus(s) {
    const tag = $('#modeTag');
    tag.hidden = s.mode === 'live';
    tag.title = 'Demo mode: Wajo uses simple offline rules until an API key is added.';
  }

  // ---------------------------------------------------------------- rendering
  const gone = (t) => state.pendingDeletes.has(t.id);

  // ---- Fo (does tasks for real, 15 min after they're added)
  function minutesUntil(iso) { return Math.max(0, Math.ceil((Date.parse(iso) - Date.now()) / 60000)); }
  function foLine(t) {
    const f = t.fo;
    if (!f) return null;
    switch (f.status) {
      case 'scheduled': if (t.done || !f.enabled) return ''; { const m = minutesUntil(f.startAt); return m <= 0 ? 'Fo is starting…' : `Fo starts in ${m} min`; }
      case 'awaiting_ok': return t.done ? '' : 'Waiting for your OK';
      case 'working': return `Fo is working${f.progress && f.progress !== 'Starting…' ? ': ' + esc(f.progress) : '…'}`;
      case 'question': return 'Fo has a question';
      case 'complete': return 'Done by Fo';
      case 'prepared': return t.done ? '' : 'Prepared by Fo';
      case 'failed': return 'Fo couldn’t finish';
      default: return '';
    }
  }

  function statusLine(t) {
    const fo = foLine(t);
    if (fo !== null) return fo;
    if (PENDING.includes(t.status)) return 'Wajo is working…';
    if (t.status === 'error') return 'Wajo couldn’t help with this';
    if (t.status !== 'ready') return '';
    if (t.done && t.doneBy === 'wajo') return 'Done by Wajo';
    if (t.category === 'ai_assist') {
      const total = t.result?.steps?.length || 0;
      const done = (t.stepsDone || []).filter(Boolean).length;
      return `Prepared by Wajo${total ? ` · ${done} of ${total} steps` : ''}`;
    }
    return '';
  }
  const hasDetails = (t) => t.status === 'error' || (t.status === 'ready' && t.category !== 'you_do' && (t.result?.deliverable || t.result?.steps?.length));

  // ---- due dates (stored as local "YYYY-MM-DD" + optional "HH:MM")
  const pad2 = (n) => String(n).padStart(2, '0');
  const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
  const toDate = (date, time) => { const [y, m, d] = date.split('-').map(Number); const [h, mi] = (time || '00:00').split(':').map(Number); return new Date(y, m - 1, d, h, mi); };
  function dayLabel(date) {
    const d = toDate(date);
    const days = Math.round((d - toDate(todayStr())) / 86400000);
    if (days === 0) return 'Today';
    if (days === 1) return 'Tomorrow';
    if (days === -1) return 'Yesterday';
    const sameYear = d.getFullYear() === new Date().getFullYear();
    return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
  }
  const timeLabel = (time) => toDate(todayStr(), time).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  function dueInfo(t) {
    if (!t.dueDate) return null;
    const label = dayLabel(t.dueDate) + (t.dueTime ? `, ${timeLabel(t.dueTime)}` : '');
    const overdue = !t.done && (t.dueTime ? toDate(t.dueDate, t.dueTime) < new Date() : t.dueDate < todayStr());
    return { label, overdue };
  }

  function rowHTML(t) {
    const checked = !!t.done;
    const due = dueInfo(t);
    const status = statusLine(t);
    const parts = [];
    if (due) parts.push(`<span class="due${due.overdue ? ' overdue' : ''}">${due.label}</span>`);
    if (status) parts.push(status);
    const sub = parts.join(' · ');
    // Tap the text → edit it in place. Tap ⓘ → Details. Tap the circle → done.
    return `<li class="row${checked ? ' is-done' : ''}" data-id="${t.id}">
      <button class="row-del" type="button" data-act="delete" tabindex="-1">Delete</button>
      <div class="row-inner" data-act="edit">
        <button class="check" type="button" role="checkbox" aria-checked="${checked}" aria-label="${checked ? 'Mark not done' : 'Mark done'}" data-act="toggle"></button>
        <div class="row-text">
          <div class="row-main" role="button" tabindex="0" aria-label="Edit “${esc(t.title)}”"><div class="row-title">${esc(t.title)}</div>${sub ? `<div class="row-sub">${sub}</div>` : ''}</div>
          <button class="info-btn" type="button" data-act="info" aria-label="Details for “${esc(t.title)}”">${INFO}</button>
        </div>
      </div>
    </li>`;
  }

  function render() {
    if (state.swiping) { state.renderQueued = true; return; }
    const all = [...state.tasks.values()].filter((t) => !gone(t));
    const open = all.filter((t) => !t.done || state.lingering.has(t.id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const done = all.filter((t) => t.done && !state.lingering.has(t.id)).sort((a, b) => (b.completedAt || '').localeCompare(a.completedAt || ''));

    // Never rebuild the list under someone's typing; catch up when they finish.
    if (state.editingId) state.renderQueued = true;
    else $('#list').innerHTML = [...open, ...(state.showDone ? done : [])].map(rowHTML).join('');
    $('#completedBar').hidden = done.length === 0;
    $('#doneCount').textContent = done.length;
    $('#toggleDone').textContent = state.showDone ? 'Hide' : 'Show';
    const adding = !!$('#newList').children.length;
    $('#empty').hidden = !state.loaded || open.length > 0 || adding || (state.showDone && done.length > 0);
    renderSheet();
  }

  // ---------------------------------------------------------------- details sheet
  const CAL = '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M3.5 9.5h17M8 3v4M16 3v4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
  const CLOCK = '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 7.5V12l3 2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';

  // ---- Date & Time pickers: in-app, Reminders-style. Tap a row → a calendar or time wheel
  // slides open beneath it. Pick → it's set. × clears it.
  const CLEAR = '<svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><circle cx="10" cy="10" r="9" fill="currentColor"/><path d="M7 7l6 6M13 7l-6 6" stroke="var(--cell)" stroke-width="1.8" stroke-linecap="round"/></svg>';
  const ARROW = (d) => `<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="${d}" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const ITEM_H = 36; // wheel row height (px)
  // Finite wheels: one day, 12 AM → 11:59 PM. The hour column is the 24 hours of the day shown as
  // 12,1…11,12,1…11, so rolling past 11 AM flips to PM. Minutes run 00–59. No looping.
  const LOOPS = 1;
  const MID = 0;
  const CYCLE = { h: 24, m: 60 };

  function dueRow({ kind, icon, label, value, shown, overdue }) {
    const open = state.picker === kind;
    return `<div class="cell setting due-row" role="button" tabindex="0" data-act="pick-${kind}" aria-expanded="${open}" aria-label="${value ? `${label}: ${shown}` : `Add ${label.toLowerCase()}`}">
      <span class="set-icon" aria-hidden="true">${icon}</span>
      <div class="cell-text">
        <div class="cell-title">${label}</div>
        <span class="due-value${overdue ? ' overdue' : ''}" data-for="${kind}">${value ? shown : ''}</span>
        ${value ? `<button class="clear" type="button" data-act="clear-${kind}" aria-label="Remove ${label.toLowerCase()}">${CLEAR}</button>`
          : `<span class="row-chevron${open ? ' open' : ''}" aria-hidden="true">${ARROW('M9 6l6 6-6 6')}</span>`}
      </div>
    </div>`;
  }

  function calendarHTML(t) {
    const today = todayStr();
    const sel = t.dueDate;
    const { y, m } = state.calView;
    const first = new Date(y, m, 1);
    const days = new Date(y, m + 1, 0).getDate();
    const title = first.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    const dow = Array.from({ length: 7 }, (_, i) => new Date(2023, 0, 1 + i).toLocaleDateString(undefined, { weekday: 'narrow' }));
    let cells = '';
    for (let i = 0; i < first.getDay(); i++) cells += '<span></span>';
    for (let d = 1; d <= days; d++) {
      const ds = `${y}-${pad2(m + 1)}-${pad2(d)}`;
      cells += `<button type="button" class="day${ds === today ? ' today' : ''}${ds === sel ? ' selected' : ''}" data-act="pick-day" data-date="${ds}" aria-label="${toDate(ds).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}"${ds === sel ? ' aria-pressed="true"' : ''}>${d}</button>`;
    }
    return `<div class="cal">
      <div class="cal-head">
        <span class="cal-title">${title}</span>
        <span class="cal-nav">
          <button type="button" data-act="cal-prev" aria-label="Previous month">${ARROW('M15 6l-6 6 6 6')}</button>
          <button type="button" data-act="cal-next" aria-label="Next month">${ARROW('M9 6l6 6-6 6')}</button>
        </span>
      </div>
      <div class="cal-grid">${dow.map((d) => `<span class="cal-dow">${d}</span>`).join('')}${cells}</div>
    </div>`;
  }

  const col = (name, labels) => `<div class="wheel-col" data-col="${name}" tabindex="0" aria-label="${{ h: 'Hour', m: 'Minute', ap: 'AM or PM' }[name]}">
      <div class="wheel-pad"></div>${labels.map((v, i) => `<div class="wheel-item" data-i="${i}">${v}</div>`).join('')}<div class="wheel-pad"></div>
    </div>`;
  function wheelHTML() {
    const hourCycle = Array.from({ length: 24 }, (_, h) => String(h % 12 || 12));
    const minCycle = Array.from({ length: 60 }, (_, m) => pad2(m));
    const loop = (cycle) => Array.from({ length: LOOPS }, () => cycle).flat();
    return `<div class="wheel">
      <div class="wheel-band" aria-hidden="true"></div>
      ${col('h', loop(hourCycle))}
      ${col('m', loop(minCycle))}
      ${col('ap', ['AM', 'PM'])}
    </div>
    <div class="picker-foot"><button type="button" class="accent-btn strong" data-act="time-done">Done</button></div>`;
  }

  // Fo section in Details: the "Let Fo do this" switch, what Fo will do / is doing, and its reply.
  function foGroup(t) {
    const f = t.fo;
    const working = f.status === 'working';
    const startClock = f.startAt ? toDate(todayStr(), `${pad2(new Date(f.startAt).getHours())}:${pad2(new Date(f.startAt).getMinutes())}`).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
    let note = '';
    if (t.done && !['complete', 'working'].includes(f.status)) note = 'This is checked off, so Fo won’t start it.';
    else if (!f.enabled && !['complete', 'question', 'failed'].includes(f.status)) note = f.plan === 'off' ? esc(f.reason) : 'Fo won’t do this one.';
    else if (f.status === 'scheduled') { const m = minutesUntil(f.startAt); note = m <= 0 ? 'Fo is starting now.' : `Fo will start at ${startClock} (in ${m} min).`; }
    else if (f.status === 'awaiting_ok') note = `${esc(f.reason)} Fo will wait for your OK before starting.`;
    else if (working) note = esc(f.progress || 'Working…');
    else if (f.status === 'failed') note = esc(f.error || 'Fo couldn’t finish this.');
    else if (f.status === 'question') note = 'Fo needs an answer from you to carry on.';
    else if (f.status === 'complete') note = 'Fo finished this and checked it off.';
    else if (f.status === 'prepared') note = 'Fo prepared this for you. The last step is yours.';

    const action = working || t.done ? ''
      : f.status === 'awaiting_ok' && f.enabled ? '<button class="cell-btn strong" type="button" data-act="fo-start">Let Fo Do It</button>'
      : f.status === 'scheduled' && f.enabled ? '<button class="cell-btn" type="button" data-act="fo-start">Start Now</button>'
      : f.status === 'failed' ? '<button class="cell-btn" type="button" data-act="fo-start">Try Again</button>'
      : '';
    const showSwitch = !['complete', 'prepared'].includes(f.status);

    let out = `<div class="group-label"><span>Fo</span></div><div class="group">
      ${showSwitch ? `<div class="cell setting">
        <div class="cell-text"><div class="cell-title">Let Fo do this</div></div>
        <button class="switch" type="button" role="switch" aria-checked="${!!f.enabled}" aria-label="Let Fo do this" data-act="fo-toggle" ${working ? 'disabled' : ''}></button>
      </div>` : ''}
      <div class="cell fo-note${f.status === 'failed' ? ' is-error' : ''}"><div class="cell-text">${working ? '<span class="spin"></span>' : ''}<span>${note}</span></div></div>
      ${action}
    </div>`;

    if (f.status === 'question') {
      out += `<div class="group-label"><span>Fo asks</span></div>
        <div class="group deliverable">${window.renderMarkdown(f.reply || '')}</div>
        <div class="group answer">
          <textarea class="answer-input" id="foAnswer" rows="2" placeholder="Your answer" aria-label="Your answer to Fo">${esc(state.foDrafts[t.id] || '')}</textarea>
          <button class="cell-btn strong" type="button" data-act="fo-reply">Send to Fo</button>
        </div>`;
    } else if (f.reply && ['complete', 'prepared'].includes(f.status)) {
      out += `<div class="group-label"><span>Fo’s reply</span><button class="accent-btn" type="button" data-act="copy-fo">Copy</button></div>
        <div class="group deliverable">${window.renderMarkdown(f.reply)}</div>`;
    }
    return out;
  }

  function dueGroup(t) {
    const due = dueInfo(t);
    return `<div class="group">
      ${dueRow({ kind: 'date', icon: CAL, label: 'Date', value: t.dueDate, shown: t.dueDate && dayLabel(t.dueDate), overdue: due?.overdue })}
      <div class="picker-panel${state.picker === 'date' ? ' open' : ''}" data-panel="date"><div class="picker-clip"><div class="picker-content">${calendarHTML(t)}</div></div></div>
      ${dueRow({ kind: 'time', icon: CLOCK, label: 'Time', value: t.dueTime, shown: t.dueTime && timeLabel(t.dueTime), overdue: due?.overdue })}
      <div class="picker-panel${state.picker === 'time' ? ' open' : ''}" data-panel="time"><div class="picker-clip"><div class="picker-content">${wheelHTML()}</div></div></div>
    </div>`;
  }

  // Wheel ↔ "HH:MM" (24h)
  const wcol = (name) => $(`#sBody .wheel-col[data-col="${name}"]`);
  const widx = (c) => Math.max(0, Math.round(c.scrollTop / ITEM_H));
  const mod = (a, n) => ((a % n) + n) % n;
  function wheelValue() {
    const h24 = mod(widx(wcol('h')), 24);
    const mm = mod(widx(wcol('m')), 60);
    return `${pad2(h24)}:${pad2(mm)}`;
  }
  function setWheel(time) {
    const [H, M] = time.split(':').map(Number);
    const pos = { h: MID * 24 + H, m: MID * 60 + M, ap: H >= 12 ? 1 : 0 };
    for (const [name, i] of Object.entries(pos)) {
      const c = wcol(name);
      if (c) c.scrollTop = i * ITEM_H;
    }
    markWheel();
  }
  function markWheel() {
    for (const c of $$('#sBody .wheel-col')) {
      const i = widx(c);
      if (c._sel === i) continue;
      c.children[(c._sel ?? -1) + 1]?.classList.remove('sel'); // +1 skips the top pad
      c.children[i + 1]?.classList.add('sel');
      c._sel = i;
    }
    // Rolling the hours past 11 flips AM/PM by itself (unless you're holding the AM/PM column).
    const h = wcol('h'), ap = wcol('ap');
    if (h && ap && !state.apHeld) {
      const want = mod(widx(h), 24) >= 12 ? 1 : 0;
      if (widx(ap) !== want && ap._target !== want) { ap._target = want; ap.scrollTo({ top: want * ITEM_H, behavior: 'smooth' }); }
    }
  }
  // When a looping column settles, jump invisibly back to the middle copy of the same value.
  function recentre(c) {
    const n = CYCLE[c.dataset.col];
    if (!n || LOOPS === 1) return; // finite wheels never re-centre
    const i = widx(c);
    const loop = Math.floor(i / n);
    if (loop < 3 || loop > LOOPS - 4) c.scrollTop = (MID * n + mod(i, n)) * ITEM_H;
  }
  // Flipping AM/PM yourself moves the hour 12 places (same label), so 7 AM ⇄ 7 PM.
  function syncFromAmPm() {
    const h = wcol('h'), ap = wcol('ap');
    const want = widx(ap);
    ap._target = undefined;
    const isPm = mod(widx(h), 24) >= 12;
    if ((want === 1) !== isPm) h.scrollTop += (want === 1 ? 12 : -12) * ITEM_H;
  }
  function defaultTime() { const d = new Date(); d.setHours(d.getHours() + 1, 0, 0, 0); return `${pad2(d.getHours())}:00`; }

  function openPicker(kind) {
    const t = state.tasks.get(state.openId);
    const next = state.picker === kind ? null : kind;
    state.picker = next;
    state.wheelTouched = false;
    if (next === 'date') {
      const base = t.dueDate ? toDate(t.dueDate) : new Date();
      state.calView = { y: base.getFullYear(), m: base.getMonth() };
      $('#sBody [data-panel="date"] .picker-content').innerHTML = calendarHTML(t);
    }
    if (next === 'time') setWheel(t.dueTime || defaultTime());
    for (const p of $$('#sBody .picker-panel')) p.classList.toggle('open', p.dataset.panel === next);
    for (const r of $$('#sBody .due-row')) {
      const k = r.dataset.act.slice(5);
      r.setAttribute('aria-expanded', String(k === next));
      $('.row-chevron', r)?.classList.toggle('open', k === next);
    }
    holdSheet(); // let the slide animation finish before any rebuild
    if (next) setTimeout(() => $(`#sBody [data-panel="${next}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 120);
  }
  function holdSheet(ms = 340) {
    state.sheetHoldUntil = Date.now() + ms;
    clearTimeout(state.sheetHoldTimer);
    state.sheetHoldTimer = setTimeout(() => { if (state.sheetStale) { state.sheetStale = false; renderSheet(); } }, ms + 10);
  }
  function refreshDueLabels(t) {
    const d = $('#sBody .due-value[data-for="date"]');
    const tm = $('#sBody .due-value[data-for="time"]');
    if (d) d.textContent = t.dueDate ? dayLabel(t.dueDate) : '';
    if (tm) tm.textContent = t.dueTime ? timeLabel(t.dueTime) : '';
  }

  function renderSheet() {
    const t = state.openId && state.tasks.get(state.openId);
    if (!t || gone(t)) { if (!$('#sheet').hidden) closeSheet(); return; }
    // Don't rebuild mid-animation, while the time wheel is open, or while you're typing an answer for Fo.
    if (Date.now() < (state.sheetHoldUntil || 0) || state.picker === 'time' || document.activeElement?.id === 'foAnswer') { state.sheetStale = true; refreshDueLabels(t); return; }
    state.sheetStale = false;
    const r = t.result;
    const pending = PENDING.includes(t.status);
    const sub = t.fo ? (dueInfo(t)?.label || '')
      : t.status === 'error' ? esc(t.error || 'Something went wrong')
      : t.category === 'ai_assist' && t.status === 'ready' ? 'Prepared by Wajo — you finish it'
      : statusLine(t);
    const out = [];

    out.push(`<div class="group"><div class="cell">
      <button class="check" type="button" role="checkbox" aria-checked="${!!t.done}" aria-label="${t.done ? 'Mark not done' : 'Mark done'}" data-act="toggle"></button>
      <div class="cell-text"><div class="cell-title">${esc(t.title)}</div>${sub ? `<div class="cell-sub">${sub}</div>` : ''}</div>
    </div></div>`);
    if (t.fo) out.push(foGroup(t));
    out.push(dueGroup(t));

    if (r && !pending) {
      if (r.deliverable) {
        const label = t.category === 'you_do' ? 'Tip' : t.category === 'ai_do' ? 'Result' : 'Draft';
        out.push(`<div class="group-label"><span>${label}</span>${t.category !== 'you_do' ? '<button class="accent-btn" type="button" data-act="copy">Copy</button>' : ''}</div>
          <div class="group deliverable">${window.renderMarkdown(r.deliverable)}</div>`);
      }
      if (r.steps?.length) {
        out.push(`<div class="group-label"><span>Steps</span></div><div class="group">${r.steps.map((s, i) => `
          <div class="cell">
            <button class="check" type="button" role="checkbox" aria-checked="${!!t.stepsDone?.[i]}" aria-label="${esc(s)}" data-act="step" data-step="${i}"></button>
            <div class="cell-text"><div class="cell-title">${esc(s)}</div></div>
          </div>`).join('')}</div>`);
      }
      if (r.needs_from_you?.length) {
        out.push(`<div class="group-label"><span>${t.category === 'ai_do' ? 'Double-check' : 'You’ll need'}</span></div>
          <div class="group"><ul class="needs">${r.needs_from_you.map((n) => `<li>${esc(n)}</li>`).join('')}</ul></div>`);
      }
    }

    out.push(`<div class="group">
      ${t.fo ? '' : `<button class="cell-btn" type="button" data-act="redo" ${pending ? 'disabled' : ''}>${t.status === 'error' ? 'Try Again' : 'Ask Wajo to Redo'}</button>`}
      <button class="cell-btn danger" type="button" data-act="delete">Delete</button>
    </div>`);

    const body = $('#sBody');
    const y = body.scrollTop;
    body.innerHTML = out.join('');
    body.scrollTop = y;
    initWheel();
  }

  // Time wheel: smooth native momentum scrolling with snap; the value is set when it settles.
  function initWheel() {
    const t = state.tasks.get(state.openId);
    if (!t || !$('#sBody .wheel')) return;
    setWheel(t.dueTime || defaultTime());
    for (const c of $$('#sBody .wheel-col')) {
      let settle = null;
      c.addEventListener('scroll', () => {
        requestAnimationFrame(markWheel);
        clearTimeout(settle);
        settle = setTimeout(() => {
          if (c.dataset.col === 'ap') { if (state.apHeld) syncFromAmPm(); state.apHeld = false; c._target = undefined; }
          else recentre(c);
          markWheel();
          commitWheel();
        }, 160);
      }, { passive: true });
      // Only a real touch/scroll/key from the person picks a time (not our own positioning).
      for (const ev of ['pointerdown', 'touchstart', 'wheel']) c.addEventListener(ev, () => {
        state.wheelTouched = true;
        state.apHeld = c.dataset.col === 'ap'; // touching hours/minutes hands AM/PM back to auto
        if (!state.apHeld) markWheel();
      }, { passive: true });
      c.addEventListener('keydown', (e) => { // keyboard: ↑/↓ move one step
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
        e.preventDefault();
        state.wheelTouched = true;
        c.scrollBy({ top: e.key === 'ArrowUp' ? -ITEM_H : ITEM_H, behavior: 'smooth' });
      });
    }
  }
  function commitWheel(force = false) {
    if (state.picker !== 'time' || !state.openId || !(state.wheelTouched || force)) return;
    const t = state.tasks.get(state.openId);
    const v = wheelValue();
    if (v === t.dueTime) return;
    setDue(state.openId, t.dueDate ? { dueTime: v } : { dueDate: todayStr(), dueTime: v }); // a time alone means today
  }

  let lastFocus = null;
  function openSheet(id) {
    lastFocus = document.activeElement;
    state.openId = id;
    state.picker = null;
    const t = state.tasks.get(id);
    const base = t?.dueDate ? toDate(t.dueDate) : new Date();
    state.calView = { y: base.getFullYear(), m: base.getMonth() };
    $('#sheet').style.transform = '';
    $('#sheet').hidden = false;
    $('#scrim').hidden = false;
    document.body.style.overflow = 'hidden';
    renderSheet();
    $('#sBody').scrollTop = 0;
    $('#sClose').focus({ preventScroll: true });
  }
  function closeSheet() {
    state.openId = null;
    state.picker = null;
    $('#sheet').hidden = true;
    $('#scrim').hidden = true;
    document.body.style.overflow = '';
    lastFocus?.focus?.({ preventScroll: true });
  }
  (() => { // drag the sheet's top bar down to dismiss
    const sheet = $('#sheet');
    const bar = $('#sheetBar');
    let y0 = null, dy = 0;
    bar.addEventListener('touchstart', (e) => { if (e.target.closest('button')) return; y0 = e.touches[0].clientY; dy = 0; sheet.classList.add('dragging'); }, { passive: true });
    bar.addEventListener('touchmove', (e) => { if (y0 == null) return; dy = Math.max(0, e.touches[0].clientY - y0); sheet.style.transform = `translateY(${dy}px)`; }, { passive: true });
    const end = () => { if (y0 == null) return; y0 = null; sheet.classList.remove('dragging'); if (dy > 110) closeSheet(); else sheet.style.transform = ''; };
    bar.addEventListener('touchend', end);
    bar.addEventListener('touchcancel', end);
  })();

  // ---------------------------------------------------------------- state
  function upsert(t) {
    const cur = state.tasks.get(t.id);
    if (cur && (cur.rev || 0) > (t.rev || 0)) return; // stale snapshot
    state.tasks.set(t.id, t);
    if (cur && !cur.done && t.done) {
      // Stay checked in place for a moment, like Reminders, then tuck into Completed.
      clearTimeout(state.lingering.get(t.id));
      state.lingering.set(t.id, setTimeout(() => { state.lingering.delete(t.id); render(); }, 1400));
    }
    if (cur?.done && !t.done) { clearTimeout(state.lingering.get(t.id)); state.lingering.delete(t.id); }
  }

  async function addTasks(lines) {
    const titles = lines.map((s) => s.trim()).filter(Boolean);
    if (!titles.length) return true;
    try {
      const { tasks } = await api('POST', '/api/tasks', { titles });
      tasks.forEach(upsert);
      render();
      return true;
    } catch (e) {
      toast(e.message, { error: true });
      return false;
    }
  }

  async function setDone(id, done) {
    const t = state.tasks.get(id);
    if (!t) return;
    upsert({ ...t, done, doneBy: done ? 'you' : null, completedAt: done ? new Date().toISOString() : null });
    render();
    try {
      const r = await api('PATCH', `/api/tasks/${id}`, { done });
      upsert(r.task);
      render();
    } catch (e) {
      state.tasks.set(id, t);
      render();
      toast(e.message, { error: true });
    }
  }

  async function toggleStep(id, i) {
    const t = state.tasks.get(id);
    const stepsDone = (t.result?.steps || []).map((_, k) => (k === i ? !t.stepsDone?.[k] : !!t.stepsDone?.[k]));
    upsert({ ...t, stepsDone });
    render();
    try {
      const r = await api('PATCH', `/api/tasks/${id}`, { stepsDone });
      upsert(r.task);
      render();
      if (stepsDone.length && stepsDone.every(Boolean) && !r.task.done) await setDone(id, true);
    } catch (e) { toast(e.message, { error: true }); }
  }

  async function setDue(id, patch) {
    const t = state.tasks.get(id);
    if (!t) return;
    const next = { ...t, ...patch };
    if (!next.dueDate) next.dueTime = null;
    upsert(next);
    render();
    try {
      const r = await api('PATCH', `/api/tasks/${id}`, patch);
      upsert(r.task);
      render();
    } catch (e) {
      state.tasks.set(id, t);
      render();
      toast(e.message, { error: true });
    }
  }

  async function foPatch(id, body) {
    try { const r = await api('PATCH', `/api/tasks/${id}`, body); upsert(r.task); render(); }
    catch (e) { toast(e.message, { error: true }); }
  }
  async function foAction(id, body) {
    try { const r = await api('POST', `/api/tasks/${id}/fo`, body); upsert(r.task); render(); }
    catch (e) { toast(e.message, { error: true }); }
  }

  async function redo(id) {
    try { const r = await api('POST', `/api/tasks/${id}/rerun`, {}); upsert(r.task); render(); }
    catch (e) { toast(e.message, { error: true }); }
  }

  function deleteTask(id) {
    if (!state.tasks.has(id)) return;
    if (state.openId === id) closeSheet();
    state.pendingDeletes.set(id, setTimeout(() => commitDelete(id), 5000));
    render();
    toast('Deleted', { action: 'Undo', ms: 5000, onAction: () => { clearTimeout(state.pendingDeletes.get(id)); state.pendingDeletes.delete(id); render(); } });
  }
  function commitDelete(id, keepalive = false) {
    clearTimeout(state.pendingDeletes.get(id));
    state.pendingDeletes.delete(id);
    state.tasks.delete(id);
    fetch(`/api/tasks/${id}`, { method: 'DELETE', keepalive }).catch(() => {});
    if (!keepalive) render();
  }
  window.addEventListener('pagehide', () => { for (const id of [...state.pendingDeletes.keys()]) commitDelete(id, true); });

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); }
    catch {
      const ta = document.createElement('textarea');
      ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
    }
    toast('Copied');
  }

  // ---------------------------------------------------------------- new to-do (inline, like Reminders)
  function startNew() {
    const box = $('#newList');
    let input = $('.new-input', box);
    if (!input) {
      box.innerHTML = `<li class="row new-row"><div class="row-inner">
        <span class="check" aria-hidden="true"></span>
        <div class="row-text"><input class="new-input" type="text" enterkeyhint="next" aria-label="New to-do" autocomplete="off" autocapitalize="sentences"></div>
      </div></li>`;
      input = $('.new-input', box);
      input.addEventListener('keydown', async (e) => {
        if (e.key === 'Escape') { input.value = ''; input.blur(); return; }
        if (e.key !== 'Enter' || e.isComposing) return;
        e.preventDefault();
        const v = input.value;
        if (!v.trim()) { input.blur(); return; }
        input.value = '';
        if (!(await addTasks([v]))) input.value = v;
        input.scrollIntoView({ block: 'nearest' });
      });
      input.addEventListener('paste', (e) => {
        const text = e.clipboardData?.getData('text') || '';
        if (!text.includes('\n')) return;
        e.preventDefault();
        addTasks(text.split('\n').map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)]|\[[ xX]?\])\s+/, '')));
      });
      input.addEventListener('blur', () => {
        const v = input.value;
        box.innerHTML = '';
        $('#toolbar').hidden = false;
        if (v.trim()) addTasks([v]);
        render();
      });
      $('#toolbar').hidden = true; // the keyboard takes its place
      render();
    }
    input.focus();
  }
  $('#newBtn').addEventListener('click', startNew);
  // Tapping any blank part of the page (the heading area, the empty "No To-Dos" space, below the list)
  // starts a new to-do, like Reminders. Rows, buttons and the Completed bar keep their own behaviour.
  $('#main').addEventListener('click', (e) => {
    if (e.target.closest('button, a, input, textarea, .row, .completed-bar')) return;
    startNew();
  });

  // ---------------------------------------------------------------- list interactions
  let suppressClick = false;
  $('#list').addEventListener('click', (e) => {
    if (suppressClick) { suppressClick = false; return; }
    if (e.target.closest('.edit-input')) return;
    const row = e.target.closest('.row');
    if (!row) return;
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (row.classList.contains('swiped') && act !== 'delete') { closeSwipe(row); return; }
    const id = row.dataset.id;
    if (act === 'toggle') setDone(id, !state.tasks.get(id).done);
    else if (act === 'delete') deleteTask(id);
    else if (act === 'info') openSheet(id);
    else if (act === 'edit') startEdit(id);
  });
  $('#list').addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('row-main')) { e.preventDefault(); startEdit(e.target.closest('.row').dataset.id); }
  });

  // Inline editing, like Reminders: tap the text, type, return to save.
  function startEdit(id) {
    if (state.editingId) return;
    const row = $(`#list .row[data-id="${id}"]`);
    const t = state.tasks.get(id);
    if (!row || !t) return;
    state.editingId = id;
    row.classList.add('editing');
    const ta = document.createElement('textarea');
    ta.className = 'edit-input';
    ta.rows = 1;
    ta.value = t.title;
    ta.setAttribute('enterkeyhint', 'done');
    ta.setAttribute('aria-label', 'Edit to-do');
    ta.maxLength = 500;
    $('.row-title', row).replaceWith(ta);
    const size = () => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 'px'; };
    size();
    ta.addEventListener('input', size);
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    $('#toolbar').hidden = true; // the keyboard takes its place
    let cancelled = false;
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); ta.blur(); }
      if (e.key === 'Escape') { cancelled = true; ta.blur(); }
    });
    ta.addEventListener('blur', () => {
      const v = ta.value.replace(/\s+/g, ' ').trim();
      state.editingId = null;
      $('#toolbar').hidden = false;
      if (!cancelled && v && v !== t.title) renameTask(id, v);
      else render();
    }, { once: true });
  }

  async function renameTask(id, title) {
    const t = state.tasks.get(id);
    upsert({ ...t, title });
    render();
    try {
      const r = await api('PATCH', `/api/tasks/${id}`, { title });
      upsert(r.task);
      render();
      // The task changed, so Wajo quietly takes another look (unless it's already finished).
      if (!r.task.done) redo(id);
    } catch (e) {
      state.tasks.set(id, t);
      render();
      toast(e.message, { error: true });
    }
  }

  function closeSwipe(row) { row.classList.remove('swiped'); $('.row-inner', row).style.transform = ''; }
  (() => { // swipe left to delete
    let row = null, x0 = 0, y0 = 0, base = 0, dx = 0, mode = null;
    document.addEventListener('touchstart', (e) => {
      const inner = e.target.closest('#list .row-inner');
      $$('.row.swiped').forEach((r) => { if (!inner || r !== inner.parentElement) closeSwipe(r); });
      if (!inner || e.target.closest('.check') || inner.parentElement.classList.contains('editing')) return;
      row = inner.parentElement;
      x0 = e.touches[0].clientX; y0 = e.touches[0].clientY;
      base = row.classList.contains('swiped') ? -84 : 0;
      dx = 0; mode = null;
    }, { passive: true });
    document.addEventListener('touchmove', (e) => {
      if (!row) return;
      const mx = e.touches[0].clientX - x0, my = e.touches[0].clientY - y0;
      if (!mode) {
        if (Math.abs(mx) < 8 && Math.abs(my) < 8) return;
        mode = Math.abs(mx) > Math.abs(my) ? 'x' : 'y';
        if (mode === 'x') { state.swiping = true; row.classList.add('swiping'); }
      }
      if (mode !== 'x') return;
      dx = Math.min(0, Math.max(-140, base + mx));
      $('.row-inner', row).style.transform = `translateX(${dx}px)`;
    }, { passive: true });
    const end = () => {
      if (!row) return;
      if (mode === 'x') {
        row.classList.remove('swiping');
        const open = dx < -42;
        row.classList.toggle('swiped', open);
        $('.row-inner', row).style.transform = open ? 'translateX(-84px)' : '';
        suppressClick = true;
        setTimeout(() => { suppressClick = false; }, 350);
        state.swiping = false;
        if (state.renderQueued && !open) { state.renderQueued = false; render(); }
      }
      row = null; mode = null;
    };
    document.addEventListener('touchend', end);
    document.addEventListener('touchcancel', end);
  })();

  // ---------------------------------------------------------------- sheet interactions
  $('#sBody').addEventListener('click', (e) => {
    const el = e.target.closest('[data-act]');
    const id = state.openId;
    if (!el || !id) return;
    const t = state.tasks.get(id);
    switch (el.dataset.act) {
      case 'toggle': setDone(id, !t.done); break;
      case 'step': toggleStep(id, Number(el.dataset.step)); break;
      case 'copy': copyText(t.result?.deliverable || ''); break;
      case 'redo': redo(id); break;
      case 'delete': deleteTask(id); break;
      case 'clear-date': state.picker = null; setDue(id, { dueDate: null }); break; // also clears the time
      case 'clear-time': state.picker = null; setDue(id, { dueTime: null }); break;
      case 'fo-toggle': foPatch(id, { foEnabled: !t.fo?.enabled }); break;
      case 'fo-start': foAction(id, { action: 'start' }); break;
      case 'fo-reply': {
        const msg = ($('#foAnswer')?.value || '').trim();
        if (!msg) { $('#foAnswer')?.focus(); break; }
        delete state.foDrafts[id];
        foAction(id, { action: 'reply', message: msg });
        break;
      }
      case 'copy-fo': copyText(t.fo?.reply || ''); break;
      case 'pick-date': openPicker('date'); break;
      case 'pick-time': openPicker('time'); break;
      case 'cal-prev':
      case 'cal-next': {
        const step = el.dataset.act === 'cal-next' ? 1 : -1;
        const d = new Date(state.calView.y, state.calView.m + step, 1);
        state.calView = { y: d.getFullYear(), m: d.getMonth() };
        $('#sBody [data-panel="date"] .picker-content').innerHTML = calendarHTML(t);
        break;
      }
      case 'pick-day': {
        // Show the choice instantly, slide the calendar closed, then save.
        $$('#sBody .day.selected').forEach((b) => b.classList.remove('selected'));
        el.classList.add('selected');
        $('#sBody .due-value[data-for="date"]').textContent = dayLabel(el.dataset.date);
        const date = el.dataset.date;
        setTimeout(() => { openPicker('date'); setDue(id, { dueDate: date }); }, 160);
        break;
      }
      case 'time-done': commitWheel(true); openPicker('time'); break;
    }
  });
  // Tap a wheel number to roll to it.
  $('#sBody').addEventListener('click', (e) => {
    const item = e.target.closest('.wheel-item');
    if (!item) return;
    state.wheelTouched = true;
    item.parentElement.scrollTo({ top: Number(item.dataset.i) * ITEM_H, behavior: 'smooth' });
  });
  $('#sBody').addEventListener('keydown', (e) => {
    const row = e.target.closest?.('.due-row');
    if (row && e.target === row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openPicker(row.dataset.act.slice(5)); }
  });
  $('#sClose').addEventListener('click', closeSheet);
  $('#scrim').addEventListener('click', closeSheet);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && state.openId) closeSheet(); });

  // ---------------------------------------------------------------- completed
  $('#toggleDone').addEventListener('click', () => { state.showDone = !state.showDone; store.set('showDone', String(state.showDone)); render(); });
  $('#clearDone').addEventListener('click', async () => {
    const n = [...state.tasks.values()].filter((t) => t.done).length;
    if (!confirm(`Delete ${n} completed to-do${n === 1 ? '' : 's'}?`)) return;
    try {
      await api('DELETE', '/api/tasks?done=true');
      for (const t of [...state.tasks.values()]) if (t.done) state.tasks.delete(t.id);
      render();
    } catch (e) { toast(e.message, { error: true }); }
  });

  // ---------------------------------------------------------------- live updates
  async function loadAll() {
    const { tasks, status } = await api('GET', '/api/tasks');
    if (!state.loaded) state.tasks = new Map(tasks.map((t) => [t.id, t]));
    else { // refresh: keep newer local copies, drop ones deleted elsewhere
      const ids = new Set(tasks.map((t) => t.id));
      for (const id of [...state.tasks.keys()]) if (!ids.has(id)) state.tasks.delete(id);
      for (const t of tasks) upsert(t);
    }
    setStatus(status);
    state.loaded = true;
    render();
    return status;
  }
  // On your computer the server pushes changes instantly. Hosted (Vercel) there's no always-on server,
  // so the page checks every few seconds while it's open; the work itself carries on without it.
  function liveUpdates(status) {
    if (status?.hosted) {
      const tick = () => { if (document.visibilityState === 'visible') loadAll().catch(() => {}); };
      setInterval(tick, 4000);
      document.addEventListener('visibilitychange', tick);
      return;
    }
    let connectedOnce = false;
    const es = new EventSource('/api/events');
    es.addEventListener('hello', (e) => { setStatus(JSON.parse(e.data)); if (connectedOnce) loadAll().catch(() => {}); connectedOnce = true; });
    es.addEventListener('task', (e) => { upsert(JSON.parse(e.data)); render(); });
    es.addEventListener('removed', (e) => { state.tasks.delete(JSON.parse(e.data).id); render(); });
  }

  // Keep "Fo starts in N min", "Today"/"Tomorrow" and overdue colouring current.
  setInterval(() => { render(); }, 30000);
  // Typing an answer for Fo: keep the draft, and catch up on any updates once you leave the box.
  $('#sBody').addEventListener('input', (e) => { if (e.target.id === 'foAnswer' && state.openId) state.foDrafts[state.openId] = e.target.value; });
  $('#sBody').addEventListener('focusout', (e) => {
    if (e.target.id !== 'foAnswer') return;
    setTimeout(() => { if (state.sheetStale && document.activeElement?.id !== 'foAnswer') renderSheet(); }, 150);
  });

  loadAll().then(liveUpdates).catch((e) => toast(`Couldn’t load: ${e.message}`, { error: true, ms: 8000 }));
})();
