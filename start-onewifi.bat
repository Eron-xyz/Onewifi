@echo off
title OneWiFi Live Modem & LAN 4 Extender Manager
cd /d "%~dp0"
powershell -NoProfile -Command "try { $health = Invoke-RestMethod 'http://localhost:4000/api/health' -TimeoutSec 2; if ($health.service -eq 'OneWiFi Local Router Agent') { exit 0 } } catch {} exit 1"
if not errorlevel 1 (
    start "" http://localhost:4000
    exit /b 0
)
if not exist "dist\index.html" (
    call npm.cmd run build
    if errorlevel 1 (
        pause
        exit /b 1
    )
)
echo Starting OneWiFi on http://localhost:4000 ...
set "ONEWIFI_OPEN_BROWSER=1"
node server/index.js
pause
