'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createRegistry } = require('../src/fleet/registry');

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-registry-'));
}

function writeProject(dir, project) {
  fs.writeFileSync(path.join(dir, `${project.slug}.json`), JSON.stringify(project, null, 2));
}

function baseProject(overrides) {
  return Object.assign(
    {
      slug: 'alpha',
      name: 'Alpha',
      tier: 'demo',
      enabled: true,
      hostnames: ['alpha.test'],
      routes: [{ hostname: 'alpha.test', upstreamPort: 8100 }],
      repo: { path: 'alpha' },
      compose: { file: 'docker-compose.yml' },
      health: { url: 'http://127.0.0.1:8100/health' },
      database: { mode: 'dedicated' },
    },
    overrides || {}
  );
}

function config(dir, overrides) {
  return Object.assign(
    {
      mode: 'vps',
      workspaceRoot: '/opt/github',
      registryDir: dir,
      projectDefaults: {},
      defaultIdleTimeoutMs: 1000,
      localDomainSuffix: '.local',
    },
    overrides || {}
  );
}

test('registry loads projects and indexes hosts', () => {
  const dir = tempDir();
  writeProject(dir, baseProject());
  writeProject(
    dir,
    baseProject({
      slug: 'beta',
      name: 'Beta',
      tier: 'showcase',
      hostnames: ['beta.test'],
      routes: [],
      showcase: { kind: 'mobile', summary: 'Beta' },
      compose: undefined,
      health: undefined,
    })
  );
  const registry = createRegistry(config(dir), logger);
  assert.equal(registry.all().length, 2);
  assert.equal(registry.get('alpha').name, 'Alpha');
  assert.equal(registry.byHost('alpha.test').slug, 'alpha');
  assert.equal(registry.byHost('alpha.test:443').slug, 'alpha');
  assert.equal(registry.byHost('beta.test').slug, 'beta');
  assert.equal(registry.get('beta').routes.length, 0);
  assert.equal(registry.byHost('unknown.test'), null);
});

test('registry rejects duplicate hostnames and ports', () => {
  const dir = tempDir();
  writeProject(dir, baseProject());
  writeProject(dir, baseProject({ slug: 'duplicate', hostnames: ['alpha.test'], routes: [{ hostname: 'alpha.test', upstreamPort: 8101 }] }));
  assert.throws(() => createRegistry(config(dir), logger), /validation failed|already used|hostname/i);
});

test('registry rejects reserved ports', () => {
  const dir = tempDir();
  writeProject(
    dir,
    baseProject({ routes: [{ hostname: 'alpha.test', upstreamPort: 8030 }] })
  );
  assert.throws(() => createRegistry(config(dir), logger), /reserved port|validation failed/i);
});

test('registry allows disabled projects without compose', () => {
  const dir = tempDir();
  writeProject(
    dir,
    baseProject({
      slug: 'disabled',
      enabled: false,
      hostnames: ['disabled.test'],
      routes: [{ hostname: 'disabled.test', upstreamPort: 8102 }],
      compose: undefined,
      health: undefined,
    })
  );
  const registry = createRegistry(config(dir), logger);
  assert.equal(registry.get('disabled').enabled, false);
  assert.equal(registry.get('disabled').compose, null);
});

test('registry resolves local domain suffixes', () => {
  const dir = tempDir();
  writeProject(dir, baseProject());
  const registry = createRegistry(config(dir, { mode: 'local' }), logger);
  assert.equal(registry.byHost('alpha.local').slug, 'alpha');
  assert.equal(registry.byHost('alpha.local:8010').slug, 'alpha');
});
