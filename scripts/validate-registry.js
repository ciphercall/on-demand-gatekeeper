'use strict';

const { loadFleetConfig } = require('../src/fleet/config');
const { createRegistry } = require('../src/fleet/registry');

function main() {
  const config = loadFleetConfig(process.env);
  const logger = {
    info: (msg) => console.log(msg),
    warn: (msg) => console.warn(msg),
    error: (msg) => console.error(msg),
    debug: () => {},
  };
  try {
    const registry = createRegistry(config, logger);
    const projects = registry.all();
    const enabled = projects.filter((p) => p.enabled);
    console.log(`\nRegistry OK: ${projects.length} projects, ${enabled.length} enabled.`);
    for (const project of enabled) {
      console.log(
        `- ${project.slug} [${project.tier}] ${project.hostnames.join(', ')} -> ${project.routes
          .map((r) => r.upstreamPort)
          .join(', ')}`
      );
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

main();
