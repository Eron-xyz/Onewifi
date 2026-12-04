import { db, encryptLocalSecret, decryptLocalSecret, addAuditLog } from './db.js';
import {
  DRIVER_LABELS,
  detectDriverFromSignals,
  connectOpenWrt,
  syncOpenWrt,
  updateOpenWrtWifi,
  connectTenda,
  syncTenda,
  updateTendaWifi,
  connectZte,
  connectUniversalRouter,
} from './universalModems.js';
import {
  getModemRuntimeStatus,
  connectHuaweiModem,
  updateHuaweiWifiRadio,
  syncHuaweiLiveData,
} from './liveModem.js';

/**
 * Centralized Multi-Node Router & Extender Fleet Manager
 * Manages Main Modem + LAN-Connected Routers + Standalone Extender Routers together,
 * allowing per-node Wi-Fi SSID/password editing AND 1-click Wi-Fi sync across all nodes.
 */

const nodeSessions = new Map(); // host -> { driver, token, cookies, connected, wifiRadios, clients }

function serializeNodeRow(row) {
  const live = nodeSessions.get(row.host);
  let wifiRadios = [];
  try {
    wifiRadios = JSON.parse(row.wifi_json || '[]');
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
      wifiJson,
      clientCount || 0,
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
      wifiJson,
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
  const primaryGw = primaryStatus?.huaweiAdminSession?.host || '';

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
        }));
        clients = s?.clients || [];
      }
    } else {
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
    connRes = await connectZte(cleanHost, effectiveUser, effectivePass);
  } else {
    connRes = await connectUniversalRouter(cleanHost, effectiveUser, effectivePass);
  }

  const encPass = effectivePass ? encryptLocalSecret(effectivePass) : existing?.enc_password || '';
  const rawName = String(name || existing?.name || model).trim();
  const nodeName = rawName.replace(/\s*[-|–—]?\s*(login\s*(screen|page)?|home)$/i, '').trim() || model;
  const wifiJson = JSON.stringify(wifiRadios);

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
      cookies: connRes.cookies || {},
      connected: true,
      wifiRadios,
      clients,
    });
    // Merge discovered clients from this router/extender into centralized users table!
    for (const c of clients) {
      if (!c.mac) continue;
      const dev = db.prepare('SELECT id FROM devices WHERE mac_address = ?').get(c.mac);
      if (dev) {
        db.prepare(`UPDATE devices SET ip_address = CASE WHEN ? != '' THEN ? ELSE ip_address END, is_online = 1, node_label = ?, last_seen = datetime('now') WHERE id = ?`).run(
          c.ip || '',
          c.ip || '',
          nodeName,
          dev.id
        );
      } else {
        db.prepare(`
          INSERT INTO devices (name, hostname, mac_address, ip_address, vendor, connection_type, wifi_band, node_label, is_online)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
        `).run(
          c.hostname || `${nodeName} • .${(c.ip || '0').split('.').pop()}`,
          c.hostname || '',
          c.mac,
          c.ip || '',
          c.vendor || brandLabel,
          c.connectionType || 'wifi',
          c.bandLabel || 'Wi-Fi',
          nodeName
        );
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
    res = await updateHuaweiWifiRadio(inst, {
      ssid: updates.ssid,
      password: updates.password,
      enabled: updates.enabled,
      hidden: updates.hidden,
      channel: updates.channel,
      widthMhz: updates.width_mhz,
      txPowerPct: updates.tx_power_pct,
      wmmEnabled: updates.wmm_enabled,
    });
  } else if (row.driver === 'tenda') {
    res = await updateTendaWifi(row.host, sess.cookies, inst >= 5, updates, sess.token);
  } else if (row.driver === 'openwrt') {
    const radio = (sess.wifiRadios || []).find((r) => r.wlan_instance === inst || r.id === inst);
    if (radio?.domain) {
      res = await updateOpenWrtWifi(row.host, sess.token, radio.domain, updates);
    }
  }

  if (res.hardwareApplied) {
    // Re-sync this node so cached Wi-Fi list updates live
    await upsertAndConnectNode({ id: row.id, name: row.name, role: row.role, host: row.host, driver: row.driver, username: row.username }).catch(() => {});
  }
  addAuditLog('wifi', `Updated Wi-Fi on ${row.name}`, updates.ssid || row.host, res.hardwareMessage, res.hardwareApplied ? 'success' : 'warning');
  return res;
}

export async function syncWifiAcrossManagedNodes({ nodeIds = [], ssid = '', password = '', appendExtenderSuffix = false, hidden }) {
  const allRows = db.prepare('SELECT * FROM managed_nodes').all();
  const targets = nodeIds.length ? allRows.filter((r) => nodeIds.includes(r.id)) : allRows.filter((r) => r.connected === 1 || r.enc_password);

  if (targets.length === 0) {
    throw new Error('No linked routers or extenders selected. Connect at least one modem or extender first.');
  }

  const results = [];
  for (const node of targets) {
    const nodeSsid = ssid
      ? appendExtenderSuffix && node.role === 'extender'
        ? `${ssid.trim()}_EXT`
        : ssid.trim()
      : undefined;

    let radios = [];
    try {
      radios = JSON.parse(node.wifi_json || '[]');
    } catch {}
    const instances = radios.length ? radios.map((r) => r.wlan_instance || r.id || 1) : [1];

    const perRadio = [];
    for (const inst of instances) {
      const bandSsid = nodeSsid
        ? instances.length > 1 && inst >= 5 && !nodeSsid.endsWith('5G')
          ? `${nodeSsid}_5G`
          : nodeSsid
        : undefined;
      const r = await updateManagedNodeWifi(node.id, {
        wlan_instance: inst,
        ssid: bandSsid,
        password: password && password.length >= 8 ? password : undefined,
        hidden,
      });
      perRadio.push({ instance: inst, ...r });
    }

    const ok = perRadio.some((x) => x.hardwareApplied);
    results.push({
      nodeId: node.id,
      name: node.name,
      host: node.host,
      role: node.role,
      ok,
      message: perRadio.map((x) => x.hardwareMessage).join(' | '),
    });
  }

  const okCount = results.filter((r) => r.ok).length;
  addAuditLog('wifi', 'Synced Wi-Fi Across Fleet', `${okCount}/${results.length} routers`, ssid ? `SSID: ${ssid}` : 'Password updated', okCount > 0 ? 'success' : 'warning');
  return { ok: okCount > 0, updatedCount: okCount, totalCount: results.length, results };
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
