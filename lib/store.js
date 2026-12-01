'use strict';
const fs = require('fs');
const path = require('path');

const TOMBSTONE_MS = 7 * 24 * 3600 * 1000;
// Two copies both say "Fo is working" with different claims: the stored one already won the race to start
// Fo, so it wins here too. This is what stops a task from being sent to Fo twice.
const claimedElsewhere = (remote, local) => remote.fo?.status === 'working' && remote.fo.claim
  && local.fo?.status === 'working' && local.fo.claim && local.fo.claim !== remote.fo.claim;

/**
 * Tiny task store.
 * - With a file: JSON on disk, written atomically (temp file + rename) so a crash never corrupts data.
 * - With file = null: memory only; a sync layer (lib/sync.js) saves it elsewhere (Vercel Blob when hosted).
 * Deletions leave a short-lived "tombstone" so a sync with another copy doesn't bring a task back.
 */
function createStore(file) {
  let tasks = [];
  let deleted = {}; // id -> deletedAt (ms)
  if (file && fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      tasks = Array.isArray(parsed.tasks) ? parsed.tasks : [];
      deleted = parsed.deleted && typeof parsed.deleted === 'object' ? parsed.deleted : {};
    } catch (err) {
      const backup = `${file}.corrupt-${Date.now()}`;
      fs.copyFileSync(file, backup);
      console.warn(`[store] Could not parse ${file}; backed it up to ${backup} and started fresh.`);
    }
  }

  // Revision numbers only go up, even across separate server instances (they're based on the clock),
  // so clients and syncs can tell which copy of a task is newer.
  let rev = tasks.reduce((m, t) => Math.max(m, t.rev || 0), 0);
  const bump = (t) => { rev = Math.max(rev + 1, Date.now()); t.rev = rev; return t; };
  let dirty = false;

  function prune(now = Date.now()) {
    for (const [id, at] of Object.entries(deleted)) if (now - at > TOMBSTONE_MS) delete deleted[id];
  }
  const snapshot = () => ({ version: 1, tasks, deleted });

  function save() {
    dirty = true;
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(snapshot(), null, 2));
    fs.renameSync(tmp, file);
  }

  return {
    all: () => tasks,
    get: (id) => tasks.find((t) => t.id === id),
    add(task) { tasks.unshift(bump(task)); save(); return task; },
    update(id, patch) {
      const t = tasks.find((x) => x.id === id);
      if (!t) return null;
      Object.assign(t, patch, { updatedAt: new Date().toISOString() });
      bump(t);
      save();
      return t;
    },
    remove(id) {
      const i = tasks.findIndex((t) => t.id === id);
      if (i === -1) return false;
      tasks.splice(i, 1);
      deleted[id] = Date.now();
      prune();
      save();
      return true;
    },
    save,
    snapshot,
    isDirty: () => dirty,
    markClean: () => { dirty = false; },
    /**
     * Fold in another copy of the data: the newer version of each task wins, deletions on either side stick.
     * Returns the tasks that changed or disappeared here, so live views can be told.
     */
    merge(other) {
      const changed = [];
      const removed = [];
      const theirDeleted = other && other.deleted && typeof other.deleted === 'object' ? other.deleted : {};
      for (const [id, at] of Object.entries(theirDeleted)) deleted[id] = Math.max(deleted[id] || 0, Number(at) || 0);
      for (const remote of Array.isArray(other?.tasks) ? other.tasks : []) {
        if (!remote || !remote.id || deleted[remote.id]) continue;
        rev = Math.max(rev, remote.rev || 0);
        const i = tasks.findIndex((t) => t.id === remote.id);
        if (i === -1) { tasks.push(remote); changed.push(remote); }
        else if ((remote.rev || 0) > (tasks[i].rev || 0) || claimedElsewhere(remote, tasks[i])) { tasks[i] = remote; changed.push(remote); }
      }
      for (let i = tasks.length - 1; i >= 0; i--) if (deleted[tasks[i].id]) { removed.push(tasks[i].id); tasks.splice(i, 1); }
      tasks.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      prune();
      return { changed, removed };
    },
  };
}

module.exports = { createStore };
