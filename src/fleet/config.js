'use strict';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return fallback;
  }
}

function readTrim(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch (err) {
    return '';
  }
}

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function bool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return value === '1' || value === 'true' || value === 'yes';
}

function parseJson(value, fallback) {
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch (err) {
    return fallback;
  }
}

function loadFleetConfig(env) {
  const e = env || process.env;
  const mode = e.FLEET_ENV || 'vps';
  const fleetFile = e.FLEET_CONFIG || path.join(REPO_ROOT, 'config', 'fleet.json');
  const file = readJson(fleetFile, {});
  const limits = file.limits || {};
  const defaults = file.defaults || {};
  const paths = file.paths || {};

  const local = mode === 'local';
  const workspaceRoot =
    e.FLEET_WORKSPACE_ROOT ||
    file.workspaceRoot ||
    (local ? 'C:\\Users\\ciphe\\Documents\\GitHub' : '/opt/github');
  const stateDir =
    e.FLEET_STATE_DIR || paths.state || (local ? path.join(REPO_ROOT, '.fleet-state') : '/opt/fleet/state');
  const secretsDir =
    e.FLEET_SECRETS_DIR ||
    paths.secrets ||
    (local ? path.join(REPO_ROOT, '.fleet-secrets') : '/opt/fleet/secrets');
  const logsDir =
    e.FLEET_LOGS_DIR || paths.logs || (local ? path.join(REPO_ROOT, '.fleet-logs') : '/opt/fleet/logs');
  const adminTokenFile = e.FLEET_ADMIN_TOKEN_FILE || (file.admin && file.admin.tokenFile) || '';
  const adminToken = e.FLEET_ADMIN_TOKEN || (adminTokenFile ? readTrim(adminTokenFile) : '');

  return {
    repoRoot: REPO_ROOT,
    mode,
    fleetFile,
    workspaceRoot,
    registryDir:
      e.FLEET_REGISTRY_DIR ||
      (local ? path.join(REPO_ROOT, 'config', 'projects.local') : path.join(REPO_ROOT, 'config', 'projects')),
    showcaseDir: e.FLEET_SHOWCASE_DIR || path.join(REPO_ROOT, 'showcase'),
    port: num(e.FLEET_PORT, (file.router && file.router.port) || 8010),
    legacyPorts: parseJson(e.FLEET_LEGACY_PORTS, (file.router && file.router.legacyPorts) || {}),
    legacyListeners: bool(e.FLEET_LEGACY_LISTENERS, false),
    adminToken,
    adminTokenFile,
    stateDir,
    secretsDir,
    logsDir,
    usagePath: e.FLEET_USAGE_PATH || paths.usage || path.join(stateDir, 'usage.json'),
    databases: file.databases || {},
    projectDefaults: defaults,
    limits: {
      maxWarmProjects: num(e.MAX_WARM_PROJECTS, limits.maxWarmProjects === undefined ? 5 : limits.maxWarmProjects),
      maxConcurrentBuilds: num(
        e.MAX_CONCURRENT_BUILDS,
        limits.maxConcurrentBuilds === undefined ? 1 : limits.maxConcurrentBuilds
      ),
      minFreeMemoryMb: num(e.MIN_FREE_MEMORY_MB, limits.minFreeMemoryMb === undefined ? 1536 : limits.minFreeMemoryMb),
      maxQueue: num(e.MAX_QUEUE, limits.maxQueue === undefined ? 20 : limits.maxQueue),
    },
    defaultIdleTimeoutMs: num(e.DEFAULT_IDLE_TIMEOUT_MS, defaults.idleTimeoutMs || 5 * 60 * 60 * 1000),
    defaultBuildTimeoutMs: num(e.DEFAULT_BUILD_TIMEOUT_MS, defaults.buildTimeoutMs || 15 * 60 * 1000),
    defaultHealthTimeoutMs: num(e.DEFAULT_HEALTH_TIMEOUT_MS, defaults.healthTimeoutMs || 3 * 60 * 1000),
    defaultStartTimeoutMs: num(e.DEFAULT_START_TIMEOUT_MS, defaults.startTimeoutMs || 5 * 60 * 1000),
    keepImageTags: num(e.KEEP_IMAGE_TAGS, defaults.keepImageTags || 2),
    skipGitReset: bool(e.SKIP_GIT_RESET, local),
    localDomainSuffix: e.FLEET_LOCAL_DOMAIN_SUFFIX || '.local',
    warmingHttpStatus: num(e.WARMING_HTTP_STATUS, 503),
    logLevel: e.LOG_LEVEL || 'info',
    githubTokenFile:
      e.GITHUB_TOKEN_FILE ||
      (file.github && file.github.tokenFile) ||
      '/opt/fleet/secrets/github-token',
    dockerBin: e.DOCKER_BIN || 'docker',
    gitBin: e.GIT_BIN || 'git',
  };
}

module.exports = { loadFleetConfig, REPO_ROOT, readJson, readTrim };
