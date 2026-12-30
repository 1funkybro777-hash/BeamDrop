@echo off
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo Error: Node.js 18+ is required. Install Node.js from https://nodejs.org/
  pause
  exit /b 1
)
node server.js %*
pause
