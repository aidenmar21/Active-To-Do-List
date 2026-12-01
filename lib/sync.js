'use strict';
/**
 * Keeps the in-memory store in step with one JSON file in a private Vercel Blob store, so tasks survive
 * Vercel's short-lived functions and every instance sees the same list.
 *
 * - load(): pull the latest copy (cheap 304 when nothing changed) and merge it in.
 * - flush(): write our copy back with a conditional write (ETag). If someone else wrote first,
 *   pull theirs, merge, and try again — nobody's change is lost.
 * Calls are serialized so one instance never races itself.
 */
function createBlobBackend({ token, pathname }) {
  const blob = require('@vercel/blob'); // only needed when hosted
  return {
    async read(etag) {
      const r = await blob.get(pathname, { access: 'private', token, useCache: false, ...(etag ? { ifNoneMatch: etag } : {}) });
      if (!r) return null;
      if (r.statusCode === 304) return { unchanged: true, etag };
      const text = await new Response(r.stream).text();
      return { data: JSON.parse(text), etag: r.blob.etag };
    },
    async write(json, etag) {
      try {
        const r = await blob.put(pathname, json, {
          access: 'private', token, addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json',
          cacheControlMaxAge: 60, ...(etag ? { ifMatch: etag } : {}),
        });
        return { etag: r.etag };
      } catch (e) {
        if (e instanceof blob.BlobPreconditionFailedError || /precondition/i.test(e.message || '')) return { conflict: true };
        throw e;
      }
    },
  };
}

function createSync(store, backend, { onMerge = () => {}, maxAgeMs = 10000 } = {}) {
  let etag = null;
  let loadedAt = 0;
  let chain = Promise.resolve();
  const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

  async function pull() {
    const r = await backend.read(etag);
    loadedAt = Date.now();
    if (!r || r.unchanged) return;
    etag = r.etag;
    const res = store.merge(r.data);
    if (res.changed.length || res.removed.length) onMerge(res);
  }

  return {
    /** Refresh from storage unless we did so in the last few seconds (force: always). */
    load({ force = false } = {}) {
      return serial(async () => { if (force || Date.now() - loadedAt > maxAgeMs) await pull(); });
    },
    /** Save if anything changed. Resolves true once our copy is stored. */
    flush() {
      return serial(async () => {
        if (!loadedAt) await pull(); // never overwrite storage we haven't read
        for (let attempt = 0; attempt < 5; attempt++) {
          if (!store.isDirty()) return true;
          store.markClean(); // changes made while this write is in flight mark it dirty again
          const r = await backend.write(JSON.stringify(store.snapshot()), etag).catch((e) => { store.save(); throw e; });
          if (!r.conflict) { etag = r.etag; loadedAt = Date.now(); return true; }
          store.save();
          await pull();
        }
        throw new Error('Could not save: storage kept changing');
      });
    },
    get etag() { return etag; },
  };
}

module.exports = { createBlobBackend, createSync };
