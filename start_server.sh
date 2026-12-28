#!/usr/bin/env bash
set -Eeuo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${APP_DIR:-$SCRIPT_DIR/backend}"
cd "$APP_DIR"
bash "$APP_DIR/install-shared-deps.sh"
# A server start is a production start. APP_ENV from backend/.env has priority.
export NODE_ENV="${NODE_ENV:-production}"
npm run migrate
export IP="${IP:-0.0.0.0}"
export PORT="${PORT:-8000}"
exec node src/server.js
