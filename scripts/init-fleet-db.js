'use strict';

const { loadFleetConfig } = require('../src/fleet/config');
const { createSecrets } = require('../src/fleet/secrets');
const { ensureDbEnvFile } = require('../src/fleet/db-env');

const config = loadFleetConfig(process.env);
const secrets = createSecrets(config, console);
const file = ensureDbEnvFile(config, secrets, console);
console.log(`Fleet database env ready: ${file}`);
console.log('Start the shared databases with:');
console.log(`  docker compose -f deploy/fleet-db.compose.yml --env-file deploy/fleet-db.env up -d`);
