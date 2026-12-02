'use strict';

const fs = require('fs');
const path = require('path');

const MAPPING = {
  POSTGRES_PASSWORD: 'postgres_admin',
  MYSQL_ROOT_PASSWORD: 'mysql_root',
  MONGO_INITDB_ROOT_PASSWORD: 'mongo_root',
};

function importSecrets(config, lines) {
  fs.mkdirSync(config.secretsDir, { recursive: true });
  for (const line of lines) {
    const match = line.match(/^([A-Z_]+)=(.*)$/);
    if (!match) continue;
    const secretName = MAPPING[match[1]];
    if (!secretName) continue;
    const file = path.join(config.secretsDir, secretName);
    if (!fs.existsSync(file) && match[2]) {
      fs.writeFileSync(file, match[2], { mode: 0o600 });
    }
  }
}

function ensureDbEnvFile(config, secrets, logger) {
  const log = logger || console;
  const file = path.join(config.repoRoot, 'deploy', 'fleet-db.env');
  if (fs.existsSync(file)) {
    importSecrets(config, fs.readFileSync(file, 'utf8').split(/\r?\n/));
    return file;
  }
  const content = [
    `POSTGRES_PASSWORD=${secrets.getSecret('postgres_admin')}`,
    `MYSQL_ROOT_PASSWORD=${secrets.getSecret('mysql_root')}`,
    `MONGO_INITDB_ROOT_PASSWORD=${secrets.getSecret('mongo_root')}`,
    '',
  ].join('\n');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: 0o600 });
  log.info(`[db-env] wrote ${file}`);
  return file;
}

module.exports = { ensureDbEnvFile };
