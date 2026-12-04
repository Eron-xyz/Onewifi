import express from 'express';
import {
  db,
  getSetting,
  setSetting,
  addAuditLog,
  initCleanDatabase,
  hashPassword,
  encryptLocalSecret,
} from './db.js';
import { authenticateUser, authMiddleware } from './auth.js';
import {
  computeLiveSnapshot,
  getLatestTelemetry,
  subscribeTelemetry,
  syncRealNetworkIntoDb,
  pollRealTelemetryTick,
} from './engine.js';
import { runRealPing, runDnsBenchmark, runRealSpeedAndBufferbloatTest, scanLocalLan } from './networkTools.js';
import {
  listManagedNodes,
  discoverNetworkRouterNodes,
  upsertAndConnectNode,
  updateManagedNodeWifi,
  syncWifiAcrossManagedNodes,
  deleteManagedNode,
} from './nodeManager.js';
import {
  connectHuaweiModem,
  disconnectHuaweiModem,
  addUpnpPortMapping,
  deleteUpnpPortMapping,
  updateHuaweiWifiRadio,
  applyHuaweiMacBlock,
  applyHuaweiDeleteUser,
  applyHuaweiLanPorts,
  applyHuaweiWifiLowPingBoost,
  applyHuaweiReboot,
  getModemRuntimeStatus,
} from './liveModem.js';

export function createApiRouter() {
  const router = express.Router();

  router.get('/auth/status', (req, res) => {
    res.json({ requireLogin: Boolean(getSetting('router', {}).require_login) });
  });

  router.post('/auth/login', (req, res) => {
    const { username, password } = req.body || {};
    const result = authenticateUser(String(username || ''), String(password || ''));
    if (!result) return res.status(401).json({ error: 'Invalid username or password' });
    return res.json(result);
  });

  router.post('/auth/change-password', authMiddleware, (req, res) => {
    const { newPassword } = req.body || {};
    if (!newPassword || String(newPassword).length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }
    db.prepare('UPDATE admins SET password_hash = ? WHERE username = ?').run(hashPassword(String(newPassword)), req.user.username);
    res.json({ ok: true });
  });

  router.use(authMiddleware);

  // ---- LIVE TELEMETRY SSE ----
  router.get('/telemetry/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(`data: ${JSON.stringify(getLatestTelemetry())}\n\n`);
    subscribeTelemetry(res);
  });

  router.get('/telemetry/latest', (req, res) => {
    res.json(getLatestTelemetry());
  });

  // ---- HUAWEI MODEM LOGIN & LIVE SYNC ----
  router.post('/modem/sync', async (req, res) => {
    try {
      const fullSweep = Boolean(req.body?.fullSweep);
      const result = await syncRealNetworkIntoDb({ fullSweep, triggerArp: true });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  const handleModemLogin = async (req, res) => {
    const { host, username = '', password = '', driver = 'auto', remember = true } = req.body || {};
    const driverKey = String(driver || 'auto').toLowerCase();
    if (driverKey !== 'universal' && (!username || !password)) {
      return res.status(400).json({ error: 'Modem username and password are required (or select Universal / UPnP Mode).' });
    }
    const routerCfg = getSetting('router', {});
    const targetHost = String(host || routerCfg.lan_ip || '192.168.100.1').trim();
    const result = await connectHuaweiModem(targetHost, String(username), String(password), { driver: driverKey });
    if (result.ok) {
      if (remember) {
        const entry = {
          host: targetHost,
          driver: result.driver || driverKey,
          username: String(username || 'admin'),
          encPassword: password ? encryptLocalSecret(String(password)) : '',
        };
        setSetting('modem_vault', entry);
        const vaults = getSetting('modem_vaults', {});
        vaults[targetHost] = entry;
        setSetting('modem_vaults', vaults);
      }
      addAuditLog('modem', 'Connected Router', targetHost, `${result.driver || driverKey} (${username || 'UPnP'})`, 'success', req.user.username);
      await syncRealNetworkIntoDb({ fullSweep: false, triggerArp: true });
      return res.json(result);
    }
    addAuditLog('modem', 'Router Login Rejected', targetHost, result.error || 'Failed', 'warning', req.user.username);
    return res.status(400).json(result);
  };

  router.post('/modem/huawei-login', handleModemLogin);
  router.post('/modem/connect', handleModemLogin);

  router.post('/modem/huawei-logout', (req, res) => {
    disconnectHuaweiModem();
    db.prepare("DELETE FROM settings WHERE key = 'modem_vault'").run();
    addAuditLog('modem', 'Disconnected Router Session', '', '', 'info', req.user.username);
    res.json({ ok: true });
  });
  router.post('/modem/disconnect', (req, res) => {
    disconnectHuaweiModem();
    db.prepare("DELETE FROM settings WHERE key = 'modem_vault'").run();
    addAuditLog('modem', 'Disconnected Router Session', '', '', 'info', req.user.username);
    res.json({ ok: true });
  });

  router.post('/router/reboot', async (req, res) => {
    const hw = await applyHuaweiReboot();
    addAuditLog('modem', 'Modem Reboot', getSetting('router', {}).lan_ip || '192.168.100.1', hw.hardwareMessage, hw.hardwareApplied ? 'warning' : 'info', req.user.username);
    res.json({ ok: hw.hardwareApplied, message: hw.hardwareMessage, hardwareApplied: hw.hardwareApplied });
  });

  // ---- BOOTSTRAP ----
  router.get('/bootstrap', (req, res) => {
    const modemStatus = getModemRuntimeStatus();
    const devices = db.prepare('SELECT * FROM devices ORDER BY is_online DESC, is_blocked ASC, id ASC').all();
    const lanPorts = db.prepare('SELECT * FROM lan_ports ORDER BY port_number').all();
    const wifiNetworks = db
      .prepare('SELECT * FROM wifi_networks ORDER BY wlan_instance ASC, id ASC')
      .all()
      .map((w) => ({
        ...w,
        supported_fields: modemStatus.capabilities?.wifiFields,
      }));
    const portForwards = db.prepare('SELECT * FROM port_forwards ORDER BY id DESC').all();
    const auditLogs = db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 100').all();

    res.json({
      router: getSetting('router', {}),
      qos: getSetting('qos', {}),
      dns: getSetting('dns', {}),
      modemStatus,
      nodes: listManagedNodes(),
      devices,
      lanPorts,
      wifiNetworks,
      portForwards,
      auditLogs,
      telemetry: getLatestTelemetry(),
    });
  });

  // ---- CENTRALIZED MULTI-NODE ROUTER & EXTENDER FLEET ----
  router.get('/nodes', (req, res) => {
    res.json({ nodes: listManagedNodes() });
  });

  router.post('/nodes/discover', async (req, res) => {
    try {
      const routerCfg = getSetting('router', {});
      const scan = await scanLocalLan({ fullSweep: true });
      const discovered = await discoverNetworkRouterNodes(routerCfg.lan_ip || scan.gateway?.gatewayIp || '', scan.discovered);
      res.json({ ok: true, discovered, nodes: listManagedNodes() });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/nodes', async (req, res) => {
    try {
      const r = await upsertAndConnectNode(req.body || {});
      computeLiveSnapshot();
      res.status(r.ok ? 200 : 400).json({ ...r, nodes: listManagedNodes() });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/nodes/:id/sync', async (req, res) => {
    try {
      const row = db.prepare('SELECT * FROM managed_nodes WHERE id = ?').get(Number(req.params.id));
      if (!row) return res.status(404).json({ error: 'Node not found' });
      const r = await upsertAndConnectNode({ id: row.id, name: row.name, role: row.role, host: row.host, driver: row.driver, username: row.username });
      computeLiveSnapshot();
      res.json({ ...r, nodes: listManagedNodes() });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.patch('/nodes/:id/wifi', async (req, res) => {
    try {
      const r = await updateManagedNodeWifi(Number(req.params.id), req.body || {});
      computeLiveSnapshot();
      res.json({ ...r, nodes: listManagedNodes() });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/nodes/sync-wifi', async (req, res) => {
    try {
      const r = await syncWifiAcrossManagedNodes(req.body || {});
      computeLiveSnapshot();
      res.json({ ...r, nodes: listManagedNodes() });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.delete('/nodes/:id', (req, res) => {
    deleteManagedNode(Number(req.params.id));
    res.json({ ok: true, nodes: listManagedNodes() });
  });

  // ---- USERS: BLOCK, TIMED PAUSE, DELETE, RENAME, SPEED NOTE ----
  router.patch('/devices/:id', async (req, res) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'User not found' });

    const b = req.body || {};
    let nextBlocked = b.is_blocked !== undefined ? (b.is_blocked ? 1 : 0) : existing.is_blocked;
    let nextPauseUntil = b.pause_until !== undefined ? b.pause_until : existing.pause_until;

    // Timed Pause enforces REAL Huawei MAC block until pauseMinutes expires!
    let pauseChanged = false;
    if (b.pause_minutes !== undefined) {
      pauseChanged = true;
      const mins = Number(b.pause_minutes);
      if (mins > 0) {
        nextPauseUntil = new Date(Date.now() + mins * 60000).toISOString();
        nextBlocked = 1;
      } else {
        nextPauseUntil = null;
        nextBlocked = 0;
      }
    }

    const next = {
      name: b.name !== undefined ? String(b.name).trim() : existing.name,
      is_blocked: nextBlocked,
      pause_until: nextPauseUntil,
      max_down_mbps: b.max_down_mbps !== undefined ? Math.max(0, Number(b.max_down_mbps)) : existing.max_down_mbps,
      max_up_mbps: b.max_up_mbps !== undefined ? Math.max(0, Number(b.max_up_mbps)) : existing.max_up_mbps,
      priority_tier: b.priority_tier !== undefined ? Number(b.priority_tier) : existing.priority_tier,
      notes: b.notes !== undefined ? String(b.notes) : existing.notes,
    };

    db.prepare(`
      UPDATE devices SET name=?, is_blocked=?, pause_until=?, max_down_mbps=?, max_up_mbps=?, priority_tier=?, notes=?
      WHERE id=?
    `).run(next.name, next.is_blocked, next.pause_until, next.max_down_mbps, next.max_up_mbps, next.priority_tier, next.notes, id);

    let hw = { hardwareApplied: false, hardwareMessage: '' };
    const blockStateChanged = nextBlocked !== existing.is_blocked;
    if (blockStateChanged || pauseChanged) {
      hw = await applyHuaweiMacBlock(existing.mac_address, nextBlocked === 1, next.name);
      if (pauseChanged && Number(b.pause_minutes) > 0 && hw.hardwareApplied) {
        hw.hardwareMessage = `Paused ${next.name} for ${b.pause_minutes} min LIVE on Huawei Modem (auto-unblocks automatically)!`;
      } else if (pauseChanged && Number(b.pause_minutes) === 0 && hw.hardwareApplied) {
        hw.hardwareMessage = `Resumed ${next.name} LIVE on Huawei Modem!`;
      }
    } else if (b.name !== undefined && next.name !== existing.name) {
      hw = { hardwareApplied: true, hardwareMessage: `Renamed user to "${next.name}".` };
    } else if (b.max_down_mbps !== undefined || b.max_up_mbps !== undefined) {
      hw = {
        hardwareApplied: false,
        hardwareMessage:
          'Converge Huawei EG8041X7-10 (COV2) firmware does not support per-IP Mbps caps — use Block or Timed Pause to cut/limit access live on hardware.',
      };
    }

    addAuditLog(
      'users',
      nextBlocked !== existing.is_blocked ? (nextBlocked ? 'Blocked User on Modem' : 'Unblocked User on Modem') : 'Updated User',
      `${next.name} (${existing.ip_address})`,
      hw.hardwareMessage || 'Saved',
      nextBlocked ? 'warning' : 'info',
      req.user.username
    );

    computeLiveSnapshot();
    res.json({ ...db.prepare('SELECT * FROM devices WHERE id = ?').get(id), ...hw });
  });

  router.delete('/devices/:id', async (req, res) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'User not found' });

    const hw = await applyHuaweiDeleteUser(existing.huawei_domain, existing.mac_address);
    db.prepare('DELETE FROM devices WHERE id = ?').run(id);
    addAuditLog('users', 'Deleted User', `${existing.name} (${existing.mac_address})`, hw.hardwareMessage, 'info', req.user.username);
    computeLiveSnapshot();
    res.json({ ok: true, ...hw });
  });

  // ---- LIVE VERIFIED HUAWEI WI-FI EDITING (2.4G & 5G) ----
  router.patch('/wifi/:instance', async (req, res) => {
    const inst = Number(req.params.instance);
    const existing = db.prepare('SELECT * FROM wifi_networks WHERE wlan_instance = ? OR id = ?').get(inst, inst);
    const targetInst = existing?.wlan_instance || inst;
    const b = req.body || {};

    const hw = await updateHuaweiWifiRadio(targetInst, {
      ssid: b.ssid,
      password: b.password,
      enabled: b.enabled,
      hidden: b.hidden,
      channel: b.channel,
      widthMhz: b.width_mhz,
      txPowerPct: b.tx_power_pct,
      wmmEnabled: b.wmm_enabled,
    });

    if (existing) {
      const vr = hw.verifiedRadio;
      db.prepare(`
        UPDATE wifi_networks SET
          ssid=?, password=?, enabled=?, hidden=?, channel=?, width_mhz=?, tx_power_pct=?, wmm_enabled=?
        WHERE id=?
      `).run(
        vr?.ssid ?? (b.ssid !== undefined ? String(b.ssid).trim() : existing.ssid),
        vr?.password || (b.password && String(b.password).length >= 8 ? String(b.password) : existing.password),
        vr ? (vr.enabled ? 1 : 0) : b.enabled !== undefined ? (b.enabled ? 1 : 0) : existing.enabled,
        vr ? (vr.hidden ? 1 : 0) : b.hidden !== undefined ? (b.hidden ? 1 : 0) : existing.hidden,
        vr?.channel ?? (b.channel !== undefined ? Number(b.channel) : existing.channel),
        vr?.widthMhz ?? (b.width_mhz !== undefined ? String(b.width_mhz) : existing.width_mhz),
        vr?.txPowerPct ?? (b.tx_power_pct !== undefined ? Number(b.tx_power_pct) : existing.tx_power_pct),
        vr ? (vr.wmmEnabled ? 1 : 0) : b.wmm_enabled !== undefined ? (b.wmm_enabled ? 1 : 0) : existing.wmm_enabled,
        existing.id
      );

      // Keep managed_nodes primary gateway wifi_json immediately aligned with updated SSID/settings
      const routerCfg = getSetting('router', {});
      const modemStatus = getModemRuntimeStatus();
      if (routerCfg.lan_ip) {
        const latestRadios = db
          .prepare('SELECT * FROM wifi_networks ORDER BY wlan_instance ASC, id ASC')
          .all()
          .map((w) => ({ ...w, supported_fields: modemStatus.capabilities?.wifiFields }));
        db.prepare('UPDATE managed_nodes SET wifi_json = ?, last_sync_at = datetime(\'now\') WHERE host = ?').run(
          JSON.stringify(latestRadios),
          routerCfg.lan_ip
        );
      }
    }

    addAuditLog('wifi', `Updated ${targetInst >= 5 ? '5 GHz' : '2.4 GHz'} Wi-Fi`, b.ssid || existing?.ssid || `Radio ${targetInst}`, hw.hardwareMessage, hw.hardwareApplied ? 'success' : 'warning', req.user.username);
    computeLiveSnapshot();
    const updated = db.prepare('SELECT * FROM wifi_networks WHERE wlan_instance = ? OR id = ?').get(targetInst, inst);
    res.json({ radio: updated, hardwareApplied: hw.hardwareApplied, hardwareMessage: hw.hardwareMessage });
  });

  // ---- REAL HUAWEI WI-FI & LOW-PING BOOST ----
  router.post('/boost/toggle', async (req, res) => {
    const current = getSetting('qos', {});
    const enable = req.body?.enabled !== undefined ? Boolean(req.body.enabled) : !current.gaming_boost_enabled;
    const updated = {
      ...current,
      gaming_boost_enabled: enable,
      wmm_gaming_burst: true,
      tx_power_24: enable ? 100 : 80,
      tx_power_5: enable ? 100 : 80,
    };
    setSetting('qos', updated);
    const hw = await applyHuaweiWifiLowPingBoost(enable);
    if (hw.hardwareApplied) {
      db.prepare('UPDATE wifi_networks SET tx_power_pct = ?').run(enable ? 100 : 80);
    }
    addAuditLog('boost', enable ? 'Wi-Fi & Low-Ping Boost ON' : 'Boost Balanced Mode', 'Huawei EG8041X7-10', hw.hardwareMessage, hw.hardwareApplied ? 'success' : 'warning', req.user.username);
    computeLiveSnapshot();
    res.json({ qos: updated, ...hw });
  });

  // ---- REAL HUAWEI LAN 1-4 PORT TOGGLE (EXACT lanport.asp FORMAT!) ----
  router.patch('/lan-ports/:portNumber', async (req, res) => {
    const portNumber = Number(req.params.portNumber);
    const existing = db.prepare('SELECT * FROM lan_ports WHERE port_number = ?').get(portNumber);
    if (!existing) return res.status(404).json({ error: 'Port not found' });
    const nextEnabled = req.body?.enabled !== undefined ? (req.body.enabled ? 1 : 0) : existing.enabled;

    db.prepare('UPDATE lan_ports SET enabled = ? WHERE port_number = ?').run(nextEnabled, portNumber);
    const allPorts = db.prepare('SELECT port_number, enabled FROM lan_ports WHERE port_number BETWEEN 1 AND 4').all();
    const map = {};
    for (const p of allPorts) map[p.port_number] = p.enabled === 1;

    const hw = await applyHuaweiLanPorts(map);
    addAuditLog('lan', `LAN ${portNumber} ${nextEnabled ? 'Enabled' : 'Disabled'}`, 'Huawei Modem', hw.hardwareMessage, nextEnabled ? 'info' : 'warning', req.user.username);
    res.json({ ...db.prepare('SELECT * FROM lan_ports WHERE port_number = ?').get(portNumber), ...hw });
  });

  // ---- LIVE UPNP PORT FORWARDS ----
  router.post('/port-forwards', async (req, res) => {
    const b = req.body || {};
    if (!b.name || !b.ext_port || !b.int_ip) return res.status(400).json({ error: 'Name, port, and internal IP are required' });
    const routerCfg = getSetting('router', {});
    let appliedToModem = false;
    if (/^\d+$/.test(String(b.ext_port).trim())) {
      await addUpnpPortMapping(routerCfg.lan_ip, {
        protocol: b.protocol || 'TCP',
        extPort: Number(b.ext_port),
        intIp: String(b.int_ip).trim(),
        intPort: Number(b.int_port || b.ext_port),
        description: b.name,
      });
      appliedToModem = true;
    }
    const r = db.prepare(`INSERT INTO port_forwards (name, protocol, ext_port, int_ip, int_port, enabled, category) VALUES (?, ?, ?, ?, ?, 1, 'UPnP (Live Modem)')`).run(
      b.name, b.protocol || 'TCP', String(b.ext_port), String(b.int_ip), String(b.int_port || b.ext_port)
    );
    addAuditLog('firewall', 'Added Live UPnP Port Forward', b.name, `${b.protocol || 'TCP'} ${b.ext_port} -> ${b.int_ip}`, 'success', req.user.username);
    res.status(201).json({ ...db.prepare('SELECT * FROM port_forwards WHERE id = ?').get(r.lastInsertRowid), appliedToModem });
  });

  router.delete('/port-forwards/:id', async (req, res) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM port_forwards WHERE id = ?').get(id);
    if (existing && /^\d+$/.test(String(existing.ext_port).trim())) {
      await deleteUpnpPortMapping(getSetting('router', {}).lan_ip, { protocol: existing.protocol, extPort: Number(existing.ext_port) }).catch(() => {});
    }
    db.prepare('DELETE FROM port_forwards WHERE id = ?').run(id);
    res.json({ ok: true });
  });

  // ---- REAL SPEED, PING & DNS DIAGNOSTICS ----
  router.post('/tools/speed-test', async (req, res) => {
    try {
      const result = await runRealSpeedAndBufferbloatTest();
      setSetting('router', {
        ...getSetting('router', {}),
        wan_down_mbps: Math.round(result.measuredDownMbps),
        wan_up_mbps: Math.round(result.measuredUpMbps),
        last_speed_test: result,
      });
      addAuditLog('speed', 'Real Speed & Bufferbloat Test', `↓${result.measuredDownMbps} / ↑${result.measuredUpMbps} Mbps`, `Idle ${result.idlePingMs}ms → Loaded ${result.loadedPingMs}ms (${result.bufferbloatGrade})`, 'success', req.user.username);
      await pollRealTelemetryTick();
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/tools/ping', async (req, res) => {
    try {
      res.json(await runRealPing(req.body?.host || '1.1.1.1', req.body?.count || 4));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/tools/dns-test', async (req, res) => {
    try {
      res.json(await runDnsBenchmark(req.body?.domain || 'cloudflare.com'));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.patch('/settings/router', (req, res) => {
    const updated = { ...getSetting('router', {}), ...(req.body || {}) };
    setSetting('router', updated);
    res.json(updated);
  });

  router.delete('/audit-logs', (req, res) => {
    db.prepare('DELETE FROM audit_logs').run();
    res.json({ ok: true });
  });

  router.post('/system/factory-reset', async (req, res) => {
    initCleanDatabase(true);
    await syncRealNetworkIntoDb({ fullSweep: false }).catch(() => {});
    res.json({ ok: true });
  });

  return router;
}
