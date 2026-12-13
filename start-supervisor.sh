#!/usr/bin/env bash
# Buraq supervisor start script (Termux / Linux / macOS).
# Starts the supervisor, which starts the server automatically.
# After this, control the server from the admin app — no need to return here.
set -e
cd "$(dirname "$0")"
if [ ! -d node_modules ]; then
  echo "Installing dependencies..."
  npm install --no-audit --no-fund
fi
exec node src/supervisor.js
