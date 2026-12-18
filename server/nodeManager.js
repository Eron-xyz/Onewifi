import { syncWifi } from './wifiSync.js';
import { db, getSetting, setSetting, encryptLocalSecret, decryptLocalSecret, addAuditLog, readWifi } from './db.js';
import {
  DRIVER_LABELS,
  detectDriverFromSignals,
  connectOpenWrt,
  syncOpenWrt,
  updateOpenWrtWifi,
  blockOpenWrtMac,
  connectTenda,
  syncTenda,
  updateTendaWifi,
  blockTendaMac,
  rebootTenda,
  connectZte,
  readZteStations,
  syncZte,
  updateZteWifi,
  blockZteMac,
  rebootZte,
  rebootOpenWrt,
  connectUniversalRouter,
} from './universalModems.js';
import {
  getModemRuntimeStatus,
  connectHuaweiModem,
  updateHuaweiWifiRadio,
  applyHuaweiMacBlock,
  applyHuaweiReboot,
  syncHuaweiLiveData,
  connectStandaloneHuawei,
  syncStandaloneHuawei,
  updateStandaloneHuaweiWifi,
  blockStandaloneHuaweiMac,
  rebootStandaloneHuawei,
} from './liveModem.js';

/**
 * Centralized Multi-Node Router & Extender Fleet Manager
 * Manages Main Modem + LAN-Connected Routers + Standalone Extender Routers together,
 * allowing per-node Wi-Fi SSID/password editing AND 1-click Wi-Fi sync across all nodes.
 */

const nodeSessions = new Map(); // host -> { driver, token, cookies, meta, connected, wifiRadios, clients }
const activeNodeWrites = new Set(); // hosts currently executing a live write (pause background polling)

function serializeNodeRow(row) {
  const live = nodeSessions.get(row.host);
  let wifiRadios = [];
  try {
    wifiRadios = JSON.parse(row.wifi_json === '[]' ? '[]' : decryptLocalSecret(row.wifi_json) || '[]');
  } catch {}
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    host: row.host,
    driver: row.driver,
    brand_label: row.brand_label,
    model: row.model,
    username: row.username,
    has_credentials: Boolean(row.enc_password || row.driver === 'universal'),
    connected: Boolean(live?.connected || row.connected),
    reachable: Boolean(row.reachable),
    wifi_radios: live?.wifiRadios?.length ? live.wifiRadios : wifiRadios,
    client_count: live?.clients?.length ?? row.client_count ?? 0,
    last_sync_at: row.last_sync_at,
    last_error: row.last_error,
  };
}

export function listManagedNodes() {
  const rows = db
    .prepare("SELECT * FROM managed_nodes ORDER BY CASE role WHEN 'main_modem' THEN 0 WHEN 'router' THEN 1 ELSE 2 END, id ASC")
    .all();
  return rows.map(serializeNodeRow);
}

export function syncPrimaryGatewayNode({ gatewayIp, model, driver, brandLabel, connected, username, wifiRadios, clientCount }) {
  if (!gatewayIp) return;
  const existing = db.prepare('SELECT * FROM managed_nodes WHERE host = ?').get(gatewayIp);
  const wifiJson = JSON.stringify(wifiRadios || []);
  const defaultRole = driver === 'huawei' || driver === 'zte' || driver === 'fiberhome' ? 'main_modem' : 'router';

  if (existing) {
    const cleanModel = String(model || '').trim();
    const shouldRefreshName = Boolean(cleanModel) && (!existing.name || /login\s*(screen|page)?$/i.test(existing.name.trim()));
    db.prepare(`
      UPDATE managed_nodes SET
        name = CASE WHEN ? = 1 THEN ? ELSE name END,
        driver = CASE WHEN ? != '' AND ? != 'auto' THEN ? ELSE driver END,
        brand_label = CASE WHEN ? != '' THEN ? ELSE brand_label END,
        model = CASE WHEN ? != '' THEN ? ELSE model END,
        username = CASE WHEN ? != '' THEN ? ELSE username END,
        wifi_json = CASE WHEN ? != '[]' THEN ? ELSE wifi_json END,
        client_count = ?,
        connected = ?,
        reachable = 1,
        last_error = CASE WHEN ? = 1 THEN NULL ELSE last_error END,
        last_sync_at = datetime('now')
      WHERE id = ?
    `).run(
      shouldRefreshName ? 1 : 0,
      cleanModel,
      driver || '',
      driver || '',
      driver || existing.driver,
      brandLabel || '',
      brandLabel || existing.brand_label,
      cleanModel,
      cleanModel || existing.model,
      username || '',
      username || existing.username,
      wifiJson,
      encryptLocalSecret(wifiJson),
      clientCount || 0,
      connected ? 1 : 0,
      connected ? 1 : 0,
      existing.id
    );
  } else {
    db.prepare(`
      INSERT INTO managed_nodes (name, role, host, driver, brand_label, model, username, wifi_json, client_count, connected, reachable, last_sync_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
    `).run(
      model || (defaultRole === 'main_modem' ? 'Main Modem' : 'Active Router'),
      defaultRole,
      gatewayIp,
      driver || 'auto',
      brandLabel || DRIVER_LABELS[driver] || 'Wi-Fi Router',
      model || 'Wi-Fi Router',
      username || '',
      encryptLocalSecret(wifiJson),
      clientCount || 0,
      connected ? 1 : 0
    );
  }
}

async function probeRouterAtIp(ip) {
  try {
    const r = await fetch(`http://${ip}/`, { signal: AbortSignal.timeout(1800) });
    const html = await r.text();
    const hdrObj = {};
    r.headers.forEach((v, k) => {
      hdrObj[k.toLowerCase()] = v;
    });
    const det = detectDriverFromSignals({ html, headers: hdrObj });
    // Ensure it looks like an actual router/modem web UI (has login/title/router keywords)
    const low = html.toLowerCase();
    const looksLikeRouter =
      det.detectedDriver !== 'universal' ||
      low.includes('router') ||
      low.includes('modem') ||
      low.includes('wireless') ||
      low.includes('gateway') ||
      low.includes('login');
    if (!looksLikeRouter) return null;
    return {
      host: ip,
      driver: det.detectedDriver,
      brand_label: DRIVER_LABELS[det.detectedDriver] || det.brand,
      model: det.model || det.title || `Router (${ip})`,
    };
  } catch {
    return null;
  }
}

export async function discoverNetworkRouterNodes(activeGatewayIp, lanDiscovered = []) {
  const candidateIps = new Set();
  // 1. Common upstream main-modem IPs (critical when user is connected to an extender like 192.168.0.1!)
  for (const ip of ['192.168.100.1', '192.168.1.1', '192.168.0.1', '192.168.254.254', '10.0.0.1', '192.168.100.2', '192.168.1.2', '192.168.0.2']) {
    if (ip !== activeGatewayIp) candidateIps.add(ip);
  }
  // 2. Any LAN-discovered host with port 80 / 8080 open
  for (const h of lanDiscovered || []) {
    if (h.ip && h.ip !== activeGatewayIp && (h.openPorts?.includes(80) || h.openPorts?.includes(8080) || h.likelyRouter)) {
      candidateIps.add(h.ip);
    }
  }

  const results = await Promise.all([...candidateIps].map((ip) => probeRouterAtIp(ip)));
  const found = results.filter(Boolean);
  const existingHosts = new Set(db.prepare('SELECT host FROM managed_nodes').all().map((r) => r.host));

  return found.map((item) => ({
    ...item,
    already_added: existingHosts.has(item.host),
    suggested_role:
      item.driver === 'huawei' || item.driver === 'zte' || item.driver === 'fiberhome'
        ? 'main_modem'
        : 'extender',
  }));
}

export async function upsertAndConnectNode({ id, name, role = 'extender', host, driver = 'auto', username = '', password = '' }) {
  const cleanHost = String(host || '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!cleanHost) throw new Error('Router / Extender IP address is required.');

  const primaryStatus = getModemRuntimeStatus();
  const routerCfg = getSetting('router', {});
  const primaryGw = primaryStatus?.huaweiAdminSession?.host || routerCfg.lan_ip || '';

  // Probe target IP to detect brand/model if driver is auto
  const probed = await probeRouterAtIp(cleanHost);
  const chosenDriver = driver && driver !== 'auto' ? driver : probed?.driver || 'universal';
  const brandLabel = DRIVER_LABELS[chosenDriver] || probed?.brand_label || 'Wi-Fi Router';
  const model = probed?.model || name || `${brandLabel} (${cleanHost})`;

  let existing = id ? db.prepare('SELECT * FROM managed_nodes WHERE id = ?').get(id) : db.prepare('SELECT * FROM managed_nodes WHERE host = ?').get(cleanHost);
  const effectivePass = password || (existing?.enc_password ? decryptLocalSecret(existing.enc_password) : '');
  const effectiveUser = username || existing?.username || 'admin';

  // If this node IS the primary Huawei gateway or Huawei driver, connect through our verified Huawei engine when primary!
  let connRes = { ok: false, error: 'Unsupported driver' };
  let wifiRadios = [];
  let clients = [];

  const huaweiFieldCaps = { channel: true, width: true, txPower: true, hideSsid: true, wmm: true };
  if (chosenDriver === 'huawei') {
    if (!primaryGw || primaryGw === cleanHost) {
      connRes = await connectHuaweiModem(cleanHost, effectiveUser, effectivePass, { driver: 'huawei' });
      if (connRes.ok) {
        const s = await syncHuaweiLiveData({ triggerArp: false }).catch(() => null);
        wifiRadios = (s?.wifiRadios || []).map((w) => ({
          id: w.instance,
          wlan_instance: w.instance,
          name: `${w.band} Wi-Fi`,
          ssid: w.ssid,
          password: w.password || '',
          band: w.band,
          security: w.security || 'WPA2/WPA3',
          hidden: w.hidden ? 1 : 0,
          enabled: w.enabled ? 1 : 0,
          channel: w.channel || 0,
          width_mhz: w.widthMhz || 'Auto',
          tx_power_pct: w.txPowerPct ?? 100,
          wmm_enabled: w.wmmEnabled ? 1 : 0,
          supported_fields: huaweiFieldCaps,
        }));
        clients = s?.clients || [];
      }
    } else {
      // Secondary/upstream Huawei router (e.g. 192.168.100.1 behind a cascaded router): use isolated cookies!
      connRes = await connectStandaloneHuawei(cleanHost, effectiveUser, effectivePass);
      if (connRes.ok) {
        const s = await syncStandaloneHuawei(cleanHost, connRes.cookies).catch(() => null);
        wifiRadios = (s?.wifiRadios || []).map((w) => ({
          id: w.instance,
          wlan_instance: w.instance,
          name: `${w.band} Wi-Fi`,
          ssid: w.ssid,
          password: w.password || '',
          band: w.band,
          security: w.security || 'WPA2/WPA3',
          hidden: w.hidden ? 1 : 0,
          enabled: w.enabled ? 1 : 0,
          channel: w.channel || 0,
          width_mhz: w.widthMhz || 'Auto',
          tx_power_pct: w.txPowerPct ?? 100,
          wmm_enabled: w.wmmEnabled ? 1 : 0,
          supported_fields: huaweiFieldCaps,
        }));
        clients = s?.clients || [];
      }
    }
  } else if (chosenDriver === 'tenda') {
    connRes = await connectTenda(cleanHost, effectiveUser, effectivePass);
    if (connRes.ok) {
      const td = await syncTenda(cleanHost, connRes.cookies, connRes.token);
      wifiRadios = td.wifiRadios.map((w) => ({
        id: w.instance,
        wlan_instance: w.instance,
        name: `${w.band} Wi-Fi`,
        ssid: w.ssid,
        password: w.password || '',
        band: w.band,
        security: w.security || 'WPA2',
        hidden: w.hidden ? 1 : 0,
        enabled: w.enabled ? 1 : 0,
        channel: w.channel || 0,
        width_mhz: w.widthMhz || 'Auto',
        tx_power_pct: w.txPowerPct ?? 100,
        wmm_enabled: w.wmmEnabled ? 1 : 0,
        supported_fields: w.supported_fields,
      }));
      clients = td.clients;
    }
  } else if (chosenDriver === 'openwrt') {
    connRes = await connectOpenWrt(cleanHost, effectiveUser, effectivePass);
    if (connRes.ok) {
      const ow = await syncOpenWrt(cleanHost, connRes.token);
      wifiRadios = ow.wifiRadios.map((w) => ({
        id: w.instance,
        wlan_instance: w.instance,
        domain: w.domain,
        name: `${w.band} Wi-Fi`,
        ssid: w.ssid,
        password: w.password || '',
        band: w.band,
        security: w.security || 'WPA2',
        hidden: w.hidden ? 1 : 0,
        enabled: w.enabled ? 1 : 0,
        channel: w.channel || 0,
        width_mhz: w.widthMhz || 'Auto',
        tx_power_pct: 100,
        wmm_enabled: 1,
      }));
      clients = ow.clients;
    }
  } else if (chosenDriver === 'zte') {
    const cachedSess = !password ? nodeSessions.get(cleanHost) : null;
    let zt = null;
    if (cachedSess?.connected && cachedSess.driver === 'zte' && cachedSess.cookies) {
      zt = await syncZte(cleanHost, cachedSess.cookies, cachedSess.token || 'zte_lua', {
        primaryGatewayIp: primaryGw,
        primaryGatewayMac: routerCfg.gateway_mac || '',
      }).catch(() => ({ sessionExpired: true, clients: [], wifiRadios: [] }));
      if (!zt?.sessionExpired && (zt?.wifiRadios?.length > 0 || zt?.clients?.length > 0)) {
        connRes = {
          ok: true,
          cookies: cachedSess.cookies,
          token: cachedSess.token || 'zte_lua',
          meta: cachedSess.meta || {},
          message: `Synced ZTE Fiber ONT (${cleanHost})`,
        };
      } else {
        zt = null;
      }
    }
    if (!zt) {
      connRes = await connectZte(cleanHost, effectiveUser, effectivePass);
      if (connRes.ok) {
        zt = await syncZte(cleanHost, connRes.cookies, connRes.token || 'zte_lua', {
          primaryGatewayIp: primaryGw,
          primaryGatewayMac: routerCfg.gateway_mac || '',
        });
      }
    }
    if (connRes.ok && zt) {
      wifiRadios = (zt.wifiRadios || []).map((w) => ({
        id: w.instance,
        wlan_instance: w.instance,
        domain: w.domain,
        name: `${w.band} Wi-Fi`,
        ssid: w.ssid,
        password: w.password || '',
        band: w.band,
        security: w.security || 'WPA2-PSK',
        hidden: w.hidden ? 1 : 0,
        enabled: w.enabled ? 1 : 0,
        channel: w.channel || 0,
        width_mhz: w.widthMhz || 'Auto',
        tx_power_pct: w.txPowerPct ?? 100,
        wmm_enabled: w.wmmEnabled ? 1 : 0,
        supported_fields: w.supported_fields,
      }));
      clients = zt.clients || [];
    }
  } else {
    connRes = await connectUniversalRouter(cleanHost, effectiveUser, effectivePass);
  }

  const encPass = effectivePass ? encryptLocalSecret(effectivePass) : existing?.enc_password || '';
  const rawName = String(name || existing?.name || model).trim();
  const nodeName = rawName.replace(/\s*[-|–—]?\s*(login\s*(screen|page)?|home)$/i, '').trim() || model;
  const wifiJson = encryptLocalSecret(JSON.stringify(wifiRadios));

  // If this node IS the primary gateway and connected successfully, keep primary liveModem session & vault aligned!
  if (connRes.ok && (!primaryGw || primaryGw === cleanHost) && chosenDriver !== 'huawei') {
    await connectHuaweiModem(cleanHost, effectiveUser, effectivePass, { driver: chosenDriver }).catch(() => {});
  }

  if (existing) {
    db.prepare(`
      UPDATE managed_nodes SET
        name=?, role=?, driver=?, brand_label=?, model=?, username=?, enc_password=?,
        wifi_json=?, client_count=?, connected=?, reachable=?, last_sync_at=datetime('now'), last_error=?
      WHERE id=?
    `).run(
      nodeName,
      role || existing.role,
      chosenDriver,
      brandLabel,
      model,
      effectiveUser,
      encPass,
      wifiRadios.length ? wifiJson : existing.wifi_json,
      clients.length || existing.client_count,
      connRes.ok ? 1 : 0,
      probed || connRes.ok ? 1 : 0,
      connRes.ok ? null : connRes.error || 'Connection failed',
      existing.id
    );
  } else {
    const ins = db.prepare(`
      INSERT INTO managed_nodes (name, role, host, driver, brand_label, model, username, enc_password, wifi_json, client_count, connected, reachable, last_sync_at, last_error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?)
    `).run(
      nodeName,
      role,
      cleanHost,
      chosenDriver,
      brandLabel,
      model,
      effectiveUser,
      encPass,
      wifiJson,
      clients.length,
      connRes.ok ? 1 : 0,
      probed || connRes.ok ? 1 : 0,
      connRes.ok ? null : connRes.error || 'Connection failed'
    );
    existing = db.prepare('SELECT * FROM managed_nodes WHERE id = ?').get(ins.lastInsertRowid);
  }

  if (connRes.ok) {
    nodeSessions.set(cleanHost, {
      driver: chosenDriver,
      token: connRes.token || '',
      meta: connRes.meta || {},
      cookies: connRes.cookies || {},
      connected: true,
      wifiRadios,
      clients,
    });

    const isSecondaryExtender = Boolean(primaryGw && cleanHost !== primaryGw);
    const seenExtMacs = new Set();
    const dismissedSet = new Set((getSetting('admission')?.enabled ? [] : getSetting('dismissed_macs', []) || []).map((m) => String(m).toUpperCase()));
    const nodeSsidNames = new Set((wifiRadios || []).map((w) => String(w.ssid || '').trim().toLowerCase()).filter(Boolean));

    // Label the extender itself clearly if Huawei ARP listed it as "LAN Device (.2)"
    if (isSecondaryExtender) {
      db.prepare(`
        UPDATE devices
        SET name = ?, device_type = 'lan'
        WHERE ip_address = ? AND (name LIKE 'LAN Device%' OR name LIKE 'LAN %• .%')
      `).run(`${nodeName} (Extender)`, cleanHost);
    }

    // Merge discovered clients from this router/extender into centralized users table!
    for (const c of clients) {
      if (!c.mac) continue;
      const macUp = String(c.mac).toUpperCase();
      if (dismissedSet.has(macUp)) continue;
      seenExtMacs.add(macUp);
      const macTail = macUp.split(':').slice(-2).join(':');
      const autoLabel =
        c.hostname ||
        (c.ip && c.ip !== '0.0.0.0'
          ? `${c.bandLabel || nodeName} • .${c.ip.split('.').pop()}`
          : `${c.bandLabel || nodeName} • ${macTail}`);
      const dev = db.prepare('SELECT * FROM devices WHERE UPPER(mac_address) = ?').get(macUp);
      if (dev) {
        const isGeneric =
          !dev.name ||
          dev.name.includes('• .') ||
          dev.name.includes('(.') ||
          dev.name.startsWith('ZTE ') ||
          dev.name.startsWith('Ext ') ||
          dev.name.startsWith('Phone / Randomized MAC') ||
          dev.name.startsWith('LAN Device');
        const nextName = isGeneric ? c.hostname || autoLabel : dev.name;
        db.prepare(`
          UPDATE devices SET
            name = ?,
            hostname = CASE WHEN ? != '' THEN ? ELSE hostname END,
            ip_address = CASE WHEN ? != '' AND ? != '0.0.0.0' THEN ? ELSE ip_address END,
            connection_type = CASE WHEN ? != '' THEN ? ELSE connection_type END,
            wifi_band = CASE WHEN ? != '' THEN ? ELSE wifi_band END,
            lan_port_number = COALESCE(?, lan_port_number),
            rssi_dbm = CASE WHEN ? != 0 THEN ? ELSE rssi_dbm END,
            rx_rate_mbps = CASE WHEN ? > 0 THEN ? ELSE rx_rate_mbps END,
            tx_rate_mbps = CASE WHEN ? > 0 THEN ? ELSE tx_rate_mbps END,
            wifi_mode = CASE WHEN ? != '' THEN ? ELSE wifi_mode END,
            is_online = 1,
            node_label = ?,
            node_host = ?,
            last_seen = datetime('now')
          WHERE id = ?
        `).run(
          nextName,
          c.hostname || '',
          c.hostname || '',
          c.ip || '',
          c.ip || '',
          c.ip || '',
          c.connectionType || '',
          c.connectionType || '',
          c.bandLabel || '',
          c.bandLabel || '',
          c.lanPortNumber ?? null,
          c.rssiDbm || 0,
          c.rssiDbm || 0,
          c.rxRateMbps || 0,
          c.rxRateMbps || 0,
          c.txRateMbps || 0,
          c.txRateMbps || 0,
          c.wifiMode || '',
          c.wifiMode || '',
          nodeName,
          cleanHost,
          dev.id
        );
      } else {
        db.prepare(`
          INSERT INTO devices (
            name, hostname, device_type, mac_address, ip_address, vendor,
            lan_port_number, connection_type, wifi_band, rssi_dbm, rx_rate_mbps, tx_rate_mbps, wifi_mode,
            node_label, node_host, is_online
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
        `).run(
          autoLabel,
          c.hostname || '',
          c.connectionType === 'lan' ? 'lan' : 'phone',
          macUp,
          c.ip && c.ip !== '0.0.0.0' ? c.ip : '',
          c.vendor || brandLabel,
          c.lanPortNumber ?? null,
          c.connectionType || 'wifi',
          c.bandLabel || 'Wi-Fi',
          c.rssiDbm || 0,
          c.rxRateMbps || 0,
          c.txRateMbps || 0,
          c.wifiMode || '',
          nodeName,
          cleanHost
        );
      }
    }

    // Handle devices previously connected to this extender that are no longer active on it:
    // keep them under Ext Devices (marked offline) instead of moving offline ghosts to Main!
    if (isSecondaryExtender) {
      const prevExtDevs = db.prepare('SELECT id, mac_address, wifi_band, node_host FROM devices WHERE node_host = ?').all(cleanHost);
      for (const pd of prevExtDevs) {
        if (!seenExtMacs.has(String(pd.mac_address || '').toUpperCase())) {
          const bandLow = String(pd.wifi_band || '').toLowerCase();
          const stillExtBand =
            bandLow.startsWith('ext') || Array.from(nodeSsidNames).some((s) => s && bandLow.startsWith(s));
          if (stillExtBand) {
            db.prepare('UPDATE devices SET is_online = 0 WHERE id = ?').run(pd.id);
          } else {
            db.prepare("UPDATE devices SET node_host = ?, node_label = '' WHERE id = ?").run(primaryGw, pd.id);
          }
        }
      }

      // Repair any previously orphaned extender-band device (e.g. "Ext (2.4 GHz)") stuck under primaryGw
      const orphaned = db
        .prepare("SELECT id, mac_address, wifi_band FROM devices WHERE node_host != ? AND (wifi_band LIKE 'Ext%' OR name LIKE 'ZTE %• .0')")
        .all(cleanHost);
      for (const o of orphaned) {
        const macUp = String(o.mac_address || '').toUpperCase();
        const bandLow = String(o.wifi_band || '').toLowerCase();
        const matchesNode = bandLow.startsWith('ext') || Array.from(nodeSsidNames).some((s) => s && bandLow.startsWith(s));
        if (matchesNode && !seenExtMacs.has(macUp)) {
          db.prepare('UPDATE devices SET node_host = ?, node_label = ?, is_online = 0 WHERE id = ?').run(cleanHost, nodeName, o.id);
        }
      }
    }
  }

  addAuditLog('nodes', connRes.ok ? `Linked ${nodeName}` : `Node Error: ${nodeName}`, cleanHost, connRes.ok ? connRes.message : connRes.error, connRes.ok ? 'success' : 'warning');
  const fresh = db.prepare('SELECT * FROM managed_nodes WHERE id = ?').get(existing.id);
  return { ok: connRes.ok, node: serializeNodeRow(fresh), message: connRes.ok ? connRes.message : connRes.error };
}

export async function updateManagedNodeWifi(nodeId, updates) {
  const row = db.prepare('SELECT * FROM managed_nodes WHERE id = ?').get(Number(nodeId));
  if (!row) throw new Error('Router / Extender node not found');

  activeNodeWrites.add(row.host);
  try {
    let sess = nodeSessions.get(row.host);
    if (!sess?.connected) {
      const reconn = await upsertAndConnectNode({
        id: row.id,
        name: row.name,
        role: row.role,
        host: row.host,
        driver: row.driver,
        username: row.username,
      });
      if (!reconn.ok) return { hardwareApplied: false, hardwareMessage: `${row.name}: ${reconn.message}` };
      sess = nodeSessions.get(row.host);
    }

    const inst = Number(updates.wlan_instance || updates.instance || 1);
    let res = { hardwareApplied: false, hardwareMessage: `${row.name} (${row.brand_label}) does not support remote Wi-Fi API — open http://${row.host}.` };

    if (row.driver === 'huawei') {
      const primaryHost = getModemRuntimeStatus()?.huaweiAdminSession?.host || getSetting('router', {}).lan_ip || '';
      if (!primaryHost || row.host === primaryHost) {
        res = await updateHuaweiWifiRadio(inst, {
          ssid: updates.ssid,
          password: updates.password,
          openNoPassword: updates.openNoPassword,
          enabled: updates.enabled,
          hidden: updates.hidden,
          channel: updates.channel,
          widthMhz: updates.width_mhz,
          txPowerPct: updates.tx_power_pct,
          wmmEnabled: updates.wmm_enabled,
        });
        if (res.hardwareApplied) {
          const syncedWifi = getModemRuntimeStatus()?.huaweiAdminSession?.wifiRadios || [];
          if (syncedWifi.length) {
            db.prepare('DELETE FROM wifi_networks').run();
            const ins = db.prepare(`
              INSERT INTO wifi_networks (wlan_instance, name, ssid, password, band, security, hidden, enabled, channel, width_mhz, tx_power_pct, wmm_enabled)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `);
            for (const w of syncedWifi) {
              ins.run(w.instance, `${w.band} Wi-Fi`, w.ssid, encryptLocalSecret(w.password), w.band, w.security || 'WPA2/WPA3', w.hidden ? 1 : 0, w.enabled ? 1 : 0, w.channel || 0, w.widthMhz || 'Auto', w.txPowerPct ?? 100, w.wmmEnabled ? 1 : 0);
            }
            const latestRows = db
              .prepare('SELECT * FROM wifi_networks ORDER BY wlan_instance ASC, id ASC')
              .all().map(readWifi)
              .map((w) => ({ ...w, supported_fields: { channel: true, width: true, txPower: true, hideSsid: true, wmm: true } }));
            db.prepare("UPDATE managed_nodes SET wifi_json = ?, last_error = NULL, last_sync_at = datetime('now') WHERE id = ?").run(
              encryptLocalSecret(JSON.stringify(latestRows)),
              row.id
            );
          }
        }
      } else {
        res = await updateStandaloneHuaweiWifi(row.host, sess.cookies, inst, updates);
      }
    } else if (row.driver === 'tenda') {
      res = await updateTendaWifi(row.host, sess.cookies, inst >= 5, updates, sess.token);
    } else if (row.driver === 'openwrt') {
      const radio = (sess.wifiRadios || []).find((r) => r.wlan_instance === inst || r.id === inst);
      if (radio?.domain) {
        res = await updateOpenWrtWifi(row.host, sess.token, radio.domain, updates);
      }
    } else if (row.driver === 'zte') {
      res = await updateZteWifi(row.host, sess.cookies, inst, updates, sess.meta || {});
      if (!res.hardwareApplied && res.sessionExpired) {
        // Fresh ZTE login & single automatic retry!
        const pass = row.enc_password ? decryptLocalSecret(row.enc_password) : '';
        const freshConn = await connectZte(row.host, row.username || 'admin', pass);
        if (freshConn.ok) {
          sess = { ...sess, cookies: freshConn.cookies, token: freshConn.token || 'zte_lua', meta: freshConn.meta || {}, connected: true };
          nodeSessions.set(row.host, sess);
          res = await updateZteWifi(row.host, sess.cookies, inst, updates, sess.meta || {});
        }
      }
    }

    if (res.hardwareApplied && row.driver !== 'huawei') {
      await upsertAndConnectNode({ id: row.id, name: row.name, role: row.role, host: row.host, driver: row.driver, username: row.username }).catch(() => {});
    }
    addAuditLog('wifi', `Updated Wi-Fi on ${row.name}`, updates.ssid || row.host, res.hardwareMessage, res.hardwareApplied ? 'success' : 'warning');
    return res;
  } finally {
    activeNodeWrites.delete(row.host);
  }
}

export async function syncWifiAcrossManagedNodes(settings) {
  const result = await syncWifi(listManagedNodes(), settings, updateManagedNodeWifi);
  const details = settings.ssid ? 'SSID: ' + settings.ssid : 'Wi-Fi settings updated';
  addAuditLog('wifi', 'Synced Wi-Fi Across Fleet', result.updatedCount + '/' + result.totalCount + ' routers', details, result.ok ? 'success' : 'warning');
  return result;
}

export function secondaryStationReaders() {
  const readers = [];
  for (const [host, session] of nodeSessions) {
    if (session.connected && session.driver === 'zte' && !activeNodeWrites.has(host)) {
      readers.push({ host, read: () => readZteStations(host, session.cookies) });
    }
  }
  return readers;
}

export async function blockManagedNodeMac(nodeId, macAddress, shouldBlock, deviceName = '', retryHosts = null) {
  const mac = String(macAddress || '').trim().toUpperCase();
  if (!mac) return { hardwareApplied: false, hardwareMessage: 'Missing MAC address' };

  const primaryHost = getModemRuntimeStatus()?.huaweiAdminSession?.host || '';
  const strict = Array.isArray(retryHosts);
  if (strict && !primaryHost) return { allApplied: false, failed: [] };
  const retry = host => !retryHosts?.length || retryHosts.includes(host);
  const primaryWrite = !retry(primaryHost) ? { hardwareApplied: true, verified: true } : applyHuaweiMacBlock(mac, shouldBlock, deviceName).catch(() => ({
    hardwareApplied: false,
    hardwareMessage: '',
  }));

  // Enforce MAC block/unblock across ALL linked secondary routers/extenders (e.g. 192.168.100.2)
  // so blocked devices cannot jump between 192.168.100.1 and 192.168.100.2 SSIDs!
  const secondaryRows = db
    .prepare("SELECT * FROM managed_nodes WHERE host != ? AND (? OR connected = 1 OR enc_password != '') ORDER BY id ASC")
    .all(primaryHost, Number(strict));
  const targetRow = nodeId ? db.prepare('SELECT * FROM managed_nodes WHERE id = ?').get(Number(nodeId)) : null;
  if (targetRow && targetRow.host !== primaryHost && !secondaryRows.some((r) => r.id === targetRow.id)) {
    secondaryRows.push(targetRow);
  }

  const failed = [];
  for (const row of secondaryRows) {
    if (!retry(row.host)) continue;
    failed.push(row.host);
    activeNodeWrites.add(row.host);
    try {
      let sess = nodeSessions.get(row.host);
      if (!sess?.connected) {
        const reconn = await upsertAndConnectNode({
          id: row.id,
          name: row.name,
          role: row.role,
          host: row.host,
          driver: row.driver,
          username: row.username,
        }).catch(() => ({ ok: false }));
        if (reconn.ok) sess = nodeSessions.get(row.host);
      }
      if (!sess?.connected) continue;

      let nodeRes = { hardwareApplied: false, hardwareMessage: '' };
      if (row.driver === 'tenda') {
        nodeRes = await blockTendaMac(row.host, sess.cookies, mac, shouldBlock, sess.token, deviceName);
      } else if (row.driver === 'openwrt') {
        nodeRes = await blockOpenWrtMac(row.host, sess.token, mac, shouldBlock, sess.wifiRadios);
      } else if (row.driver === 'huawei') {
        nodeRes = await blockStandaloneHuaweiMac(row.host, sess.cookies, mac, shouldBlock, deviceName);
      } else if (row.driver === 'zte') {
        nodeRes = await blockZteMac(row.host, sess.cookies, mac, shouldBlock, sess.meta || {}, deviceName);
        if (!nodeRes.hardwareApplied) {
          const pass = row.enc_password ? decryptLocalSecret(row.enc_password) : '';
          const freshConn = await connectZte(row.host, row.username || 'admin', pass).catch(() => ({ ok: false }));
          if (freshConn.ok) {
            sess = { ...sess, cookies: freshConn.cookies, token: freshConn.token || 'zte_lua', meta: freshConn.meta || {}, connected: true };
            nodeSessions.set(row.host, sess);
            nodeRes = await blockZteMac(row.host, sess.cookies, mac, shouldBlock, sess.meta || {}, deviceName);
          }
        }
      }
      if (strict ? nodeRes.verified : nodeRes.hardwareApplied) {
        failed.pop();
      }
    } catch {
      // Keep this router in the retry list even if another router succeeds.
    } finally {
      activeNodeWrites.delete(row.host);
    }
  }

  const primaryRes = await primaryWrite;
  if (!(strict ? primaryRes.verified : primaryRes.hardwareApplied)) failed.unshift(primaryHost || 'Main router');
  for (const host of retryHosts || []) {
    if (host !== primaryHost && !secondaryRows.some(r => r.host === host)) failed.push(host);
  }
  const allApplied = !failed.length;
  return {
    failed, allApplied, hardwareApplied: allApplied,
    hardwareMessage: allApplied
      ? (shouldBlock ? 'Blocked ' : 'Unblocked ') + (deviceName || mac) + ' on all linked routers.'
      : 'Access change unconfirmed on ' + failed.join(', ') + '.',
  };
}

export async function rebootManagedNode(nodeId) {
  const row = db.prepare('SELECT * FROM managed_nodes WHERE id = ?').get(Number(nodeId));
  if (!row) throw new Error('Router / Extender node not found');
  const primaryHost = getModemRuntimeStatus()?.huaweiAdminSession?.host || '';
  if (row.host === primaryHost) {
    return applyHuaweiReboot();
  }
  activeNodeWrites.add(row.host);
  try {
    let sess = nodeSessions.get(row.host);
    if (!sess?.connected) {
      const reconn = await upsertAndConnectNode({
        id: row.id,
        name: row.name,
        role: row.role,
        host: row.host,
        driver: row.driver,
        username: row.username,
      }).catch(() => ({ ok: false }));
      if (reconn.ok) sess = nodeSessions.get(row.host);
    }
    if (!sess?.connected) {
      return { hardwareApplied: false, hardwareMessage: `Sign in to ${row.name} (${row.host}) first to reboot.` };
    }
    if (row.driver === 'zte') {
      let r = await rebootZte(row.host, sess.cookies, sess.meta || {});
      if (!r.hardwareApplied) {
        const pass = row.enc_password ? decryptLocalSecret(row.enc_password) : '';
        const freshConn = await connectZte(row.host, row.username || 'admin', pass).catch(() => ({ ok: false }));
        if (freshConn.ok) {
          sess = { ...sess, cookies: freshConn.cookies, token: freshConn.token || 'zte_lua', meta: freshConn.meta || {}, connected: true };
          nodeSessions.set(row.host, sess);
          r = await rebootZte(row.host, sess.cookies, sess.meta || {});
        }
      }
      return r;
    }
    if (row.driver === 'huawei') return rebootStandaloneHuawei(row.host, sess.cookies);
    if (row.driver === 'tenda') return rebootTenda(row.host, sess.cookies, sess.token);
    if (row.driver === 'openwrt') return rebootOpenWrt(row.host, sess.token);
    return { hardwareApplied: false, hardwareMessage: `Open http://${row.host} to reboot ${row.name}.` };
  } finally {
    activeNodeWrites.delete(row.host);
  }
}

// Auto-link & continuously sync all saved secondary extender modems on the active subnet (e.g. 192.168.100.2 alongside 192.168.100.1!)
export async function syncAllSecondaryNodes({ primaryGatewayIp = '', primaryGatewayMac = '' } = {}) {
  const gw = String(primaryGatewayIp || getSetting('router', {}).lan_ip || '').trim();
  const subnet = gw && gw.split('.').length === 4 ? gw.split('.').slice(0, 3).join('.') + '.' : '';

  // Clean up any legacy guest_modem role label
  db.prepare("UPDATE managed_nodes SET role = 'extender' WHERE role = 'guest_modem'").run();

  // Auto-register any saved secondary router in modem_vaults sharing the active subnet (e.g. 192.168.100.2)
  const vaults = getSetting('modem_vaults', {}) || {};
  for (const [vHost, v] of Object.entries(vaults)) {
    if (!vHost || vHost === gw) continue;
    if (subnet && !vHost.startsWith(subnet)) continue;
    const exists = db.prepare('SELECT id FROM managed_nodes WHERE host = ?').get(vHost);
    if (!exists && v?.encPassword) {
      await upsertAndConnectNode({
        host: vHost,
        role: 'extender',
        driver: v.driver && v.driver !== 'universal' ? v.driver : 'auto',
        username: v.username || 'admin',
        password: decryptLocalSecret(v.encPassword),
      }).catch(() => {});
    }
  }

  // Sync all secondary managed_nodes: same-subnet nodes always sync; cross-subnet nodes (e.g. cascaded 192.168.100.1 behind 192.168.0.1) sync if reachable, else mark offline cleanly!
  const secondaryRows = db
    .prepare('SELECT * FROM managed_nodes WHERE host != ? ORDER BY id ASC')
    .all(gw);

  const synced = [];
  for (const row of secondaryRows) {
    if (activeNodeWrites.has(row.host)) continue;
    const sameSubnet = !subnet || row.host.startsWith(subnet);
    if (!sameSubnet) {
      const reachableCross = await probeRouterAtIp(row.host).catch(() => null);
      if (!reachableCross) {
        nodeSessions.delete(row.host);
        db.prepare('UPDATE managed_nodes SET connected = 0, reachable = 0 WHERE id = ?').run(row.id);
        continue;
      }
    }
    if (!row.enc_password && !vaults[row.host]?.encPassword) continue;
    const res = await upsertAndConnectNode({
      id: row.id,
      name: row.name,
      role: row.role === 'main_modem' ? 'extender' : row.role,
      host: row.host,
      driver: row.driver === 'universal' ? 'auto' : row.driver,
      username: row.username || vaults[row.host]?.username || 'admin',
      password: row.enc_password ? '' : decryptLocalSecret(vaults[row.host]?.encPassword || ''),
    }).catch(() => ({ ok: false }));
    synced.push({ host: row.host, ok: Boolean(res?.ok) });
  }
  return synced;
}

// Boost TX Power & WMM across all linked secondary extenders (e.g. 192.168.100.2) alongside 192.168.100.1!
export async function boostAllSecondaryNodes(enableBoost) {
  const gw = String(getModemRuntimeStatus()?.huaweiAdminSession?.host || getSetting('router', {}).lan_ip || '').trim();
  const rows = db.prepare('SELECT * FROM managed_nodes WHERE host != ? AND connected = 1').all(gw);
  const results = [];
  for (const row of rows) {
    let radios = [];
    try {
      radios = JSON.parse(row.wifi_json === '[]' ? '[]' : decryptLocalSecret(row.wifi_json) || '[]');
    } catch {}
    const targets = radios.filter((r) => r.enabled === 1 || r.wlan_instance === 1);
    const seenBands = new Set();
    for (const r of targets) {
      const bandKey = (r.wlan_instance || 1) >= 5 ? '5g' : '24g';
      if (seenBands.has(bandKey)) continue;
      seenBands.add(bandKey);
      const out = await updateManagedNodeWifi(row.id, {
        wlan_instance: r.wlan_instance || 1,
        tx_power_pct: enableBoost ? 100 : 80,
        wmm_enabled: true,
      }).catch(() => ({ hardwareApplied: false }));
      if (out.hardwareApplied) results.push(row.name);
    }
  }
  return Array.from(new Set(results));
}

export async function configureDedicatedGuestModem({
  nodeId,
  ssid = 'OneWiFi_Guest',
  openNoPassword = true,
  autoBlockUnverified = true,
  applyToHardware = true,
}) {
  const row = nodeId
    ? db.prepare('SELECT * FROM managed_nodes WHERE id = ?').get(Number(nodeId))
    : db.prepare("SELECT * FROM managed_nodes ORDER BY CASE WHEN role = 'guest_modem' THEN 0 WHEN role = 'extender' THEN 1 WHEN role = 'router' THEN 2 ELSE 3 END, id ASC LIMIT 1").get();

  if (!row) throw new Error('Add and sign in to your second Guest Modem / Router first.');

  const cleanSsid = String(ssid || 'OneWiFi_Guest').trim() || 'OneWiFi_Guest';
  let hw = { hardwareApplied: false, hardwareMessage: `Saved ${row.name} as Code-Only Guest Wi-Fi Modem.` };

  // Mark role as guest_modem when it's a dedicated secondary router
  const primaryHost = getModemRuntimeStatus()?.huaweiAdminSession?.host || '';
  if (row.host !== primaryHost) {
    db.prepare("UPDATE managed_nodes SET role = 'guest_modem' WHERE id = ?").run(row.id);
  }

  if (applyToHardware) {
    hw = await updateManagedNodeWifi(row.id, {
      wlan_instance: 1,
      ssid: cleanSsid,
      enabled: true,
      hidden: false,
      openNoPassword: Boolean(openNoPassword),
    });
  }

  const config = {
    enabled: true,
    nodeId: row.id,
    host: row.host,
    name: row.name,
    driver: row.driver,
    ssid: cleanSsid,
    codeOnly: true,
    openNoPassword: Boolean(openNoPassword),
    autoBlockUnverified: Boolean(autoBlockUnverified),
    updatedAt: new Date().toISOString(),
  };
  setSetting('guest_modem', config);
  addAuditLog(
    'guests',
    `Configured Guest Modem (${row.name})`,
    `${cleanSsid} • ${openNoPassword ? 'Open / Code-Only' : 'Code + Wi-Fi'}`,
    hw.hardwareMessage,
    hw.hardwareApplied ? 'success' : 'info'
  );
  return { ok: true, guestModem: config, ...hw };
}

export function deleteManagedNode(nodeId) {
  const row = db.prepare('SELECT * FROM managed_nodes WHERE id = ?').get(Number(nodeId));
  if (row) {
    nodeSessions.delete(row.host);
    db.prepare('DELETE FROM managed_nodes WHERE id = ?').run(row.id);
    addAuditLog('nodes', 'Removed Node', row.name, row.host, 'info');
  }
  return { ok: true };
}
