#!/usr/bin/env bash
set -Eeuo pipefail
APP_DIR="${APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
NODE_MODULES_ROOT="${NODE_MODULES_ROOT:-$HOME/node_modules}"
if [[ "$NODE_MODULES_ROOT" != /* ]]; then
  echo "NODE_MODULES_ROOT must be an absolute path" >&2
  exit 1
fi
INSTALL_DIR="$NODE_MODULES_ROOT/.arrowmatch"
if [[ -e "$APP_DIR/node_modules" && ! -L "$APP_DIR/node_modules" ]]; then
  echo "Move the existing backend/node_modules directory to shared storage first" >&2
  exit 1
fi
mkdir -p "$INSTALL_DIR"
cp "$APP_DIR/package.json" "$APP_DIR/package-lock.json" "$INSTALL_DIR/"
npm ci --prefix "$INSTALL_DIR" --omit=dev --no-audit --no-fund
ln -sfn "$INSTALL_DIR/node_modules" "$APP_DIR/node_modules"
