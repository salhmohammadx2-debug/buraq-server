#!/usr/bin/env bash
# Buraq server — Linux / macOS start script. Run from the repo folder.
set -e
cd "$(dirname "$0")"
if [ ! -d node_modules ]; then
  echo "Installing dependencies..."
  npm install --no-audit --no-fund
fi
if [ ! -f buraq.config.json ] && [ ! -f .env ]; then
  echo "No config found — copying example config."
  cp buraq.config.example.json buraq.config.json
fi
node src/server.js
