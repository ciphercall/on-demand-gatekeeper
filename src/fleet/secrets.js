'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function sanitizeName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_');
}

function createSecrets(config, logger) {
  const log = logger || console;
  fs.mkdirSync(config.secretsDir, { recursive: true });

  function secretPath(name) {
    return path.join(config.secretsDir, sanitizeName(name));
  }

  function getSecret(name, bytes) {
    const file = secretPath(name);
    try {
      const value = fs.readFileSync(file, 'utf8').trim();
      if (value) return value;
    } catch (err) {
      // generate below
    }
    const value = crypto.randomBytes(bytes || 32).toString('hex');
    fs.writeFileSync(file, value, { mode: 0o600 });
    return value;
  }

  function readSecretFile(file) {
    try {
      return fs.readFileSync(file, 'utf8').trim();
    } catch (err) {
      return '';
    }
  }

  function interpolate(value, vars) {
    return String(value).replace(/\$\{([A-Za-z0-9_]+)\}/g, (match, key) => {
      return vars[key] === undefined ? match : String(vars[key]);
    });
  }

  function renderEnv(project, options) {
    const opts = options || {};
    if (!project.env || project.env.manage === false) return { changed: false };
    if (!project.env.file) return { changed: false };

    const envFile = project.env.file;
    const lines = [];
    if (project.env.template && fs.existsSync(project.env.template)) {
      const template = fs.readFileSync(project.env.template, 'utf8');
      lines.push(...template.split(/\r?\n/));
    }

    const values = new Map();
    for (const line of lines) {
      const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (match) values.set(match[1], match[2]);
    }

    for (const key of project.env.generated || []) {
      const secret = getSecret(`${project.slug}_${key}`);
      if (key === 'APP_KEY') {
        values.set(key, `base64:${Buffer.from(secret, 'hex').toString('base64')}`);
      } else {
        values.set(key, secret);
      }
    }

    for (const [key, ref] of Object.entries(project.env.secretRefs || {})) {
      if (ref) values.set(key, getSecret(sanitizeName(ref)));
    }

    const dbEnv = opts.dbEnv || {};
    for (const [key, value] of Object.entries(dbEnv)) values.set(key, value);

    for (const [key, value] of Object.entries(project.env.overrides || {})) {
      values.set(key, interpolate(value, opts.vars || {}));
    }
    if (project.demo && project.demo.env) {
      for (const [key, value] of Object.entries(project.demo.env)) {
        values.set(key, interpolate(value, opts.vars || {}));
      }
    }

    const seen = new Set();
    const out = lines.map((line) => {
      const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=/);
      if (match && values.has(match[1])) {
        seen.add(match[1]);
        return `${match[1]}=${values.get(match[1])}`;
      }
      return line;
    });
    for (const [key, value] of values) {
      if (!seen.has(key)) out.push(`${key}=${value}`);
    }

    const text = out.join('\n').replace(/\n*$/, '\n');
    fs.mkdirSync(path.dirname(envFile), { recursive: true });
    const tmp = `${envFile}.fleet.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o644 });
    fs.renameSync(tmp, envFile);
    fs.chmodSync(envFile, 0o644);
    log.info(`[secrets] rendered ${envFile} for ${project.slug}`);
    return { changed: true };
  }

  return { getSecret, readSecretFile, renderEnv, interpolate };
}

module.exports = { createSecrets };
