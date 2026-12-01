'use strict';
/**
 * Password login that each device only does once.
 *
 * - The password lives only in the APP_PASSWORD environment variable; it is never stored or sent back.
 * - After a correct password the device gets a signed session cookie (HttpOnly, SameSite=Strict, Secure on
 *   HTTPS) that lasts 400 days and is renewed while the device keeps using the app, so you stay logged in.
 * - Sessions are stateless (HMAC-signed), so they work across Vercel's many short-lived instances.
 *   The signing key is derived from APP_PASSWORD (+ optional SESSION_SECRET): changing either logs out
 *   every device at once.
 * - Wrong guesses are rate limited per IP and overall, and compared in constant time.
 */
const crypto = require('crypto');

const COOKIE_MAX_AGE = 400 * 24 * 3600;           // browsers cap cookie lifetime at 400 days
const RENEW_AFTER = 7 * 24 * 3600;                 // re-issue the cookie weekly so an active device never expires
const MIN_PASSWORD = 12;
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const FAILS_PER_IP = 8;
const FAILS_GLOBAL = 100;

const b64 = (buf) => Buffer.from(buf).toString('base64url');

function createAuth({ password, secret = '', secure = false } = {}) {
  password = String(password || '');
  const enabled = !!password;
  const weak = enabled && password.length < MIN_PASSWORD;
  const key = enabled ? crypto.scryptSync(password, `wajo-todo-session-v1|${secret}`, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }) : null;
  const cookieName = secure ? '__Host-wajo_session' : 'wajo_session';
  const fails = new Map(); // ip -> [timestamps]
  let globalFails = [];

  const sign = (data) => crypto.createHmac('sha256', key).update(data).digest();
  const pwDigest = enabled ? sign(`pw|${password}`) : null;

  function issue(now = Date.now()) {
    const payload = b64(JSON.stringify({ v: 1, iat: Math.floor(now / 1000), n: b64(crypto.randomBytes(9)) }));
    return `${payload}.${b64(sign(payload))}`;
  }

  /** Returns the session's issue time (seconds) if the token is genuine and unexpired, else null. */
  function verify(token, now = Date.now()) {
    if (!enabled || typeof token !== 'string' || token.length > 300) return null;
    const dot = token.indexOf('.');
    if (dot < 1) return null;
    const payload = token.slice(0, dot);
    let given;
    try { given = Buffer.from(token.slice(dot + 1), 'base64url'); } catch { return null; }
    const want = sign(payload);
    if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return null;
    let data;
    try { data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
    if (!data || data.v !== 1 || !Number.isInteger(data.iat)) return null;
    const age = Math.floor(now / 1000) - data.iat;
    if (age < -300 || age > COOKIE_MAX_AGE) return null;
    return data.iat;
  }

  function cookieHeader(token) {
    return `${cookieName}=${token}; Path=/; Max-Age=${COOKIE_MAX_AGE}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
  }
  function clearCookieHeader() {
    return `${cookieName}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
  }

  function readCookie(req) {
    const raw = req.headers.cookie || '';
    for (const part of raw.split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === cookieName) return part.slice(i + 1).trim();
    }
    return null;
  }

  /** { ok, renew } for this request. */
  function check(req, now = Date.now()) {
    if (!enabled) return { ok: true };
    const iat = verify(readCookie(req), now);
    if (iat == null) return { ok: false };
    return { ok: true, renew: Math.floor(now / 1000) - iat > RENEW_AFTER };
  }

  function clientIp(req) {
    // On Vercel the platform sets x-forwarded-for (the first entry is the real client); locally use the socket.
    const fwd = process.env.VERCEL ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
    return fwd || req.socket?.remoteAddress || 'unknown';
  }

  function prune(list, now) { return list.filter((t) => now - t < FAIL_WINDOW_MS); }

  /** Rate-limit status before checking a guess. Returns seconds to wait, or 0. */
  function lockedFor(req, now = Date.now()) {
    const ip = clientIp(req);
    const mine = prune(fails.get(ip) || [], now);
    globalFails = prune(globalFails, now);
    if (mine.length) fails.set(ip, mine); else fails.delete(ip);
    if (mine.length >= FAILS_PER_IP) return Math.ceil((FAIL_WINDOW_MS - (now - mine[0])) / 1000);
    if (globalFails.length >= FAILS_GLOBAL) return Math.ceil((FAIL_WINDOW_MS - (now - globalFails[0])) / 1000);
    return 0;
  }

  /** Constant-time password check; records failures for rate limiting. */
  function tryPassword(req, guess, now = Date.now()) {
    const g = typeof guess === 'string' ? guess.slice(0, 1024) : '';
    const ok = enabled && crypto.timingSafeEqual(sign(`pw|${g}`), pwDigest);
    if (!ok) {
      const ip = clientIp(req);
      fails.set(ip, [...(fails.get(ip) || []), now]);
      globalFails.push(now);
      if (fails.size > 10000) fails.clear(); // memory guard against IP-spraying
    } else fails.delete(clientIp(req));
    return ok;
  }

  return { enabled, weak, issue, verify, check, cookieHeader, clearCookieHeader, lockedFor, tryPassword, cookieName, MIN_PASSWORD };
}

module.exports = { createAuth, COOKIE_MAX_AGE };
