'use strict';

/**
 * Fleet gatekeeper entrypoint.
 *
 * One process, one registry, many hostnames. It receives requests for every
 * registered project (even while cold), provisions a project on demand, proxies
 * once healthy, and tears it down after its idle timeout.
 */

const { loadFleetConfig } = require('./fleet/config');
const { createRegistry } = require('./fleet/registry');
const { createStateStore } = require('./fleet/state');
const { createDocker } = require('./fleet/docker');
const { createSecrets } = require('./fleet/secrets');
const { ensureDbEnvFile } = require('./fleet/db-env');
const { createProvisioner } = require('./fleet/provisioner');
const { createLifecycle } = require('./fleet/lifecycle');
const { createRouter } = require('./fleet/router');

function createLogger(level) {
  const order = { debug: 10, info: 20, warn: 30, error: 40 };
  const threshold = order[level] || 20;
  function make(name, method) {
    return (...args) => {
      if (order[method] >= threshold) {
        const line = `[${new Date().toISOString()}] ${args
          .map((arg) => (arg instanceof Error ? arg.stack || arg.message : String(arg)))
          .join(' ')}`;
        if (method === 'error') console.error(line);
        else if (method === 'warn') console.warn(line);
        else console.log(line);
      }
    };
  }
  return {
    debug: make('debug', 'debug'),
    info: make('info', 'info'),
    warn: make('warn', 'warn'),
    error: make('error', 'error'),
  };
}

async function main() {
  const config = loadFleetConfig(process.env);
  const logger = createLogger(config.logLevel);
  const registry = createRegistry(config, logger);
  const state = createStateStore(config, registry, logger);
  const docker = createDocker(config, logger);
  const secrets = createSecrets(config, logger);
  try {
    ensureDbEnvFile(config, secrets, logger);
  } catch (err) {
    logger.warn(`[fleet] could not prepare the shared database env: ${err.message}`);
  }
  const provisioner = createProvisioner({ config, registry, state, docker, secrets, logger });
  const lifecycle = createLifecycle({ config, registry, state, docker, provisioner, logger });
  const router = createRouter({ config, registry, state, lifecycle, docker, logger });

  if (!config.adminToken) {
    logger.warn('[fleet] ADMIN_TOKEN is empty — admin endpoints are open. Set it on the VPS.');
  }
  logger.info(
    `[fleet] mode=${config.mode} registry=${config.registryDir} port=${config.port} warmCap=${config.limits.maxWarmProjects}`
  );

  await lifecycle.start();
  await router.start();

  let closing = false;
  async function shutdown(signal) {
    if (closing) return;
    closing = true;
    logger.info(`[fleet] ${signal} received, shutting down listeners`);
    lifecycle.stop();
    router.stop();
    setTimeout(() => process.exit(0), 500).unref();
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (err) => {
    logger.error('[fleet] unhandled rejection', err);
  });
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[fleet] fatal startup error', err);
    process.exit(1);
  });
}

module.exports = { main };
