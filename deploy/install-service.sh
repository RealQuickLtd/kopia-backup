#!/bin/sh
# Writes /etc/systemd/system/kopia-backup.service for the current user and this folder.
# Usage: ./deploy/install-service.sh            (installs, asks for sudo)
#        ./deploy/install-service.sh --print    (only prints the unit)
set -eu

APP_DIR=$(cd "$(dirname "$0")/.." && pwd)
RUN_USER=$(id -un)
RUN_GROUP=$(id -gn)

if [ "$RUN_USER" = root ]; then
  echo "Run this as the user the service should run as (not root). It uses sudo itself." >&2
  exit 1
fi

NODE=""
for candidate in node-26 node-24 node; do
  path=$(command -v "$candidate" 2>/dev/null || true)
  if [ -n "$path" ] && "$path" -e 'process.exit(+process.versions.node.split(".")[0] >= 24 ? 0 : 1)' 2>/dev/null; then
    NODE=$path
    break
  fi
done
if [ -z "$NODE" ]; then
  echo "Node.js 24 or newer not found (looked for node-26, node-24, node)." >&2
  exit 1
fi

[ -f "$APP_DIR/.env" ] || echo "warning: $APP_DIR/.env doesn't exist yet" >&2
[ -d "$APP_DIR/data/kopia" ] || echo "warning: run 'npm run init' (or npm-26 run init) before starting the service" >&2

UNIT=$(grep -v '^#' "$APP_DIR/deploy/kopia-backup.service" | sed \
  -e "s|^User=.*|User=$RUN_USER|" \
  -e "s|^Group=.*|Group=$RUN_GROUP|" \
  -e "s|^WorkingDirectory=.*|WorkingDirectory=$APP_DIR|" \
  -e "s|^ReadWritePaths=.*|ReadWritePaths=$APP_DIR|" \
  -e "s|^ExecStart=[^ ]*|ExecStart=$NODE|")

if [ "${1:-}" = "--print" ]; then
  printf '%s\n' "$UNIT"
  exit 0
fi

printf '%s\n' "$UNIT" | sudo tee /etc/systemd/system/kopia-backup.service >/dev/null
sudo systemctl daemon-reload
echo "Installed /etc/systemd/system/kopia-backup.service (user $RUN_USER, $APP_DIR, $NODE)"
echo "Start it with:  sudo systemctl enable --now kopia-backup"
echo "Logs:           journalctl -u kopia-backup -f"
