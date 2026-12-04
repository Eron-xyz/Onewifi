import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const stagingDir = path.join(rootDir, '.agent-staging', 'onewifi-agent');
const outDir = path.join(rootDir, 'public', 'downloads');
const outZip = path.join(outDir, 'onewifi-agent.zip');

// 1. Clean staging & ensure output folder
fs.rmSync(path.join(rootDir, '.agent-staging'), { recursive: true, force: true });
fs.mkdirSync(path.join(stagingDir, 'server'), { recursive: true });
fs.mkdirSync(outDir, { recursive: true });
if (fs.existsSync(outZip)) fs.rmSync(outZip, { force: true });

// 2. Copy ONLY clean server source files (NEVER copy data/, *.db, or .env!)
const serverDir = path.join(rootDir, 'server');
for (const file of fs.readdirSync(serverDir)) {
  if (!file.endsWith('.js')) continue;
  fs.copyFileSync(path.join(serverDir, file), path.join(stagingDir, 'server', file));
}

// 3. Minimal agent-only package.json (fast install: only express + cors)
const agentPkg = {
  name: 'onewifi-local-agent',
  version: '1.0.0',
  description: 'OneWiFi Local Router Agent — bridges your home modem to the OneWiFi Web Console',
  private: true,
  type: 'module',
  scripts: {
    start: 'node server/index.js',
  },
  dependencies: {
    cors: '^2.8.5',
    express: '^4.21.2',
  },
};
fs.writeFileSync(path.join(stagingDir, 'package.json'), JSON.stringify(agentPkg, null, 2) + '\n', 'utf8');

// 4. Windows one-click launcher
const startBat = `@echo off
title OneWiFi Local Router Agent (Port 4000)
cd /d "%~dp0"

where node >nul 2>&1
if %errorlevel% neq 0 (
  echo.
  echo [OneWiFi] Node.js 22+ is required.
  echo Opening https://nodejs.org so you can install it...
  start https://nodejs.org
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [OneWiFi] First-time setup: installing local agent dependencies...
  call npm install --omit=dev
  if %errorlevel% neq 0 (
    echo [OneWiFi] npm install failed. Check your internet connection and retry.
    pause
    exit /b 1
  )
)

echo [OneWiFi] Clearing any previous process on port 4000...
powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 4000 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }"

echo.
echo ============================================================
echo   OneWiFi Local Router Agent is starting on localhost:4000
echo   Keep this window open while using OneWiFi in your browser!
echo ============================================================
echo.
node server/index.js
pause
`;
fs.writeFileSync(path.join(stagingDir, 'start-agent.bat'), startBat.replace(/\n/g, '\r\n'), 'utf8');

// 5. macOS / Linux launcher
const startSh = `#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "[OneWiFi] Node.js 22+ is required. Install from https://nodejs.org"
  exit 1
fi

if [ ! -d "node_modules" ]; then
  echo "[OneWiFi] First-time setup: installing local agent dependencies..."
  npm install --omit=dev
fi

echo "[OneWiFi] Starting OneWiFi Local Router Agent on http://localhost:4000..."
node server/index.js
`;
fs.writeFileSync(path.join(stagingDir, 'start-agent.sh'), startSh, { encoding: 'utf8', mode: 0o755 });

// 6. Simple README
const readme = `OneWiFi Local Router Agent
==========================

This lightweight local bridge allows the hosted OneWiFi web dashboard
to manage YOUR own home modem/router safely over your local network.

Your modem login password stays 100% encrypted on YOUR own computer
(inside data/onewifi.db) and is NEVER uploaded to Firebase or any cloud.

Quick Start (Windows):
1. Make sure Node.js 22+ is installed (https://nodejs.org)
2. Double-click start-agent.bat
3. Keep the terminal window open and return to the OneWiFi website —
   it will connect automatically!

Quick Start (macOS / Linux):
1. Make sure Node.js 22+ is installed
2. Run: chmod +x start-agent.sh && ./start-agent.sh
3. Return to the OneWiFi website — it will connect automatically!
`;
fs.writeFileSync(path.join(stagingDir, 'README.txt'), readme.replace(/\n/g, '\r\n'), 'utf8');

// 7. Create zip archive (PowerShell Compress-Archive on Windows, zip on POSIX)
if (process.platform === 'win32') {
  execFileSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      `$ProgressPreference = 'SilentlyContinue'; Compress-Archive -Path '${stagingDir}' -DestinationPath '${outZip}' -Force`,
    ],
    { stdio: 'inherit' }
  );
} else {
  execFileSync('zip', ['-r', outZip, 'onewifi-agent'], {
    cwd: path.join(rootDir, '.agent-staging'),
    stdio: 'inherit',
  });
}

// 8. Clean staging
fs.rmSync(path.join(rootDir, '.agent-staging'), { recursive: true, force: true });

const stats = fs.statSync(outZip);
console.log(`[OneWiFi] Packed clean local agent -> ${outZip} (${(stats.size / 1024).toFixed(1)} KB, zero personal data)`);
