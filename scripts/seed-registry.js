'use strict';

/**
 * Generates the fleet registry entries for the 32 portfolio projects plus the
 * live infrastructure projects. Existing files are left alone unless --force.
 *
 * Usage: node scripts/seed-registry.js [--force]
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PROJECTS_DIR = path.join(ROOT, 'config', 'projects');
const LOCAL_DIR = path.join(ROOT, 'config', 'projects.local');
const FORCE = process.argv.includes('--force');

const DB_STEPS = {
  laravel: {
    migrate: 'php artisan migrate --force',
    seed: 'php artisan db:seed --force',
  },
  prisma: {
    migrate: 'npx prisma migrate deploy',
    seed: 'npx prisma db seed',
  },
  none: {},
};

const DEMOS = [
  {
    slug: 'hms-hospital',
    name: 'HMS Hospital Management',
    folder: 'hms',
    branch: 'main',
    engine: 'mysql',
    db: 'laravel',
    port: 8100,
    summary: 'Hospital management system with appointments, billing, pharmacy, and role-based operations.',
  },
  {
    slug: 'scada-ems',
    name: 'SCADA Energy Management',
    folder: 'scada_control_center',
    branch: 'main',
    engine: 'mysql',
    db: 'prisma',
    port: 8101,
    summary: 'Next.js SCADA energy monitoring dashboard with Prisma and live plant metrics.',
  },
  {
    slug: 'dxg-agency',
    name: 'DXG Agency Website',
    folder: 'dxg-website',
    branch: 'main',
    engine: 'none',
    db: 'none',
    port: 8102,
    summary: 'Agency marketing site built with Next.js, TypeScript, and Tailwind CSS.',
  },
  {
    slug: 'swop',
    name: 'SWOP Marketplace',
    folder: 'swop-app-backend',
    branch: 'main',
    engine: 'mongo',
    db: 'none',
    port: 8103,
    summary: 'Real-time marketplace with Node.js, Next.js, MongoDB, and Socket.IO.',
  },
  {
    slug: 'sales-accounting-erp',
    name: 'Sales & Accounting ERP',
    folder: 'sales-deploy',
    branch: 'gazi',
    engine: 'postgres',
    db: 'laravel',
    port: 8104,
    extraHostnames: ['pphl-accounts-erp.ciphercall.dev'],
    extraPaths: ['pphl_account-laravel', 'pphl-accounts-client'],
    shaPath: 'pphl_account-laravel',
    summary: 'Sales, POS, ledger, and accounting ERP with a React/Vite administration client.',
  },
  {
    slug: 'hvac-bms',
    name: 'HVAC BMS Control Center',
    folder: 'bms_control_center',
    branch: 'main',
    engine: 'mongo',
    db: 'none',
    port: 8105,
    compose: 'docker/docker-compose.yml',
    service: 'api',
    summary: 'MERN building-management dashboard for AHU, chiller, and cooling-tower operations.',
  },
  {
    slug: 'fishmeaqua',
    name: 'FishMeAqua',
    folder: 'fishmeaqua.com',
    branch: 'main',
    engine: 'mysql',
    db: 'none',
    port: 8106,
    summary: 'Aquaculture commerce site on a custom PHP core with catalogue and order flows.',
  },
  {
    slug: 'peoples-weight-scale',
    name: 'Peoples Weight Scale (web companion)',
    folder: 'PeoplesWeightScale',
    branch: 'gazi',
    engine: 'mysql',
    db: 'laravel',
    port: 8107,
    summary: 'Web companion for the weight-scale connector with weighing records and reports.',
  },
  {
    slug: 'peoples-erp',
    name: 'Peoples ERP / HRM',
    folder: 'pphl_erp',
    branch: 'main',
    engine: 'mysql',
    db: 'laravel',
    port: 8108,
    extraPaths: ['PeoplesHRM_FontEnd'],
    shaPath: 'pphl_erp',
    summary: 'HR, attendance, payroll, and employee self-service ERP with a React frontend.',
  },
  {
    slug: 'pphl-supply-chain',
    name: 'PPHL Supply Chain',
    folder: 'scm-deploy',
    branch: 'main',
    engine: 'postgres',
    db: 'laravel',
    port: 8109,
    extraPaths: ['Backend_Supply_Chain_Management', 'FontEnd_PeoplesSupplyChain'],
    shaPath: 'Backend_Supply_Chain_Management',
    summary: 'Multi-company supply-chain ERP with inventory, procurement, sales, and vehicle logistics.',
  },
  {
    slug: 'pphl-farm-hatchery',
    name: 'PPHL Farm & Hatchery',
    folder: 'pfh-deploy',
    branch: 'main',
    engine: 'postgres',
    db: 'laravel',
    port: 8110,
    extraPaths: ['peoples_farm_and_hatchery_backend'],
    shaPath: 'peoples_farm_and_hatchery_backend',
    summary: 'Poultry farm and hatchery ERP with stock ledger, batches, and production planning.',
  },
  {
    slug: 'zkteco-attendance',
    name: 'ZKTeco Attendance Automation',
    folder: 'zkteco-Automation-management-PPHL',
    branch: 'main',
    engine: 'postgres17',
    db: 'laravel',
    port: 8111,
    extraPaths: ['zkteco-adms-api'],
    shaPath: 'zkteco-Automation-management-PPHL',
    summary: 'Biometric attendance automation with ZKTeco devices, Livewire operations, and Redis queues.',
  },
  {
    slug: 'cinematic-video-engine',
    name: 'Cinematic Video Engine',
    folder: 'cinematic-video-engine',
    branch: 'main',
    engine: 'none',
    db: 'none',
    port: 8112,
    compose: 'docker/docker-compose.yml',
    service: 'api',
    summary: 'Automated cinematic video generation with FFmpeg, LLM scripting, and TTS.',
  },
  {
    slug: 'workflow-video-studio',
    name: 'Workflow Video Studio',
    folder: 'workflow-video-studio',
    branch: 'main',
    engine: 'none',
    db: 'none',
    port: 8113,
    summary: 'Browser workflow recorder and video renderer built on Playwright and FFmpeg.',
  },
];

const SHOWCASE = [
  {
    slug: 'live-chat-application',
    name: 'Live Chat Application',
    kind: 'web',
    stack: ['Node.js', 'WebRTC', 'Socket.IO', 'MongoDB'],
    summary: 'Real-time chat and presence platform with WebRTC calling and socket-based messaging.',
  },
  {
    slug: 'anazbd-multivendor-ecommerce',
    name: 'AnazBD Multivendor Ecommerce',
    kind: 'web',
    stack: ['Laravel', 'PHP', 'MySQL'],
    summary: 'Multivendor marketplace with vendor onboarding, catalog, and order settlement.',
  },
  {
    slug: 'glamourglow-inventory-ocr',
    name: 'GlamourGlow Inventory OCR',
    kind: 'web',
    stack: ['Laravel', 'jQuery', 'OCR', 'Gmail API'],
    summary: 'Inventory system that reads supplier invoices from Gmail and reconciles stock with OCR.',
  },
  {
    slug: 'callbien-food-delivery',
    name: 'CallBien Food Delivery',
    kind: 'web',
    stack: ['Laravel', 'PHP', 'MySQL'],
    summary: 'Food-delivery ordering flow with outlets, riders, and order lifecycle tracking.',
  },
  {
    slug: 'the-furniture-singapore',
    name: 'The Furniture Singapore',
    kind: 'web',
    stack: ['PHP', 'Ajax', 'REST'],
    summary: 'Furniture catalogue and enquiry site with a lightweight PHP and Ajax front end.',
  },
  {
    slug: 'siemens-plc-1214c',
    name: 'Siemens PLC 1214C Integration',
    kind: 'industrial',
    stack: ['Siemens PLC', 'SCL', 'Ladder', 'OPC-UA', 'Node-RED'],
    summary: 'Industrial control integration for a Siemens S7-1214C PLC with OPC-UA and Node-RED.',
  },
  {
    slug: 'employee-attendance-app',
    name: 'Employee Attendance App',
    kind: 'mobile',
    stack: ['Flutter', 'Dart', 'Laravel API'],
    summary: 'Android attendance app with biometric login, offline punches, and OTA updates.',
    repoUrl: 'https://github.com/ciphercall/employee_attendance',
  },
  {
    slug: 'nuvista-inspection',
    name: 'Nuvista Vision Inspection',
    kind: 'desktop',
    stack: ['Tauri', 'React', 'Rust', 'Python', 'OpenCV', 'MongoDB'],
    summary: 'Desktop machine-vision inspection HMI with a Tauri shell and Python sidecar.',
  },
  {
    slug: 'weight-scale-connector',
    name: 'Weight Scale Connector',
    kind: 'desktop',
    stack: ['Python', 'Tkinter', 'pyserial', 'PyInstaller'],
    summary: 'Serial weight-scale connector with a desktop capture tool and a web companion.',
  },
  {
    slug: 'pharma-qc-inspector',
    name: 'Pharma QC Inspector',
    kind: 'desktop',
    stack: ['Python', 'PyQt6', 'OpenCV'],
    summary: 'Pharmaceutical quality-control vision tool for defect inspection on the production line.',
  },
  {
    slug: 'dental-tooth-segmenter',
    name: 'Dental Tooth Segmenter',
    kind: 'desktop',
    stack: ['Python', 'Tkinter', 'trimesh', 'pyglet'],
    summary: 'Desktop 3D dental mesh annotation and tooth-region segmentation tool.',
  },
  {
    slug: 'floating-print',
    name: 'Floating Print',
    kind: 'desktop',
    stack: ['C++', 'Win32', 'CMake'],
    summary: 'Native Windows floating print utility for quick document and label printing.',
  },
  {
    slug: 'on-demand-gatekeeper',
    name: 'On-Demand Gatekeeper',
    kind: 'tooling',
    stack: ['Node.js', 'Docker', 'HTTP proxy'],
    summary: 'The always-on fleet gatekeeper that wakes, proxies, and sleeps this portfolio on demand.',
  },
  {
    slug: 'rocket-launcher-ota',
    name: 'Rocket Launcher OTA',
    kind: 'tooling',
    stack: ['PowerShell', 'GitHub API'],
    summary: 'OTA release pipeline that publishes signed APK manifests and update metadata.',
  },
  {
    slug: 'scm-data-migration',
    name: 'SCM Data Migration Toolkit',
    kind: 'tooling',
    stack: ['Python', 'Google Apps Script', 'Excel'],
    summary: 'Migration toolkit for importing sector stock, vendor sheets, and scraped data into SCM.',
  },
  {
    slug: 'gazi-portfolio-companion-app',
    name: 'Gazi Portfolio Companion App',
    kind: 'mobile',
    stack: ['Flutter', 'Dart'],
    summary: 'Offline-first Flutter companion for the portfolio with cached case studies and OTA updates.',
  },
];

function demoProject(entry) {
  const hostnames = [`${entry.slug}.ciphercall.dev`, ...(entry.extraHostnames || [])];
  const routes = hostnames.map((hostname) => ({
    hostname,
    upstreamPort: entry.port,
    readyUrl: `http://127.0.0.1:${entry.port}/`,
  }));
  const steps = DB_STEPS[entry.db] || {};
  const project = {
    slug: entry.slug,
    name: entry.name,
    tier: 'demo',
    enabled: false,
    hostnames,
    routes,
    publicUrl: `https://${hostnames[0]}`,
    repo: {
      path: entry.folder,
      branch: entry.branch || 'main',
      ...(entry.shaPath ? { shaPath: entry.shaPath } : {}),
      ...(entry.extraPaths ? { extraPaths: entry.extraPaths } : {}),
    },
    compose: {
      file: entry.compose || 'deploy/docker-compose.yml',
      envFile: entry.envFile || 'deploy/.env',
      fleetOverride: entry.fleetOverride || 'deploy/docker-compose.fleet.yml',
      projectName: entry.slug,
      service: entry.service || 'app',
      cwd: entry.cwd || 'deploy',
    },
    build: {
      strategy: 'on-first-provision',
      images: [`${entry.slug}/app`],
      gitShaArg: 'GIT_SHA',
      imagePrefix: entry.slug,
    },
    env: {
      manage: true,
      template: entry.envTemplate || 'deploy/.env.example',
      generated: ['APP_KEY', 'JWT_SECRET'],
      overrides: {},
    },
    health: {
      url: `http://127.0.0.1:${entry.port}/api/health`,
      expectStatus: 200,
      readyUrls: [`http://127.0.0.1:${entry.port}/`],
    },
    database:
      entry.engine === 'none'
        ? { mode: 'dedicated', engine: 'postgres', seedMode: 'never' }
        : {
            mode: 'shared',
            engine: entry.engine,
            name: `${entry.slug.replace(/-/g, '_')}_demo`,
            user: `${entry.slug.replace(/-/g, '_')}_demo`,
            ...steps,
            service: entry.service || 'app',
            seedMode: steps.seed ? 'if-empty' : 'never',
          },
    resources: { memoryMb: 1024, cpus: 1 },
    idleTimeoutMs: 2 * 60 * 60 * 1000,
    estimatedBuildSeconds: 240,
    demo: {
      enabled: true,
      env: {
        DEMO_MODE: 'true',
        MAIL_MAILER: 'log',
        QUEUE_CONNECTION: 'sync',
      },
    },
    logSources: [`/opt/fleet/logs/access/${entry.slug}.log`],
  };
  return project;
}

function showcaseProject(entry) {
  return {
    slug: entry.slug,
    name: entry.name,
    tier: 'showcase',
    enabled: false,
    hostnames: [`${entry.slug}.ciphercall.dev`],
    routes: [],
    publicUrl: `https://${entry.slug}.ciphercall.dev`,
    showcase: {
      kind: entry.kind,
      summary: entry.summary,
      stack: entry.stack,
      ...(entry.repoUrl ? { repoUrl: entry.repoUrl } : {}),
      screenshots: [],
    },
    logSources: [],
  };
}

function writeProject(dir, project) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${project.slug}.json`);
  if (fs.existsSync(file) && !FORCE) {
    console.log(`skip ${path.relative(ROOT, file)} (exists)`);
    return;
  }
  fs.writeFileSync(file, `${JSON.stringify(project, null, 2)}\n`);
  console.log(`write ${path.relative(ROOT, file)}`);
}

fs.mkdirSync(PROJECTS_DIR, { recursive: true });
for (const demo of DEMOS) writeProject(PROJECTS_DIR, demoProject(demo));
for (const show of SHOWCASE) writeProject(PROJECTS_DIR, showcaseProject(show));

// Local registry: copy the four live project files plus fixtures. The live files
// already contain their local overrides.
fs.mkdirSync(LOCAL_DIR, { recursive: true });
for (const slug of ['gazi-portfolio', 'studio-web', 'dropshipbd', 'ai-invoice']) {
  const source = path.join(PROJECTS_DIR, `${slug}.json`);
  const target = path.join(LOCAL_DIR, `${slug}.json`);
  if (fs.existsSync(source)) {
    fs.copyFileSync(source, target);
    console.log(`copy ${path.relative(ROOT, target)}`);
  }
}

console.log(`\nRegistry seeded: ${DEMOS.length} demos, ${SHOWCASE.length} showcases.`);
console.log('Set "enabled": true on a project only when its recipe is ready.');
