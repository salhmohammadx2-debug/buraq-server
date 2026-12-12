@echo off
REM Buraq server — Windows start script. Double-click or run from cmd.
cd /d %~dp0
if not exist node_modules (
  echo Installing dependencies...
  call npm install --no-audit --no-fund
)
if not exist buraq.config.json if not exist .env (
  echo No config found — copying example config.
  copy /y buraq.config.example.json buraq.config.json >nul
)
node src/server.js
pause
