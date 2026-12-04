import { db, getSetting, setSetting, addAuditLog, decryptLocalSecret } from './db.js';
import { getSystemIpConfig, scanLocalLan, runRealPing } from './networkTools.js';
import {
  discoverUpnpGateway,
  pollUpnpWanStats,
  pollHuaweiHardwareTraffic,
  listUpnpPortMappings,
  probeModemHttpIdentity,
  fetchPublicWanInfo,
  getWindowsNicStats,
  getModemRuntimeStatus,
  syncHuaweiLiveData,
  connectHuaweiModem,
  disconnectHuaweiModem,
  applyHuaweiMacBlock,
} from './liveModem.js';
import { syncPrimaryGatewayNode } from './nodeManager.js';

const MAX_HISTORY = 60;
const sseClients = new Set();

const state = {
  polling: false,
  prevAsicSample: null,
  prevUpnpSample: null,
  prevNicSample: null,
  lastAsicTotals: { rx: 0, tx: 0 },
  lastPingTs: 0,
  lastDevicePingTs: 0,
  lastPingData: {
    cloudflareMs: 0,
    googleMs: 0,
    gatewayMs: 0,
    jitterMs: 0,
    packetLossPct: 0,
    reachable: false,
  },
  devicePings: {},
  lastNicDownMbps: 0,
  lastNicUpMbps: 0,
  history: [],
  latest: null,
};

function calcDeltaMbps(prevBytes, currBytes, elapsedSec) {
  if (prevBytes == null || currBytes == null || elapsedSec <= 0) return 0;
  let diff = currBytes - prevBytes;
  if (diff < 0 && prevBytes < 4294967296) diff = 4294967296 - prevBytes + currBytes;
  if (diff < 0) return 0;
  return +((diff * 8) / (elapsedSec * 1_000_000)).toFixed(2);
}

function isPaused(pauseUntil) {
  if (!pauseUntil) return false;
  const ts = Date.parse(pauseUntil);
  return !Number.isNaN(ts) && ts > Date.now();
}

async function pingActiveLanDevices(devices, localIp) {
  const targets = devices
    .filter((d) => d.ip_address && d.is_blocked === 0 && (d.is_online === 1 || d.ip_address === localIp))
    .slice(0, 32);

  await Promise.all(
    targets.map(async (d) => {
      if (d.ip_address === localIp) {
        state.devicePings[d.ip_address] = { ms: 0.4, reachable: true };
        return;
      }
      const r = await runRealPing(d.ip_address, 1).catch(() => ({ ok: false, avgMs: null }));
      state.devicePings[d.ip_address] = { ms: r.ok ? r.avgMs : null, reachable: r.ok };
    })
  );
}

// Auto-unblock users whose Timed Pause has expired on Huawei Modem!
async function expirePausedDevices() {
  const paused = db.prepare('SELECT id, name, mac_address, pause_until FROM devices WHERE pause_until IS NOT NULL').all();
  for (const d of paused) {
    const ts = Date.parse(d.pause_until);
    if (!Number.isNaN(ts) && ts <= Date.now()) {
      db.prepare('UPDATE devices SET pause_until = NULL, is_blocked = 0 WHERE id = ?').run(d.id);
      await applyHuaweiMacBlock(d.mac_address, false, d.name).catch(() => {});
      addAuditLog('users', 'Timed Pause Expired (Auto-Unblocked)', d.name, 'Removed Huawei MAC filter', 'success', 'system');
    }
  }
}

export async function syncRealNetworkIntoDb({ fullSweep = false, triggerArp = false } = {}) {
  const sys = await getSystemIpConfig();
  const [upnpDevice, httpIdentity, publicWan, lanScan] = await Promise.all([
    discoverUpnpGateway(sys.gatewayIp),
    probeModemHttpIdentity(sys.gatewayIp),
    fetchPublicWanInfo(false),
    scanLocalLan({ fullSweep }),
  ]);

  const upnpStats = await pollUpnpWanStats(sys.gatewayIp);
  const upnpMappings = await listUpnpPortMappings(sys.gatewayIp);
  const gatewayHost = lanScan.discovered.find((h) => h.isGateway);

  const prevRouter = getSetting('router', {});

  // CRITICAL: If the PC switched to a DIFFERENT router/Wi-Fi network (gateway IP changed!),
  // clear stale devices, Wi-Fi radios, LAN states, and UPnP rules from the previous router!
  const subnetPrefix = sys.gatewayIp && sys.gatewayIp.split('.').length === 4 ? sys.gatewayIp.split('.').slice(0, 3).join('.') + '.' : '';
  const hasForeignSubnetDevs =
    subnetPrefix &&
    db.prepare("SELECT COUNT(*) AS c FROM devices WHERE ip_address != '' AND ip_address NOT LIKE ?").get(`${subnetPrefix}%`).c > 0;

  if ((sys.gatewayIp && prevRouter.lan_ip && sys.gatewayIp !== prevRouter.lan_ip) || hasForeignSubnetDevs) {
    db.prepare('DELETE FROM devices').run();
    db.prepare('DELETE FROM wifi_networks').run();
    db.prepare('DELETE FROM port_forwards').run();
    db.prepare(`UPDATE lan_ports SET enabled = 1, link_status = 'unknown', link_speed_mbps = 0, duplex = 'auto', connected_label = 'Available' WHERE port_number BETWEEN 1 AND 4`).run();
    state.prevAsicSample = null;
    state.prevUpnpSample = null;
    state.devicePings = {};
    state.history = [];
    disconnectHuaweiModem();
  }

  const modelName = httpIdentity?.model
    ? httpIdentity.model
    : httpIdentity?.productName
    ? `Huawei EchoLife ${httpIdentity.productName}${httpIdentity.cfgMode ? ` (${httpIdentity.cfgMode})` : ''}`
    : upnpDevice?.modelName || upnpDevice?.friendlyName || 'Main Wi-Fi Router';

  const nextRouter = {
    ...prevRouter,
    name: upnpDevice?.friendlyName || modelName,
    model: modelName,
    serial: upnpDevice?.serialNumber || prevRouter.serial || '',
    firmware: httpIdentity?.appVersion ? `Huawei ${httpIdentity.appVersion}` : prevRouter.firmware || '',
    wan_ip: upnpStats?.wanIp || prevRouter.wan_ip || '',
    public_ip: publicWan?.publicIp || prevRouter.public_ip || '',
    isp: publicWan?.isp || prevRouter.isp || '',
    isp_location: publicWan ? [publicWan.city, publicWan.region, publicWan.country].filter(Boolean).join(', ') : prevRouter.isp_location || '',
    lan_ip: sys.gatewayIp || prevRouter.lan_ip || '',
    subnet_mask: sys.netmask || '255.255.255.0',
    gateway_mac: gatewayHost?.mac || prevRouter.gateway_mac || '',
    local_pc_name: sys.hostname || '',
    local_pc_ip: sys.localIp || '',
    local_pc_mac: sys.localMac || '',
    local_adapter: sys.adapterDesc || sys.adapterName || '',
    uptime_sec: upnpStats?.uptimeSec ?? prevRouter.uptime_sec ?? 0,
    upnp_enabled: Boolean(upnpDevice),
  };
  setSetting('router', nextRouter);

  const prevDns = getSetting('dns', {});
  if (!prevDns.primary_dns && sys.dnsServers.length > 0) {
    setSetting('dns', {
      primary_dns: sys.dnsServers[0] || sys.gatewayIp || '',
      secondary_dns: sys.dnsServers[1] || '',
    });
  }

  db.prepare(`UPDATE lan_ports SET connected_label = ?, link_status = ? WHERE port_number = 0`).run(
    publicWan?.isp ? `${publicWan.isp} (${publicWan.publicIp})` : upnpStats?.wanIp ? `WAN ${upnpStats.wanIp}` : 'Fiber WAN',
    upnpStats?.connectionStatus === 'Connected' ? 'up' : 'unknown'
  );

  // Auto-reconnect saved router session ONLY if vault matches current gateway IP
  let huaweiRuntime = getModemRuntimeStatus();
  if (!huaweiRuntime.huaweiAdminSession.connected && sys.gatewayIp) {
    const vaults = getSetting('modem_vaults', {});
    const legacyVault = getSetting('modem_vault', null);
    const matchedVault =
      vaults[sys.gatewayIp] ||
      (legacyVault && legacyVault.host === sys.gatewayIp ? legacyVault : null);

    if (matchedVault && (matchedVault.encPassword || matchedVault.driver === 'universal')) {
      const pass = matchedVault.encPassword ? decryptLocalSecret(matchedVault.encPassword) : '';
      if (pass || matchedVault.driver === 'universal') {
        await connectHuaweiModem(sys.gatewayIp, matchedVault.username || 'admin', pass, {
          driver: matchedVault.driver || 'auto',
        }).catch(() => {});
        huaweiRuntime = getModemRuntimeStatus();
      }
    }
  }

  const huaweiMacSet = new Set();
  if (huaweiRuntime.huaweiAdminSession.connected) {
    const synced = await syncHuaweiLiveData({ triggerArp });

    if (synced?.deviceInfo?.firmware) {
      setSetting('router', { ...getSetting('router', {}), firmware: synced.deviceInfo.firmware });
    }

    // 1. Accurate Users from Huawei Main Router + live Wi-Fi STA RSSI/Link Speed!
    if (synced?.clients?.length) {
      for (const c of synced.clients) {
        huaweiMacSet.add(c.mac);
        const existing = db.prepare('SELECT id, name FROM devices WHERE mac_address = ?').get(c.mac);
        const autoName =
          c.ip === sys.localIp
            ? `${sys.hostname} (This PC)`
            : c.hostname || `${c.bandLabel} • .${(c.ip || '0').split('.').pop()}`;

        if (existing) {
          const keepCustom =
            existing.name &&
            !existing.name.startsWith('Phone / Randomized MAC') &&
            !existing.name.startsWith('LAN Device') &&
            !existing.name.includes('• .');
          db.prepare(`
            UPDATE devices SET
              name = ?, hostname = ?, huawei_domain = ?, ip_address = ?, is_online = ?,
              vendor = CASE WHEN ? != '' THEN ? ELSE vendor END,
              connection_type = ?, wifi_band = ?, lan_port_number = ?,
              rssi_dbm = ?, rx_rate_mbps = ?, tx_rate_mbps = ?, wifi_mode = ?,
              last_seen = datetime('now')
            WHERE id = ?
          `).run(
            keepCustom ? existing.name : autoName,
            c.hostname || '',
            c.domain || '',
            c.ip,
            c.online ? 1 : 0,
            c.vendor || '',
            c.vendor || '',
            c.connectionType,
            c.bandLabel,
            c.lanPortNumber,
            c.rssiDbm || 0,
            c.rxRateMbps || 0,
            c.txRateMbps || 0,
            c.wifiMode || '',
            existing.id
          );
        } else {
          db.prepare(`
            INSERT INTO devices (
              name, hostname, huawei_domain, device_type, mac_address, ip_address, vendor,
              lan_port_number, connection_type, wifi_band, rssi_dbm, rx_rate_mbps, tx_rate_mbps, wifi_mode, is_online
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            autoName,
            c.hostname || '',
            c.domain || '',
            c.ip === sys.localIp ? 'desktop' : c.connectionType === 'lan' ? 'lan' : 'phone',
            c.mac,
            c.ip,
            c.vendor || 'Huawei Client',
            c.lanPortNumber,
            c.connectionType,
            c.bandLabel,
            c.rssiDbm || 0,
            c.rxRateMbps || 0,
            c.txRateMbps || 0,
            c.wifiMode || '',
            c.online ? 1 : 0
          );
        }
      }
    }

    // 2. Accurate LAN 1-4 Physical Port States
    if (synced?.lanPorts?.length) {
      for (const p of synced.lanPorts) {
        db.prepare(`
          UPDATE lan_ports SET enabled = ?, link_status = ?, link_speed_mbps = ?, duplex = ?, connected_label = ?
          WHERE port_number = ?
        `).run(
          p.enabled ? 1 : 0,
          p.status,
          p.speedMbps,
          p.duplex,
          p.status === 'up' ? `Connected (${p.speedMbps} Mbps ${p.duplex})` : 'Unplugged',
          p.portNumber
        );
      }
    }

    // 3. Accurate Live 2.4GHz & 5GHz Wi-Fi Radios (Main9xrz_2.4G & Main9xrz_5G + real passwords + channels!)
    if (synced?.wifiRadios?.length) {
      db.prepare('DELETE FROM wifi_networks').run();
      const insWifi = db.prepare(`
        INSERT INTO wifi_networks (
          wlan_instance, name, ssid, password, band, security, hidden, enabled, channel, width_mhz, tx_power_pct, wmm_enabled
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const w of synced.wifiRadios) {
        insWifi.run(
          w.instance,
          `${w.band} Wi-Fi`,
          w.ssid,
          w.password || '',
          w.band,
          w.security || 'WPA2/WPA3',
          w.hidden ? 1 : 0,
          w.enabled ? 1 : 0,
          w.channel || 0,
          w.widthMhz || 'Auto',
          w.txPowerPct ?? 100,
          w.wmmEnabled ? 1 : 0
        );
      }
    }

    // 4. Sync exact Huawei Blocked MACs (clear stale local block flags if removed on modem!)
    const blockedMacs = new Set([
      ...(synced?.macFilters || []).map((f) => f.mac),
      ...(synced?.wlanMacFilters || []).map((f) => f.mac),
    ]);
    const currentDevs = db.prepare('SELECT id, mac_address, is_blocked FROM devices').all();
    for (const d of currentDevs) {
      const blockedOnModem = blockedMacs.has(d.mac_address) ? 1 : 0;
      if (d.is_blocked !== blockedOnModem) {
        db.prepare('UPDATE devices SET is_blocked = ? WHERE id = ?').run(blockedOnModem, d.id);
      }
    }
  }

  // Merge ARP hosts (never overwrite Huawei's richer hostname/band!)
  for (const host of lanScan.discovered) {
    if (host.isGateway) continue;
    const existing = db.prepare('SELECT id FROM devices WHERE mac_address = ?').get(host.mac);
    const displayName = host.isLocalPc
      ? `${host.hostname} (This PC)`
      : host.hostname || `${host.vendor} (.${host.ip.split('.').pop()})`;
    if (existing) {
      db.prepare(`UPDATE devices SET ip_address = ?, is_online = 1, last_seen = datetime('now') WHERE id = ?`).run(host.ip, existing.id);
    } else if (!huaweiMacSet.has(host.mac)) {
      db.prepare(`
        INSERT INTO devices (name, hostname, device_type, mac_address, ip_address, vendor, connection_type, wifi_band, is_online)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
      `).run(displayName, host.hostname || '', host.isLocalPc ? 'desktop' : 'phone', host.mac, host.ip, host.vendor, host.isLocalPc ? 'lan' : 'wifi', host.isLocalPc ? 'LAN 1' : 'LAN / Wi-Fi');
    }
  }

  // Sync live UPnP port mappings
  if (upnpMappings.length > 0) {
    db.prepare("DELETE FROM port_forwards WHERE category = 'UPnP (Live Modem)'").run();
    const ins = db.prepare(`INSERT INTO port_forwards (name, protocol, ext_port, int_ip, int_port, enabled, category) VALUES (?, ?, ?, ?, ?, ?, 'UPnP (Live Modem)')`);
    for (const m of upnpMappings) ins.run(m.name, m.protocol, m.ext_port, m.int_ip, m.int_port, m.enabled);
  }

  const allDevs = db.prepare('SELECT * FROM devices').all();
  await pingActiveLanDevices(allDevs, sys.localIp);

  // Keep active gateway synced in Centralized Managed Nodes fleet (works even if it's an extender-only router!)
  const finalStatus = getModemRuntimeStatus();
  const cachedWifi = db
    .prepare('SELECT * FROM wifi_networks ORDER BY wlan_instance ASC, id ASC')
    .all()
    .map((w) => ({
      ...w,
      supported_fields: finalStatus.capabilities?.wifiFields,
    }));
  syncPrimaryGatewayNode({
    gatewayIp: sys.gatewayIp,
    model: modelName,
    driver: finalStatus.driver,
    brandLabel: finalStatus.brandLabel,
    connected: finalStatus.huaweiAdminSession.connected,
    username: finalStatus.huaweiAdminSession.username || '',
    wifiRadios: cachedWifi,
    clientCount: allDevs.filter((d) => d.is_online).length,
  });

  addAuditLog(
    'sync',
    'Synced Main Router',
    `${modelName} (${sys.gatewayIp})`,
    `${allDevs.filter((d) => d.is_online).length} online / ${allDevs.length} devices`,
    'success',
    'system'
  );

  await pollRealTelemetryTick();
  return { router: nextRouter, discovered: lanScan.discovered, upnpMappings, publicWan };
}

export async function pollRealTelemetryTick() {
  if (state.polling) return state.latest;
  state.polling = true;
  try {
    await expirePausedDevices();

    const now = Date.now();
    const router = getSetting('router', {});
    const qos = getSetting('qos', {});
    const gatewayIp = router.lan_ip || '192.168.100.1';

    const [upnp, asicTraffic, nicStats] = await Promise.all([
      pollUpnpWanStats(gatewayIp),
      pollHuaweiHardwareTraffic().catch(() => null),
      getWindowsNicStats(),
    ]);

    let wanDownMbps = 0;
    let wanUpMbps = 0;
    let totalBytesReceived = upnp?.bytesReceived || 0;
    let totalBytesSent = upnp?.bytesSent || 0;

    // PRIMARY: Real 64-bit Huawei ASIC hardware byte counters (LAN 1-4 + Wi-Fi 2.4G/5G — counts 100% of offloaded fiber traffic!)
    if (asicTraffic) {
      totalBytesReceived = asicTraffic.totalDownBytes;
      totalBytesSent = asicTraffic.totalUpBytes;
      state.lastAsicTotals = { rx: totalBytesReceived, tx: totalBytesSent };
      if (state.prevAsicSample) {
        const elapsed = (now - state.prevAsicSample.ts) / 1000;
        wanDownMbps = calcDeltaMbps(state.prevAsicSample.downBytes, asicTraffic.totalDownBytes, elapsed);
        wanUpMbps = calcDeltaMbps(state.prevAsicSample.upBytes, asicTraffic.totalUpBytes, elapsed);
      }
      state.prevAsicSample = { ts: now, downBytes: asicTraffic.totalDownBytes, upBytes: asicTraffic.totalUpBytes };
    } else if (upnp && upnp.ok) {
      if (state.prevUpnpSample) {
        const elapsed = (now - state.prevUpnpSample.ts) / 1000;
        wanDownMbps = calcDeltaMbps(state.prevUpnpSample.rxBytes, upnp.bytesReceived, elapsed);
        wanUpMbps = calcDeltaMbps(state.prevUpnpSample.txBytes, upnp.bytesSent, elapsed);
      }
      state.prevUpnpSample = { ts: now, rxBytes: upnp.bytesReceived, txBytes: upnp.bytesSent };
    }

    if (nicStats && nicStats.length > 0) {
      const totalRx = nicStats.reduce((a, b) => a + b.rxBytes, 0);
      const totalTx = nicStats.reduce((a, b) => a + b.txBytes, 0);
      if (state.prevNicSample) {
        const elapsed = (now - state.prevNicSample.ts) / 1000;
        state.lastNicDownMbps = calcDeltaMbps(state.prevNicSample.rxBytes, totalRx, elapsed);
        state.lastNicUpMbps = calcDeltaMbps(state.prevNicSample.txBytes, totalTx, elapsed);
      }
      state.prevNicSample = { ts: now, rxBytes: totalRx, txBytes: totalTx };
      // Real total modem traffic can never be less than this single PC's NIC traffic
      wanDownMbps = Math.max(wanDownMbps, state.lastNicDownMbps);
      wanUpMbps = Math.max(wanUpMbps, state.lastNicUpMbps);
    }

    if (now - state.lastPingTs >= 3000) {
      state.lastPingTs = now;
      const [cf, gg, gw] = await Promise.all([
        runRealPing('1.1.1.1', 2).catch(() => ({ ok: false })),
        runRealPing('8.8.8.8', 1).catch(() => ({ ok: false })),
        gatewayIp ? runRealPing(gatewayIp, 1).catch(() => ({ ok: false })) : Promise.resolve({ ok: false }),
      ]);
      state.lastPingData = {
        cloudflareMs: cf.avgMs ?? state.lastPingData.cloudflareMs,
        googleMs: gg.avgMs ?? state.lastPingData.googleMs,
        gatewayMs: gw.avgMs ?? state.lastPingData.gatewayMs,
        jitterMs: cf.jitterMs ?? 0,
        packetLossPct: cf.lossPct ?? 0,
        reachable: Boolean(cf.ok || gg.ok),
      };
    }

    const devices = db.prepare('SELECT * FROM devices').all();
    const wifiNetworks = db.prepare('SELECT * FROM wifi_networks').all();

    if (now - state.lastDevicePingTs >= 12000 && devices.length > 0) {
      state.lastDevicePingTs = now;
      pingActiveLanDevices(devices, router.local_pc_ip).catch(() => {});
    }

    const deviceTelemetry = {};
    let onlineDevices = 0;
    let blockedDevices = 0;
    let limitedDevices = 0;

    for (const dev of devices) {
      const isLocalPc = router.local_pc_mac && dev.mac_address === router.local_pc_mac;
      const pingInfo = state.devicePings[dev.ip_address];
      const reachableNow = Boolean(pingInfo?.reachable) || Boolean(dev.is_online);

      let effectiveStatus = reachableNow ? 'online' : 'offline';
      if (isPaused(dev.pause_until)) {
        effectiveStatus = 'paused';
        blockedDevices += 1;
      } else if (dev.is_blocked) {
        effectiveStatus = 'blocked';
        blockedDevices += 1;
      } else if (reachableNow) {
        onlineDevices += 1;
        if (dev.max_down_mbps > 0 || dev.max_up_mbps > 0) {
          effectiveStatus = 'limited';
          limitedDevices += 1;
        }
      }

      deviceTelemetry[dev.id] = {
        liveDownMbps: isLocalPc ? state.lastNicDownMbps : 0,
        liveUpMbps: isLocalPc ? state.lastNicUpMbps : 0,
        effectiveStatus,
        livePingMs: pingInfo?.ms ?? null,
      };
    }

    const pingMs = state.lastPingData.cloudflareMs || 0;
    const jitterMs = state.lastPingData.jitterMs || 0;
    const grade = pingMs === 0 ? '--' : jitterMs <= 2 ? 'A+' : jitterMs <= 5 ? 'A' : jitterMs <= 12 ? 'B' : jitterMs <= 25 ? 'C' : 'D';

    const point = {
      ts: now,
      label: new Date(now).toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      downMbps: wanDownMbps,
      upMbps: wanUpMbps,
      pingMs,
      jitterMs,
      packetLossPct: state.lastPingData.packetLossPct || 0,
    };
    state.history.push(point);
    if (state.history.length > MAX_HISTORY) state.history.shift();

    const modemStatus = getModemRuntimeStatus();
    const optic = modemStatus.huaweiAdminSession.opticInfo;

    state.latest = {
      timestamp: now,
      source: asicTraffic ? 'live_huawei_asic' : upnp ? 'live_modem_upnp' : 'live_local_nic',
      wan: {
        downMbps: wanDownMbps,
        upMbps: wanUpMbps,
        localPcDownMbps: state.lastNicDownMbps,
        localPcUpMbps: state.lastNicUpMbps,
        totalBytesReceived,
        totalBytesSent,
        pingMs,
        googlePingMs: state.lastPingData.googleMs || 0,
        gatewayPingMs: state.lastPingData.gatewayMs || 0,
        jitterMs,
        packetLossPct: state.lastPingData.packetLossPct || 0,
        stabilityGrade: grade,
        connectionStatus: upnp?.connectionStatus || (state.lastPingData.reachable ? 'Connected' : 'Checking'),
        gamingBoostActive: Boolean(qos.gaming_boost_enabled),
      },
      system: {
        cpuPct: modemStatus.huaweiAdminSession.deviceInfo?.cpuPct ?? null,
        ramPct: modemStatus.huaweiAdminSession.deviceInfo?.ramPct ?? null,
        tempC: optic?.tempC ? Number(optic.tempC) : null,
        opticRxDbm: optic?.rxPowerDbm || null,
        opticTxDbm: optic?.txPowerDbm || null,
        opticBiasMa: optic?.biasMa || null,
        uptimeSec: upnp?.uptimeSec || router.uptime_sec || 0,
        onlineDevices,
        totalDevices: devices.length,
        blockedDevices,
        limitedDevices,
        activeWifiCount: wifiNetworks.filter((w) => w.enabled === 1).length,
      },
      modemStatus,
      devices: deviceTelemetry,
      history: state.history,
    };

    if (sseClients.size > 0) {
      const payload = `data: ${JSON.stringify(state.latest)}\n\n`;
      for (const client of sseClients) {
        try {
          client.write(payload);
        } catch {
          sseClients.delete(client);
        }
      }
    }
    return state.latest;
  } finally {
    state.polling = false;
  }
}

export function computeLiveSnapshot() {
  pollRealTelemetryTick().catch(() => {});
  return getLatestTelemetry();
}

export function getLatestTelemetry() {
  if (!state.latest) {
    return {
      timestamp: Date.now(),
      source: 'initializing',
      wan: {
        downMbps: 0, upMbps: 0, localPcDownMbps: 0, localPcUpMbps: 0,
        totalBytesReceived: 0, totalBytesSent: 0, pingMs: 0, googlePingMs: 0, gatewayPingMs: 0,
        jitterMs: 0, packetLossPct: 0, stabilityGrade: '--', connectionStatus: 'Initializing', gamingBoostActive: false,
      },
      system: {
        cpuPct: null, ramPct: null, tempC: null, opticRxDbm: null, opticTxDbm: null, opticBiasMa: null,
        uptimeSec: 0, onlineDevices: 0, totalDevices: 0, blockedDevices: 0, limitedDevices: 0, activeWifiCount: 0,
      },
      modemStatus: getModemRuntimeStatus(),
      devices: {},
      history: [],
    };
  }
  return state.latest;
}

export function subscribeTelemetry(res) {
  sseClients.add(res);
  res.on('close', () => sseClients.delete(res));
}

let timer = null;
export function startTelemetryEngine() {
  if (timer) return;
  syncRealNetworkIntoDb({ fullSweep: false, triggerArp: false })
    .then(() => {
      // Immediately follow up with a fast background full subnet sweep so ALL connected Wi-Fi & LAN devices appear automatically!
      setTimeout(() => {
        syncRealNetworkIntoDb({ fullSweep: true, triggerArp: true }).catch(() => {});
      }, 1500);
    })
    .catch((err) => {
      console.error('[OneWiFi] Initial sync notice:', err.message);
    });
  timer = setInterval(() => {
    pollRealTelemetryTick().catch(() => {});
  }, 2500);
}
