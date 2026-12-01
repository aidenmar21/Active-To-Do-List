'use strict';
const fs = require('fs');
const path = require('path');

/** Tiny JSON-file store. Writes are atomic (temp file + rename) so a crash never corrupts data. */
function createStore(file) {
  let tasks = [];
  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      tasks = Array.isArray(parsed.tasks) ? parsed.tasks : [];
    } catch (err) {
      const backup = `${file}.corrupt-${Date.now()}`;
      fs.copyFileSync(file, backup);
      console.warn(`[store] Could not parse ${file}; backed it up to ${backup} and started fresh.`);
    }
  }

  // Monotonic revision so clients can ignore stale snapshots that arrive out of order.
  let rev = tasks.reduce((m, t) => Math.max(m, t.rev || 0), 0);
  const bump = (t) => { t.rev = ++rev; return t; };

  function save() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, tasks }, null, 2));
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
      save();
      return true;
    },
    save,
  };
}

module.exports = { createStore };
