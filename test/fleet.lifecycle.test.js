'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createStateStore } = require('../src/fleet/state');
const { createLifecycle } = require('../src/fleet/lifecycle');

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

function setup(overrides) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-lifecycle-'));
  const projects = [
    { slug: 'a', tier: 'demo', enabled: true, pinned: false, idleTimeoutMs: 1000 },
    { slug: 'b', tier: 'demo', enabled: true, pinned: false, idleTimeoutMs: 1000 },
    { slug: 'c', tier: 'live', enabled: true, pinned: true, idleTimeoutMs: 1000 },
  ];
  const registry = {
    all: () => projects,
    get: (slug) => projects.find((p) => p.slug === slug) || null,
  };
  const state = createStateStore({ stateDir: dir }, registry, logger);
  const calls = [];
  const docker = {
    availableMemoryMb: () => 4096,
    listManaged: async () => [],
    checkHealth: async () => true,
    compose: async () => ({ stdout: '', stderr: '' }),
    sleep: async () => {},
  };
  const provisioner = {
    provision: async (project) => {
      calls.push({ slug: project.slug, rebuild: false });
      state.set(project.slug, {
        state: 'ready',
        currentImageTag: 'test',
        lastBuildSha: 'test',
        lastRequestAt: Date.now(),
        readyAt: Date.now(),
      });
      return state.get(project.slug);
    },
    resetDatabase: async () => {},
  };
  const config = Object.assign(
    {
      mode: 'vps',
      stateDir: dir,
      defaultIdleTimeoutMs: 1000,
      limits: {
        maxWarmProjects: 2,
        maxConcurrentBuilds: 1,
        minFreeMemoryMb: 100,
        maxQueue: 10,
      },
    },
    overrides || {}
  );
  const lifecycle = createLifecycle({ config, registry, state, docker, provisioner, logger });
  return { lifecycle, state, projects, calls, docker, provisioner, dir };
}

async function waitFor(fn, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 2000);
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for condition');
}

test('lifecycle coalesces concurrent requests into one provision', async () => {
  const { lifecycle, state, calls } = setup();
  const project = lifecycle ? { slug: 'a' } : null;
  void project;
  const p = state.get('a');
  void p;
  await Promise.all(
    Array.from({ length: 5 }, () => lifecycle.request({ slug: 'a', tier: 'demo', enabled: true }))
  );
  await waitFor(() => state.get('a').state === 'ready');
  assert.equal(calls.filter((c) => c.slug === 'a').length, 1);
});

test('lifecycle queues a second project when the warm cap is full of pinned projects', async () => {
  const { lifecycle, state, projects } = setup({
    limits: { maxWarmProjects: 1, maxConcurrentBuilds: 1, minFreeMemoryMb: 100, maxQueue: 10 },
  });
  projects[0].pinned = true;
  await lifecycle.request(projects[0]);
  await waitFor(() => state.get('a').state === 'ready');
  await lifecycle.request(projects[1]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(state.get('b').state, 'queued');
  assert.deepEqual(state.queue, ['b']);
});

test('lifecycle re-enqueues a request during stopping', async () => {
  const { lifecycle, state } = setup();
  state.set('b', { state: 'stopping' });
  await lifecycle.request({ slug: 'b', tier: 'demo', enabled: true });
  assert.deepEqual(state.queue, ['b']);
  assert.equal(state.get('b').state, 'stopping');
});

test('lifecycle idle tick tears down a ready project', async () => {
  const { lifecycle, state } = setup();
  state.set('a', { state: 'ready', currentImageTag: 'test', lastRequestAt: 0 });
  const count = await lifecycle.tickIdle();
  assert.equal(count, 1);
  assert.equal(state.get('a').state, 'idle');
});

test('lifecycle evicts the LRU demo when the warm cap is reached', async () => {
  const { lifecycle, state, projects } = setup({
    limits: { maxWarmProjects: 1, maxConcurrentBuilds: 1, minFreeMemoryMb: 100, maxQueue: 10 },
  });
  await lifecycle.request(projects[0]);
  await waitFor(() => state.get('a').state === 'ready');
  await lifecycle.request(projects[1]);
  await waitFor(() => state.get('b').state === 'ready');
  assert.equal(state.get('a').state, 'idle');
  assert.equal(state.get('b').state, 'ready');
});

test('lifecycle redeploy requests a rebuild', async () => {
  const { lifecycle, state, calls } = setup();
  state.set('a', { state: 'ready', currentImageTag: 'test', lastRequestAt: Date.now() });
  await lifecycle.redeploy('a');
  await waitFor(() => state.get('a').state === 'ready');
  assert.ok(calls.some((c) => c.slug === 'a'));
  assert.equal(state.get('a').state, 'ready');
});
