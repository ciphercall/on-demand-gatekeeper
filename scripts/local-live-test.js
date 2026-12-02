'use strict';

/**
 * Local real-stack test for Studio (a live project).
 *
 * Uses the existing studio-web/app:latest image and the studio postgres volume,
 * seeds the fleet state so no rebuild is needed, then proves the fleet can
 * start the real stack, run Prisma migrations, proxy, and tear it down.
 */

const { spawn, spawnSync } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');

const repo = path.resolve(__dirname, '..');
const studio = path.resolve('C:\\Users\\ciphe\\Documents\\GitHub\\studio-web');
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
  console.log(`[live-test] ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    req.on('timeout', () => req.destroy(new Error('request timed out')));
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

function gitSha() {
  const result = spawnSync('git', ['-C', studio, 'rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git rev-parse failed: ${result.stderr}`);
  return result.stdout.trim();
}

function seedState(sha) {
  const dir = path.join(repo, '.fleet-state');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'state.json');
  let state = { version: 1, projects: {}, queue: [], updatedAt: 0 };
  try {
    state = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    // fresh
  }
  if (!state.projects) state.projects = {};
  state.projects['studio-web'] = Object.assign({}, state.projects['studio-web'], {
    slug: 'studio-web',
    state: 'cold',
    message: 'Seeded for the local real-stack test.',
    currentImageTag: 'latest',
    lastBuildSha: sha,
    dbSeeded: true,
    lastRequestAt: null,
    readyAt: null,
    lastReadyAt: null,
    queuePosition: null,
  });
  fs.writeFileSync(file, JSON.stringify(state, null, 2));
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

async function projectStatus() {
  const res = await request({
    path: '/_fleet/projects/studio-web',
    headers: { 'x-admin-token': ADMIN_TOKEN },
  });
  if (res.status !== 200) throw new Error(`status ${res.status}: ${res.body}`);
  return JSON.parse(res.body);
}

async function main() {
  const sha = gitSha();
  log(`studio git sha ${sha}`);
  seedState(sha);
  startFleet();
  await waitFor(
    'fleet health',
    async () => (await request({ path: '/_fleet/healthz' })).status === 200,
    30000
  );
  log('fleet is listening');

  const cold = await request({ host: 'studio.local' });
  if (cold.status !== 503) throw new Error(`studio cold should be 503, got ${cold.status}`);
  log('studio cold request served the warming page');

  log('waiting for the real studio stack to become healthy');
  await waitFor(
    'studio ready',
    async () => (await request({ host: 'studio.local' })).status === 200,
    300000
  );
  const page = await request({ host: 'studio.local' });
  if (!page.body || page.body.length < 100) throw new Error('studio page body looks empty');
  log(`studio page served (${page.body.length} bytes)`);

  const status = await projectStatus();
  if (status.state !== 'ready') throw new Error(`studio state is ${status.state}`);
  if (status.currentImageTag !== 'latest') throw new Error(`unexpected image tag ${status.currentImageTag}`);
  log('studio status is ready and uses the existing image');

  const teardown = await request({
    path: '/_fleet/projects/studio-web/teardown',
    method: 'POST',
    headers: { 'x-admin-token': ADMIN_TOKEN },
  });
  if (teardown.status !== 200) throw new Error(`teardown failed ${teardown.status}: ${teardown.body}`);
  await waitFor(
    'studio idle',
    async () => {
      const next = await projectStatus();
      return next.state === 'idle' || next.state === 'cold';
    },
    30000
  );
  log('studio torn down cleanly');
  log('REAL-STACK STUDIO TEST PASSED');
}

async function cleanup() {
  await stopFleet();
  const result = spawnSync(
    'docker',
    [
      'compose',
      '-f',
      path.join(studio, 'deploy', 'docker-compose.yml'),
      '-f',
      path.join(studio, 'deploy', 'docker-compose.fleet.yml'),
      '--env-file',
      path.join(studio, 'deploy', '.env'),
      '-p',
      'studio-web',
      'down',
    ],
    { stdio: 'inherit' }
  );
  if (result.status !== 0) console.warn('[live-test] studio compose down returned a non-zero status');
}

main()
  .catch(async (err) => {
    console.error(`[live-test] FAILED: ${err.message}`);
    if (fleetLogs) {
      console.error('--- fleet log tail ---');
      console.error(fleetLogs.slice(-16000));
    }
    try {
      console.error(`--- studio status ---\n${JSON.stringify(await projectStatus(), null, 2)}`);
    } catch (statusErr) {
      // ignore
    }
    process.exitCode = 1;
  })
  .finally(async () => {
    await cleanup();
  });
