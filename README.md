# OneWiFi — Universal Modem, Router & Extender Manager

OneWiFi is a centralized, privacy-first Wi-Fi modem, router, and LAN extender management console available as a **standalone Android APK** (zero PC or cloud server required) and a **Local Desktop Web Console** (`React 19 + TypeScript + Tailwind CSS + Express + Node 24 SQLite + Capacitor 8`).

## Download Latest Release

Grab the ready-to-install Android APK or Desktop Agent from **[Releases](https://github.com/Eron-xyz/Onewifi/releases)**:
- **`OneWiFi-v1.0.0.apk`** — Standalone release-signed Android app (Android 7 – 16). Install directly on your phone and manage any Wi-Fi modem, router, or extender you are connected to.
- **`onewifi-agent.zip`** — Lightweight desktop server for Windows, macOS, or Linux (Node.js 22+).

## Supported Modems & Routers

| Driver | Supported Models / Firmware | Live Capabilities |
| :--- | :--- | :--- |
| **Huawei EchoLife ONT** | EG8041X7-10, HG8145V5, HG8245H, ISP ONTs | Live Wi-Fi SSID/Password/Channel/Width/TX Power/WMM, Low-Ping Boost, Hardware MAC Block & Timed Pause, LAN 1–4 Port Control, Fiber Optical Telemetry, UPnP, Reboot |
| **Tenda Routers** | Tenda 11N (`GoAhead-Webs`), AC / AX Series | Live Wi-Fi SSID/Password/Channel/Width/Hide SSID/WMM, TX Power & Boost (AC/AX), Reboot, UPnP |
| **OpenWrt / LuCI / GL.iNet** | OpenWrt 19–24 with LuCI / `luci-mod-rpc` | Live Wi-Fi SSID/Password/Hide SSID, Hardware MAC Block, Reboot, UPnP |
| **Universal / Multi-Brand** | ZTE, TP-Link/Mercusys, FiberHome, ASUS, MikroTik, Starlink, ISP Routers | Auto Gateway & Brand Detection, Full `/24` LAN Device Discovery, Live Ping/Speed/Bufferbloat Diagnostics, Universal UPnP Port Forwarding, Multi-Router Fleet Hub |

## Core Features

- **Centralized Multi-Router Fleet & Sync:** Manage your Main Modem, LAN-connected routers, and standalone Extender Routers together — edit individual SSIDs/passwords or sync one Wi-Fi name & password across your entire fleet.
- **Dynamic Per-Modem UI:** Automatically shows only the Wi-Fi and hardware settings actually supported by the connected modem, unhiding advanced controls (TX Power, Low-Ping Boost, Hardware MAC Block, LAN 1–4 ports) whenever a supported modem is connected.
- **Full LAN Device Discovery & Live Telemetry:** Real-time bandwidth & ping charts, automatic `/24` LAN device sweep with live per-device latency, and Cloudflare speed + bufferbloat testing.
- **100% Local & Private:** Zero cloud accounts or telemetry servers — router credentials stay encrypted locally on your own phone or PC.

## Run Locally (PC / Laptop)

Requires **Node.js 22+**.

```bash
npm install
npm run build
npm start
```

Open **http://localhost:4000** in your browser.

For development with Vite hot reload:

```bash
npm run dev
```

## Build Android APK from Source

Requires **JDK 21** and **Android SDK**.

```bash
npm install
npm run build
npx cap sync android
cd android
./gradlew assembleDebug
```

To build a release-signed APK, create a local `android/keystore.properties` (gitignored) pointing to your `.keystore` file and run `./gradlew assembleRelease`.
