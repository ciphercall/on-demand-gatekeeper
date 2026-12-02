param(
  [ValidateSet('init', 'up', 'down', 'gatekeeper', 'status', 'test')]
  [string]$Action = 'status'
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$repo = Split-Path -Parent $PSScriptRoot

$env:FLEET_ENV = 'local'
$env:FLEET_WORKSPACE_ROOT = 'C:\Users\ciphe\Documents\GitHub'
$env:FLEET_REGISTRY_DIR = Join-Path $repo 'config\projects.local'
$env:FLEET_STATE_DIR = Join-Path $repo '.fleet-state'
$env:FLEET_SECRETS_DIR = Join-Path $repo '.fleet-secrets'
$env:FLEET_LOGS_DIR = Join-Path $repo '.fleet-logs'
$env:FLEET_PORT = '8010'
$env:FLEET_LOCAL_DOMAIN_SUFFIX = '.local'
$env:FLEET_ADMIN_TOKEN = 'local-test-token'
$env:MAX_WARM_PROJECTS = '5'
$env:LOG_LEVEL = 'debug'

$compose = @('compose', '-f', (Join-Path $repo 'deploy\fleet-db.compose.yml'), '--env-file', (Join-Path $repo 'deploy\fleet-db.env'))
Set-Location $repo

switch ($Action) {
  'init' {
    node scripts/init-fleet-db.js
  }
  'up' {
    node scripts/init-fleet-db.js
    & docker @compose up -d
  }
  'down' {
    & docker @compose down
  }
  'gatekeeper' {
    node src/fleet-server.js
  }
  'status' {
    & docker @compose ps
  }
  'test' {
    node scripts/local-fleet-test.js
  }
}
