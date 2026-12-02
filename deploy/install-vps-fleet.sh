#!/usr/bin/env bash
# Install or update the fleet gatekeeper on the VPS.
# Run as root from /opt/github/on-demand-gatekeeper.
set -euo pipefail

REPO_DIR="/opt/github/on-demand-gatekeeper"
FLEET_DIR="/opt/fleet"

[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
[ -d "$REPO_DIR" ] || { echo "missing $REPO_DIR" >&2; exit 1; }

mkdir -p "$FLEET_DIR/state" "$FLEET_DIR/secrets" "$FLEET_DIR/logs/access" "$FLEET_DIR/backups"
chmod 700 "$FLEET_DIR/secrets"

if [ ! -f "$FLEET_DIR/secrets/admin-token" ]; then
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32 > "$FLEET_DIR/secrets/admin-token"
  else
    head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$FLEET_DIR/secrets/admin-token"
  fi
  echo "created $FLEET_DIR/secrets/admin-token"
fi
chmod 600 "$FLEET_DIR/secrets/admin-token"

cd "$REPO_DIR"
if [ ! -f deploy/.env ]; then
  cp deploy/fleet.env.example deploy/.env
  echo "created deploy/.env from the example"
fi

# The gatekeeper writes deploy/fleet-db.env on first start from its secrets.
# Build and run it on the host network so 127.0.0.1:8010 is the real listener.
docker compose -f deploy/docker-compose.fleet.yml up -d --build

echo
echo "Fleet gatekeeper is starting on 127.0.0.1:8010."
echo "Check: curl -s http://127.0.0.1:8010/_fleet/healthz"
echo "Token: $FLEET_DIR/secrets/admin-token (root-only)"
