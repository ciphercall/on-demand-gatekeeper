'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createDocker(config, logger) {
  const log = logger || console;

  function run(cmd, args, opts) {
    const options = opts || {};
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(cmd, args, {
          cwd: options.cwd,
          env: options.env || process.env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (err) {
        reject(err);
        return;
      }
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = options.timeoutMs
        ? setTimeout(() => {
            timedOut = true;
            try {
              child.kill();
            } catch (err) {
              // ignore
            }
          }, options.timeoutMs)
        : null;
      child.stdout.on('data', (chunk) => {
        if (stdout.length < 2_000_000) stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        if (stderr.length < 2_000_000) stderr += chunk;
      });
      child.on('error', (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        if (timer) clearTimeout(timer);
        if (timedOut) {
          reject(new Error(`${cmd} ${args.join(' ')} timed out after ${options.timeoutMs}ms`));
          return;
        }
        if (code === 0) resolve({ stdout, stderr, code });
        else {
          const tail = (stderr || stdout || '').trim().slice(-4000);
          reject(new Error(`${cmd} ${args.join(' ')} exited ${code}${tail ? `: ${tail}` : ''}`));
        }
      });
    });
  }

  function composeArgs(project, subcommand, extra) {
    const args = ['compose', '-f', project.compose.file];
    if (project.compose.fleetOverride && fs.existsSync(project.compose.fleetOverride)) {
      args.push('-f', project.compose.fleetOverride);
    }
    if (project.compose.overrideFile && fs.existsSync(project.compose.overrideFile)) {
      args.push('-f', project.compose.overrideFile);
    }
    args.push('--env-file', project.compose.envFile, '-p', project.compose.projectName);
    args.push(subcommand);
    if (extra && extra.length) args.push(...extra);
    return args;
  }

  function composeEnv(project, opts) {
    const o = opts || {};
    return Object.assign(
      {},
      process.env,
      project.env ? project.env.overrides : {},
      {
        WEB_PORT: String(project.routes[0] ? project.routes[0].upstreamPort : 80),
        FRONTEND_PORT: String(project.routes[0] ? project.routes[0].upstreamPort : 80),
        WEB_BIND: '127.0.0.1',
        FLEET_PROJECT: project.slug,
        FLEET_IMAGE_PREFIX: project.build.imagePrefix,
        FLEET_IMAGE_TAG: o.imageTag || 'latest',
        GIT_SHA: o.gitSha || o.imageTag || 'unknown',
      },
      o.env || {}
    );
  }

  function compose(project, subcommand, extra, opts) {
    const o = opts || {};
    return run(config.dockerBin, composeArgs(project, subcommand, extra), {
      cwd: project.compose.cwd,
      env: composeEnv(project, o),
      timeoutMs: o.timeoutMs,
    });
  }

  async function listManaged() {
    try {
      const { stdout } = await run(
        config.dockerBin,
        [
          'ps',
          '-a',
          '--filter',
          'label=fleet.managed=true',
          '--format',
          '{{.Label "fleet.slug"}}|{{.Names}}|{{.State}}|{{.Status}}',
        ],
        { timeoutMs: 15000 }
      );
      return stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [slug, name, state, status] = line.split('|');
          return { slug, name, state, status };
        })
        .filter((row) => row.slug);
    } catch (err) {
      log.warn(`[docker] listManaged failed: ${err.message}`);
      return [];
    }
  }

  async function imageExists(tag) {
    try {
      await run(config.dockerBin, ['image', 'inspect', tag], { timeoutMs: 15000 });
      return true;
    } catch (err) {
      return false;
    }
  }

  async function tagImage(source, target) {
    await run(config.dockerBin, ['tag', source, target], { timeoutMs: 15000 });
  }

  async function removeImage(tag) {
    try {
      await run(config.dockerBin, ['rmi', tag], { timeoutMs: 30000 });
    } catch (err) {
      // best effort
    }
  }

  async function listProjectImages(project) {
    const prefix = `${project.build.imagePrefix}/`;
    try {
      const { stdout } = await run(
        config.dockerBin,
        ['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}'],
        { timeoutMs: 15000 }
      );
      return stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.startsWith(prefix));
    } catch (err) {
      return [];
    }
  }

  async function pruneProjectImages(project, keepTags) {
    const keep = new Set((keepTags || []).concat(['latest']));
    const images = await listProjectImages(project);
    for (const image of images) {
      const tag = image.slice(image.lastIndexOf(':') + 1);
      if (!keep.has(tag)) await removeImage(image);
    }
  }

  function httpStatus(url, timeoutMs) {
    return new Promise((resolve) => {
      let parsed;
      try {
        parsed = new URL(url);
      } catch (err) {
        resolve(0);
        return;
      }
      const client = parsed.protocol === 'https:' ? https : http;
      const req = client.get(
        {
          hostname: parsed.hostname,
          port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
          path: parsed.pathname + parsed.search,
          timeout: timeoutMs || 5000,
          headers: { 'User-Agent': 'fleet-gatekeeper-health/1.0' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode || 0);
        }
      );
      req.on('error', () => resolve(0));
      req.on('timeout', () => {
        req.destroy();
        resolve(0);
      });
    });
  }

  async function checkHealth(url, expectStatus, timeoutMs) {
    const status = await httpStatus(url, timeoutMs);
    const expected = Array.isArray(expectStatus) ? expectStatus : [expectStatus || 200];
    return expected.includes(status);
  }

  function availableMemoryMb() {
    try {
      const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
      const match = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/m);
      if (match) return Math.round(Number(match[1]) / 1024);
    } catch (err) {
      // not linux
    }
    return Math.round(os.freemem() / 1024 / 1024);
  }

  async function serviceContainerId(project, service) {
    try {
      const { stdout } = await run(
        config.dockerBin,
        composeArgs(project, 'ps', ['-q', service]),
        { cwd: project.compose.cwd, env: composeEnv(project), timeoutMs: 15000 }
      );
      return stdout.trim().split(/\r?\n/).filter(Boolean)[0] || '';
    } catch (err) {
      return '';
    }
  }

  async function inspectHealth(containerId) {
    if (!containerId) return '';
    try {
      const { stdout } = await run(
        config.dockerBin,
        ['inspect', '--format', '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}', containerId],
        { timeoutMs: 15000 }
      );
      return stdout.trim();
    } catch (err) {
      return '';
    }
  }

  async function ensureSharedService(engine) {
    const map = {
      postgres: 'fleet-postgres',
      postgres17: 'fleet-postgres17',
      mysql: 'fleet-mysql',
      mongo: 'fleet-mongo',
      redis: 'fleet-redis',
    };
    const service = map[engine];
    if (!service) return;
    try {
      const { stdout } = await run(
        config.dockerBin,
        ['inspect', '--format', '{{.State.Running}}', service],
        { timeoutMs: 15000 }
      );
      if (stdout.trim() === 'true') return;
    } catch (err) {
      // not running
    }
    const composeFile = path.join(config.repoRoot, 'deploy', 'fleet-db.compose.yml');
    const envFile = path.join(config.repoRoot, 'deploy', 'fleet-db.env');
    if (!fs.existsSync(envFile)) {
      throw new Error('deploy/fleet-db.env is missing; run `npm run init:db` first');
    }
    const args = ['compose'];
    if (engine === 'postgres17') args.push('--profile', 'postgres17');
    args.push('-f', composeFile, '--env-file', envFile, 'up', '-d', service);
    await run(config.dockerBin, args, { timeoutMs: 180000 });
  }

  return {
    run,
    composeArgs,
    composeEnv,
    compose,
    listManaged,
    imageExists,
    tagImage,
    removeImage,
    listProjectImages,
    pruneProjectImages,
    httpStatus,
    checkHealth,
    availableMemoryMb,
    serviceContainerId,
    inspectHealth,
    ensureSharedService,
    sleep,
  };
}

module.exports = { createDocker };
