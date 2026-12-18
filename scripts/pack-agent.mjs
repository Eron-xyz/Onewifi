import fs from 'node:fs';
import { build } from 'esbuild';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const stagingDir = path.join(rootDir, '.agent-staging', 'onewifi-agent');
const outDir = path.join(rootDir, 'public', 'downloads');
const outZip = path.join(outDir, 'onewifi-agent.zip');
const stagedZip = path.join(rootDir, '.agent-staging', 'onewifi-agent.zip');
const dist = path.join(rootDir, 'dist');
const index = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
const assets = [...index.matchAll(/(?:src|href)="\/(assets\/[\w.-]+)"/g)].map(m => m[1]);
if (!assets.some(file => file.endsWith('.js'))) throw new Error('Build the dashboard before packaging the agent.');

// 1. Clean staging & ensure output folder
fs.rmSync(path.join(rootDir, '.agent-staging'), { recursive: true, force: true });
fs.mkdirSync(path.join(stagingDir, 'server'), { recursive: true });
fs.mkdirSync(outDir, { recursive: true });

// Only include the current Vite entry and its assets. Never copy dist/downloads
// into an archive, since it can contain an unpacked agent with local data.
const web = path.join(stagingDir, 'dist');
fs.mkdirSync(path.join(web, 'assets'), { recursive: true });
fs.writeFileSync(path.join(web, 'index.html'), index);
for (const asset of assets) fs.copyFileSync(path.join(dist, asset), path.join(web, asset));
await build({
  entryPoints: [path.join(rootDir, 'src/agent/controller.js')],
  outfile: path.join(rootDir, 'android/app/src/main/assets/controller.js'),
  bundle: true, minify: true, platform: 'browser', format: 'iife', target: 'chrome100',
});
const androidWeb = path.join(rootDir, '.web-bundle');
fs.cpSync(web, androidWeb, { recursive: true });
for (const entry of fs.readdirSync(path.join(androidWeb, 'assets'), { withFileTypes: true })) {
  if (entry.isFile() && /^index-[\w-]+\.(js|css)$/.test(entry.name) && !assets.includes('assets/' + entry.name)) {
    fs.unlinkSync(path.join(androidWeb, 'assets', entry.name));
  }
}

// 2. Copy ONLY clean server source files (NEVER copy data/, *.db, or .env!)
const serverDir = path.join(rootDir, 'server');
for (const file of fs.readdirSync(serverDir)) {
  if (!file.endsWith('.js')) continue;
  fs.copyFileSync(path.join(serverDir, file), path.join(stagingDir, 'server', file));
}

// 3. Minimal agent-only package.json (fast install: only express + cors)
const agentPkg = {
  name: 'onewifi-local-agent',
  version: JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version,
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
3. Keep the terminal open and visit http://localhost:4000 in your browser.

Quick Start (macOS / Linux):
1. Make sure Node.js 22+ is installed
2. Run: chmod +x start-agent.sh && ./start-agent.sh
3. Keep the terminal open and visit http://localhost:4000 in your browser.

Keep the entire data folder when upgrading the desktop agent. Start the new version under the same OS account. Windows protects onewifi.key with the current user's DPAPI key. On macOS and Linux, keep the key file private. Losing it prevents access to saved credentials.

The bundled dashboard works at http://localhost:4000. For hosted dashboards, set ONEWIFI_ALLOWED_ORIGINS to a comma-separated list of exact trusted origins (including scheme and port) before starting the agent. Enable the console password lock on shared networks. Browser sessions last for the current tab.

Guest portal (optional)

In Devices > Device approval, choose the guest portal and select trusted devices before enabling. The Huawei must be the internet gateway for both Wi-Fi networks. The ZTE must bridge individual client MAC addresses. The portal requests Huawei internet filtering while leaving Wi-Fi connected. Check on each band that restricted clients can reach the guest page but cannot use the internet, including IPv6. Filtering starts after detection and does not isolate guests from other LAN devices. Keep the PC awake and the agent running.

For automatic sign-in on compatible devices, use a DNS name that resolves to this PC before authentication. Configure ONEWIFI_PORTAL_ORIGIN as the HTTPS origin without a trailing slash, ONEWIFI_PORTAL_CERT as the path to its trusted PEM certificate chain, and ONEWIFI_PORTAL_KEY as the path to its private key. Keep these files outside the dashboard and downloads. Restart the agent and confirm the HTTPS address under Device approval. The gateway must advertise that origin followed by /capport as DHCP option 114. Never advertise the admin console. If the ISP firmware lacks this option, use the guest QR or /guest link. Do not ignore certificate warnings.
`;
fs.writeFileSync(path.join(stagingDir, 'README.txt'), readme.replace(/\n/g, '\r\n'), 'utf8');

// 7. Create zip archive (PowerShell Compress-Archive on Windows, zip on POSIX)
if (process.platform === 'win32') {
  execFileSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; Compress-Archive -LiteralPath $env:AGENT_DIR -DestinationPath $env:AGENT_ZIP",
    ],
    { stdio: 'inherit', env: { ...process.env, AGENT_DIR: stagingDir, AGENT_ZIP: stagedZip } }
  );
} else {
  execFileSync('zip', ['-r', stagedZip, 'onewifi-agent'], {
    cwd: path.join(rootDir, '.agent-staging'),
    stdio: 'inherit',
  });
}

// 8. Clean staging
fs.copyFileSync(stagedZip, outZip);
fs.mkdirSync(path.join(dist, 'downloads'), { recursive: true });
fs.copyFileSync(outZip, path.join(dist, 'downloads', 'onewifi-agent.zip'));
fs.rmSync(path.join(rootDir, '.agent-staging'), { recursive: true, force: true });

const stats = fs.statSync(outZip);
console.log(`[OneWiFi] Packed clean local agent -> ${outZip} (${(stats.size / 1024).toFixed(1)} KB, zero personal data)`);
