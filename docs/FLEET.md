# Fleet Gatekeeper — architecture and operations

The fleet gatekeeper is the multi-project evolution of the single-project
on-demand gatekeeper. One Node process owns every project hostname, provisions a
project on first request, proxies it while healthy, and tears it down after its
idle timeout. The legacy `src/server.js` remains available for one-project
deployments and rollback.

## 1. Components

```
Cloudflare tunnel (hostnames + wildcard)
        │
        ▼
fleet-gatekeeper :8010 (host network)
  ├─ registry        config/projects/*.json
  ├─ router          Host header -> project -> route
  ├─ lifecycle       cold -> queued -> provisioning -> building -> starting -> ready -> idle
  ├─ provisioner     git / env / DB / build / up / health / rollback / cleanup
  ├─ state store     /opt/fleet/state/state.json + locks
  ├─ SSE + warming   per-project progress, queue position
  ├─ showcase        static pages for non-web projects
  └─ access logs     /opt/fleet/logs/access/<slug>.log

per-project compose stacks (loopback, capped)
        │
        ▼
fleet-postgres / fleet-postgres17 / fleet-mysql / fleet-mongo / fleet-redis
```

Modules:

| File | Responsibility |
|---|---|
| `src/fleet-server.js` | Entrypoint; loads config/registry/state and starts the router |
| `src/fleet/config.js` | `FLEET_*` env + `config/fleet.json` |
| `src/fleet/registry.js` | Loads one JSON file per project, validates, indexes by slug/host |
| `src/fleet/state.js` | Durable state, queue, warm count, LRU candidate, locks |
| `src/fleet/docker.js` | Docker/compose CLI wrappers, health probes, memory, managed containers |
| `src/fleet/secrets.js` | Secret files and env rendering |
| `src/fleet/db-env.js` | Generates `deploy/fleet-db.env` and keeps it in sync with secrets |
| `src/fleet/provisioner.js` | Full provisioning pipeline and rollback |
| `src/fleet/lifecycle.js` | Request coalescing, queue, eviction, idle/stamp watchers |
| `src/fleet/router.js` | Host routing, admin API, SSE, proxy, WebSocket, access logs |
| `src/fleet/warming.js` | Warming/queue page |
| `src/fleet/showcase.js` | Static showcase renderer |

## 2. Registry

`config/fleet.json` holds defaults, limits, shared DB endpoints, and paths.
`config/projects/<slug>.json` holds one project. The loader accepts a single
object, an array, or `{projects:[...]}`.

Required fields for an enabled non-showcase project:

```json
{
  "slug": "hms-hospital",
  "name": "HMS Hospital Management",
  "tier": "demo",
  "enabled": true,
  "hostnames": ["hms-hospital.ciphercall.dev"],
  "routes": [{ "hostname": "hms-hospital.ciphercall.dev", "upstreamPort": 8100 }],
  "repo": { "path": "hms", "branch": "main" },
  "compose": {
    "file": "deploy/docker-compose.yml",
    "envFile": "deploy/.env",
    "fleetOverride": "deploy/docker-compose.fleet.yml",
    "projectName": "hms-hospital",
    "service": "app",
    "cwd": "deploy"
  },
  "build": { "strategy": "on-first-provision", "images": ["hms-hospital/app", "hms-hospital/web"], "imagePrefix": "hms-hospital" },
  "env": {
    "manage": true,
    "template": "deploy/.env.example",
    "generated": ["APP_KEY", "JWT_SECRET"],
    "secretRefs": { "SHARED_SECRET": "shared_secret_file_name" },
    "overrides": {}
  },
  "health": { "url": "http://127.0.0.1:8100/login", "expectStatus": 200 },
  "database": {
    "mode": "shared",
    "engine": "mysql",
    "name": "hms_hospital_demo",
    "user": "hms_hospital_demo",
    "migrate": "php artisan migrate --force",
    "seed": "php artisan db:seed --force",
    "seedMode": "if-empty",
    "service": "app"
  },
  "resources": { "memoryMb": 1024, "cpus": 1 },
  "idleTimeoutMs": 7200000,
  "estimatedBuildSeconds": 240
}
```

- `repo.path` is relative to `workspaceRoot` (`/opt/github` on the VPS,
  `C:\Users\ciphe\Documents\GitHub` locally). `repo.extraPaths` are reset as
  sibling repos; `repo.shaPath` is the repo used for the build SHA.
- `compose.file`, `envFile`, and `fleetOverride` are relative to the repo.
- `database.mode=dedicated` means the project's compose owns its DB (the four
  live projects). `mode=shared` means the fleet creates a database/role in the
  shared engine and injects the connection env.
- `seedMode`: `never`, `if-empty` (runs once, tracked in state), or `always`.
- `showcase` projects have no compose and no DB; `routes` is empty and the
  router serves a static page.
- Validation rejects duplicate slugs/hosts/ports, reserved ports, showcase
  entries with compose blocks, enabled projects without a repo/compose/health,
  and pinned projects that are not `tier=live`.

### Host resolution

- Exact `Host` match from the registry.
- Local mode (`FLEET_ENV=local`) resolves `<slug>.local` via
  `FLEET_LOCAL_DOMAIN_SUFFIX`.
- `/_fleet/projects/:slug/*` admin paths do not need a Host match.

## 3. Lifecycle

```
cold ──request──► queued ──► provisioning ──► building ──► starting ──► ready
  ▲                  │             │              │            │          │
  │                  └── evicted ──┘              │            │          │
  │                                              └── error ◄───┘          │
  └────────────── stopping ◄──────────── idle timeout ◄──────────────────┘
```

- `cold`: no image/provision record. The first request performs a full build.
- `queued`: waiting for a build slot or a warm slot; the warming page shows the
  position.
- `provisioning`: repo reset, env render, DB create/migrate.
- `building`: build only on first provision, SHA change, explicit redeploy, or
  `build.strategy=always`.
- `starting`: `compose up -d --force-recreate --remove-orphans`, migrations,
  health checks.
- `ready`: proxied; every request updates `lastRequestAt`.
- `stopping`: `compose down` without `-v`; a request during stopping is queued
  and wakes again after the stop (the old dead-end is fixed).
- `error`: logs are kept; the previous image is restarted when possible.

Later cold starts reuse cached images when the repo SHA is unchanged, so a wake
is seconds rather than minutes. A new commit or a `.rebuild-stamp` change
triggers a rebuild.

## 4. Queue, warm pool, and resources

- `maxWarmProjects` (default 5): the number of `starting`/`ready` stacks.
- `pinned` live projects are never evicted automatically; demos are evicted LRU.
- If all warm projects are pinned and memory is low, the request queues.
- `maxConcurrentBuilds` (default 1): builds are the CPU spike.
- Before starting a stack the fleet checks available memory; below
  `minFreeMemoryMb` it evicts an LRU demo or queues.
- Per-project compose overrides set `mem_limit`, `cpus`, `pids_limit`, and
  json-file log caps. Shared DBs have their own limits.
- Idle watcher ticks every 15 s; per-project `idleTimeoutMs` (live 5 h, demos
  2 h by default).

## 5. Provisioning pipeline

1. `git fetch --prune`, `git reset --hard origin/<branch>`, `git clean -fd` for
   the project repo and any `extraPaths` (skipped in local mode).
2. Regenerate `env.file` from the template + generated secrets + DB env +
   overrides + demo env. The file is written atomically (0644): it is mounted
   into the container, and the app process usually runs as a non-root user
   (`www-data`), which cannot read a root-only `0600` file. Secret *files* in
   `/opt/fleet/secrets` stay `0600`.
3. For shared DBs: ensure the engine is running, create the role/database
   idempotently, and inject `DATABASE_URL`/`DB_*`/`MONGODB_URI`.
4. Decide whether to build by image existence + repo SHA + strategy.
5. Build with `GIT_SHA` and tag images `<prefix>/<service>:<sha>`.
6. `compose up -d --force-recreate --remove-orphans`.
7. Run `database.migrate`, then `database.seed` when `seedMode` says so.
8. Poll the primary health URL (must return `expectStatus`), then every
   `health.readyUrls` entry. A ready URL that stays unreachable (≥500 or no
   response) for its 60s window fails the deploy with
   `route did not become reachable: <url>` and triggers the rollback in
   step 10. Then poll every `health.warningUrls` entry the same way: a
   warning URL that never answers is **recorded, not fatal** — the deploy
   still marks ready, the state gains a `warnings` list
   (`route not reachable (warning): <url> (last status <n>)`), and the
   project message reads `Ready with warnings: N auxiliary route(s)
   unreachable`. Use warning URLs for auxiliary surfaces (admin UIs, dev
   mail catchers) whose slow cold start must not fail a deploy whose
   primary routes are healthy. `warningUrls` defaults to `[]` when absent,
   so existing projects are unaffected.
9. Mark ready; prune old tags beyond the keep set.
10. On failure: capture the last 150 log lines, restore the previous image tag,
    mark `error`, and never delete the DB or volumes.

Set `repo.manage: false` when the VPS already has the source but cannot fetch it
(the Phase A live four). The provisioner then skips fetch/reset, reads the local
SHA, and reuses the current image when it matches; use it only as an explicit,
temporary exception.

For managed projects, place a fine-grained read-only GitHub token at
`/opt/fleet/secrets/github-token` (mode `0600`). The provisioner injects it into
the Git child process with `GIT_CONFIG_*` so both `https://github.com/` and
`git@github.com:` remotes are rewritten to authenticated HTTPS; the token is
never written to a remote or `.git/config`, and errors are redacted.

## 6. Shared databases

`deploy/fleet-db.compose.yml` starts:

| Service | Container | Host port | Volume |
|---|---|---|---|
| fleet-postgres | `fleet-postgres` | `127.0.0.1:55432` | `fleet-postgres-data` |
| fleet-postgres17 (profile) | `fleet-postgres17` | `127.0.0.1:55433` | `fleet-postgres17-data` |
| fleet-mysql | `fleet-mysql` | `127.0.0.1:53306` | `fleet-mysql-data` |
| fleet-mongo | `fleet-mongo` | `127.0.0.1:57017` | `fleet-mongo-data` |
| fleet-redis | `fleet-redis` | `127.0.0.1:56379` | `fleet-redis-data` |

`deploy/fleet-db.env` is generated from `/opt/fleet/secrets` by
`scripts/init-fleet-db.js` (also called on fleet startup). The engines join the
external `fleet-net` network; project composes join it to reach
`fleet-postgres:<port>` etc. The admin ports are loopback-only.

The engine's container is chosen from `database.engine`: `postgres` uses
`fleet-postgres`, `postgres17` uses `fleet-postgres17` (started through the
`postgres17` compose profile), `mysql` uses `fleet-mysql`. Roles and databases
are created/reset on that container, and a project's `database.migrate` command
runs after `compose up` on every deploy — set it for stacks whose schema lives
in migrations, and leave it unset only when the schema is restored from a dump.

- The four live projects keep their dedicated Postgres containers in the first
  rollout; no data migration is performed.
- Demo databases live in the shared engines and persist across teardown/wake.
- `POST /_fleet/projects/:slug/reset-db` drops and recreates a demo database
  explicitly; it is never automatic.
- Backups: nightly `pg_dump`/`mysqldump`/`mongodump` per project under
  `/opt/fleet/backups/<slug>/`; retention is handled by the janitor.

## 7. Admin API

All admin routes require `X-Admin-Token` (header only; never a query string).
The token is `/opt/fleet/secrets/admin-token` on the VPS.

| Method | Path | Purpose |
|---|---|---|
| GET | `/_fleet/healthz` | Liveness (public) |
| GET | `/_fleet/registry` | Project metadata + state (public) |
| GET | `/_fleet/status` | Fleet status, queue, memory, builds |
| GET | `/_fleet/projects/:slug` | Detail + last logs |
| POST | `/_fleet/projects/:slug/deploy` | Wake/start |
| POST | `/_fleet/projects/:slug/redeploy` | Stop, rebuild/start, health |
| POST | `/_fleet/projects/:slug/teardown` | Stop and release the warm slot |
| POST | `/_fleet/projects/:slug/reset-db` | Explicit demo DB reset |
| GET | `/_fleet/projects/:slug/events` | SSE progress |
| GET | `/_fleet/projects/:slug/logs?tail=200` | Container logs |
| POST | `/_fleet/reload` | Reload the registry |
| GET | `/_fleet/usage` | Per-project usage report |

Legacy compatibility: `GET /_ondemand/status` and
`POST /_ondemand/{deploy,redeploy,teardown}` act on the project resolved by the
listener's legacy port or Host. They exist for the cutover and old scripts.

## 8. Proxy, SSE, and access logs

- The proxy preserves `X-Forwarded-Host`, `X-Forwarded-Proto`, and
  `X-Forwarded-For`. It sets `Host` to the loopback upstream by default; a
  project can set `proxy.hostMode=preserve` when an app needs the original Host.
- WebSocket upgrades are proxied raw (`server.on('upgrade')`).
- The warming page uses HTTP 503 + `Retry-After` (configurable via
  `WARMING_HTTP_STATUS`) and auto-redirects on the `ready` SSE event.
- The router writes one JSON line per request to
  `/opt/fleet/logs/access/<slug>.log`. The dashboard ingests those stable paths
  instead of container-ID json logs.

## 9. Deployment on the VPS

```bash
cd /opt/github/on-demand-gatekeeper
sudo bash deploy/install-vps-fleet.sh
```

The install script:

- creates `/opt/fleet/{state,secrets,logs/access,backups}`,
- generates `/opt/fleet/secrets/admin-token` if missing,
- copies `deploy/fleet.env.example` to `deploy/.env`,
- builds and starts `deploy/docker-compose.fleet.yml` on the host network.

The container mounts `/opt/github` and `/opt/fleet` at the same absolute paths,
so the source, registry, project repos, state, secrets, and logs are all the
host's. The Docker socket is mounted so it can drive the host daemon.

Useful commands:

```bash
docker compose -f deploy/docker-compose.fleet.yml ps
docker logs -f fleet-gatekeeper-gatekeeper-1
curl -s http://127.0.0.1:8010/_fleet/registry | head
TOKEN=$(cat /opt/fleet/secrets/admin-token)
curl -s -H "X-Admin-Token: $TOKEN" http://127.0.0.1:8010/_fleet/status
```

### Live Phase A (2026-12-02)

The fleet runs as `fleet-gatekeeper-gatekeeper-1` on `127.0.0.1:8010`; the four
live projects are up and return 200. The old per-project gatekeepers are stopped
for rollback and their old public ports are free. The dashboard was rebuilt in
place and reads the fleet API. Backups:
`/opt/fleet/backups/pre-fleet-20261202-063327`; dashboard admin password:
`/opt/fleet/secrets/dashboard-admin-password` (root-only). The four live entries
use `repo.manage: false` until the VPS Git credentials are fixed.

## 10. Local development and tests

```bash
# fixtures + shared Postgres + full scenario matrix
node scripts/local-fleet-test.js

# real Studio stack through the fleet (existing image)
node scripts/local-live-test.js

# unit tests
npm test
```

Local mode sets `FLEET_ENV=local`, uses `config/projects.local`, and skips git
resets. The shared DB stack is `deploy/fleet-db.compose.yml`.

## 11. Adding a project

1. Create the project's fleet deploy artifacts: `deploy/docker-compose.yml`,
   `deploy/docker-compose.fleet.yml`, `.env.example`, a health endpoint, and
   migrate/seed commands.
2. Ensure the project has a GitHub repo and branch the VPS can read.
3. Add `config/projects/<slug>.json` with a unique slug/hostname/port.
4. For a shared DB, set `database.mode=shared` and the engine/name/user; for a
   dedicated DB, use `mode=dedicated`.
5. For a client project, add `demo.env` with `DEMO_MODE=true` and disable
   outbound email/SMS/payment/device integrations. Never copy production dumps.
6. Run `npm run validate:registry`.
7. Test locally with `FLEET_ENV=local` and a local registry entry, or use the
   fixtures as a template.
8. Enable it in `config/projects/<slug>.json`, reload the fleet
   (`POST /_fleet/reload`), request the hostname, verify health/proxy/teardown/
   data persistence, and monitor RAM/disk.

## 12. Showcase projects

Non-web projects (desktop, mobile, CLI, tooling, or no-code case studies) use:

```json
{
  "slug": "employee-attendance-app",
  "tier": "showcase",
  "enabled": true,
  "hostnames": ["employee-attendance-app.ciphercall.dev"],
  "showcase": {
    "kind": "mobile",
    "summary": "...",
    "stack": ["Flutter", "Dart", "Laravel API"],
    "repoUrl": "https://github.com/ciphercall/employee_attendance",
    "screenshots": ["1.webp"]
  }
}
```

Screenshots live in `showcase/assets/<slug>/`; the page is cacheable and starts
no containers.

## 13. Security

- Admin token in a 0600 file, header-only.
- Admin API on loopback; public hostnames only reach proxy/showcase paths.
- Shared DB admin ports loopback-only; project DB users are scoped to their
  database.
- Project containers are not privileged; compose overrides set limits.
- Secrets are generated per project in `/opt/fleet/secrets` and never logged.
- The live dashboard admin password is in
  `/opt/fleet/secrets/dashboard-admin-password` (root-only); rotate any
  credential that appeared in diagnostics.
- Keep Cloudflare Access on `dashboard.`, `n8n.`, and `mail.`.
- VPS Git access uses a read-only token or deploy key; never embed it in a
  remote or the registry.

## 14. Failure handling

| Failure | Behaviour |
|---|---|
| Build fails | State `error`, logs captured, previous image kept |
| Health fails | Roll back to the previous image tag, state `error` if rollback fails |
| Gatekeeper restarts | Startup reconciliation adopts running healthy stacks; stale states reset |
| Stopping race | Requests during `stopping` are queued and re-woken |
| Stale provisioning lock | Locks carry a fleet instance id; a lock left by a previous process is reclaimed on the next attempt. A failed provision records `error` so the next request retries. |
| Queue full | 503 with a retry message; no unbounded queue |
| Disk pressure | Janitor reports/removes old tags and build cache; never `image prune -a` or `volume prune` |

## 15. Legacy single-project mode

`src/server.js` is unchanged and still supports the original env-driven model
(`PUBLIC_PORT`/`INTERNAL_PORT`/`TARGET_COMPOSE_FILE`/...). It remains useful for
one-off local testing and as a rollback path; the fleet uses
`src/fleet-server.js`.
