@echo off
title OneWiFi Live Modem & LAN 4 Extender Manager
cd /d "%~dp0"
echo Checking for existing OneWiFi server on port 4000...
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":4000 " ^| findstr "LISTENING"') do (
    echo Stopping previous server PID %%a...
    taskkill /PID %%a /F >nul 2>&1
)
echo Starting OneWiFi Live Modem-Router Manager on http://localhost:4000 ...
start "" http://localhost:4000
node server/index.js
pause
