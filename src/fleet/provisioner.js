'use strict';

const fs = require('fs');
const path = require('path');

function now() {
  return Date.now();
}

function toArgs(command) {
  if (!command) return [];
  if (Array.isArray(command)) return command.map(String);
  return String(command)
    .match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)
    .map((part) => part.replace(/^["']|["']$/g, ''))
    .filter(Boolean);
}

function sanitizeDbName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
}

function redact(value) {
  return String(value || '')
    .replace(/x-access-token:[^@\s]+@/g, 'x-access-token:***@')
    .replace(/https:\/\/[^@\s]+:[^@\s]+@github\.com/g, 'https://***@github.com');
}

function createProvisioner(options) {
  const { config, registry, state, docker, secrets, logger } = options;
  const log = logger || console;

  function gitEnv() {
    const env = Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0' });
    let token = '';
    try {
      token = fs.readFileSync(config.githubTokenFile, 'utf8').trim();
    } catch (err) {
      token = '';
    }
    if (token) {
      // Rewrite both HTTPS and SSH GitHub remotes to an authenticated HTTPS
      // URL without ever writing the token to a remote or .git/config.
      env.GIT_CONFIG_COUNT = '2';
      env.GIT_CONFIG_KEY_0 = `url.https://x-access-token:${token}@github.com/.insteadOf`;
      env.GIT_CONFIG_VALUE_0 = 'https://github.com/';
      env.GIT_CONFIG_KEY_1 = `url.https://x-access-token:${token}@github.com/.insteadOf`;
      env.GIT_CONFIG_VALUE_1 = 'git@github.com:';
    }
    return env;
  }

  async function retry(fn, attempts, delayMs) {
    let lastError;
    for (let i = 0; i < attempts; i += 1) {
      try {
        return await fn();
      } catch (err) {
        lastError = err;
        if (i < attempts - 1) await docker.sleep(delayMs);
      }
    }
    throw lastError;
  }

  async function gitSha(repoPath, env) {
    try {
      const { stdout } = await docker.run(config.gitBin, ['-C', repoPath, 'rev-parse', '--short=12', 'HEAD'], {
        timeoutMs: 15000,
        env,
      });
      return stdout.trim() || 'unknown';
    } catch (err) {
      return 'unknown';
    }
  }

  async function prepareSource(project) {
    if (!project.repo) return 'no-repo';
    const env = gitEnv();
    if (config.skipGitReset || project.repo.manage === false) {
      return gitSha(project.repo.shaPath || project.repo.path, env);
    }
    const paths = [project.repo.path, ...(project.repo.extraPaths || [])];
    for (const repoPath of paths) {
      if (!fs.existsSync(repoPath)) throw new Error(`repo path not found: ${repoPath}`);
      if (!fs.existsSync(path.join(repoPath, '.git'))) continue;
      try {
        await docker.run(config.gitBin, ['-C', repoPath, 'fetch', '--prune'], {
          timeoutMs: 120000,
          env,
        });
      } catch (err) {
        log.warn(`[provision] git fetch failed for ${repoPath}: ${redact(err.message)}`);
      }
      try {
        await docker.run(
          config.gitBin,
          ['-C', repoPath, 'reset', '--hard', `${project.repo.remote}/${project.repo.branch}`],
          { timeoutMs: 120000, env }
        );
      } catch (err) {
        log.warn(`[provision] git reset to remote failed for ${repoPath}: ${redact(err.message)}`);
        await docker.run(config.gitBin, ['-C', repoPath, 'reset', '--hard', 'HEAD'], {
          timeoutMs: 120000,
          env,
        });
      }
      await docker.run(config.gitBin, ['-C', repoPath, 'clean', '-fd'], { timeoutMs: 120000, env });
    }
    return gitSha(project.repo.shaPath || project.repo.path, env);
  }

  function dbEndpoint(engine) {
    const def = (config.databases && config.databases[engine]) || {};
    const defaults = {
      postgres: { host: 'fleet-postgres', port: 5432, adminHost: '127.0.0.1', adminPort: 55432 },
      postgres17: { host: 'fleet-postgres17', port: 5432, adminHost: '127.0.0.1', adminPort: 55433 },
      mysql: { host: 'fleet-mysql', port: 3306, adminHost: '127.0.0.1', adminPort: 53306 },
      mongo: { host: 'fleet-mongo', port: 27017, adminHost: '127.0.0.1', adminPort: 57017 },
      redis: { host: 'fleet-redis', port: 6379 },
    };
    return Object.assign({}, defaults[engine] || {}, def);
  }

  function renderDbEnv(project, engine, name, user, password) {
    const endpoint = dbEndpoint(engine);
    const vars = {
      dbName: name,
      dbUser: user,
      dbPassword: password,
      dbHost: endpoint.host,
      dbPort: String(endpoint.port),
    };
    if (project.database.env && Object.keys(project.database.env).length) {
      const out = {};
      for (const [key, value] of Object.entries(project.database.env)) {
        out[key] = secrets.interpolate(value, vars);
      }
      return out;
    }
    if (engine === 'postgres' || engine === 'postgres17') {
      return {
        DB_CONNECTION: 'pgsql',
        DB_HOST: endpoint.host,
        DB_PORT: String(endpoint.port),
        DB_DATABASE: name,
        DB_USERNAME: user,
        DB_PASSWORD: password,
        DATABASE_URL: `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${endpoint.host}:${endpoint.port}/${name}`,
      };
    }
    if (engine === 'mysql') {
      return {
        DB_CONNECTION: 'mysql',
        DB_HOST: endpoint.host,
        DB_PORT: String(endpoint.port),
        DB_DATABASE: name,
        DB_USERNAME: user,
        DB_PASSWORD: password,
      };
    }
    if (engine === 'mongo') {
      return {
        MONGODB_URI: `mongodb://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${endpoint.host}:${endpoint.port}/${name}?authSource=${name}`,
        MONGO_DATABASE: name,
        MONGO_USERNAME: user,
        MONGO_PASSWORD: password,
      };
    }
    if (engine === 'redis') {
      return {
        REDIS_HOST: endpoint.host,
        REDIS_PORT: String(endpoint.port),
      };
    }
    return {};
  }

  async function prepareDatabase(project) {
    const db = project.database || { mode: 'dedicated' };
    if (db.mode !== 'shared') return { mode: 'dedicated', env: {} };
    const engine = db.engine || 'postgres';
    const name = sanitizeDbName(db.name || `${project.slug}_demo`);
    const user = sanitizeDbName(db.user || name);
    const password = secrets.getSecret(`${project.slug}_db`);
    const env = renderDbEnv(project, engine, name, user, password);
    return { mode: 'shared', engine, name, user, password, env };
  }

  async function psql(sql, database, container) {
    const adminPass = secrets.getSecret('postgres_admin');
    const { stdout } = await docker.run(
      config.dockerBin,
      [
        'exec',
        '-e',
        `PGPASSWORD=${adminPass}`,
        container || 'fleet-postgres',
        'psql',
        '-U',
        'postgres',
        '-d',
        database || 'postgres',
        '-v',
        'ON_ERROR_STOP=1',
        '-tAc',
        sql,
      ],
      { timeoutMs: 60000 }
    );
    return stdout.trim();
  }

  async function ensurePostgres(db) {
    const engine = db.engine === 'postgres17' ? 'postgres17' : 'postgres';
    const container = engine === 'postgres17' ? 'fleet-postgres17' : 'fleet-postgres';
    await docker.ensureSharedService(engine);
    const exists = (await psql(`SELECT 1 FROM pg_database WHERE datname='${db.name}'`, undefined, container)) === '1';
    const roleSql = `DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='${db.user}') THEN CREATE ROLE "${db.user}" LOGIN PASSWORD '${db.password}'; ELSE ALTER ROLE "${db.user}" WITH LOGIN PASSWORD '${db.password}'; END IF; END $$;`;
    await psql(roleSql, undefined, container);
    if (!exists) {
      await psql(`CREATE DATABASE "${db.name}" OWNER "${db.user}"`, undefined, container);
    } else {
      await psql(`ALTER DATABASE "${db.name}" OWNER TO "${db.user}"`, undefined, container);
    }
  }

  async function ensureMysql(db) {
    await docker.ensureSharedService('mysql');
    const rootPass = secrets.getSecret('mysql_root');
    const sql = [
      `CREATE DATABASE IF NOT EXISTS \`${db.name}\`;`,
      `CREATE USER IF NOT EXISTS '${db.user}'@'%' IDENTIFIED BY '${db.password}';`,
      `ALTER USER '${db.user}'@'%' IDENTIFIED BY '${db.password}';`,
      `GRANT ALL PRIVILEGES ON \`${db.name}\`.* TO '${db.user}'@'%';`,
      'FLUSH PRIVILEGES;',
    ].join(' ');
    await docker.run(
      config.dockerBin,
      ['exec', '-e', `MYSQL_PWD=${rootPass}`, 'fleet-mysql', 'mysql', '-uroot', '-e', sql],
      { timeoutMs: 60000 }
    );
  }

  async function ensureMongo(db) {
    await docker.ensureSharedService('mongo');
    const rootPass = secrets.getSecret('mongo_root');
    const script = `const d=db.getSiblingDB('${db.name}'); try { d.createUser({user:'${db.user}',pwd:'${db.password}',roles:[{role:'readWrite',db:'${db.name}'}]}); } catch(e) { d.updateUser('${db.user}',{pwd:'${db.password}'}); }`;
    await docker.run(
      config.dockerBin,
      [
        'exec',
        'fleet-mongo',
        'mongosh',
        '--quiet',
        '-u',
        'root',
        '-p',
        rootPass,
        '--authenticationDatabase',
        'admin',
        '--eval',
        script,
      ],
      { timeoutMs: 60000 }
    );
  }

  async function ensureDatabase(project, db) {
    if (db.mode !== 'shared') return;
    if (db.engine === 'postgres' || db.engine === 'postgres17') await ensurePostgres(db);
    else if (db.engine === 'mysql') await ensureMysql(db);
    else if (db.engine === 'mongo') await ensureMongo(db);
    else if (db.engine === 'redis') await docker.ensureSharedService('redis');
    else throw new Error(`unsupported shared database engine: ${db.engine}`);
  }

  function imageNames(project, tag) {
    if (!project.build.images || !project.build.images.length) return [];
    return project.build.images.map((name) => `${name}:${tag}`);
  }

  async function shouldBuild(project, sha, opts, previous) {
    if (opts.rebuild) return true;
    const strategy = project.build.strategy || 'on-sha-change';
    if (strategy === 'never') return false;
    if (strategy === 'always') return true;
    if (!previous.currentImageTag) return true;
    const images = imageNames(project, previous.currentImageTag);
    if (images.length) {
      const exists = await docker.imageExists(images[0]);
      if (!exists) return true;
    }
    if (strategy === 'on-first-provision') return false;
    return previous.lastBuildSha !== sha;
  }

  async function runDatabaseSteps(project, db) {
    const migrate = toArgs(project.database.migrate);
    const seed = toArgs(project.database.seed);
    if (!migrate.length && !seed.length) return;
    const service = project.database.service || project.compose.service;
    if (migrate.length) {
      await retry(
        () => docker.compose(project, 'exec', ['-T', service, ...migrate], { timeoutMs: 900000 }),
        20,
        3000
      );
    }
    if (seed.length) {
      const rec = state.get(project.slug) || {};
      const shouldSeed =
        project.database.seedMode === 'always' ||
        (project.database.seedMode === 'if-empty' && rec.dbSeeded !== true);
      if (shouldSeed) {
        await retry(
          () => docker.compose(project, 'exec', ['-T', service, ...seed], { timeoutMs: 900000 }),
          20,
          3000
        );
        state.set(project.slug, { dbSeeded: true });
      }
    }
    void db;
  }

  async function waitForHealth(project) {
    const timeout = project.health.timeoutMs || config.defaultHealthTimeoutMs;
    const deadline = now() + timeout;
    let lastStatus = 0;
    while (now() < deadline) {
      lastStatus = await docker.httpStatus(project.health.url, 5000);
      if (lastStatus === project.health.expectStatus) break;
      await docker.sleep(2000);
    }
    if (lastStatus !== project.health.expectStatus) {
      throw new Error(`health check timed out (last status ${lastStatus || 'no response'})`);
    }
    for (const url of project.health.readyUrls || []) {
      let status = 0;
      const routeDeadline = now() + 60000;
      while (now() < routeDeadline) {
        status = await docker.httpStatus(url, 3000);
        if (status > 0 && status < 500) break;
        await docker.sleep(1500);
      }
      if (!(status > 0 && status < 500)) {
        throw new Error(`route did not become reachable: ${url} (last status ${status})`);
      }
    }
    const warnings = [];
    for (const url of project.health.warningUrls || []) {
      let status = 0;
      const routeDeadline = now() + 60000;
      while (now() < routeDeadline) {
        status = await docker.httpStatus(url, 3000);
        if (status > 0 && status < 500) break;
        await docker.sleep(1500);
      }
      if (!(status > 0 && status < 500)) {
        const warning = `route not reachable (warning): ${url} (last status ${status})`;
        warnings.push(warning);
        log.warn(`[provision] ${warning}`);
      }
    }
    return warnings;
  }

  async function rollback(project, previous, failedTag) {
    if (!previous || !previous.currentImageTag) return false;
    if (failedTag && previous.currentImageTag === failedTag) return false;
    log.warn(`[provision] rolling back ${project.slug} to ${previous.currentImageTag}`);
    await docker.compose(
      project,
      'up',
      ['-d', '--force-recreate', '--remove-orphans'],
      { imageTag: previous.currentImageTag, timeoutMs: config.defaultStartTimeoutMs }
    );
    const warnings = await waitForHealth(project);
    state.set(project.slug, {
      state: 'ready',
      message: 'Rolled back to previous image after a failed deploy.',
      readyAt: now(),
      lastReadyAt: now(),
      currentImageTag: previous.currentImageTag,
      lastError: null,
      warnings: warnings.length ? warnings : null,
    });
    return true;
  }

  async function provision(project, opts) {
    const options = opts || {};
    const previous = state.get(project.slug) || {};
    const lockTtl = config.defaultBuildTimeoutMs + config.defaultStartTimeoutMs;
    if (!state.acquireLock(project.slug, lockTtl)) {
      throw new Error('another provisioning operation is already running');
    }
    let attemptedTag = null;
    try {
      state.setState(project.slug, 'provisioning', 'Preparing source and environment...');
      const sha = await prepareSource(project);
      const db = await prepareDatabase(project);
      const vars = {
        slug: project.slug,
        gitSha: sha,
        dbName: db.name || '',
        dbUser: db.user || '',
        dbPassword: db.password || '',
      };
      await secrets.renderEnv(project, { dbEnv: db.env, vars });
      if (db.mode === 'shared') await ensureDatabase(project, db);

      const build = await shouldBuild(project, sha, options, previous);
      if (build) {
        state.setState(project.slug, 'building', 'Building images — this can take a few minutes...');
        await docker.compose(project, 'build', ['--pull'], {
          imageTag: sha,
          timeoutMs: project.build.timeoutMs || config.defaultBuildTimeoutMs,
        });
      }

      const imageTag = build ? sha : previous.currentImageTag || 'latest';
      attemptedTag = imageTag;
      state.setState(project.slug, 'starting', 'Starting services...');
      const upArgs = ['-d', '--force-recreate', '--remove-orphans'];
      if (build) upArgs.push('--build');
      await docker.compose(project, 'up', upArgs, {
        imageTag,
        timeoutMs: config.defaultStartTimeoutMs,
      });

      state.setState(project.slug, 'starting', 'Running database migrations...');
      await runDatabaseSteps(project, db);
      state.setState(project.slug, 'starting', 'Waiting for health checks...');
      const warnings = await waitForHealth(project);

      state.set(project.slug, {
        state: 'ready',
        message: warnings.length
          ? `Ready with warnings: ${warnings.length} auxiliary route(s) unreachable`
          : 'Ready',
        readyAt: now(),
        lastReadyAt: now(),
        lastRequestAt: now(),
        lastProvisionedAt: now(),
        lastBuildSha: sha,
        currentImageTag: imageTag,
        previousImageTag: build ? previous.currentImageTag || null : previous.previousImageTag || null,
        lastError: null,
        warnings: warnings.length ? warnings : null,
        lastLogs: '',
        dbReady: true,
      });

      const keep = [imageTag, previous.currentImageTag, previous.previousImageTag, 'latest'].filter(Boolean);
      await docker.pruneProjectImages(project, keep).catch(() => {});
      return state.get(project.slug);
    } catch (err) {
      let logs = '';
      try {
        const result = await docker.compose(project, 'logs', ['--tail', '150', '--no-color'], {
          timeoutMs: 30000,
        });
        logs = (result.stdout || result.stderr || '').slice(-12000);
      } catch (logErr) {
        // ignore
      }
      const safeMessage = redact(err.message);
      state.set(project.slug, {
        state: 'error',
        message: `Deploy failed: ${safeMessage}`,
        lastError: safeMessage,
        lastLogs: logs,
      });
      try {
        await rollback(project, previous, attemptedTag);
      } catch (rollbackErr) {
        log.warn(`[provision] rollback failed for ${project.slug}: ${redact(rollbackErr.message)}`);
      }
      throw new Error(safeMessage);
    } finally {
      state.releaseLock(project.slug);
    }
  }

  async function resetDatabase(project) {
    const db = project.database || {};
    if (db.mode !== 'shared') throw new Error('reset-db is only supported for shared databases');
    const name = sanitizeDbName(db.name || `${project.slug}_demo`);
    if (db.engine === 'postgres' || db.engine === 'postgres17') {
      const engine = db.engine === 'postgres17' ? 'postgres17' : 'postgres';
      const container = engine === 'postgres17' ? 'fleet-postgres17' : 'fleet-postgres';
      await docker.ensureSharedService(engine);
      await psql(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${name}'`, undefined, container);
      await psql(`DROP DATABASE IF EXISTS "${name}"`, undefined, container);
    } else if (db.engine === 'mysql') {
      await docker.ensureSharedService('mysql');
      const rootPass = secrets.getSecret('mysql_root');
      await docker.run(
        config.dockerBin,
        [
          'exec',
          '-e',
          `MYSQL_PWD=${rootPass}`,
          'fleet-mysql',
          'mysql',
          '-uroot',
          '-e',
          `DROP DATABASE IF EXISTS \`${name}\`;`,
        ],
        { timeoutMs: 60000 }
      );
    } else if (db.engine === 'mongo') {
      await docker.ensureSharedService('mongo');
      const rootPass = secrets.getSecret('mongo_root');
      await docker.run(
        config.dockerBin,
        [
          'exec',
          'fleet-mongo',
          'mongosh',
          '--quiet',
          '-u',
          'root',
          '-p',
          rootPass,
          '--authenticationDatabase',
          'admin',
          '--eval',
          `db.getSiblingDB('${name}').dropDatabase()`,
        ],
        { timeoutMs: 60000 }
      );
    }
    state.set(project.slug, { dbSeeded: false, dbReady: false });
  }

  return { provision, resetDatabase, prepareSource, prepareDatabase, ensureDatabase };
}

module.exports = { createProvisioner, toArgs, sanitizeDbName };
