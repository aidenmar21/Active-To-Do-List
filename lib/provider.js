'use strict';
/**
 * Wajo AI provider.
 *
 * The whole app talks to the AI through one function: complete({system, user}) -> string.
 * Defaults assume an OpenAI-compatible chat-completions endpoint; every part of the request
 * (base URL, path, auth header, model, JSON mode) is configurable via .env so it can be
 * matched to Wajo's real API without touching the rest of the app.
 */

class ProviderError extends Error {
  constructor(message, { status, retryable = false, kind = 'provider' } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.retryable = retryable;
    this.kind = kind;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Pull the assistant text out of the common response shapes. */
function extractText(body) {
  if (body == null) return '';
  if (typeof body === 'string') return body;
  const c = body.choices?.[0];
  if (c) {
    if (typeof c.message?.content === 'string') return c.message.content;
    if (Array.isArray(c.message?.content)) return c.message.content.map((p) => p.text ?? '').join('');
    if (typeof c.text === 'string') return c.text;
  }
  if (Array.isArray(body.content)) return body.content.map((p) => p.text ?? '').join(''); // Anthropic-style
  for (const k of ['output_text', 'output', 'response', 'text', 'result', 'answer']) {
    if (typeof body[k] === 'string') return body[k];
  }
  if (body.data && typeof body.data === 'object') return extractText(body.data);
  return '';
}

function createProvider(cfg) {
  const url = cfg.baseUrl + cfg.path;

  async function once({ system, user, json }) {
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.apiKey) headers[cfg.authHeader] = `${cfg.authPrefix}${cfg.apiKey}`;

    const payload = {
      ...(cfg.model ? { model: cfg.model } : {}),
      temperature: cfg.temperature,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    };
    if (json && cfg.jsonMode) payload.response_format = { type: 'json_object' };

    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });
    } catch (err) {
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        throw new ProviderError(`Wajo API timed out after ${cfg.timeoutMs} ms`, { retryable: true, kind: 'timeout' });
      }
      throw new ProviderError(`Could not reach Wajo API (${err.cause?.code || err.message})`, { retryable: true, kind: 'network' });
    }

    const raw = await res.text();
    if (!res.ok) {
      let detail = raw.slice(0, 300);
      try { detail = JSON.parse(raw).error?.message || detail; } catch { /* keep raw */ }
      if (res.status === 401 || res.status === 403) {
        throw new ProviderError(`Wajo API rejected the key (${res.status}): ${detail}`, { status: res.status, kind: 'auth' });
      }
      const retryable = res.status === 429 || res.status >= 500;
      const err = new ProviderError(`Wajo API error ${res.status}: ${detail}`, { status: res.status, retryable, kind: res.status === 429 ? 'rate_limit' : 'http' });
      err.retryAfter = Number(res.headers.get('retry-after')) || 0;
      throw err;
    }

    let body;
    try { body = JSON.parse(raw); } catch { body = raw; }
    const text = extractText(body);
    if (!text.trim()) throw new ProviderError('Wajo API returned an empty response', { kind: 'empty', retryable: true });
    return text;
  }

  async function complete(args) {
    let attempt = 0;
    for (;;) {
      try {
        return await once(args);
      } catch (err) {
        if (!(err instanceof ProviderError) || !err.retryable || attempt >= cfg.maxRetries) throw err;
        attempt++;
        const wait = err.retryAfter ? err.retryAfter * 1000 : 500 * 2 ** (attempt - 1);
        await sleep(Math.min(wait, 10000));
      }
    }
  }

  return { name: 'wajo', live: true, model: cfg.model || 'default model', complete };
}

/**
 * Extract the first JSON object from model output. Handles ```json fences,
 * prose before/after the object, and braces inside strings.
 */
function parseJsonLoose(text) {
  if (typeof text !== 'string') throw new Error('Not text');
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = fenced ? [fenced[1], text] : [text];
  for (const c of candidates) {
    try { return JSON.parse(c.trim()); } catch { /* try scanning */ }
    const start = c.indexOf('{');
    if (start === -1) continue;
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < c.length; i++) {
      const ch = c[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        try { return JSON.parse(c.slice(start, i + 1)); } catch { break; }
      }
    }
  }
  throw new Error('No valid JSON object found in model output');
}

module.exports = { createProvider, parseJsonLoose, extractText, ProviderError };
