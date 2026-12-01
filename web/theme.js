// Apply the saved theme before first paint (kept out of the page so the CSP can forbid inline scripts).
try { const t = localStorage.getItem('theme'); if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t; } catch (e) {}
