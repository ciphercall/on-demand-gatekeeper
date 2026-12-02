'use strict';

/**
 * Local fleet integration test.
 *
 * Brings up the shared Postgres, starts the fleet gatekeeper against the local
 * registry, and proves cold start, build, migrate/seed, proxy, teardown,
 * data persistence, showcase, admin auth, SSE, and idle teardown.
 *
 * Prerequisites: Docker Desktop running. Run with `npm run local:test`.
 */

const { spawn, spawnSync } = require('child_process');
const http = require('http');
const path = require('path');

const repo = path.resolve(__dirname, '..');
const ADMIN_TOKEN = 'local-test-token';
const PORT = 8010;
const childEnv = Object.assign({}, process.env, {
  FLEET_ENV: 'local',
  FLEET_WORKSPACE_ROOT: 'C:\\Users\\ciphe\\Documents\\GitHub',
  FLEET_REGISTRY_DIR: path.join(repo, 'config', 'projects.local'),
  FLEET_STATE_DIR: path.join(repo, '.fleet-state'),
  FLEET_SECRETS_DIR: path.join(repo, '.fleet-secrets'),
  FLEET_LOGS_DIR: path.join(repo, '.fleet-logs'),
  FLEET_PORT: String(PORT),
  FLEET_ADMIN_TOKEN: ADMIN_TOKEN,
  FLEET_LOCAL_DOMAIN_SUFFIX: '.local',
  MAX_WARM_PROJECTS: '5',
  LOG_LEVEL: 'debug',
});

let fleetLogs = '';
let child = null;

function log(message) {
  console.log(`[local-test] ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function run(cmd, args, options) {
  const result = spawnSync(cmd, args, Object.assign({ cwd: repo, env: childEnv, stdio: 'inherit' }, options || {}));
  if (result.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed with ${result.status}`);
}

function request(options) {
  const opts = options || {};
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: PORT,
        path: opts.path || '/',
        method: opts.method || 'GET',
        headers: Object.assign({ Host: opts.host || 'localhost' }, opts.headers || {}),
        timeout: opts.timeoutMs || 30000,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('request timed out'));
    });
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function waitFor(label, fn, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(1000);
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

async function waitForStatus(host, expected, timeoutMs) {
  return waitFor(
    `${host} -> ${expected}`,
    async () => {
      const res = await request({ host });
      return res.status === expected ? res : false;
    },
    timeoutMs
  );
}

async function waitForPostgres() {
  await waitFor(
    'fleet-postgres ready',
    () => {
      const result = spawnSync('docker', ['exec', 'fleet-postgres', 'pg_isready', '-U', 'postgres'], {
        stdio: 'ignore',
      });
      return result.status === 0;
    },
    90000
  );
}

function startFleet() {
  child = spawn(process.execPath, ['src/fleet-server.js'], {
    cwd: repo,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (data) => {
    fleetLogs += data.toString();
  });
  child.stderr.on('data', (data) => {
    fleetLogs += data.toString();
  });
}

async function stopFleet() {
  if (!child) return;
  child.kill('SIGTERM');
  await sleep(1000);
  try {
    child.kill();
  } catch (err) {
    // already stopped
  }
  child = null;
}

async function projectStatus(slug) {
  const res = await request({
    path: `/_fleet/projects/${slug}`,
    headers: { 'x-admin-token': ADMIN_TOKEN },
  });
  if (res.status !== 200) throw new Error(`status ${res.status}: ${res.body}`);
  return JSON.parse(res.body);
}

async function sseFirstEvent(host) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port: PORT,
        path: '/_fleet/events',
        headers: { Host: host },
        timeout: 5000,
      },
      (res) => {
        if (res.statusCode !== 200) {
          reject(new Error(`SSE status ${res.statusCode}`));
          res.resume();
          return;
        }
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
          if (body.includes('event: state') && body.includes('data:')) {
            res.destroy();
            resolve(body);
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('SSE timed out'));
    });
  });
}

async function main() {
  log('preparing database env');
  run(process.execPath, ['scripts/init-fleet-db.js']);
  log('starting fleet-postgres');
  run('docker', ['compose', '-f', 'deploy/fleet-db.compose.yml', '--env-file', 'deploy/fleet-db.env', 'up', '-d', 'fleet-postgres']);
  await waitForPostgres();

  log('starting fleet gatekeeper');
  startFleet();
  await waitFor('fleet health', async () => {
    const res = await request({ path: '/_fleet/healthz', host: 'localhost' });
    return res.status === 200;
  }, 30000);
  log('fleet is listening');

  const registry = await request({ path: '/_fleet/registry' });
  const registryBody = JSON.parse(registry.body);
  if (registry.status !== 200 || registryBody.projects.length < 7) {
    throw new Error(`unexpected registry: ${registry.status} ${registry.body.slice(0, 200)}`);
  }
  log(`registry has ${registryBody.projects.length} projects`);

  const unknown = await request({ host: 'unknown.local' });
  if (unknown.status !== 404) throw new Error(`unknown host should be 404, got ${unknown.status}`);
  log('unknown host returns 404');

  const nodeCold = await request({ host: 'sample-node.local' });
  if (nodeCold.status !== 503) throw new Error(`sample-node cold should be 503, got ${nodeCold.status}`);
  if (!nodeCold.body.includes('Sample Node Fixture')) throw new Error('warming page missing project name');
  log('sample-node cold request served the warming page');

  log('waiting for sample-node to build and become ready (this can take a minute)');
  await waitForStatus('sample-node.local', 200, 300000);
  const firstCount = JSON.parse((await request({ host: 'sample-node.local', path: '/count' })).body);
  if (firstCount.count < 1) throw new Error('sample-node seed did not insert a row');
  log(`sample-node ready; seed count=${firstCount.count}`);

  const inserted = JSON.parse(
    (await request({ host: 'sample-node.local', path: '/insert', method: 'POST' })).body
  );
  if (inserted.count <= firstCount.count) throw new Error('insert did not increase the row count');
  log(`inserted a row; count=${inserted.count}`);

  const teardown = await request({
    path: '/_fleet/projects/sample-node/teardown',
    method: 'POST',
    headers: { 'x-admin-token': ADMIN_TOKEN },
  });
  if (teardown.status !== 200) throw new Error(`teardown failed: ${teardown.status} ${teardown.body}`);
  await waitFor('sample-node idle after teardown', async () => {
    const status = await projectStatus('sample-node');
    return status.state === 'idle' || status.state === 'cold';
  }, 30000);
  log('sample-node torn down');

  await waitForStatus('sample-node.local', 200, 120000);
  const secondCount = JSON.parse((await request({ host: 'sample-node.local', path: '/count' })).body);
  if (secondCount.count < inserted.count) {
    throw new Error(`database data was lost across teardown: ${secondCount.count} < ${inserted.count}`);
  }
  log(`sample-node woke again; database count preserved at ${secondCount.count}`);

  const staticCold = await request({ host: 'sample-static.local' });
  if (staticCold.status !== 503) throw new Error(`sample-static cold should be 503, got ${staticCold.status}`);
  await waitForStatus('sample-static.local', 200, 120000);
  const staticReady = await request({ host: 'sample-static.local' });
  if (!staticReady.body.includes('sample-static fixture')) throw new Error('sample-static body mismatch');
  log('sample-static woke and served its page');

  const showcase = await request({ host: 'sample-showcase.local' });
  if (showcase.status !== 200 || !showcase.body.includes('Sample Showcase Fixture')) {
    throw new Error(`showcase page failed: ${showcase.status}`);
  }
  log('showcase page served');

  const unauth = await request({ path: '/_fleet/status' });
  if (unauth.status !== 403) throw new Error(`admin status without token should be 403, got ${unauth.status}`);
  const auth = await request({ path: '/_fleet/status', headers: { 'x-admin-token': ADMIN_TOKEN } });
  if (auth.status !== 200) throw new Error(`admin status with token failed: ${auth.status}`);
  log('admin auth works');

  const sse = await sseFirstEvent('sample-static.local');
  if (!sse.includes('event: state')) throw new Error('SSE did not emit a state event');
  log('SSE emits state events');

  log('waiting for sample-static idle timeout');
  await waitFor('sample-static idle', async () => {
    const status = await projectStatus('sample-static');
    return status.state === 'idle' || status.state === 'cold';
  }, 45000);
  log('sample-static idle teardown works');

  log('ALL LOCAL FLEET CHECKS PASSED');
}

async function cleanup() {
  await stopFleet();
  try {
    run('docker', ['compose', '-f', 'test/fixtures/sample-node/docker-compose.yml', '-p', 'sample-node', 'down']);
  } catch (err) {
    // ignore
  }
  try {
    run('docker', ['compose', '-f', 'test/fixtures/sample-static/docker-compose.yml', '-p', 'sample-static', 'down']);
  } catch (err) {
    // ignore
  }
  try {
    run('docker', ['compose', '-f', 'deploy/fleet-db.compose.yml', '--env-file', 'deploy/fleet-db.env', 'down']);
  } catch (err) {
    // ignore
  }
}

main()
  .catch(async (err) => {
    console.error(`[local-test] FAILED: ${err.message}`);
    if (fleetLogs) {
      console.error('--- fleet log tail ---');
      console.error(fleetLogs.slice(-12000));
    }
    try {
      const status = await projectStatus('sample-node');
      console.error(`--- sample-node status ---\n${JSON.stringify(status, null, 2)}`);
    } catch (statusErr) {
      // ignore
    }
    process.exitCode = 1;
  })
  .finally(async () => {
    await cleanup();
  });
