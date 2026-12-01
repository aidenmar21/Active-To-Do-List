'use strict';
/**
 * Client for Wajo's Fo assistant over MCP (Streamable HTTP, JSON-RPC 2.0).
 *
 * Fo ACTS in the real world from the user's Wajo account (email, calendar, calls, purchases).
 * This client only speaks the protocol; the decision of *when* to send a task lives in server.js
 * (15-minute delay, per-task switch, confirm-first for sensitive tasks).
 *
 *   ask(message, {conversationId?, newConversation?}) → {status, response, progress, conversationId}
 *   poll(conversationId, waitSeconds)                 → same shape
 */

class FoError extends Error {
  constructor(message, { status, kind = 'fo', retryable = false } = {}) {
    super(message);
    this.name = 'FoError';
    this.status = status;
    this.kind = kind;
    this.retryable = retryable;
  }
}

/** Parse a JSON-RPC response body that may be plain JSON or an SSE stream ("data: {...}"). */
function parseRpcBody(text) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) return JSON.parse(trimmed);
  // SSE: take the last data: line that parses as a JSON-RPC response.
  let last = null;
  for (const line of trimmed.split(/\r?\n/)) {
    const m = line.match(/^data:\s?(.*)$/);
    if (!m) continue;
    try { const j = JSON.parse(m[1]); if (j && (j.result !== undefined || j.error !== undefined)) last = j; } catch { /* skip */ }
  }
  return last;
}

/** Pull the tool's structured result out of a tools/call result. */
function toolPayload(result) {
  if (!result) return {};
  if (result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
  const text = (result.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  try { return JSON.parse(text); } catch { return { status: result.isError ? 'failed' : 'complete', response: text }; }
}

function createFoClient(cfg) {
  const url = cfg.baseUrl.replace(/\/+$/, '');
  let sessionId = null;
  let initialized = null;
  let nextId = 1;

  async function post(body, { timeoutMs = cfg.timeoutMs } = {}) {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      [cfg.authHeader]: `${cfg.authPrefix}${cfg.apiKey}`,
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    };
    let res;
    try {
      res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      if (err.name === 'TimeoutError' || err.name === 'AbortError') throw new FoError('Fo took too long to answer', { kind: 'timeout', retryable: true });
      throw new FoError(`Couldn't reach Fo (${err.cause?.code || err.message})`, { kind: 'network', retryable: true });
    }
    const sid = res.headers.get('mcp-session-id');
    if (sid) sessionId = sid;
    const text = await res.text();
    if (res.status === 401 || res.status === 403) throw new FoError('Fo rejected the API key — check WAJO_API_KEY in .env', { status: res.status, kind: 'auth' });
    if (res.status === 404 && sessionId) { sessionId = null; initialized = null; throw new FoError('Fo session expired', { status: 404, kind: 'session', retryable: true }); }
    if (!res.ok) throw new FoError(`Fo error ${res.status}: ${text.slice(0, 200)}`, { status: res.status, kind: 'http', retryable: res.status >= 500 || res.status === 429 });
    return text;
  }

  async function rpc(method, params, opts) {
    const id = nextId++;
    const body = parseRpcBody(await post({ jsonrpc: '2.0', id, method, params }, opts));
    if (!body) throw new FoError(`Empty reply from Fo for ${method}`, { kind: 'empty', retryable: true });
    if (body.error) throw new FoError(`Fo: ${body.error.message || 'request failed'}`, { kind: 'rpc' });
    return body.result;
  }

  function ensureInit() {
    if (!initialized) {
      initialized = (async () => {
        await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'wajo-todo', version: '1.0.0' } });
        await post({ jsonrpc: '2.0', method: 'notifications/initialized' }).catch(() => {});
      })().catch((e) => { initialized = null; throw e; });
    }
    return initialized;
  }

  async function callTool(name, args, opts) {
    for (let attempt = 0; ; attempt++) {
      await ensureInit();
      try {
        const result = await rpc('tools/call', { name, arguments: args }, opts);
        const out = toolPayload(result);
        return {
          status: ['complete', 'working', 'failed'].includes(out.status) ? out.status : 'complete',
          response: typeof out.response === 'string' ? out.response : '',
          progress: typeof out.progress === 'string' ? out.progress : '',
          conversationId: out.conversationId || args.conversationId || null,
          elapsedSeconds: out.elapsedSeconds ?? null,
        };
      } catch (e) {
        if (e.kind === 'session' && attempt === 0) continue; // re-handshake once
        throw e;
      }
    }
  }

  return {
    name: 'fo',
    /** Send a task or answer to Fo. A new task gets its own conversation. */
    ask(message, { conversationId, newConversation } = {}) {
      const args = { message };
      if (conversationId) args.conversationId = conversationId;
      else if (newConversation) args.newConversation = true;
      return callTool('ask_fo', args, { timeoutMs: Math.max(cfg.timeoutMs, 70000) });
    },
    /** Wait (up to waitSeconds) for Fo's next step on a conversation. */
    poll(conversationId, waitSeconds = 30) {
      return callTool('get_fo_reply', { conversationId, waitSeconds }, { timeoutMs: (waitSeconds + 25) * 1000 });
    },
    /** Ask Fo which bucket a to-do belongs in. Fo only answers; it doesn't act on the task. */
    async categorize(title, notes = '') {
      const msg = [
        'Sort this to-do from my list. Do NOT start it or take any action yet; just answer.',
        `To-do: "${title}"${notes ? `\nDetails: ${notes}` : ''}`,
        'Categories:',
        '- "ai_do": you can finish it completely yourself (e.g. writing, research, planning, info).',
        '- "ai_assist": I have to do the final part, but you can prepare it (guides, lists, drafts, plans).',
        '- "you_do": only I can do it and there is nothing meaningful for you to prepare.',
        'Reply with only JSON: {"category": "ai_do" | "ai_assist" | "you_do", "reason": "<one short sentence to me>"}',
      ].join('\n');
      let r = await this.ask(msg, { newConversation: true });
      for (let i = 0; r.status === 'working' && i < 8; i++) r = await this.poll(r.conversationId, 30);
      const m = String(r.response || '').match(/\{[\s\S]*?\}/);
      if (!m) throw new Error('Fo gave no category');
      const out = JSON.parse(m[0]);
      if (!['ai_do', 'ai_assist', 'you_do'].includes(out.category)) throw new Error('Fo gave an unknown category');
      return { category: out.category, reason: String(out.reason || '').slice(0, 300) };
    },
    /** Handshake + tool list only — sends no task. */
    async check() {
      await ensureInit();
      const r = await rpc('tools/list', {});
      return (r?.tools || []).map((t) => t.name);
    },
  };
}

module.exports = { createFoClient, parseRpcBody, toolPayload, FoError };
