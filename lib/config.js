'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

function parseEnvFile(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

/** Load config. Real environment variables win over .env values. */
function loadConfig(overrides = {}) {
  const file = parseEnvFile(path.join(ROOT, '.env'));
  const get = (k, d) => overrides[k] ?? process.env[k] ?? file[k] ?? d;
  const bool = (v) => /^(1|true|yes|on)$/i.test(String(v));

  return {
    port: Number(get('PORT', 4870)),
    // Only this computer can reach the app. Set HOST=0.0.0.0 to open it to your network (anyone there could add tasks Fo acts on).
    host: String(get('HOST', '127.0.0.1')),
    // Vercel's file system is read-only except /tmp (which is wiped whenever the function restarts).
    dataFile: get('DATA_FILE', process.env.VERCEL ? '/tmp/wajo/tasks.json' : path.join(ROOT, 'data', 'tasks.json')),
    // Login: one password per app; each device logs in once. Required when deployed (e.g. on Vercel).
    appPassword: String(get('APP_PASSWORD', '')),
    sessionSecret: String(get('SESSION_SECRET', '')),
    requireLogin: !!process.env.VERCEL || bool(get('REQUIRE_LOGIN', 'false')),
    secureCookies: !!process.env.VERCEL || bool(get('SECURE_COOKIES', 'false')),
    // Hosted (Vercel): tasks live in a private Vercel Blob store and a schedule (GitHub Actions) calls
    // /api/cron with CRON_SECRET so Fo keeps working while no one has the app open.
    blobToken: String(get('BLOB_READ_WRITE_TOKEN', '')),
    blobPath: String(get('BLOB_PATH', `todo/tasks-${process.env.VERCEL_ENV || 'dev'}.json`)),
    hosted: !!process.env.VERCEL || bool(get('HOSTED', 'false')),
    // Under 16 characters is too guessable to accept.
    cronSecret: String(get('CRON_SECRET', '')).trim().length >= 16 ? String(get('CRON_SECRET', '')).trim() : '',
    // Where this app is reachable, so a run can start the next one. Vercel sets this on every deployment.
    selfUrl: get('APP_URL', '') || (get('VERCEL_ENV', '') === 'production' && get('VERCEL_PROJECT_PRODUCTION_URL', '') ? `https://${get('VERCEL_PROJECT_PRODUCTION_URL', '')}` : ''),
    // Or, with no shared secret: GitHub Actions' signed identity token from this repository's main branch.
    cronGithub: {
      audience: String(get('CRON_GITHUB_AUDIENCE', 'active-to-do-list-cron')),
      repositoryId: String(get('CRON_GITHUB_REPOSITORY_ID', '')),
      ownerId: String(get('CRON_GITHUB_OWNER_ID', '')),
    },
    concurrency: Math.max(1, Number(get('WAJO_CONCURRENCY', 2))),
    // Fo (Wajo's acting assistant, over MCP): how long after a task is added Fo starts on its own.
    foDelayMs: Number(get('FO_DELAY_MINUTES', 15)) * 60000,
    foTickMs: Number(get('FO_TICK_MS', 5000)),
    foPollSeconds: Math.min(40, Math.max(0, Number(get('FO_POLL_SECONDS', 30)))),
    wajo: {
      // Tolerate a pasted header ("Authorization: Bearer xyz" / "x-api-key: xyz" / "Bearer xyz") — keep only the key.
      apiKey: String(get('WAJO_API_KEY', '')).trim().replace(/^(authorization|x-api-key|api[-_ ]?key)\s*:\s*/i, '').replace(/^bearer\s+/i, '').trim(),
      // No default host on purpose: the key is only ever sent to a URL you set from Wajo's docs.
      baseUrl: String(get('WAJO_BASE_URL', '')).trim().replace(/\/+$/, ''),
      path: get('WAJO_CHAT_PATH', '/chat/completions'),
      // 'mcp' = Fo over MCP (the URL is the MCP endpoint itself); 'openai' = chat-completions API.
      protocol: String(get('WAJO_PROTOCOL', /mcp/i.test(get('WAJO_BASE_URL', '')) ? 'mcp' : 'openai')).toLowerCase(),
      model: get('WAJO_MODEL', ''),
      authHeader: get('WAJO_AUTH_HEADER', 'Authorization'),
      authPrefix: get('WAJO_AUTH_PREFIX', 'Bearer '),
      jsonMode: bool(get('WAJO_JSON_MODE', 'false')),
      timeoutMs: Number(get('WAJO_TIMEOUT_MS', 60000)),
      maxRetries: Number(get('WAJO_MAX_RETRIES', 2)),
      temperature: Number(get('WAJO_TEMPERATURE', 0.3)),
    },
  };
}

module.exports = { loadConfig, ROOT };
