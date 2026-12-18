import { pendingAccess, writeAccess } from './deviceAccess.js';
import { approvalAlerts, approvalEnabled, reconcileApproval, recordStations, startApprovalScheduler } from './admission.js';
import { db, getSetting, setSetting, addAuditLog, decryptLocalSecret, readWifi, encryptLocalSecret } from './db.js';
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
  readHuaweiStations,
  syncHuaweiLiveData,
  connectHuaweiModem,
  disconnectHuaweiModem,
} from './liveModem.js';
import { syncPrimaryGatewayNode, blockManagedNodeMac, upsertAndConnectNode, syncAllSecondaryNodes, secondaryStationReaders } from './nodeManager.js';
import { autoBindWaitingGuestPasses } from './guestManager.js';
import { radioPassword } from './wifiSync.js';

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
  lastGuestPollTs: 0,
  lastSecondaryPollTs: 0,
  guestBlockRetries: new Map(),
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

// Auto-unblock users whose Timed Pause has expired on Modem + Extender!
async function expirePausedDevices() {
  const paused = db.prepare('SELECT id, name, mac_address, node_host, pause_until FROM devices WHERE pause_until IS NOT NULL').all();
  for (const d of paused) {
    const ts = Date.parse(d.pause_until);
    if (!Number.isNaN(ts) && ts <= Date.now()) {
      if (!db.prepare('SELECT 1 FROM devices WHERE id = ? AND pause_until = ?').get(d.id, d.pause_until)) continue;
      const node = d.node_host ? db.prepare('SELECT id FROM managed_nodes WHERE host = ?').get(d.node_host) : null;
      const hw = await writeAccess(d.mac_address, () =>
        blockManagedNodeMac(node?.id || null, d.mac_address, false, d.name), d.pause_until);
      if (!hw) continue;
      if (!hw.hardwareApplied) {
        addAuditLog('users', 'Auto-unblock pending', d.name, hw.hardwareMessage, 'warning', 'system');
        continue;
      }
      if (!db.prepare('UPDATE devices SET pause_until = NULL, is_blocked = 0 WHERE id = ? AND pause_until = ?')
        .run(d.id, d.pause_until).changes) continue;
      addAuditLog('users', 'Timed Pause Expired (Auto-Unblocked)', d.name, 'Restored Wi-Fi access', 'success', 'system');
    }
  }
}

// Lightweight live Wi-Fi client poll while waiting for a QR Guest to join the network
async function pollClientsForWaitingGuests() {
  const waiting = db
    .prepare(
      `SELECT id, node_id FROM guest_passes
       WHERE status IN ('ready', 'active')
         AND (device_mac IS NULL OR device_mac = '')`
    )
    .all();
  if (!waiting.length && (!approvalEnabled() || getModemRuntimeStatus().huaweiAdminSession.driver === 'huawei')) return;

  const now = Date.now();
  if (now - state.lastGuestPollTs < 4000) return;
  state.lastGuestPollTs = now;

  try {
    const synced = await syncHuaweiLiveData().catch(() => null);
    if (synced?.clients?.length) {
      for (const c of synced.clients) {
        if (!c.mac) continue;
        const macUp = c.mac.toUpperCase();
        const existing = db.prepare('SELECT id FROM devices WHERE UPPER(mac_address) = ?').get(macUp);
        if (existing) {
          db.prepare(
            `UPDATE devices SET ip_address = CASE WHEN ? != '' THEN ? ELSE ip_address END, is_online = ?, last_seen = datetime('now') WHERE id = ?`
          ).run(c.ip || '', c.ip || '', c.online ? 1 : 0, existing.id);
        } else if (c.online) {
          const autoName = c.hostname || `${c.bandLabel || 'Wi-Fi'} • .${(c.ip || '0').split('.').pop()}`;
          db.prepare(
            `INSERT INTO devices (name, hostname, huawei_domain, device_type, mac_address, ip_address, vendor, lan_port_number, connection_type, wifi_band, is_online)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
          ).run(
            autoName,
            c.hostname || '',
            c.domain || '',
            c.connectionType === 'lan' ? 'lan' : 'phone',
            macUp,
            c.ip || '',
            c.vendor || 'Guest Client',
            c.lanPortNumber ?? null,
            c.connectionType || 'wifi',
            c.bandLabel || 'Wi-Fi'
          );
        }
      }
    }

    // If any waiting pass targets a secondary router/extender, sync that node's live client list too!
    const primaryHost = getModemRuntimeStatus()?.huaweiAdminSession?.host || '';
    const secondaryNodeIds = Array.from(new Set(waiting.map((w) => w.node_id).filter(Boolean)));
    for (const nid of secondaryNodeIds) {
      const node = db.prepare('SELECT * FROM managed_nodes WHERE id = ?').get(Number(nid));
      if (node && node.host !== primaryHost && node.enc_password) {
        await upsertAndConnectNode({
          id: node.id,
          name: node.name,
          role: node.role,
          host: node.host,
          driver: node.driver,
          username: node.username,
        }).catch(() => {});
      }
    }

    if (approvalEnabled()) await reconcileApproval();
    else autoBindWaitingGuestPasses();
  } catch {}
}

// Auto-block Guest Wi-Fi Code users on router hardware the exact moment their custom usage timer finishes!
async function expireGuestPasses() {
  const now = Date.now();
  const activePasses = db
    .prepare("SELECT * FROM guest_passes WHERE status = 'active' AND expires_at IS NOT NULL")
    .all();

  for (const g of activePasses) {
    const exp = Date.parse(g.expires_at);
    if (!Number.isNaN(exp) && exp <= now) {
      // Catch any last-second QR guest before closing out an unbound pass
      let targetPass = g;
      if (!targetPass.device_mac) {
        autoBindWaitingGuestPasses();
        targetPass = db.prepare('SELECT * FROM guest_passes WHERE id = ?').get(g.id) || g;
      }

      db.prepare("UPDATE guest_passes SET status = 'expired' WHERE id = ?").run(targetPass.id);
      let hw = { hardwareApplied: false, hardwareMessage: '' };
      if (targetPass.device_mac) {
        db.prepare(
          "UPDATE devices SET is_blocked = 1, pause_until = NULL, notes = 'Blocked: Guest Time Ended' WHERE UPPER(mac_address) = UPPER(?)"
        ).run(targetPass.device_mac);
        hw = await blockManagedNodeMac(targetPass.node_id, targetPass.device_mac, true, targetPass.device_name || targetPass.label).catch(
          () => ({ hardwareApplied: false, hardwareMessage: 'Retry scheduled' })
        );
        if (hw.hardwareApplied) {
          db.prepare('UPDATE guest_passes SET auto_blocked = 1 WHERE id = ?').run(targetPass.id);
          state.guestBlockRetries.delete(targetPass.id);
        } else {
          state.guestBlockRetries.set(targetPass.id, 1);
        }
      }
      addAuditLog(
        'guests',
        'Guest Time Finished — Blocked from Wi-Fi',
        `${targetPass.label} (#${targetPass.id})`,
        targetPass.device_mac
          ? `${hw.hardwareMessage || `Blocked ${targetPass.device_name || targetPass.device_mac}`} after ${targetPass.duration_minutes}m`
          : `Expired after ${targetPass.duration_minutes}m`,
        'warning',
        'system'
      );
    }
  }

  // Retry hardware Wi-Fi block up to 3 times if a transient router error happened right at expiry
  const pendingBlocks = db
    .prepare("SELECT * FROM guest_passes WHERE status = 'expired' AND device_mac != '' AND auto_blocked = 0")
    .all();
  for (const g of pendingBlocks) {
    const tries = state.guestBlockRetries.get(g.id) || 0;
    if (tries >= 3) continue;
    const hw = await blockManagedNodeMac(g.node_id, g.device_mac, true, g.device_name || g.label).catch(() => ({
      hardwareApplied: false,
    }));
    if (hw.hardwareApplied) {
      db.prepare('UPDATE guest_passes SET auto_blocked = 1 WHERE id = ?').run(g.id);
      state.guestBlockRetries.delete(g.id);
    } else {
      state.guestBlockRetries.set(g.id, tries + 1);
    }
  }
}

export function buildUnlinkedTelemetrySnapshot() {
  const raw = getModemRuntimeStatus();
  const routerCfg = getSetting('router', {});
  return {
    timestamp: Date.now(),
    source: 'unlinked',
    wan: {
      downMbps: 0,
      upMbps: 0,
      localPcDownMbps: 0,
      localPcUpMbps: 0,
      totalBytesReceived: 0,
      totalBytesSent: 0,
      pingMs: 0,
      googlePingMs: 0,
      gatewayPingMs: 0,
      jitterMs: 0,
      packetLossPct: 0,
      stabilityGrade: '--',
      connectionStatus: 'Unlinked',
      gamingBoostActive: false,
    },
    system: {
      cpuPct: null,
      ramPct: null,
      tempC: null,
      opticRxDbm: null,
      opticTxDbm: null,
      opticBiasMa: null,
      uptimeSec: 0,
      onlineDevices: 0,
      totalDevices: 0,
      blockedDevices: 0,
      limitedDevices: 0,
      activeWifiCount: 0,
    },
    modemStatus: {
      upnpConnected: false,
      driver: raw.driver,
      brandLabel: raw.brandLabel,
      capabilities: raw.capabilities,
      huaweiIdentity: raw.huaweiIdentity,
      publicWan: null,
      huaweiAdminSession: {
        connected: false,
        driver: raw.driver,
        brandLabel: raw.brandLabel,
        host: routerCfg.lan_ip || raw.huaweiAdminSession?.host || null,
        username: null,
        lastSyncAt: null,
        lastError: raw.huaweiAdminSession?.lastError || null,
        deviceInfo: null,
        opticInfo: null,
        clientCount: 0,
      },
    },
    devices: {},
    history: [],
  };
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

  // CRITICAL: If the PC switched to a DIFFERENT primary router/Wi-Fi network (gateway IP changed!),
  // clear stale devices, Wi-Fi radios, LAN states, and UPnP rules from the previous router!
  if (sys.gatewayIp && prevRouter.lan_ip && sys.gatewayIp !== prevRouter.lan_ip) {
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

  if (fullSweep) {
    setSetting('dismissed_macs', []);
  }
  const dismissedSet = new Set((approvalEnabled() ? [] : getSetting('dismissed_macs', []) || []).map((m) => String(m).toUpperCase()));

  // Auto-reconnect saved router session ONLY if vault matches current gateway IP and has saved encrypted password
  let huaweiRuntime = getModemRuntimeStatus();
  if (process.env.ONEWIFI_MANUAL_LOGIN !== '1' && !huaweiRuntime.huaweiAdminSession.connected && sys.gatewayIp) {
    const vaults = getSetting('modem_vaults', {});
    const legacyVault = getSetting('modem_vault', null);
    const matchedVault =
      vaults[sys.gatewayIp] ||
      (legacyVault && legacyVault.host === sys.gatewayIp ? legacyVault : null);

    if (matchedVault && matchedVault.encPassword) {
      const pass = decryptLocalSecret(matchedVault.encPassword);
      if (pass) {
        await connectHuaweiModem(sys.gatewayIp, matchedVault.username || 'admin', pass, {
          driver: matchedVault.driver || 'auto',
        }).catch(() => {});
        huaweiRuntime = getModemRuntimeStatus();
      }
    }
  }

  // STRICT MODEM-LINK GATE: If not signed in / linked to the modem, do not sync or expose devices, radios, or telemetry!
  if (!huaweiRuntime.huaweiAdminSession.connected) {
    return { router: { lan_ip: nextRouter.lan_ip, model: nextRouter.model }, discovered: [], upnpMappings: [], publicWan: null };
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
        if (dismissedSet.has(String(c.mac || '').toUpperCase())) continue;
        huaweiMacSet.add(c.mac);
        const existing = db.prepare('SELECT id, name, node_host, wifi_band, connection_type FROM devices WHERE mac_address = ?').get(c.mac);
        const autoName =
          c.ip === sys.localIp
            ? `${sys.hostname} (This PC)`
            : c.hostname || `${c.bandLabel} • .${(c.ip || '0').split('.').pop()}`;

        if (existing) {
          const keepCustom =
            existing.name &&
            !existing.name.startsWith('Phone / Randomized MAC') &&
            !existing.name.startsWith('LAN Device') &&
            !existing.name.startsWith('ZTE ') &&
            !existing.name.startsWith('Ext ') &&
            !existing.name.includes('• .') &&
            !/• [0-9A-F]{2}:[0-9A-F]{2}$/i.test(existing.name);
          const isOwnedByExt = Boolean(existing.node_host && sys.gatewayIp && existing.node_host !== sys.gatewayIp);
          // If an extender device roamed directly onto Huawei's own Wi-Fi, release its extender tag
          const roamedToPrimaryWifi = isOwnedByExt && c.online && c.connectionType === 'wifi';
          db.prepare(`
            UPDATE devices SET
              name = ?, hostname = CASE WHEN ? != '' THEN ? ELSE hostname END,
              huawei_domain = ?,
              ip_address = CASE WHEN ? != '' AND ? != '0.0.0.0' THEN ? ELSE ip_address END,
              is_online = ?,
              vendor = CASE WHEN ? != '' THEN ? ELSE vendor END,
              connection_type = CASE WHEN ? THEN ? ELSE connection_type END,
              wifi_band = CASE WHEN ? THEN ? ELSE wifi_band END,
              lan_port_number = CASE WHEN ? THEN ? ELSE lan_port_number END,
              rssi_dbm = CASE WHEN ? THEN ? ELSE rssi_dbm END,
              rx_rate_mbps = CASE WHEN ? THEN ? ELSE rx_rate_mbps END,
              tx_rate_mbps = CASE WHEN ? THEN ? ELSE tx_rate_mbps END,
              wifi_mode = CASE WHEN ? THEN ? ELSE wifi_mode END,
              node_host = CASE WHEN ? THEN ? ELSE node_host END,
              node_label = CASE WHEN ? THEN '' ELSE node_label END,
              last_seen = datetime('now')
            WHERE id = ?
          `).run(
            keepCustom ? existing.name : autoName,
            c.hostname || '',
            c.hostname || '',
            c.domain || '',
            c.ip || '',
            c.ip || '',
            c.ip || '',
            c.online ? 1 : 0,
            c.vendor || '',
            c.vendor || '',
            !isOwnedByExt || roamedToPrimaryWifi ? 1 : 0,
            c.connectionType,
            !isOwnedByExt || roamedToPrimaryWifi ? 1 : 0,
            c.bandLabel,
            !isOwnedByExt || roamedToPrimaryWifi ? 1 : 0,
            c.lanPortNumber,
            !isOwnedByExt || roamedToPrimaryWifi ? 1 : 0,
            c.rssiDbm || 0,
            !isOwnedByExt || roamedToPrimaryWifi ? 1 : 0,
            c.rxRateMbps || 0,
            !isOwnedByExt || roamedToPrimaryWifi ? 1 : 0,
            c.txRateMbps || 0,
            !isOwnedByExt || roamedToPrimaryWifi ? 1 : 0,
            c.wifiMode || '',
            roamedToPrimaryWifi ? 1 : 0,
            sys.gatewayIp || '',
            roamedToPrimaryWifi ? 1 : 0,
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
      const saved = prevRouter.lan_ip === nextRouter.lan_ip && prevRouter.gateway_mac === nextRouter.gateway_mac
        ? db.prepare('SELECT * FROM wifi_networks').all().map(readWifi) : [];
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
          encryptLocalSecret(radioPassword(w, saved)),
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

    // 4. Sync exact Huawei Blocked MACs ONLY when driver is Huawei (on other modems, preserve OneWiFi's block state!)
    if (huaweiRuntime.driver === 'huawei' && synced?.filtersRead && !approvalEnabled()) {
      const blockedMacs = new Set([
        ...(synced?.macFilters || []).map((f) => f.mac),
        ...(synced?.wlanMacFilters || []).map((f) => f.mac),
      ]);
      const currentDevs = db.prepare('SELECT id, mac_address, is_blocked FROM devices WHERE pause_until IS NULL').all();
      for (const d of currentDevs) {
        const blockedOnModem = blockedMacs.has(d.mac_address) ? 1 : 0;
        if (!pendingAccess(d.mac_address) && d.is_blocked !== blockedOnModem) {
          db.prepare('UPDATE devices SET is_blocked = ? WHERE id = ?').run(blockedOnModem, d.id);
        }
      }
    }
  }

  // Merge ARP hosts (never overwrite Huawei's richer hostname/band or re-add dismissed MACs!)
  for (const host of lanScan.discovered) {
    if (host.isGateway) continue;
    if (dismissedSet.has(String(host.mac || '').toUpperCase())) continue;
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

  // Ensure devices without an extender owner are tagged to primary gateway
  if (sys.gatewayIp) {
    db.prepare("UPDATE devices SET node_host = ? WHERE node_host = ''").run(sys.gatewayIp);
  }

  // Keep active gateway synced in Centralized Managed Nodes fleet (works even if it's an extender-only router!)
  const finalStatus = getModemRuntimeStatus();
  const cachedWifi = db
    .prepare('SELECT * FROM wifi_networks ORDER BY wlan_instance ASC, id ASC')
    .all().map(readWifi)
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
    clientCount: db.prepare('SELECT COUNT(*) AS c FROM devices WHERE is_online = 1 AND (node_host = ? OR node_host = ?)').get(sys.gatewayIp, '').c,
  });

  // Automatically sync secondary wired extender modems on the same subnet (e.g. ZTE F670L at 192.168.100.2)!
  await syncAllSecondaryNodes({
    primaryGatewayIp: sys.gatewayIp,
    primaryGatewayMac: gatewayHost?.mac || nextRouter.gateway_mac || '',
  }).catch(() => {});

  const allDevs = db.prepare('SELECT * FROM devices').all();
  await pingActiveLanDevices(allDevs, sys.localIp);

  addAuditLog(
    'sync',
    'Synced Main Router & Extenders',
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
    const runtimeNow = getModemRuntimeStatus();
    if (!runtimeNow.huaweiAdminSession.connected) {
      const unlinkedSnap = buildUnlinkedTelemetrySnapshot();
      state.latest = unlinkedSnap;
      if (sseClients.size > 0) {
        const payload = `data: ${JSON.stringify(unlinkedSnap)}\n\n`;
        for (const client of sseClients) {
          try {
            client.write(payload);
          } catch {
            sseClients.delete(client);
          }
        }
      }
      return unlinkedSnap;
    }

    await expirePausedDevices();
    await pollClientsForWaitingGuests();
    if (approvalEnabled()) {
      db.prepare("UPDATE guest_passes SET status='expired' WHERE status='active' AND expires_at <= ?").run(new Date().toISOString());
    } else await expireGuestPasses();

    const now = Date.now();
    const router = getSetting('router', {});
    const qos = getSetting('qos', {});
    const gatewayIp = router.lan_ip || '192.168.100.1';

    // Periodically check for gateway/Wi-Fi switch + refresh primary gateway & linked secondary extenders every 15s
    if (now - state.lastSecondaryPollTs >= 15000) {
      state.lastSecondaryPollTs = now;
      (async () => {
        try {
          const liveSys = await getSystemIpConfig().catch(() => null);
          if (liveSys?.gatewayIp && liveSys.gatewayIp !== gatewayIp) {
            await syncRealNetworkIntoDb({ fullSweep: true, triggerArp: true }).catch(() => {});
            return;
          }
          const dismissedSet = new Set((approvalEnabled() ? [] : getSetting('dismissed_macs', []) || []).map((m) => String(m).toUpperCase()));
          const hSync = await syncHuaweiLiveData({ triggerArp: false }).catch(() => null);
          if (hSync?.clients?.length) {
            for (const c of hSync.clients) {
              if (!c.mac || dismissedSet.has(String(c.mac).toUpperCase())) continue;
              const macUp = c.mac.toUpperCase();
              const ex = db.prepare('SELECT id, name, node_host FROM devices WHERE UPPER(mac_address) = ?').get(macUp);
              const autoName =
                c.ip === router.local_pc_ip
                  ? `${router.local_pc_name || c.hostname || 'This PC'} (This PC)`
                  : c.hostname || `${c.bandLabel} • .${(c.ip || '0').split('.').pop()}`;
              if (ex) {
                const isGeneric =
                  !ex.name ||
                  ex.name.includes('• .') ||
                  ex.name.startsWith('ZTE ') ||
                  ex.name.startsWith('Ext ') ||
                  ex.name.startsWith('LAN Device') ||
                  /• [0-9A-F]{2}:[0-9A-F]{2}$/i.test(ex.name);
                const isExtOwned = Boolean(ex.node_host && gatewayIp && ex.node_host !== gatewayIp);
                const roamedToPrimaryWifi = isExtOwned && c.online && c.connectionType === 'wifi';
                db.prepare(`
                  UPDATE devices SET
                    name = CASE WHEN ? THEN ? ELSE name END,
                    hostname = CASE WHEN ? != '' THEN ? ELSE hostname END,
                    ip_address = CASE WHEN ? != '' AND ? != '0.0.0.0' THEN ? ELSE ip_address END,
                    is_online = CASE WHEN ? THEN ? ELSE is_online END,
                    connection_type = CASE WHEN ? THEN ? ELSE connection_type END,
                    wifi_band = CASE WHEN ? THEN ? ELSE wifi_band END,
                    node_host = CASE WHEN ? THEN ? ELSE node_host END,
                    node_label = CASE WHEN ? THEN '' ELSE node_label END,
                    last_seen = CASE WHEN ? THEN datetime('now') ELSE last_seen END
                  WHERE id = ?
                `).run(
                  isGeneric && c.hostname ? 1 : 0,
                  autoName,
                  c.hostname || '',
                  c.hostname || '',
                  c.ip || '',
                  c.ip || '',
                  c.ip || '',
                  !isExtOwned || roamedToPrimaryWifi ? 1 : 0,
                  c.online ? 1 : 0,
                  !isExtOwned || roamedToPrimaryWifi ? 1 : 0,
                  c.connectionType,
                  !isExtOwned || roamedToPrimaryWifi ? 1 : 0,
                  c.bandLabel,
                  roamedToPrimaryWifi ? 1 : 0,
                  gatewayIp,
                  roamedToPrimaryWifi ? 1 : 0,
                  c.online ? 1 : 0,
                  ex.id
                );
              } else if (c.online) {
                db.prepare(`
                  INSERT INTO devices (
                    name, hostname, huawei_domain, device_type, mac_address, ip_address, vendor,
                    lan_port_number, connection_type, wifi_band, node_host, is_online
                  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
                `).run(
                  autoName,
                  c.hostname || '',
                  c.domain || '',
                  c.connectionType === 'lan' ? 'lan' : 'phone',
                  macUp,
                  c.ip && c.ip !== '0.0.0.0' ? c.ip : '',
                  c.vendor || 'Huawei Client',
                  c.lanPortNumber ?? null,
                  c.connectionType || 'wifi',
                  c.bandLabel || 'Wi-Fi',
                  gatewayIp
                );
              }
            }
          }
          await syncAllSecondaryNodes({
            primaryGatewayIp: gatewayIp,
            primaryGatewayMac: router.gateway_mac || '',
          });
          if (approvalEnabled()) await reconcileApproval();
        } catch {}
      })();
    }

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
    const wifiNetworks = db.prepare('SELECT enabled FROM wifi_networks').all();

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
      approvalAlerts: approvalAlerts(),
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
  if (!getModemRuntimeStatus().huaweiAdminSession.connected) {
    return buildUnlinkedTelemetrySnapshot();
  }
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
const scanningStations = new Set();
function pollApprovalStations() {
  if (!approvalEnabled()) return;
  for (const { host, read } of [{ host: 'primary', read: readHuaweiStations }, ...secondaryStationReaders()]) {
    if (scanningStations.has(host)) continue;
    scanningStations.add(host);
    read().then(recordStations)
      .finally(() => scanningStations.delete(host))
      .then(() => reconcileApproval())
      .catch(err => console.error('Station scan:', err.message));
  }
}

export function startTelemetryEngine() {
  if (timer) return;
  startApprovalScheduler();
  setInterval(pollApprovalStations, 2000);
  // Manual sessions start network discovery through the explicit connect route.
  if (process.env.ONEWIFI_MANUAL_LOGIN !== '1') syncRealNetworkIntoDb({ fullSweep: false, triggerArp: false })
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
    reconcileApproval().catch(err => console.error('Device approval:', err.message));
  }, 2500);
}
