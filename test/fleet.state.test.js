'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createStateStore } = require('../src/fleet/state');

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-state-'));
  const projects = [
    { slug: 'a', tier: 'demo', enabled: true, pinned: false },
    { slug: 'b', tier: 'demo', enabled: true, pinned: false },
    { slug: 'c', tier: 'live', enabled: true, pinned: true },
    { slug: 's', tier: 'showcase', enabled: true, pinned: false },
  ];
  const registry = {
    all: () => projects,
    get: (slug) => projects.find((p) => p.slug === slug) || null,
  };
  const state = createStateStore({ stateDir: dir }, registry, logger);
  return { state, dir, projects };
}

test('state defaults and transitions', () => {
  const { state } = setup();
  assert.equal(state.get('a').state, 'cold');
  assert.equal(state.get('s').state, 'showcase');
  state.setState('a', 'ready', 'Ready');
  assert.equal(state.get('a').state, 'ready');
  assert.equal(state.warmCount(), 1);
});

test('state queue positions and warm count', () => {
  const { state } = setup();
  state.enqueue('a');
  state.enqueue('b');
  assert.equal(state.get('a').queuePosition, 1);
  assert.equal(state.get('b').queuePosition, 2);
  assert.deepEqual(state.queue, ['a', 'b']);
  state.dequeue();
  assert.equal(state.get('a').queuePosition, null);
  assert.equal(state.get('b').queuePosition, 1);
});

test('state LRU eviction prefers oldest non-pinned ready project', () => {
  const { state } = setup();
  state.set('a', { state: 'ready', lastRequestAt: 100 });
  state.set('b', { state: 'ready', lastRequestAt: 200 });
  const victim = state.pickLruEviction();
  assert.equal(victim.slug, 'a');
});

test('state never evicts a pinned project', () => {
  const { state } = setup();
  state.set('c', { state: 'ready', lastRequestAt: 100 });
  assert.equal(state.pickLruEviction(), null);
});

test('state locks are exclusive and releasable', () => {
  const { state } = setup();
  assert.equal(state.acquireLock('a', 60000), true);
  assert.equal(state.acquireLock('a', 60000), false);
  assert.equal(state.isLocked('a'), true);
  state.releaseLock('a');
  assert.equal(state.isLocked('a'), false);
  assert.equal(state.acquireLock('a', 60000), true);
  state.releaseLock('a');
});

test('state creates a record for a project added after startup', () => {
  const { state, projects } = setup();
  projects.push({ slug: 'new', tier: 'demo', enabled: true, pinned: false });
  assert.equal(state.get('new').state, 'cold');
});
