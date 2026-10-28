#!/usr/bin/env bash
set -Eeuo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${APP_DIR:-$SCRIPT_DIR/backend}"
cd "$APP_DIR"
npm ci --omit=dev --no-audit --no-fund
npm run migrate
export IP="${IP:-0.0.0.0}"
export PORT="${PORT:-8000}"
exec node src/server.js
