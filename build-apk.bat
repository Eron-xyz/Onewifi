@echo off
title OneWiFi Android APK Builder
cd /d "%~dp0"

if not exist "android\keystore.properties" (
  echo Missing release signing configuration. Existing APK preserved.
  exit /b 1
)

echo [1/3] Building OneWiFi web bundle & syncing Android project...
call npm.cmd run android:sync
if %errorlevel% neq 0 (
  echo Build failed.
  pause
  exit /b 1
)

echo [2/3] Compiling OneWiFi.apk with Gradle...
powershell -NoProfile -Command "$jdk = (Get-ChildItem 'C:\Program Files\Eclipse Adoptium' -Directory | Sort-Object Name -Descending | Select-Object -First 1).FullName; $env:JAVA_HOME = $jdk; $env:ANDROID_HOME = Join-Path $env:LOCALAPPDATA 'Android\Sdk'; $env:PATH = \"$jdk\bin;$env:PATH\"; Push-Location android; .\gradlew.bat assembleRelease --no-daemon; $c = $LASTEXITCODE; Pop-Location; exit $c"
if %errorlevel% neq 0 (
  echo Gradle APK compilation failed.
  pause
  exit /b 1
)

echo [3/3] Copying compiled APK to OneWiFi.apk...
copy /Y "android\app\build\outputs\apk\release\app-release.apk" "OneWiFi.apk" >nul
if errorlevel 1 exit /b 1
echo.
echo ============================================================
echo   SUCCESS! OneWiFi.apk is ready to install on Android!
echo ============================================================
pause
