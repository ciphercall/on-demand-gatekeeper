'use strict';

function escapeHtml(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function phaseLabel(rec) {
  if (!rec) return 'Preparing';
  switch (rec.state) {
    case 'queued':
      return rec.queuePosition ? `Queued — position ${rec.queuePosition}` : 'Queued';
    case 'provisioning':
      return 'Preparing source and environment';
    case 'building':
      return 'Building images';
    case 'starting':
      return 'Starting services';
    case 'ready':
      return 'Ready';
    case 'error':
      return 'Deploy failed';
    default:
      return 'Preparing';
  }
}

function renderWarmingPage(project, rec, config) {
  const state = rec ? rec.state : 'cold';
  const message = rec && rec.message ? rec.message : phaseLabel(rec);
  const estimate = project.estimatedBuildSeconds || 180;
  const host = project.hostnames[0] || project.slug;
  const title = escapeHtml(project.name || project.slug);
  const phase = escapeHtml(phaseLabel(rec));
  const msg = escapeHtml(message);
  const queue = rec && rec.queuePosition ? escapeHtml(`Position ${rec.queuePosition}`) : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title} — preparing</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: radial-gradient(1200px 600px at 50% -10%, #1e293b, #020617);
    color: #e2e8f0;
  }
  .card {
    width: min(520px, 92vw); padding: 34px 30px; border-radius: 18px;
    background: rgba(15, 23, 42, 0.78); border: 1px solid rgba(148,163,184,0.18);
    backdrop-filter: blur(10px); box-shadow: 0 24px 70px rgba(0,0,0,0.5);
    text-align: center;
  }
  .host { color: #38bdf8; font-size: 12px; letter-spacing: .08em; text-transform: uppercase; margin-bottom: 10px; }
  h1 { margin: 0 0 8px; font-size: 23px; font-weight: 650; }
  .sub { color: #94a3b8; font-size: 14px; margin: 0 0 22px; }
  .bar { height: 8px; border-radius: 999px; background: rgba(148,163,184,0.15); overflow: hidden; margin: 18px 0 8px; }
  .fill { height: 100%; width: 4%; border-radius: 999px; background: linear-gradient(90deg,#38bdf8,#818cf8); transition: width .45s ease; }
  .row { display: flex; justify-content: space-between; font-size: 12px; color: #94a3b8; gap: 12px; }
  .status { margin-top: 16px; font-size: 14px; color: #cbd5e1; min-height: 20px; }
  .phase { margin-top: 8px; font-size: 12px; color: #64748b; }
  .spinner { width: 36px; height: 36px; margin: 0 auto 16px; border: 3px solid rgba(148,163,184,0.2); border-top-color: #38bdf8; border-radius: 50%; animation: spin .9s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .err { color: #fca5a5; }
  button { margin-top: 16px; padding: 9px 16px; border-radius: 9px; border: 1px solid rgba(148,163,184,0.3); background: rgba(30,41,59,0.85); color: #e2e8f0; cursor: pointer; font-size: 13px; }
  button:hover { background: rgba(51,65,85,0.95); }
  .hidden { display: none; }
  .note { margin-top: 18px; font-size: 11px; color: #64748b; line-height: 1.5; }
</style>
</head>
<body>
  <div class="card">
    <div class="host">${escapeHtml(host)}</div>
    <div class="spinner" id="spinner"></div>
    <h1>${title}</h1>
    <p class="sub">This project is hosted on demand. It is starting up for you.</p>
    <div class="bar"><div class="fill" id="fill"></div></div>
    <div class="row"><span id="elapsed">0s elapsed</span><span id="remaining">~${estimate}s remaining</span></div>
    <div class="status" id="status">${msg}</div>
    <div class="phase" id="phase">${phase}${queue ? ` · ${queue}` : ''}</div>
    <button id="retry" class="hidden" onclick="location.reload()">Retry</button>
    <div class="note">Cold starts can take a few minutes. The page will continue automatically.</div>
  </div>
<script>
  const estimate = ${estimate};
  const started = Date.now();
  const fill = document.getElementById('fill');
  const elapsedEl = document.getElementById('elapsed');
  const remainingEl = document.getElementById('remaining');
  const statusEl = document.getElementById('status');
  const phaseEl = document.getElementById('phase');
  const retryBtn = document.getElementById('retry');
  const spinner = document.getElementById('spinner');
  const state = ${JSON.stringify(state)};
  const queuePosition = ${JSON.stringify(rec && rec.queuePosition ? rec.queuePosition : null)};

  function tick() {
    const sec = Math.floor((Date.now() - started) / 1000);
    elapsedEl.textContent = sec + 's elapsed';
    const rem = Math.max(0, estimate - sec);
    remainingEl.textContent = '~' + rem + 's remaining';
    const pct = Math.min(95, 4 + (sec / Math.max(estimate, 1)) * 91);
    fill.style.width = pct + '%';
  }
  setInterval(tick, 500);
  tick();

  function showError(message) {
    statusEl.textContent = message || 'Deploy failed.';
    statusEl.classList.add('err');
    spinner.classList.add('hidden');
    retryBtn.classList.remove('hidden');
  }

  try {
    const es = new EventSource('/_fleet/events');
    es.addEventListener('state', (event) => {
      let data;
      try { data = JSON.parse(event.data); } catch (e) { return; }
      if (data.message) statusEl.textContent = data.message;
      if (data.state === 'ready') {
        fill.style.width = '100%';
        statusEl.textContent = 'Ready — redirecting…';
        setTimeout(() => { location.href = location.pathname; }, 350);
        es.close();
      } else if (data.state === 'error') {
        showError(data.message);
      } else if (data.state) {
        phaseEl.textContent = data.state;
      }
    });
    es.onerror = () => { /* keep retrying */ };
  } catch (err) {
    statusEl.textContent = 'Unable to stream progress. Refresh to check.';
  }
  if (state === 'error') showError(${JSON.stringify(message)});
</script>
</body>
</html>`;
}

function renderUnavailablePage(project) {
  const title = escapeHtml(project.name || project.slug);
  const host = escapeHtml((project.hostnames && project.hostnames[0]) || project.slug);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title} — not available</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #070b14; color: #e2e8f0; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { width: min(560px, calc(100vw - 32px)); padding: 36px; border-radius: 18px; background: #0d1524; border: 1px solid #1e293b; box-shadow: 0 20px 60px rgba(0,0,0,.35); }
  .host { margin: 0 0 10px; color: #67e8f9; font-size: 12px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; }
  h1 { margin: 0 0 14px; font-size: 26px; line-height: 1.2; }
  p { margin: 0 0 12px; color: #94a3b8; font-size: 14px; line-height: 1.6; }
  a { color: #67e8f9; text-decoration: none; font-size: 13px; font-weight: 600; }
  a:hover { text-decoration: underline; }
</style>
</head>
<body>
<main>
  <p class="host">${host}</p>
  <h1>${title}</h1>
  <p>This project is not enabled in the fleet registry yet.</p>
  <p>It has not been deployed on this VPS. The portfolio owner can enable it from the VPS dashboard or the fleet registry.</p>
  <a href="https://dashboard.ciphercall.dev">Open the VPS dashboard</a>
</main>
</body>
</html>`;
}

module.exports = { renderWarmingPage, renderUnavailablePage, escapeHtml, phaseLabel };
