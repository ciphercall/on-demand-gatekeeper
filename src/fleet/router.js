'use strict';

const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const bus = require('./bus');
const { renderWarmingPage, renderUnavailablePage } = require('./warming');
const { renderShowcasePage, serveShowcaseAsset } = require('./showcase');

function createRouter(options) {
  const { config, registry, state, lifecycle, docker, logger } = options;
  const log = logger || console;
  const accessDir = path.join(config.logsDir, 'access');
  fs.mkdirSync(accessDir, { recursive: true });
  const clients = new Map();
  const servers = [];

  function sendJson(res, code, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  }

  function sendText(res, code, body, type) {
    const payload = String(body === undefined ? '' : body);
    res.writeHead(code, {
      'Content-Type': type || 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(payload),
    });
    res.end(payload);
  }

  function isAdmin(req) {
    if (!config.adminToken) return true;
    return req.headers['x-admin-token'] === config.adminToken;
  }

  function requireAdmin(req, res) {
    if (isAdmin(req)) return true;
    sendJson(res, 403, { error: 'forbidden' });
    return false;
  }

  function resolveProject(req, listener) {
    if (listener && listener.defaultSlug) return registry.get(listener.defaultSlug);
    return registry.byHost(req.headers.host);
  }

  function clientIp(req) {
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) return String(forwarded).split(',')[0].trim();
    return (req.socket && req.socket.remoteAddress) || '';
  }

  function logAccess(req, res, project, route) {
    if (!project) return;
    const line = {
      ts: Date.now(),
      iso: new Date().toISOString(),
      slug: project.slug,
      host: req.headers.host || '',
      method: req.method,
      path: req.url,
      status: res.statusCode,
      ip: clientIp(req),
      ua: req.headers['user-agent'] || '',
      upstreamPort: route ? route.upstreamPort : null,
    };
    fs.appendFile(path.join(accessDir, `${project.slug}.log`), `${JSON.stringify(line)}\n`, () => {});
  }

  function publicRec(rec) {
    if (!rec) return null;
    const project = registry.get(rec.slug);
    return {
      slug: rec.slug,
      state: rec.state,
      message: rec.message,
      queuePosition: rec.queuePosition,
      readyAt: rec.readyAt,
      lastReadyAt: rec.lastReadyAt,
      lastError: rec.lastError,
      estimatedBuildSeconds: project ? project.estimatedBuildSeconds : 0,
      idleTimeoutMs: project ? project.idleTimeoutMs : 0,
    };
  }

  function addClient(slug, res) {
    if (!clients.has(slug)) clients.set(slug, new Set());
    clients.get(slug).add(res);
  }

  function removeClient(slug, res) {
    const set = clients.get(slug);
    if (!set) return;
    set.delete(res);
    if (!set.size) clients.delete(slug);
  }

  function broadcast(rec) {
    const set = clients.get(rec.slug);
    if (!set) return;
    const frame = `event: state\ndata: ${JSON.stringify(publicRec(rec))}\n\n`;
    for (const res of set) {
      try {
        res.write(frame);
      } catch (err) {
        set.delete(res);
      }
    }
  }

  bus.on('state', (rec) => broadcast(rec));
  bus.on('queue', () => {
    for (const [slug, set] of clients) {
      const rec = state.get(slug);
      if (!rec) continue;
      const frame = `event: state\ndata: ${JSON.stringify(publicRec(rec))}\n\n`;
      for (const res of set) {
        try {
          res.write(frame);
        } catch (err) {
          set.delete(res);
        }
      }
    }
  });

  function handleSSE(req, res, project) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const rec = state.get(project.slug);
    res.write(`event: state\ndata: ${JSON.stringify(publicRec(rec))}\n\n`);
    addClient(project.slug, res);
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch (err) {
        // ignore
      }
    }, 15000);
    req.on('close', () => {
      clearInterval(heartbeat);
      removeClient(project.slug, res);
    });
  }

  function legacyStatus(project, listenerPort) {
    const rec = state.get(project.slug) || {};
    const map = {
      cold: 'idle',
      idle: 'idle',
      queued: 'warming',
      provisioning: 'warming',
      building: 'warming',
      starting: 'warming',
      ready: 'ready',
      stopping: 'stopping',
      error: 'error',
      showcase: 'idle',
    };
    return {
      state: map[rec.state] || 'idle',
      message: rec.message || '',
      target: project.slug,
      deployStartedAt: rec.lastProvisionedAt || null,
      readyAt: rec.readyAt || null,
      lastActivity: rec.lastRequestAt || null,
      estimatedDeploySeconds: project.estimatedBuildSeconds,
      idleTimeoutMs: project.idleTimeoutMs,
      internalPort: project.routes[0] ? project.routes[0].upstreamPort : null,
      publicPort: listenerPort,
    };
  }

  function proxyRequest(req, res, project, route) {
    lifecycle.touch(project.slug);
    const targetPort = route.upstreamPort;
    const originalHost = req.headers.host || req.headers['x-forwarded-host'];
    const forwardedProto =
      req.headers['x-forwarded-proto'] || (req.socket && req.socket.encrypted ? 'https' : 'http');
    const headers = Object.assign({}, req.headers);
    if (project.proxy.hostMode !== 'preserve') headers.host = `127.0.0.1:${targetPort}`;
    headers['x-forwarded-proto'] = forwardedProto;
    if (originalHost) headers['x-forwarded-host'] = originalHost;
    if (!headers['x-forwarded-for'] && req.socket && req.socket.remoteAddress) {
      headers['x-forwarded-for'] = req.socket.remoteAddress;
    }
    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port: targetPort,
        path: req.url,
        method: req.method,
        headers,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res);
      }
    );
    proxyReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end(`Bad gateway: ${err.message}`);
    });
    const destroy = () => {
      try {
        proxyReq.destroy();
      } catch (err) {
        // ignore
      }
    };
    res.on('close', destroy);
    req.on('aborted', destroy);
    req.pipe(proxyReq);
  }

  function serveWarming(project, req, res) {
    const rec = state.get(project.slug);
    const html = renderWarmingPage(project, rec, config);
    res.writeHead(config.warmingHttpStatus, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Retry-After': '10',
    });
    res.end(html);
  }

  function handleShowcase(project, req, res, pathname) {
    if (pathname.startsWith('/_showcase/')) {
      const rest = pathname.slice('/_showcase/'.length);
      const slash = rest.indexOf('/');
      const asset = slash >= 0 ? rest.slice(slash + 1) : '';
      serveShowcaseAsset(project, asset, config, res);
      return;
    }
    const html = renderShowcasePage(project);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
    });
    res.end(html);
  }

  async function handleAdmin(req, res, url, listener) {
    const pathname = url.pathname;
    if (pathname === '/_fleet/healthz') {
      sendJson(res, 200, { ok: true, mode: config.mode, uptimeMs: process.uptime() * 1000 });
      return;
    }
    if (pathname === '/_fleet/registry' && req.method === 'GET') {
      sendJson(res, 200, registry.publicMetadata(state));
      return;
    }
    if (!requireAdmin(req, res)) return;

    if (pathname === '/_fleet/status' && req.method === 'GET') {
      sendJson(res, 200, lifecycle.status());
      return;
    }
    if (pathname === '/_fleet/reload' && req.method === 'POST') {
      registry.load();
      lifecycle.reconcile().catch(() => {});
      sendJson(res, 200, { ok: true, projects: registry.all().length });
      return;
    }
    if (pathname === '/_fleet/usage' && req.method === 'GET') {
      try {
        sendJson(res, 200, JSON.parse(fs.readFileSync(config.usagePath, 'utf8')));
      } catch (err) {
        sendJson(res, 200, { available: false, reason: 'usage report not generated yet' });
      }
      return;
    }

    const match = pathname.match(/^\/_fleet\/projects\/([^/]+)(?:\/(.*))?$/);
    if (!match) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    const project = registry.get(decodeURIComponent(match[1]));
    if (!project) {
      sendJson(res, 404, { error: 'unknown project' });
      return;
    }
    const action = match[2] || '';

    if (action === 'events' && req.method === 'GET') {
      handleSSE(req, res, project);
      return;
    }
    if (action === 'logs' && req.method === 'GET') {
      if (project.tier === 'showcase') {
        sendJson(res, 400, { error: 'showcase projects have no container logs' });
        return;
      }
      const tail = Math.min(1000, Math.max(10, Number(url.searchParams.get('tail') || 200)));
      try {
        const result = await docker.compose(project, 'logs', ['--tail', String(tail), '--no-color'], {
          timeoutMs: 30000,
        });
        sendText(res, 200, result.stdout || result.stderr || '', 'text/plain; charset=utf-8');
      } catch (err) {
        sendJson(res, 500, { error: err.message });
      }
      return;
    }
    if (action === 'deploy' && req.method === 'POST') {
      try {
        await lifecycle.request(project);
        sendJson(res, 202, lifecycle.projectStatus(project));
      } catch (err) {
        sendJson(res, 500, { error: err.message });
      }
      return;
    }
    if (action === 'redeploy' && req.method === 'POST') {
      try {
        await lifecycle.redeploy(project.slug);
        sendJson(res, 202, lifecycle.projectStatus(project));
      } catch (err) {
        sendJson(res, 500, { error: err.message });
      }
      return;
    }
    if (action === 'teardown' && req.method === 'POST') {
      try {
        await lifecycle.teardown(project.slug);
        sendJson(res, 200, lifecycle.projectStatus(project));
      } catch (err) {
        sendJson(res, 500, { error: err.message });
      }
      return;
    }
    if (action === 'reset-db' && req.method === 'POST') {
      try {
        await lifecycle.resetDb(project.slug);
        sendJson(res, 202, lifecycle.projectStatus(project));
      } catch (err) {
        sendJson(res, 500, { error: err.message });
      }
      return;
    }
    if (action === '' && req.method === 'GET') {
      const status = lifecycle.projectStatus(project);
      const rec = state.get(project.slug);
      status.lastLogs = rec ? rec.lastLogs : '';
      sendJson(res, 200, status);
      return;
    }
    sendJson(res, 404, { error: 'not found' });
    void listener;
  }

  async function handleLegacy(req, res, url, project, listener) {
    if (!project) {
      sendJson(res, 404, { error: 'unknown project' });
      return;
    }
    const pathname = url.pathname;
    if (pathname === '/_ondemand/status') {
      sendJson(res, 200, legacyStatus(project, listener.port));
      return;
    }
    if (pathname === '/_ondemand/events') {
      handleSSE(req, res, project);
      return;
    }
    if (!requireAdmin(req, res)) return;
    if (pathname === '/_ondemand/deploy' && req.method === 'POST') {
      try {
        await lifecycle.request(project);
        await lifecycle.waitForState(project.slug, ['ready', 'error'], 900000);
        const rec = state.get(project.slug);
        if (rec.state === 'error') {
          sendJson(res, 500, { error: rec.lastError || 'deploy failed' });
          return;
        }
        sendJson(res, 200, legacyStatus(project, listener.port));
      } catch (err) {
        sendJson(res, 500, { error: err.message });
      }
      return;
    }
    if (pathname === '/_ondemand/teardown' && req.method === 'POST') {
      try {
        await lifecycle.teardown(project.slug);
        sendJson(res, 200, legacyStatus(project, listener.port));
      } catch (err) {
        sendJson(res, 500, { error: err.message });
      }
      return;
    }
    if (pathname === '/_ondemand/redeploy' && req.method === 'POST') {
      try {
        await lifecycle.redeploy(project.slug);
        await lifecycle.waitForState(project.slug, ['ready', 'error'], 900000);
        const rec = state.get(project.slug);
        if (rec.state === 'error') {
          sendJson(res, 500, { error: rec.lastError || 'redeploy failed' });
          return;
        }
        sendJson(res, 200, legacyStatus(project, listener.port));
      } catch (err) {
        sendJson(res, 500, { error: err.message });
      }
      return;
    }
    sendJson(res, 404, { error: 'not found' });
  }

  function handlerFactory(listener) {
    return function handler(req, res) {
      let url;
      try {
        url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      } catch (err) {
        sendText(res, 400, 'bad request');
        return;
      }
      const pathname = url.pathname;

      if (pathname === '/_fleet/events') {
        const project = resolveProject(req, listener);
        if (!project) {
          sendJson(res, 404, { error: 'unknown project' });
          return;
        }
        handleSSE(req, res, project);
        return;
      }
      if (pathname.startsWith('/_fleet/')) {
        handleAdmin(req, res, url, listener).catch((err) => {
          log.error(`[router] admin error: ${err.stack || err.message}`);
          if (!res.headersSent) sendJson(res, 500, { error: err.message });
        });
        return;
      }

      const project = resolveProject(req, listener);
      if (!project) {
        sendText(res, 404, 'Unknown host');
        return;
      }
      registry.ensureFresh();

      if (pathname.startsWith('/_ondemand/')) {
        handleLegacy(req, res, url, project, listener).catch((err) => {
          log.error(`[router] legacy error: ${err.stack || err.message}`);
          if (!res.headersSent) sendJson(res, 500, { error: err.message });
        });
        return;
      }

      if (!project.enabled) {
        const body = renderUnavailablePage(project);
        res.writeHead(404, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Length': Buffer.byteLength(body),
        });
        res.end(body);
        logAccess(req, res, project, null);
        return;
      }

      if (project.tier === 'showcase') {
        handleShowcase(project, req, res, pathname);
        logAccess(req, res, project, null);
        return;
      }

      const rec = state.get(project.slug);
      if (rec && rec.state === 'ready') {
        const host = String(req.headers.host || '').split(':')[0].toLowerCase();
        const route = project.routes.find((r) => r.hostname === host) || project.routes[0];
        res.on('finish', () => logAccess(req, res, project, route));
        proxyRequest(req, res, project, route);
        return;
      }

      lifecycle.request(project).catch((err) => {
        log.warn(`[router] wake failed for ${project.slug}: ${err.message}`);
      });
      res.on('finish', () => logAccess(req, res, project, null));
      serveWarming(project, req, res);
    };
  }

  function handleUpgrade(req, socket, head, listener) {
    const project = resolveProject(req, listener);
    if (!project || project.tier === 'showcase') {
      socket.destroy();
      return;
    }
    const rec = state.get(project.slug);
    if (!rec || rec.state !== 'ready') {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const host = String(req.headers.host || '').split(':')[0].toLowerCase();
    const route = project.routes.find((r) => r.hostname === host) || project.routes[0];
    const upstream = net.connect(route.upstreamPort, '127.0.0.1', () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      lines.push('', '');
      upstream.write(lines.join('\r\n'));
      if (head && head.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    upstream.on('error', () => {
      socket.destroy();
    });
    socket.on('error', () => {
      upstream.destroy();
    });
    socket.on('close', () => upstream.destroy());
    upstream.on('close', () => socket.destroy());
    lifecycle.touch(project.slug);
  }

  function startListener(port, defaultSlug) {
    const listener = { port, defaultSlug };
    const server = http.createServer(handlerFactory(listener));
    server.on('upgrade', (req, socket, head) => handleUpgrade(req, socket, head, listener));
    servers.push(server);
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        log.info(`[router] listening on 127.0.0.1:${port}${defaultSlug ? ` (legacy ${defaultSlug})` : ''}`);
        resolve(server);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });
  }

  async function start() {
    await startListener(config.port, null);
    if (config.legacyListeners && config.legacyPorts) {
      for (const [port, slug] of Object.entries(config.legacyPorts)) {
        try {
          await startListener(Number(port), slug);
        } catch (err) {
          log.warn(`[router] legacy listener ${port} not started: ${err.message}`);
        }
      }
    }
  }

  function stop() {
    for (const server of servers) {
      try {
        server.close();
      } catch (err) {
        // ignore
      }
    }
    for (const set of clients.values()) {
      for (const res of set) {
        try {
          res.end();
        } catch (err) {
          // ignore
        }
      }
    }
    clients.clear();
  }

  return { start, stop, handlerFactory, startListener, legacyStatus };
}

module.exports = { createRouter };
