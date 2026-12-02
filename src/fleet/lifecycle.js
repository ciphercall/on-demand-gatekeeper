'use strict';

const fs = require('fs');

function createLifecycle(options) {
  const { config, registry, state, docker, provisioner, logger } = options;
  const log = logger || console;
  const inFlight = new Map();
  const rebuildSet = new Set();
  const stampSeen = new Map();
  const startedAt = Date.now();
  let pumping = false;
  let idleTimer = null;
  let stampTimer = null;

  function touch(slug) {
    state.touch(slug);
  }

  async function request(project) {
    if (!project || !project.enabled || project.tier === 'showcase') {
      return state.get(project.slug);
    }
    const rec = state.get(project.slug);
    state.touch(project.slug);
    if (!rec) return null;
    if (rec.state === 'ready') return rec;
    if (inFlight.has(project.slug)) return inFlight.get(project.slug);
    if (rec.state === 'queued') return rec;
    if (rec.state === 'stopping') {
      state.enqueue(project.slug);
      return rec;
    }
    if (state.queue.length >= config.limits.maxQueue) {
      state.set(project.slug, { message: 'Queue is full. Try again shortly.' });
      throw new Error('queue is full');
    }
    state.enqueue(project.slug);
    state.setState(project.slug, 'queued', `Queued at position ${state.queue.length}.`);
    pump();
    return state.get(project.slug);
  }

  async function ensureCapacity(project) {
    if (state.warmCount() < config.limits.maxWarmProjects) {
      if (docker.availableMemoryMb() >= config.limits.minFreeMemoryMb) return true;
      const victim = state.pickLruEviction();
      if (!victim) return false;
      await teardown(victim.slug, 'Evicted to free memory.');
      return true;
    }
    const victim = state.pickLruEviction();
    if (!victim) return false;
    await teardown(victim.slug, 'Evicted to free a warm slot.');
    return true;
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (state.queue.length) {
        const slug = state.queue[0];
        const project = registry.get(slug);
        if (!project || !project.enabled || project.tier === 'showcase') {
          state.dequeue();
          continue;
        }
        if (inFlight.has(slug)) {
          await inFlight.get(slug).catch(() => {});
          continue;
        }
        const capacity = await ensureCapacity(project);
        if (!capacity) break;
        state.dequeue();
        state.setState(slug, 'provisioning', 'Starting provisioning...');
        const rebuild = rebuildSet.delete(slug);
        const promise = provisioner
          .provision(project, { rebuild })
          .catch((err) => {
            log.error(`[lifecycle] provision failed for ${slug}: ${err.message}`);
            const rec = state.get(slug);
            if (rec && ['provisioning', 'building', 'starting'].includes(rec.state)) {
              state.setState(slug, 'error', `Deploy failed: ${err.message}`);
            }
            return null;
          })
          .finally(() => {
            inFlight.delete(slug);
          });
        inFlight.set(slug, promise);
        await promise;
      }
    } finally {
      pumping = false;
    }
  }

  async function teardown(slug, message) {
    const project = registry.get(slug);
    if (!project) return;
    const rec = state.get(slug);
    if (!rec) return;
    if (rec.state === 'cold' || rec.state === 'idle' || rec.state === 'showcase') {
      state.setState(slug, 'idle', message || 'Waiting for first request.');
      return;
    }
    state.setState(slug, 'stopping', message || 'Stopping containers...');
    try {
      await docker.compose(project, 'down', [], { timeoutMs: 120000 });
    } catch (err) {
      log.warn(`[lifecycle] teardown failed for ${slug}: ${err.message}`);
    }
    state.set(slug, {
      state: 'idle',
      message: 'Waiting for first request.',
      readyAt: null,
      lastReadyAt: null,
      lastRequestAt: null,
      queuePosition: null,
    });
    pump();
  }

  async function redeploy(slug) {
    const project = registry.get(slug);
    if (!project) throw new Error('unknown project');
    const rec = state.get(slug);
    if (rec && (rec.state === 'ready' || rec.state === 'starting')) {
      await teardown(slug, 'Redeploying — stopping old containers...');
    }
    rebuildSet.add(slug);
    state.enqueue(slug);
    state.setState(slug, 'queued', `Queued at position ${state.queue.length}.`);
    pump();
    return state.get(slug);
  }

  async function resetDb(slug) {
    const project = registry.get(slug);
    if (!project) throw new Error('unknown project');
    await provisioner.resetDatabase(project);
    await redeploy(slug);
    return state.get(slug);
  }

  async function tickIdle() {
    let count = 0;
    for (const project of registry.all()) {
      if (!project.enabled || project.tier === 'showcase') continue;
      const rec = state.get(project.slug);
      if (!rec || rec.state !== 'ready') continue;
      if (rec.lastRequestAt === null || rec.lastRequestAt === undefined) continue;
      if (Date.now() - rec.lastRequestAt >= project.idleTimeoutMs) {
        count += 1;
        await teardown(project.slug, 'Idle timeout reached — tearing down.');
      }
    }
    return count;
  }

  async function checkStamps() {
    for (const project of registry.all()) {
      if (!project.enabled || project.tier === 'showcase' || !project.rebuildStamp) continue;
      let mtime = 0;
      try {
        mtime = fs.statSync(project.rebuildStamp).mtimeMs;
      } catch (err) {
        continue;
      }
      if (!stampSeen.has(project.slug)) {
        stampSeen.set(project.slug, mtime);
        continue;
      }
      if (mtime <= stampSeen.get(project.slug)) continue;
      const rec = state.get(project.slug);
      if (!rec || (rec.state !== 'ready' && rec.state !== 'idle' && rec.state !== 'error')) continue;
      if (inFlight.has(project.slug)) continue;
      stampSeen.set(project.slug, mtime);
      redeploy(project.slug).catch((err) => log.warn(`[lifecycle] stamp redeploy failed: ${err.message}`));
    }
  }

  async function reconcile() {
    const managed = await docker.listManaged();
    const runningSlugs = new Set(managed.filter((row) => row.state === 'running').map((row) => row.slug));
    for (const project of registry.all()) {
      if (project.tier === 'showcase') {
        state.setState(project.slug, 'showcase', 'Static showcase page.');
        continue;
      }
      const rec = state.get(project.slug);
      if (!rec) continue;
      if (runningSlugs.has(project.slug)) {
        const healthy = await docker.checkHealth(
          project.health.url,
          project.health.expectStatus,
          5000
        );
        if (healthy) {
          state.set(project.slug, {
            state: 'ready',
            message: 'Ready (reconciled after restart)',
            readyAt: rec.readyAt || Date.now(),
            lastReadyAt: Date.now(),
            lastRequestAt: Date.now(),
          });
        } else {
          state.set(project.slug, {
            state: 'error',
            message: 'Containers are running but the health check failed.',
            lastError: 'health check failed during reconciliation',
          });
        }
      } else if (['ready', 'starting', 'building', 'provisioning', 'stopping', 'queued'].includes(rec.state)) {
        state.set(project.slug, {
          state: rec.currentImageTag ? 'idle' : 'cold',
          message: 'Containers are not running. Waiting for first request.',
          readyAt: null,
          lastReadyAt: null,
          lastRequestAt: null,
        });
      }
    }
    pump();
  }

  function projectStatus(project) {
    const rec = state.get(project.slug) || {};
    return {
      slug: project.slug,
      name: project.name,
      tier: project.tier,
      enabled: project.enabled,
      pinned: project.pinned,
      hostnames: project.hostnames,
      routes: project.routes,
      publicUrl: project.publicUrl,
      state: rec.state,
      message: rec.message,
      queuePosition: rec.queuePosition,
      readyAt: rec.readyAt,
      lastReadyAt: rec.lastReadyAt,
      lastRequestAt: rec.lastRequestAt,
      lastProvisionedAt: rec.lastProvisionedAt,
      lastBuildSha: rec.lastBuildSha,
      currentImageTag: rec.currentImageTag,
      previousImageTag: rec.previousImageTag,
      lastError: rec.lastError,
      dbReady: rec.dbReady,
      dbSeeded: rec.dbSeeded,
      resources: project.resources,
      database: {
        mode: project.database.mode,
        engine: project.database.engine,
        name: project.database.name,
      },
      estimatedBuildSeconds: project.estimatedBuildSeconds,
      idleTimeoutMs: project.idleTimeoutMs,
      showcase: project.showcase
        ? { kind: project.showcase.kind, summary: project.showcase.summary }
        : null,
    };
  }

  function status() {
    return {
      mode: config.mode,
      port: config.port,
      uptimeMs: Date.now() - startedAt,
      projects: registry.all().map(projectStatus),
      queue: state.queue.slice(),
      warmCount: state.warmCount(),
      maxWarmProjects: config.limits.maxWarmProjects,
      builds: Array.from(inFlight.keys()),
      memory: {
        availableMb: docker.availableMemoryMb(),
        minFreeMb: config.limits.minFreeMemoryMb,
      },
      limits: config.limits,
    };
  }

  async function waitForState(slug, states, timeoutMs) {
    const deadline = Date.now() + (timeoutMs || 300000);
    while (Date.now() < deadline) {
      const rec = state.get(slug);
      if (rec && states.includes(rec.state)) return rec;
      await docker.sleep(500);
    }
    throw new Error(`timed out waiting for ${slug} to reach ${states.join('|')}`);
  }

  async function start() {
    await reconcile();
    idleTimer = setInterval(() => {
      tickIdle().catch((err) => log.warn(`[lifecycle] idle tick failed: ${err.message}`));
    }, 15000);
    if (idleTimer.unref) idleTimer.unref();
    stampTimer = setInterval(() => {
      checkStamps().catch((err) => log.warn(`[lifecycle] stamp check failed: ${err.message}`));
    }, 30000);
    if (stampTimer.unref) stampTimer.unref();
  }

  function stop() {
    if (idleTimer) clearInterval(idleTimer);
    if (stampTimer) clearInterval(stampTimer);
    idleTimer = null;
    stampTimer = null;
  }

  return {
    request,
    pump,
    teardown,
    redeploy,
    resetDb,
    tickIdle,
    checkStamps,
    reconcile,
    projectStatus,
    status,
    waitForState,
    touch,
    start,
    stop,
  };
}

module.exports = { createLifecycle };
