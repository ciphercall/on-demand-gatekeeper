'use strict';

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const sourceDir = path.join(root, 'config', 'projects');
const targetDir = path.join(root, 'config', 'projects.local');

const projects = [
  {
    file: 'hms-hospital.json',
    overrides: {
      APP_URL: 'http://hms-hospital.local:8010',
      ASSET_URL: 'http://hms-hospital.local:8010',
    },
  },
  {
    file: 'scada-ems.json',
    overrides: {
      NEXTAUTH_URL: 'http://scada-ems.local:8010',
      NEXTAUTH_URL_INTERNAL: 'http://127.0.0.1:8101',
      AUTH_TRUST_HOST: 'true',
      NODE_ENV: 'production',
    },
  },
  {
    file: 'dxg-agency.json',
    overrides: {
      NEXT_PUBLIC_SITE_URL: 'http://dxg-agency.local:8010',
      NODE_ENV: 'production',
    },
  },
];

fs.mkdirSync(targetDir, { recursive: true });
for (const item of projects) {
  const project = JSON.parse(fs.readFileSync(path.join(sourceDir, item.file), 'utf8'));
  const host = `${project.slug}.local`;
  project.enabled = true;
  project.hostnames = [host];
  project.publicUrl = `http://${host}:8010`;
  project.routes = (project.routes || []).map((route) => ({ ...route, hostname: host }));
  project.env = project.env || {};
  project.env.overrides = { ...(project.env.overrides || {}), ...item.overrides };
  project.logSources = [`.fleet-logs/access/${project.slug}.log`];
  fs.writeFileSync(path.join(targetDir, item.file), `${JSON.stringify(project, null, 2)}\n`);
  console.log(`wrote ${path.join(targetDir, item.file)}`);
}
