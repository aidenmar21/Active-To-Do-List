(function () {
  'use strict';
  const form = document.getElementById('loginForm');
  const pw = document.getElementById('pw');
  const btn = document.getElementById('loginBtn');
  const err = document.getElementById('loginErr');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!pw.value) { pw.focus(); return; }
    btn.disabled = true; err.hidden = true;
    try {
      const res = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: pw.value }), credentials: 'same-origin' });
      if (res.ok) { location.replace('/'); return; }
      const data = await res.json().catch(() => ({}));
      err.textContent = data.error || 'Couldn’t log in';
      err.hidden = false;
      pw.select();
    } catch {
      err.textContent = 'Couldn’t reach the app. Check your connection.';
      err.hidden = false;
    } finally { btn.disabled = false; }
  });
})();
