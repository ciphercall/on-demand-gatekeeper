'use strict';

const fs = require('fs');
const path = require('path');

function escapeHtml(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderShowcasePage(project) {
  const showcase = project.showcase || {};
  const screenshots = Array.isArray(showcase.screenshots) ? showcase.screenshots : [];
  const stack = Array.isArray(showcase.stack) ? showcase.stack : [];
  const title = escapeHtml(project.name || project.slug);
  const summary = escapeHtml(showcase.summary || '');
  const kind = escapeHtml(showcase.kind || 'project');
  const repoUrl = showcase.repoUrl ? escapeHtml(showcase.repoUrl) : '';
  const demoUrl = showcase.demoUrl ? escapeHtml(showcase.demoUrl) : '';
  const images = screenshots
    .map((asset) => {
      const name = String(asset).split('/').pop();
      return `<img src="/_showcase/${encodeURIComponent(project.slug)}/${encodeURIComponent(name)}" alt="${title} screenshot" loading="lazy" />`;
    })
    .join('\n');
  const chips = stack.map((item) => `<span class="chip">${escapeHtml(item)}</span>`).join('');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #020617; color: #e2e8f0; }
  main { max-width: 980px; margin: 0 auto; padding: 56px 24px 80px; }
  .kicker { color: #38bdf8; text-transform: uppercase; letter-spacing: .14em; font-size: 11px; }
  h1 { font-size: clamp(28px, 5vw, 46px); margin: 10px 0 14px; }
  p { color: #94a3b8; line-height: 1.7; font-size: 16px; max-width: 720px; }
  .chips { display: flex; flex-wrap: wrap; gap: 8px; margin: 24px 0; }
  .chip { border: 1px solid rgba(148,163,184,.25); background: rgba(30,41,59,.7); padding: 5px 10px; border-radius: 999px; font-size: 12px; color: #cbd5e1; }
  .actions { display: flex; gap: 12px; flex-wrap: wrap; margin: 28px 0 40px; }
  a.button { display: inline-block; padding: 11px 18px; border-radius: 10px; text-decoration: none; font-size: 14px; font-weight: 600; border: 1px solid rgba(148,163,184,.3); color: #e2e8f0; }
  a.primary { background: linear-gradient(90deg,#0ea5e9,#6366f1); border: 0; color: #fff; }
  .gallery { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; }
  .gallery img { width: 100%; border-radius: 14px; border: 1px solid rgba(148,163,184,.2); background: #0f172a; }
  .note { margin-top: 40px; padding: 16px 18px; border-radius: 12px; background: rgba(30,41,59,.55); border: 1px solid rgba(148,163,184,.15); color: #94a3b8; font-size: 13px; }
  footer { margin-top: 40px; color: #64748b; font-size: 12px; }
</style>
</head>
<body>
<main>
  <div class="kicker">${kind} project</div>
  <h1>${title}</h1>
  <p>${summary}</p>
  <div class="chips">${chips}</div>
  <div class="actions">
    ${demoUrl ? `<a class="button primary" href="${demoUrl}">Open demo</a>` : ''}
    ${repoUrl ? `<a class="button" href="${repoUrl}">View repository</a>` : ''}
    <a class="button" href="https://gazi.ciphercall.dev">Back to portfolio</a>
  </div>
  <div class="gallery">${images}</div>
  <div class="note">This project is a desktop, mobile, CLI, or tooling build and is presented as a static case study. It does not run as a web container on this VPS.</div>
  <footer>Hosted on the ciphercall.dev on-demand fleet.</footer>
</main>
</body>
</html>`;
}

function contentType(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.svg') return 'image/svg+xml';
  if (ext === '.pdf') return 'application/pdf';
  return 'application/octet-stream';
}

function serveShowcaseAsset(project, assetName, config, res) {
  const root = path.resolve(config.showcaseDir, 'assets', project.slug);
  const file = path.resolve(root, path.basename(String(assetName || '')));
  if (!file.startsWith(root + path.sep) && file !== root) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('forbidden');
    return;
  }
  let data;
  try {
    data = fs.readFileSync(file);
  } catch (err) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
    return;
  }
  res.writeHead(200, {
    'Content-Type': contentType(file),
    'Cache-Control': 'public, max-age=86400',
    'Content-Length': data.length,
  });
  res.end(data);
}

module.exports = { renderShowcasePage, serveShowcaseAsset, escapeHtml };
