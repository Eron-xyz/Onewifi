# OneWiFi — Universal Modem, Router & Extender Manager

OneWiFi is a centralized, privacy-first Wi-Fi modem, router, and LAN extender management console available as a **standalone Android APK** (zero PC or cloud server required) and a **Local Desktop Web Console** (`React 19 + TypeScript + Tailwind CSS + Express + Node 24 SQLite + Capacitor 8`).

## Download Latest Release

Grab the ready-to-install Android APK or Desktop Agent from **[Releases](https://github.com/Eron-xyz/Onewifi/releases)**:
- **`OneWiFi.apk`** runs on Android and supports standalone router management or shared access to the desktop agent.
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

To manage both routers from PC and Android at the same time, follow the [one-time phone authorization steps](PHONE-AGENT.md). Keep the PC running for shared approvals and timers. The device lists and access history adjust the number of rows to your screen.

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

## Desktop agent security

Keep the entire data folder when upgrading the desktop agent. Start the new version under the same OS account. Windows protects onewifi.key with the current user's DPAPI key. On macOS and Linux, keep the key file private. Losing it prevents access to saved credentials.

The bundled dashboard works at http://localhost:4000. For hosted dashboards, set ONEWIFI_ALLOWED_ORIGINS to a comma-separated list of exact trusted origins (including scheme and port) before starting the agent. Enable the console password lock on shared networks. Browser sessions last for the current tab.

## Guest portal (optional)

Under Device approval → Set up, choose the guest portal and select trusted devices before enabling. The Huawei must be the internet gateway for both Wi-Fi networks. The ZTE must bridge individual client MAC addresses. The portal requests Huawei internet filtering while leaving Wi-Fi connected. Check on each band that restricted clients can reach the guest page but cannot use the internet, including IPv6. Filtering starts after detection and does not isolate guests from other LAN devices. Keep the PC awake and the agent running.

For automatic sign-in on compatible devices, use a DNS name that resolves to this PC before authentication. Configure ONEWIFI_PORTAL_ORIGIN as the HTTPS origin without a trailing slash, ONEWIFI_PORTAL_CERT as the path to its trusted PEM certificate chain, and ONEWIFI_PORTAL_KEY as the path to its private key. Keep these files outside the dashboard and downloads. Restart the agent and confirm the HTTPS address under Device approval. The gateway must advertise that origin followed by /capport as DHCP option 114. Never advertise the admin console. If the ISP firmware lacks this option, use the guest QR or /guest link. Do not ignore certificate warnings.
