'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const bus = require('./bus');

function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function createStateStore(config, registry, logger) {
  const log = logger || console;
  const stateDir = config.stateDir;
  const file = path.join(stateDir, 'state.json');
  const lockDir = path.join(stateDir, 'locks');
  const instanceId = crypto.randomBytes(8).toString('hex');
  fs.mkdirSync(lockDir, { recursive: true });

  let data = { version: 1, projects: {}, queue: [], updatedAt: 0 };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object') data = parsed;
  } catch (err) {
    // first run
  }
  if (!data.projects) data.projects = {};
  if (!Array.isArray(data.queue)) data.queue = [];

  function defaultsFor(project) {
    return {
      slug: project.slug,
      state: project.tier === 'showcase' ? 'showcase' : 'cold',
      message: project.tier === 'showcase' ? 'Static showcase page.' : 'Waiting for first request.',
      lastRequestAt: null,
      lastReadyAt: null,
      readyAt: null,
      lastProvisionedAt: null,
      lastBuildSha: null,
      currentImageTag: null,
      previousImageTag: null,
      lastError: null,
      lastLogs: '',
      dbReady: false,
      dbSeeded: false,
      queuePosition: null,
    };
  }

  for (const project of registry.all()) {
    data.projects[project.slug] = Object.assign(
      defaultsFor(project),
      data.projects[project.slug] || {}
    );
  }
  for (const slug of Object.keys(data.projects)) {
    if (!registry.get(slug)) delete data.projects[slug];
  }
  data.queue = data.queue.filter((slug) => {
    const project = registry.get(slug);
    return project && project.enabled && project.tier !== 'showcase';
  });
  for (const rec of Object.values(data.projects)) {
    if (['queued', 'provisioning', 'building', 'starting', 'stopping'].includes(rec.state)) {
      rec.state = rec.currentImageTag ? 'idle' : 'cold';
      rec.message = 'Recovered after restart.';
    }
    rec.queuePosition = null;
  }

  function save() {
    data.updatedAt = Date.now();
    fs.mkdirSync(stateDir, { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
  }

  function get(slug) {
    if (!data.projects[slug]) {
      const project = registry.get(slug);
      if (project) {
        data.projects[slug] = defaultsFor(project);
        save();
      }
    }
    return data.projects[slug] || null;
  }

  function all() {
    for (const project of registry.all()) get(project.slug);
    return Object.values(data.projects);
  }

  function set(slug, patch) {
    const rec = data.projects[slug];
    if (!rec) return null;
    Object.assign(rec, patch);
    save();
    bus.emit('state', Object.assign({}, rec));
    return rec;
  }

  function setState(slug, state, message) {
    const patch = { state };
    if (message !== undefined) patch.message = message;
    return set(slug, patch);
  }

  function touch(slug) {
    const rec = data.projects[slug];
    if (rec) rec.lastRequestAt = Date.now();
  }

  function updatePositions() {
    data.queue.forEach((slug, index) => {
      const rec = data.projects[slug];
      if (rec) rec.queuePosition = index + 1;
    });
    for (const rec of Object.values(data.projects)) {
      if (!data.queue.includes(rec.slug)) rec.queuePosition = null;
    }
    bus.emit('queue', { queue: data.queue.slice() });
  }

  function enqueue(slug) {
    if (!data.queue.includes(slug)) {
      data.queue.push(slug);
      updatePositions();
      save();
      bus.emit('queue', { slug, queue: data.queue.slice() });
    }
  }

  function dequeue() {
    const slug = data.queue.shift() || null;
    updatePositions();
    save();
    return slug;
  }

  function removeFromQueue(slug) {
    data.queue = data.queue.filter((s) => s !== slug);
    updatePositions();
    save();
  }

  function warmCount() {
    return Object.values(data.projects).filter(
      (rec) => rec.state === 'ready' || rec.state === 'starting'
    ).length;
  }

  function pickLruEviction() {
    const candidates = Object.values(data.projects).filter((rec) => {
      const project = registry.get(rec.slug);
      return project && project.enabled && project.tier !== 'showcase' && !project.pinned && rec.state === 'ready';
    });
    candidates.sort((a, b) => (a.lastRequestAt || 0) - (b.lastRequestAt || 0));
    return candidates[0] || null;
  }

  function acquireLock(slug, ttlMs) {
    const dir = path.join(lockDir, slug);
    const ownerFile = path.join(dir, 'owner.json');
    try {
      fs.mkdirSync(dir);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let stale = false;
      try {
        const owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
        // A lock from a previous fleet process (including a container restart
        // that left PID 1 behind) is stale even if the PID is reused.
        if (owner.instanceId !== instanceId) stale = true;
        else if (owner.pid && !isPidAlive(owner.pid)) stale = true;
        else if (owner.at && Date.now() - owner.at > ttlMs) stale = true;
      } catch (readErr) {
        stale = true;
      }
      if (!stale) return false;
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, at: Date.now(), instanceId }));
    return true;
  }

  function releaseLock(slug) {
    fs.rmSync(path.join(lockDir, slug), { recursive: true, force: true });
  }

  function isLocked(slug) {
    return fs.existsSync(path.join(lockDir, slug));
  }

  function clearQueue() {
    data.queue = [];
    updatePositions();
    save();
  }

  save();

  return {
    get,
    all,
    set,
    setState,
    touch,
    enqueue,
    dequeue,
    removeFromQueue,
    updatePositions,
    warmCount,
    pickLruEviction,
    acquireLock,
    releaseLock,
    isLocked,
    clearQueue,
    save,
    get queue() {
      return data.queue;
    },
    snapshot() {
      return JSON.parse(JSON.stringify(data));
    },
  };
}

module.exports = { createStateStore };
