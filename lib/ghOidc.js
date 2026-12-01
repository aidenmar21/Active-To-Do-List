'use strict';
/**
 * Verifies the identity token GitHub Actions gives a workflow (OIDC), so the scheduled "keep Fo working"
 * run can call the app without any shared secret. Only a token GitHub signed, for this app's audience,
 * from the configured repository's main branch and its schedule workflow, is accepted.
 */
const crypto = require('crypto');

const ISSUER = 'https://token.actions.githubusercontent.com';
const JWKS_URL = `${ISSUER}/.well-known/jwks`;
const WORKFLOW = '.github/workflows/keep-fo-working.yml';

function createGithubOidcVerifier({ audience, repositoryId, ownerId, fetchImpl = fetch }) {
  let keys = null;
  let fetchedAt = 0;

  async function loadKeys(force) {
    if (!force && keys && Date.now() - fetchedAt < 3600e3) return keys;
    if (force && Date.now() - fetchedAt < 60e3) return keys || new Map(); // don't hammer GitHub on bad tokens
    const res = await fetchImpl(JWKS_URL, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`GitHub keys: HTTP ${res.status}`);
    const { keys: list } = await res.json();
    keys = new Map(list.filter((k) => k.kty === 'RSA' && k.kid).map((k) => [k.kid, crypto.createPublicKey({ key: k, format: 'jwk' })]));
    fetchedAt = Date.now();
    return keys;
  }

  const part = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

  /** Returns the token's claims if it's genuine and allowed, otherwise throws. */
  async function verify(token, now = Date.now()) {
    if (!audience || !repositoryId || !ownerId) throw new Error('GitHub schedule is not configured');
    if (typeof token !== 'string' || token.length > 8192) throw new Error('No token');
    const [h, p, sig, extra] = token.split('.');
    if (!h || !p || !sig || extra !== undefined) throw new Error('Malformed token');
    const header = part(h);
    if (header.alg !== 'RS256' || !header.kid) throw new Error('Unexpected token type');
    let key = (await loadKeys(false)).get(header.kid);
    if (!key) key = (await loadKeys(true)).get(header.kid);
    if (!key) throw new Error('Unknown signing key');
    const ok = crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, Buffer.from(sig, 'base64url'));
    if (!ok) throw new Error('Bad signature');
    const c = part(p);
    const sec = Math.floor(now / 1000);
    const repo = String(c.repository || '');
    const checks = [
      [c.iss === ISSUER, 'issuer'],
      [c.aud === audience || (Array.isArray(c.aud) && c.aud.includes(audience)), 'audience'],
      [Number.isFinite(c.exp) && c.exp > sec - 60, 'expired'],
      [!Number.isFinite(c.nbf) || c.nbf <= sec + 60, 'not yet valid'],
      [String(c.repository_id) === String(repositoryId), 'repository'],
      [String(c.repository_owner_id) === String(ownerId), 'owner'],
      [c.ref === 'refs/heads/main', 'branch'],
      [c.workflow_ref === `${repo}/${WORKFLOW}@refs/heads/main`, 'workflow'],
      [c.event_name === 'schedule' || c.event_name === 'workflow_dispatch', 'event'],
    ];
    const bad = checks.find(([pass]) => !pass);
    if (bad) throw new Error(`Token not allowed (${bad[1]})`);
    return c;
  }

  return { verify };
}

module.exports = { createGithubOidcVerifier, ISSUER, WORKFLOW };
