'use strict';

const fs = require('fs');
const path = require('path');

const TIERS = new Set(['live', 'demo', 'showcase']);
const RESERVED_PORTS = new Set([
  1025, // Mailpit SMTP
  8023, // legacy gazi public
  8024, // legacy dropship public
  8027, // legacy studio public
  5174, // legacy ai-invoice public
  8030, // vps-dashboard
  5436, // gazi postgres host port
  5437, // dropship postgres host port
  5440, // ai-invoice postgres host port
  5441, // studio postgres host port
  55432, // fleet postgres admin
  55433, // fleet postgres17 admin
  53306, // fleet mysql admin
  57017, // fleet mongo admin
  56379, // fleet redis admin
]);

function isObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function merge(base, extra) {
  if (!extra) return base;
  const out = Array.isArray(base) ? base.slice() : Object.assign({}, base || {});
  for (const [key, value] of Object.entries(extra)) {
    if (isObject(value) && isObject(out[key])) out[key] = merge(out[key], value);
    else out[key] = value;
  }
  return out;
}

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function resolvePath(repo, value) {
  if (!value) return '';
  if (path.isAbsolute(value)) return value;
  if (repo) return path.join(repo.path, value);
  return path.resolve(value);
}

function sanitizeSlug(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function normalizeProject(raw, defaults, config) {
  const base = merge({}, defaults || {});
  const p = merge(base, raw || {});
  if (config.mode === 'local' && raw && raw.local) Object.assign(p, raw.local);

  const slug = sanitizeSlug(p.slug || p.id);
  const tier = TIERS.has(p.tier) ? p.tier : p.showcase ? 'showcase' : 'demo';
  const enabled = p.enabled !== false;
  const pinned = p.pinned === true;

  const hostnames = (p.hostnames || (p.hostname ? [p.hostname] : [])).map((h) =>
    String(h).toLowerCase()
  );
  if (!hostnames.length && slug && tier !== 'showcase') hostnames.push(`${slug}.ciphercall.dev`);
  if (!hostnames.length && slug) hostnames.push(`${slug}.ciphercall.dev`);

  let repo = null;
  if (p.repo && p.repo.path) {
    const repoPath = path.isAbsolute(p.repo.path)
      ? p.repo.path
      : path.join(config.workspaceRoot, p.repo.path);
    repo = {
      path: repoPath,
      branch: p.repo.branch || 'main',
      remote: p.repo.remote || 'origin',
      manage: p.repo.manage !== false,
      extraPaths: (p.repo.extraPaths || []).map((x) =>
        path.isAbsolute(x) ? x : path.join(config.workspaceRoot, x)
      ),
      shaPath: p.repo.shaPath
        ? path.isAbsolute(p.repo.shaPath)
          ? p.repo.shaPath
          : path.join(config.workspaceRoot, p.repo.shaPath)
        : repoPath,
    };
  }

  let compose = null;
  if (p.compose && p.compose.file) {
    const file = resolvePath(repo, p.compose.file);
    compose = {
      file,
      envFile: resolvePath(repo, p.compose.envFile || '.env'),
      overrideFile: p.compose.overrideFile ? resolvePath(repo, p.compose.overrideFile) : '',
      fleetOverride: p.compose.fleetOverride ? resolvePath(repo, p.compose.fleetOverride) : '',
      projectName: p.compose.projectName || slug,
      service: p.compose.service || 'app',
      cwd: p.compose.cwd ? resolvePath(repo, p.compose.cwd) : repo ? repo.path : process.cwd(),
    };
  }

  const internalPort = num(p.internalPort !== undefined ? p.internalPort : p.upstreamPort, 0);
  const rawRoutes =
    tier === 'showcase'
      ? []
      : p.routes && p.routes.length
        ? p.routes
        : hostnames.map((hostname) => ({ hostname, upstreamPort: internalPort }));
  const routes = rawRoutes.map((r) => ({
    hostname: String(r.hostname).toLowerCase(),
    upstreamPort: num(r.upstreamPort === undefined ? internalPort : r.upstreamPort, 0),
    readyUrl: r.readyUrl || '',
  }));

  const healthRaw = p.health;
  const healthObj = isObject(healthRaw) ? healthRaw : healthRaw ? { url: String(healthRaw) } : {};
  const health = {
    url:
      healthObj.url ||
      (internalPort ? `http://127.0.0.1:${internalPort}/api/health` : ''),
    expectStatus: num(healthObj.expectStatus, 200),
    timeoutMs: num(healthObj.timeoutMs, 0),
    readyUrls:
      healthObj.readyUrls && healthObj.readyUrls.length
        ? healthObj.readyUrls
        : routes
            .filter((r) => r.upstreamPort)
            .map((r) => r.readyUrl || `http://127.0.0.1:${r.upstreamPort}/`),
    warningUrls: Array.isArray(healthObj.warningUrls) ? healthObj.warningUrls.map(String) : [],
  };

  const envRaw = p.env || {};
  const env = {
    manage:
      envRaw.manage === undefined ? tier === 'demo' : envRaw.manage === true,
    template: envRaw.template ? resolvePath(repo, envRaw.template) : '',
    file: envRaw.file ? resolvePath(repo, envRaw.file) : compose ? compose.envFile : '',
    generated: envRaw.generated || [],
    secretRefs: envRaw.secretRefs || {},
    overrides: envRaw.overrides || {},
  };

  const database = p.database || { mode: 'dedicated' };

  const build = p.build || {};
  const resources = p.resources || {};

  return {
    slug,
    name: String(p.name || slug),
    tier,
    enabled,
    pinned,
    hostnames,
    routes,
    publicUrl: p.publicUrl || (hostnames[0] ? `https://${hostnames[0]}` : ''),
    repo,
    compose,
    build: {
      strategy: build.strategy || 'on-sha-change',
      images: build.images || [],
      gitShaArg: build.gitShaArg || 'GIT_SHA',
      imagePrefix: build.imagePrefix || slug,
      timeoutMs: num(build.timeoutMs, 0),
    },
    env,
    health,
    database: {
      mode: database.mode || 'dedicated',
      engine: database.engine || 'postgres',
      name: database.name || '',
      user: database.user || '',
      migrate: database.migrate || '',
      seed: database.seed || '',
      seedMode: database.seedMode || 'if-empty',
      env: database.env || {},
      service: database.service || (compose ? compose.service : 'app'),
    },
    resources: {
      memoryMb: num(resources.memoryMb, 1024),
      cpus: num(resources.cpus, 1),
    },
    idleTimeoutMs: num(p.idleTimeoutMs, config.defaultIdleTimeoutMs),
    estimatedBuildSeconds: num(p.estimatedBuildSeconds, 180),
    proxy: {
      hostMode: (p.proxy && p.proxy.hostMode) || 'upstream',
    },
    rebuildStamp:
      p.rebuildStamp ||
      (compose ? path.join(path.dirname(compose.file), '.rebuild-stamp') : ''),
    logSources: p.logSources || [],
    showcase: p.showcase || null,
    demo: p.demo || null,
    raw: p,
  };
}

function validateProject(p, all, config) {
  const errors = [];
  if (!p.slug) errors.push('missing slug');
  if (p.pinned && p.tier !== 'live') errors.push('pinned projects must be tier=live');
  if (p.tier === 'showcase') {
    if (!p.showcase) errors.push('showcase project needs a showcase block');
    if (p.compose) errors.push('showcase project cannot have a compose block');
  }
  if (p.enabled && p.tier !== 'showcase') {
    if (!p.repo) errors.push('enabled project needs repo.path');
    if (!p.compose) errors.push('enabled project needs a compose file');
    if (!p.health.url) errors.push('enabled project needs a health url');
    if (!p.routes.length) errors.push('enabled project needs at least one route');
  }
  for (const route of p.routes) {
    if (!route.upstreamPort) errors.push(`route ${route.hostname} has no upstreamPort`);
    else if (RESERVED_PORTS.has(route.upstreamPort)) {
      errors.push(`route ${route.hostname} uses reserved port ${route.upstreamPort}`);
    }
  }
  if (p.internalPort && p.internalPort !== p.routes[0]?.upstreamPort) {
    // informational only; routes are authoritative
  }
  const portSeen = new Map();
  for (const other of all) {
    if (other.slug === p.slug) continue;
    for (const route of other.routes) {
      if (p.routes.some((r) => r.hostname === route.hostname)) {
        errors.push(`hostname ${route.hostname} already used by ${other.slug}`);
      }
    }
  }
  return errors;
}

function createRegistry(config, logger) {
  const log = logger || console;
  let projects = [];
  let bySlug = new Map();
  let byHostname = new Map();
  let dirMtime = 0;

  function load() {
    const dir = config.registryDir;
    let files = [];
    try {
      files = fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .sort();
    } catch (err) {
      files = [];
    }
    const raw = [];
    for (const file of files) {
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
        if (Array.isArray(parsed)) raw.push(...parsed);
        else if (parsed && parsed.projects) raw.push(...parsed.projects);
        else raw.push(parsed);
      } catch (err) {
        log.error(`[registry] cannot parse ${file}: ${err.message}`);
      }
    }
    const normalized = raw.map((p) => normalizeProject(p, config.projectDefaults, config));
    const errors = [];
    const slugSeen = new Set();
    const hostSeen = new Map();
    const portSeen = new Map();
    for (const p of normalized) {
      if (!p.slug) errors.push('project with empty slug');
      if (p.slug && slugSeen.has(p.slug)) errors.push(`duplicate slug ${p.slug}`);
      slugSeen.add(p.slug);
      const projectHosts = new Set(p.hostnames.concat(p.routes.map((r) => r.hostname)));
      for (const hostname of projectHosts) {
        if (hostSeen.has(hostname) && hostSeen.get(hostname) !== p.slug) {
          errors.push(`hostname ${hostname} used by ${hostSeen.get(hostname)} and ${p.slug}`);
        }
        hostSeen.set(hostname, p.slug);
      }
      for (const route of p.routes) {
        if (route.upstreamPort) {
          if (portSeen.has(route.upstreamPort) && portSeen.get(route.upstreamPort) !== p.slug) {
            errors.push(
              `upstream port ${route.upstreamPort} used by ${portSeen.get(route.upstreamPort)} and ${p.slug}`
            );
          }
          portSeen.set(route.upstreamPort, p.slug);
        }
      }
      errors.push(...validateProject(p, normalized, config));
    }
    const uniqueErrors = Array.from(new Set(errors));
    if (uniqueErrors.length) {
      const message = `registry validation failed:\n- ${uniqueErrors.join('\n- ')}`;
      if (config.mode === 'local') log.warn(message);
      else throw new Error(message);
    }
    projects = normalized;
    bySlug = new Map(projects.map((p) => [p.slug, p]));
    byHostname = new Map();
    for (const p of projects) {
      for (const hostname of p.hostnames) byHostname.set(hostname, p);
      for (const route of p.routes) byHostname.set(route.hostname, p);
    }
    try {
      dirMtime = fs.statSync(dir).mtimeMs;
    } catch (err) {
      dirMtime = 0;
    }
    log.info(`[registry] loaded ${projects.length} projects (${projects.filter((p) => p.enabled).length} enabled)`);
    return projects;
  }

  function ensureFresh() {
    let mtime = 0;
    try {
      mtime = fs.statSync(config.registryDir).mtimeMs;
    } catch (err) {
      return;
    }
    if (mtime !== dirMtime) load();
  }

  function byHost(host) {
    if (!host) return null;
    const clean = String(host).split(':')[0].toLowerCase();
    if (byHostname.has(clean)) return byHostname.get(clean);
    if (config.localDomainSuffix && clean.endsWith(config.localDomainSuffix)) {
      return bySlug.get(clean.slice(0, -config.localDomainSuffix.length)) || null;
    }
    return null;
  }

  function get(slug) {
    return bySlug.get(slug) || null;
  }

  function all() {
    return projects;
  }

  function enabled() {
    return projects.filter((p) => p.enabled);
  }

  function publicMetadata(states) {
    return {
      version: 1,
      generatedAt: Date.now(),
      projects: projects.map((p) => {
        const rec = states && states.get(p.slug);
        return {
          slug: p.slug,
          name: p.name,
          tier: p.tier,
          enabled: p.enabled,
          pinned: p.pinned,
          hostnames: p.hostnames,
          publicUrl: p.publicUrl,
          routes: p.routes,
          state: rec ? rec.state : p.tier === 'showcase' ? 'showcase' : 'cold',
          message: rec ? rec.message : '',
          resources: p.resources,
          database: {
            mode: p.database.mode,
            engine: p.database.engine,
            name: p.database.name,
          },
          estimatedBuildSeconds: p.estimatedBuildSeconds,
          idleTimeoutMs: p.idleTimeoutMs,
          showcase: p.showcase ? { kind: p.showcase.kind, summary: p.showcase.summary } : null,
        };
      }),
    };
  }

  load();

  return {
    load,
    ensureFresh,
    byHost,
    get,
    all,
    enabled,
    publicMetadata,
    get projects() {
      return projects;
    },
  };
}

module.exports = { createRegistry, normalizeProject, RESERVED_PORTS };
