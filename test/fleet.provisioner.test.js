'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createProvisioner } = require('../src/fleet/provisioner');

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

function makeProject(overrides) {
  return Object.assign(
    {
      slug: 'p',
      tier: 'demo',
      enabled: true,
      repo: { path: '/tmp/p', branch: 'main', manage: false, shaPath: '/tmp/p' },
      compose: {
        file: '/tmp/p/docker-compose.yml',
        envFile: '/tmp/p/.env',
        fleetOverride: '',
        projectName: 'p',
        service: 'app',
        cwd: '/tmp/p',
      },
      build: {
        strategy: 'on-sha-change',
        images: ['p/app'],
        imagePrefix: 'p',
      },
      env: { manage: true, template: '', file: '', generated: [], overrides: {} },
      health: {
        url: 'http://127.0.0.1:9999/health',
        expectStatus: 200,
        timeoutMs: 50,
        readyUrls: ['http://127.0.0.1:9999/'],
      },
      database: {
        mode: 'dedicated',
        engine: 'postgres',
        migrate: 'node migrate.js',
        seed: 'node seed.js',
        seedMode: 'if-empty',
        service: 'app',
      },
      resources: { memoryMb: 256, cpus: 0.5 },
    },
    overrides || {}
  );
}

function setup(overrides) {
  const records = {
    p: {
      state: 'cold',
      currentImageTag: null,
      lastBuildSha: null,
      dbSeeded: false,
      lastRequestAt: null,
    },
  };
  const state = {
    get: (slug) => records[slug],
    set: (slug, patch) => Object.assign(records[slug], patch),
    setState: (slug, next, message) => {
      records[slug].state = next;
      if (message) records[slug].message = message;
    },
    acquireLock: () => true,
    releaseLock: () => {},
  };
  const calls = [];
  let imageExists = false;
  let healthStatus = 200;
  let gitSha = 'abc123';
  const statusByUrl = new Map();
  const realNow = Date.now;
  let virtualNow = null;
  const docker = {
    run: async (cmd) => {
      if (cmd === 'git') return { stdout: `${gitSha}\n`, stderr: '' };
      return { stdout: '', stderr: '' };
    },
    compose: async (project, sub, extra, opts) => {
      calls.push({ sub, extra: extra || [], tag: opts && opts.imageTag });
      return { stdout: sub === 'logs' ? 'log tail' : '', stderr: '' };
    },
    imageExists: async () => imageExists,
    httpStatus: async (url) => (statusByUrl.has(url) ? statusByUrl.get(url) : healthStatus),
    sleep: async (ms) => {
      if (virtualNow !== null) virtualNow += ms || 0;
    },
    pruneProjectImages: async () => {},
    ensureSharedService: async () => {},
  };
  const secrets = {
    renderEnv: async () => ({ changed: true }),
    getSecret: () => 'secret',
    interpolate: (value) => value,
  };
  const config = {
    skipGitReset: true,
    gitBin: 'git',
    dockerBin: 'docker',
    defaultBuildTimeoutMs: 1000,
    defaultStartTimeoutMs: 1000,
    defaultHealthTimeoutMs: 100,
    keepImageTags: 2,
    databases: {},
  };
  const provisioner = createProvisioner({ config, registry: {}, state, docker, secrets, logger });
  return {
    provisioner,
    records,
    calls,
    setImageExists: (value) => {
      imageExists = value;
    },
    setHealth: (value) => {
      healthStatus = value;
    },
    setUrlStatus: (url, value) => {
      statusByUrl.set(url, value);
    },
    useVirtualClock: () => {
      virtualNow = realNow();
      Date.now = () => virtualNow;
    },
    restoreClock: () => {
      virtualNow = null;
      Date.now = realNow;
    },
    setSha: (value) => {
      gitSha = value;
    },
  };
}

test('provisioner builds, starts, migrates, seeds, and becomes ready', async () => {
  const h = setup();
  await h.provisioner.provision(makeProject(), {});
  assert.equal(h.records.p.state, 'ready');
  assert.equal(h.records.p.lastBuildSha, 'abc123');
  assert.equal(h.records.p.currentImageTag, 'abc123');
  assert.equal(h.records.p.dbSeeded, true);
  const subs = h.calls.map((c) => c.sub);
  assert.ok(subs.includes('build'));
  assert.ok(subs.includes('up'));
  assert.ok(subs.filter((s) => s === 'exec').length >= 2);
  const buildIndex = subs.indexOf('build');
  const upIndex = subs.indexOf('up');
  assert.ok(buildIndex < upIndex);
});

test('provisioner reuses the image when the SHA is unchanged', async () => {
  const h = setup();
  h.setImageExists(true);
  h.records.p.currentImageTag = 'abc123';
  h.records.p.lastBuildSha = 'abc123';
  h.records.p.dbSeeded = true;
  await h.provisioner.provision(makeProject(), {});
  const subs = h.calls.map((c) => c.sub);
  assert.equal(subs.includes('build'), false);
  assert.ok(subs.includes('up'));
  const up = h.calls.find((c) => c.sub === 'up');
  assert.equal(up.tag, 'abc123');
  assert.equal(h.calls.filter((c) => c.sub === 'exec').length, 1, 'migrate runs, seed is skipped');
});

test('provisioner rolls back to the previous image when health fails', async () => {
  const h = setup();
  h.setImageExists(false);
  h.setHealth(500);
  h.setSha('newsha');
  h.records.p.currentImageTag = 'oldsha';
  h.records.p.lastBuildSha = 'oldsha';
  await assert.rejects(h.provisioner.provision(makeProject(), {}));
  assert.equal(h.records.p.state, 'error');
  const rollbackUps = h.calls.filter((c) => c.sub === 'up' && c.tag === 'oldsha');
  assert.ok(rollbackUps.length >= 1, 'rollback starts the previous tag');
});

test('provisioner becomes ready with a warning when an auxiliary route is unreachable', async () => {
  const h = setup();
  const warningUrl = 'http://127.0.0.1:9998/';
  h.setUrlStatus(warningUrl, 0);
  h.useVirtualClock();
  try {
    const project = makeProject({
      health: {
        url: 'http://127.0.0.1:9999/health',
        expectStatus: 200,
        timeoutMs: 50,
        readyUrls: ['http://127.0.0.1:9999/'],
        warningUrls: [warningUrl],
      },
    });
    await h.provisioner.provision(project, {});
    assert.equal(h.records.p.state, 'ready');
    assert.ok(Array.isArray(h.records.p.warnings));
    assert.equal(h.records.p.warnings.length, 1);
    assert.ok(h.records.p.warnings[0].includes(warningUrl));
    assert.equal(h.records.p.lastError, null);
    assert.equal(h.records.p.message, 'Ready with warnings: 1 auxiliary route(s) unreachable');
    const rollbackUps = h.calls.filter((c) => c.sub === 'up' && c.tag === null);
    assert.equal(rollbackUps.length, 0, 'no rollback up-call with the previous (null) tag');
  } finally {
    h.restoreClock();
  }
});

test('provisioner records no warnings when auxiliary routes are reachable', async () => {
  const h = setup();
  const warningUrl = 'http://127.0.0.1:9998/';
  h.setUrlStatus(warningUrl, 200);
  const project = makeProject({
    health: {
      url: 'http://127.0.0.1:9999/health',
      expectStatus: 200,
      timeoutMs: 50,
      readyUrls: ['http://127.0.0.1:9999/'],
      warningUrls: [warningUrl],
    },
  });
  await h.provisioner.provision(project, {});
  assert.equal(h.records.p.state, 'ready');
  assert.equal(h.records.p.warnings, null);
  assert.equal(h.records.p.message, 'Ready');
  assert.equal(h.records.p.lastError, null);
});

test('provisioner fails the deploy when a readyUrl is unreachable', async () => {
  const h = setup();
  const readyUrl = 'http://127.0.0.1:9999/';
  h.setUrlStatus(readyUrl, 0);
  h.setSha('newsha');
  h.records.p.currentImageTag = 'oldsha';
  h.records.p.lastBuildSha = 'oldsha';
  h.useVirtualClock();
  try {
    await assert.rejects(h.provisioner.provision(makeProject(), {}), (err) => {
      assert.ok(err.message.includes(`route did not become reachable: ${readyUrl}`));
      assert.ok(err.message.includes('(last status 0)'));
      return true;
    });
    assert.equal(h.records.p.state, 'error');
    assert.ok(h.records.p.lastError.includes(`route did not become reachable: ${readyUrl}`));
    const rollbackUps = h.calls.filter((c) => c.sub === 'up' && c.tag === 'oldsha');
    assert.ok(rollbackUps.length >= 1, 'rollback starts the previous tag after a readyUrl failure');
  } finally {
    h.restoreClock();
  }
});

test('provisioner honours a never-build strategy', async () => {
  const h = setup();
  h.setImageExists(true);
  h.records.p.currentImageTag = 'abc123';
  h.records.p.lastBuildSha = 'abc123';
  h.records.p.dbSeeded = true;
  await h.provisioner.provision(makeProject({ build: { strategy: 'never', images: ['p/app'], imagePrefix: 'p' } }), {});
  assert.equal(h.calls.some((c) => c.sub === 'build'), false);
});
