#!/usr/bin/env sh
# Price Track Pro price checker for macOS and Linux. Same steps as "Start price checker.cmd".
set -e
cd "$(dirname "$0")"
C="docker compose -f app/docker/compose.yaml"
export ALERTS_FILE="${ALERTS_FILE:-$(pwd)/alerts.env}"
command -v docker >/dev/null || { echo "Docker isn't installed. See https://docs.docker.com/get-docker/"; exit 1; }
docker version >/dev/null 2>&1 || { echo "Docker isn't running. Start Docker and try again."; exit 1; }
[ -f "$ALERTS_FILE" ] || : > "$ALERTS_FILE"
echo "Preparing. The first time downloads about 1 GB."
$C --profile setup build --quiet
$C run --rm setup
$C up -d --wait
sleep 3
$C run --rm setup node dist/setup.js --status
echo "It keeps running while Docker runs. Stop with: ./stop.sh"
