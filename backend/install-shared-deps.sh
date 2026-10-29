#!/usr/bin/env bash
set -Eeuo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${APP_DIR:-$SCRIPT_DIR}"
NODE_MODULES_ROOT="${NODE_MODULES_ROOT:-$HOME/node_modules}"
exec node "$SCRIPT_DIR/install-shared-deps.js" "$APP_DIR" "$NODE_MODULES_ROOT"
