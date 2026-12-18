import { writeAccess } from './deviceAccess.js';
import { approvalAlerts, approvalEnabled, approvalView, configureApproval, decideAccess, localAdmin } from './admission.js';
import { pauseExpiry, portForward } from './validation.js';
import express from 'express';
import { logoutWarning } from './huaweiLogout.js';
import { phoneTransport, manageLink } from './phoneLink.js';
import {
  db,
  getSetting,
  setSetting,
  addAuditLog,
  initCleanDatabase,
  hashPassword,
  encryptLocalSecret,
  readWifi,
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
  blockManagedNodeMac,
  rebootManagedNode,
  boostAllSecondaryNodes,
  deleteManagedNode,
} from './nodeManager.js';
import {
  listGuestPasses,
  createGuestPasses,
  redeemGuestCodeByClient,
  activateOrBindGuestPass,
  extendGuestPass,
  revokeGuestPassNow,
  deleteGuestPass,
} from './guestManager.js';
import {
  connectHuaweiModem,
  disconnectHuaweiModem,
  addUpnpPortMapping,
  deleteUpnpPortMapping,
  updateHuaweiWifiRadio,
  applyHuaweiDeleteUser,
  applyHuaweiLanPorts,
  applyHuaweiWifiLowPingBoost,
  applyHuaweiReboot,
  getModemRuntimeStatus,
} from './liveModem.js';

// Express 4 does not forward rejected promises from async handlers.
function handleAsync(handler) {
  return (req, res, next) => handler(req, res).catch(next);
}

export function createApiRouter() {
  const router = express.Router();
  router.use(phoneTransport);

  router.use((req, res, next) => {
    if (approvalEnabled() && !req.linkedPhone && !localAdmin(req) && (!getSetting('router', {}).require_login || !getSetting('session_version'))) {
      return res.status(403).json({ error: 'Approval mode is managed on the OneWiFi PC. Guests can use /guest.' });
    }
    next();
  });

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
    setSetting('session_version', getSetting('session_version', 0) + 1);
    res.json({ ok: true });
  });

  router.use(authMiddleware);
  router.route('/phone-link').get(manageLink).post(manageLink).delete(manageLink);

  // ---- LIVE TELEMETRY SSE ----
  router.get('/telemetry/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-store');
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
    const effectiveUser = String(username || 'admin').trim() || 'admin';
    if (!password) {
      return res.status(400).json({ error: 'Modem admin password is required to sign in and link.' });
    }
    const routerCfg = getSetting('router', {});
    const targetHost = String(host || routerCfg.lan_ip || '192.168.100.1').trim();
    const result = await connectHuaweiModem(targetHost, effectiveUser, String(password), { driver: driverKey, manual: true });
    if (result.ok) {
      if (remember) {
        const entry = {
          host: targetHost,
          driver: result.driver || driverKey,
          username: effectiveUser,
          encPassword: encryptLocalSecret(String(password)),
        };
        setSetting('modem_vault', entry);
        const vaults = getSetting('modem_vaults', {});
        vaults[targetHost] = entry;
        setSetting('modem_vaults', vaults);
      }
      addAuditLog('modem', 'Connected Router', targetHost, `${result.driver || driverKey} (${effectiveUser})`, 'success', req.user.username);
      await syncRealNetworkIntoDb({ fullSweep: false, triggerArp: true });
      return res.json(result);
    }
    addAuditLog('modem', 'Router Login Rejected', targetHost, result.error || 'Failed', 'warning', req.user.username);
    return res.status(400).json(result);
  };

  router.post('/modem/huawei-login', handleAsync(handleModemLogin));
  router.post('/modem/connect', handleAsync(handleModemLogin));

  const handleModemLogout = handleAsync(async (req, res) => {
    if (approvalEnabled()) return res.status(409).json({ error: 'Turn off device approval before unlinking the router.' });
    const host = getModemRuntimeStatus().huaweiAdminSession.host;
    const release = disconnectHuaweiModem({ logout: true });
    // Clear saved login state before yielding to the background reconnect loop.
    db.prepare("DELETE FROM settings WHERE key = 'modem_vault'").run();
    const routerCfg = getSetting('router', {});
    if (host || routerCfg.lan_ip) {
      const vaults = getSetting('modem_vaults', {});
      delete vaults[host || routerCfg.lan_ip];
      setSetting('modem_vaults', vaults);
    }
    db.prepare('DELETE FROM devices').run();
    db.prepare('DELETE FROM wifi_networks').run();
    db.prepare('DELETE FROM port_forwards').run();
    db.prepare(`UPDATE lan_ports SET enabled = 1, link_status = 'unknown', link_speed_mbps = 0, duplex = 'auto', connected_label = 'Sync modem to read' WHERE port_number BETWEEN 1 AND 4`).run();
    db.prepare('UPDATE managed_nodes SET connected = 0').run();
    const released = await release;
    const warning = released === false ? logoutWarning : undefined;
    addAuditLog('modem', 'Disconnected Router Session', '', warning || 'Cleared cached devices & telemetry', warning ? 'warning' : 'info', req.user.username);
    res.json({ ok: true, released, warning });
  });
  router.post('/modem/huawei-logout', handleModemLogout);
  router.post('/modem/disconnect', handleModemLogout);

  router.post('/router/reboot', handleAsync(async (req, res) => {
    const hw = await applyHuaweiReboot();
    addAuditLog('modem', 'Modem Reboot', getSetting('router', {}).lan_ip || '192.168.100.1', hw.hardwareMessage, hw.hardwareApplied ? 'warning' : 'info', req.user.username);
    res.json({ ok: hw.hardwareApplied, message: hw.hardwareMessage, hardwareApplied: hw.hardwareApplied });
  }));

  // ---- BOOTSTRAP (STRICT MODEM-LINK GATE!) ----
  router.get('/bootstrap', (req, res) => {
    const modemStatus = getModemRuntimeStatus();
    const rawRouter = getSetting('router', {});
    const isLinked = Boolean(modemStatus?.huaweiAdminSession?.connected);

    if (!isLinked) {
      return res.json({
        router: {
          name: rawRouter.name || 'Modem Not Linked',
          model: rawRouter.model || 'Modem Not Linked',
          firmware: '',
          serial: '',
          wan_ip: '',
          public_ip: '',
          isp: '',
          isp_location: '',
          lan_ip: rawRouter.lan_ip || '',
          subnet_mask: '255.255.255.0',
          gateway_mac: '',
          local_pc_name: '',
          local_pc_ip: '',
          local_pc_mac: '',
          local_adapter: '',
          wan_down_mbps: 0,
          wan_up_mbps: 0,
          upnp_enabled: false,
          require_login: Boolean(rawRouter.require_login),
          uptime_sec: 0,
          last_speed_test: null,
        },
        qos: getSetting('qos', {}),
        dns: { primary_dns: '', secondary_dns: '' },
        modemStatus: {
          ...modemStatus,
          upnpConnected: false,
          publicWan: null,
          huaweiAdminSession: {
            ...modemStatus.huaweiAdminSession,
            connected: false,
            username: null,
            deviceInfo: null,
            opticInfo: null,
            clientCount: 0,
          },
        },
        nodes: [],
        devices: [],
        lanPorts: [],
        wifiNetworks: [],
        portForwards: [],
        guestPasses: [],
        auditLogs: [],
        telemetry: getLatestTelemetry(),
      });
    }

    const devices = db.prepare('SELECT * FROM devices ORDER BY is_online DESC, is_blocked ASC, id ASC').all();
    const lanPorts = db.prepare('SELECT * FROM lan_ports ORDER BY port_number').all();
    const wifiNetworks = db
      .prepare('SELECT * FROM wifi_networks ORDER BY wlan_instance ASC, id ASC')
      .all().map(readWifi)
      .map((w) => ({
        ...w,
        supported_fields: modemStatus.capabilities?.wifiFields,
      }));
    const portForwards = db.prepare('SELECT * FROM port_forwards ORDER BY id DESC').all();
    const guestPasses = listGuestPasses();
    const auditLogs = db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 100').all();

    return res.json({
      approval: {
        ...approvalView(devices, req),
        history: db.prepare("SELECT * FROM audit_logs WHERE category='access' OR (category='users' AND action='Device access changed') ORDER BY id DESC LIMIT 100").all(),
      },
      router: rawRouter,
      qos: getSetting('qos', {}),
      dns: getSetting('dns', {}),
      modemStatus,
      nodes: listManagedNodes(),
      devices,
      lanPorts,
      wifiNetworks,
      portForwards,
      guestPasses,
      auditLogs,
      telemetry: getLatestTelemetry(),
    });
  });

  router.get('/approval/alerts', (req, res) => res.json(approvalAlerts()));

  router.post('/approval', handleAsync(async (req, res) => {
    if (!localAdmin(req) && !req.linkedPhone) return res.status(403).json({ error: 'Link the phone from System on the OneWiFi PC.' });
    const { enabled, trustedIds, id, mode, minutes, code } = req.body || {};
    try {
      if (enabled === true && !getModemRuntimeStatus().huaweiAdminSession.connected) throw Error('Connect the main router before enabling approval.');
      if (enabled !== undefined) configureApproval(enabled, trustedIds, req.body.portal);
      else {
        const device = db.prepare('SELECT * FROM devices WHERE id=?').get(Number(id));
        if (!device || !approvalEnabled()) throw Error('Select a device while approval mode is on.');
        const expected = req.body.expected;
        if (expected) {
          if (typeof expected !== 'object') throw Error('Refresh the device list and try again.');
          const current = approvalView([device], req).rules[device.id];
          if (device.mac_address !== expected.mac || current.mode !== expected.mode || (current.until || null) !== expected.until ||
              ('revision' in expected && expected.revision !== (current.revision || null))) {
            return res.status(409).json({ error: 'Access changed on another screen. Refresh and review this device.' });
          }
        }
        if (mode === 'code') await redeemGuestCodeByClient({ code, approvedDevice: device });
        else decideAccess(device, mode, minutes, req.linkedPhone ? 'Android' : 'PC');
      }
      res.json({ ok: true });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  }));

  // ---- GUEST WI-FI ACCESS CODES WITH CUSTOM TIME LIMITS ----
  router.get('/guest-passes', (req, res) => {
    if (!getModemRuntimeStatus().huaweiAdminSession.connected) {
      return res.status(403).json({ error: 'Link your modem first to view guest access codes.' });
    }
    return res.json({ guestPasses: listGuestPasses() });
  });

  router.post('/guest-passes', async (req, res) => {
    try {
      if (!getModemRuntimeStatus().huaweiAdminSession.connected) {
        return res.status(403).json({ error: 'Link your modem first before generating guest codes.' });
      }
      const created = await createGuestPasses(req.body || {});
      computeLiveSnapshot();
      res.status(201).json({ ok: true, created, guestPasses: listGuestPasses() });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/guest-passes/:id/activate', async (req, res) => {
    try {
      const pass = await activateOrBindGuestPass(Number(req.params.id), req.body || {});
      computeLiveSnapshot();
      res.json({ ok: true, pass, guestPasses: listGuestPasses() });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/guest-passes/:id/extend', async (req, res) => {
    try {
      const pass = await extendGuestPass(Number(req.params.id), req.body?.minutes || 30);
      computeLiveSnapshot();
      res.json({ ok: true, pass, guestPasses: listGuestPasses() });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/guest-passes/:id/revoke', async (req, res) => {
    try {
      const out = await revokeGuestPassNow(Number(req.params.id));
      computeLiveSnapshot();
      res.json({ ok: true, ...out, guestPasses: listGuestPasses() });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.delete('/guest-passes/:id', (req, res) => {
    deleteGuestPass(Number(req.params.id));
    res.json({ ok: true, guestPasses: listGuestPasses() });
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

  router.post('/nodes/:id/reboot', async (req, res) => {
    try {
      const r = await rebootManagedNode(Number(req.params.id));
      addAuditLog('nodes', 'Rebooted Node', `Node #${req.params.id}`, r.hardwareMessage, r.hardwareApplied ? 'warning' : 'info', req.user.username);
      res.json({ ok: r.hardwareApplied, message: r.hardwareMessage, hardwareApplied: r.hardwareApplied });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.delete('/nodes/:id', (req, res) => {
    deleteManagedNode(Number(req.params.id));
    res.json({ ok: true, nodes: listManagedNodes() });
  });

  // ---- USERS: BLOCK, TIMED PAUSE, DELETE, RENAME, SPEED NOTE ----
  router.patch('/devices/:id', handleAsync(async (req, res) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'User not found' });

    const b = req.body || {};
    if (approvalEnabled() && (b.pause_minutes !== undefined || (b.is_blocked !== undefined && Boolean(b.is_blocked) !== Boolean(existing.is_blocked)) || (b.pause_until !== undefined && b.pause_until !== existing.pause_until))) {
      return res.status(409).json({ error: 'Use Device approval to manage access.' });
    }
    let nextBlocked = b.is_blocked !== undefined ? (b.is_blocked ? 1 : 0) : existing.is_blocked;
    let nextPauseUntil = b.pause_until !== undefined ? b.pause_until : existing.pause_until;

    const pauseChanged = b.pause_minutes !== undefined;
    if (pauseChanged) {
      try {
        nextPauseUntil = pauseExpiry(b.pause_minutes);
        nextBlocked = nextPauseUntil ? 1 : 0;
      } catch (error) {
        return res.status(400).json({ error: error.message });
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

    let hw = { hardwareApplied: false, hardwareMessage: '' };
    if (!nextBlocked) next.pause_until = null;
    const blockStateChanged = nextBlocked !== existing.is_blocked || next.pause_until !== existing.pause_until;
    if (blockStateChanged || pauseChanged) {
      const ownerNode = existing.node_host
        ? db.prepare('SELECT id FROM managed_nodes WHERE host = ?').get(existing.node_host)
        : null;
      hw = await writeAccess(existing.mac_address, () =>
        blockManagedNodeMac(ownerNode?.id || null, existing.mac_address, nextBlocked === 1, next.name));
      if (!hw.hardwareApplied) {
        addAuditLog('users', 'Access update failed', existing.name, hw.hardwareMessage, 'warning', req.user.username);
        return res.status(502).json({ ...hw, error: hw.hardwareMessage });
      }
      if (pauseChanged && Number(b.pause_minutes) > 0 && hw.hardwareApplied) {
        hw.hardwareMessage = `Paused ${next.name} for ${b.pause_minutes} min LIVE on router (auto-unblocks automatically)!`;
      } else if (pauseChanged && Number(b.pause_minutes) === 0 && hw.hardwareApplied) {
        hw.hardwareMessage = `Resumed ${next.name} LIVE on router!`;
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

    db.prepare(`
      UPDATE devices SET name=?, is_blocked=?, pause_until=?, max_down_mbps=?, max_up_mbps=?, priority_tier=?, notes=?
      WHERE id=?
    `).run(next.name, next.is_blocked, next.pause_until, next.max_down_mbps, next.max_up_mbps, next.priority_tier, next.notes, id);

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
  }));

  router.delete('/devices/:id', handleAsync(async (req, res) => {
    if (approvalEnabled()) return res.status(409).json({ error: 'Disable approval before removing devices.' });
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'User not found' });

    const hw = await applyHuaweiDeleteUser(existing.huawei_domain, existing.mac_address);
    if (existing.mac_address) {
      const dismissed = getSetting('dismissed_macs', []) || [];
      const macUp = existing.mac_address.toUpperCase();
      if (!dismissed.includes(macUp)) {
        setSetting('dismissed_macs', [...dismissed, macUp]);
      }
      const ownerNode = existing.node_host
        ? db.prepare('SELECT id FROM managed_nodes WHERE host = ?').get(existing.node_host)
        : null;
      await blockManagedNodeMac(ownerNode?.id || null, existing.mac_address, true, existing.name).catch(() => {});
    }
    db.prepare('DELETE FROM devices WHERE id = ?').run(id);
    addAuditLog('users', 'Removed User', `${existing.name} (${existing.mac_address})`, hw.hardwareMessage, 'info', req.user.username);
    computeLiveSnapshot();
    res.json({ ok: true, hardwareApplied: true, hardwareMessage: hw.hardwareMessage || `Removed ${existing.name}` });
  }));

  // ---- LIVE VERIFIED HUAWEI WI-FI EDITING (2.4G & 5G) ----
  router.patch('/wifi/:instance', handleAsync(async (req, res) => {
    const inst = Number(req.params.instance);
    const existing = readWifi(db
      .prepare('SELECT * FROM wifi_networks WHERE wlan_instance = ? OR id = ? ORDER BY CASE WHEN wlan_instance = ? THEN 0 ELSE 1 END LIMIT 1')
      .get(inst, inst, inst));
    const targetInst = existing?.wlan_instance || inst;
    const b = req.body || {};

    const hw = await updateHuaweiWifiRadio(targetInst, {
      ssid: b.ssid,
      password: b.password,
      openNoPassword: b.openNoPassword,
      enabled: b.enabled,
      hidden: b.hidden,
      channel: b.channel,
      widthMhz: b.width_mhz,
      txPowerPct: b.tx_power_pct,
      wmmEnabled: b.wmm_enabled,
    });

    if (existing && hw.hardwareApplied) {
      const vr = hw.verifiedRadio;
      db.prepare(`
        UPDATE wifi_networks SET
          ssid=?, password=?, enabled=?, hidden=?, channel=?, width_mhz=?, tx_power_pct=?, wmm_enabled=?
        WHERE id=?
      `).run(
        vr?.ssid ?? (b.ssid !== undefined ? String(b.ssid).trim() : existing.ssid),
        encryptLocalSecret(vr?.password || (b.password && String(b.password).length >= 8 ? String(b.password) : existing.password)),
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
          .all().map(readWifi)
          .map((w) => ({ ...w, supported_fields: modemStatus.capabilities?.wifiFields }));
        db.prepare("UPDATE managed_nodes SET wifi_json = ?, last_error = NULL, last_sync_at = datetime('now') WHERE host = ?").run(
          encryptLocalSecret(JSON.stringify(latestRadios)),
          routerCfg.lan_ip
        );
      }
    }

    addAuditLog('wifi', `Updated ${targetInst >= 5 ? '5 GHz' : '2.4 GHz'} Wi-Fi`, b.ssid || existing?.ssid || `Radio ${targetInst}`, hw.hardwareMessage, hw.hardwareApplied ? 'success' : 'warning', req.user.username);
    computeLiveSnapshot();
    const updated = db.prepare('SELECT * FROM wifi_networks WHERE wlan_instance = ? OR id = ?').get(targetInst, inst);
    res.json({ radio: readWifi(updated), hardwareApplied: hw.hardwareApplied, hardwareMessage: hw.hardwareMessage, nodes: listManagedNodes() });
  }));

  // ---- REAL HUAWEI WI-FI & LOW-PING BOOST ----
  router.post('/boost/toggle', handleAsync(async (req, res) => {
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
    const boostedExt = await boostAllSecondaryNodes(enable).catch(() => []);
    const fullMsg =
      boostedExt.length > 0
        ? `${hw.hardwareMessage} Also tuned ${boostedExt.join(', ')} (${enable ? '100%' : '80%'} TX + WMM).`
        : hw.hardwareMessage;
    addAuditLog('boost', enable ? 'Wi-Fi & Low-Ping Boost ON' : 'Boost Balanced Mode', 'All Linked Routers', fullMsg, hw.hardwareApplied ? 'success' : 'warning', req.user.username);
    computeLiveSnapshot();
    res.json({ qos: updated, hardwareApplied: Boolean(hw.hardwareApplied || boostedExt.length > 0), hardwareMessage: fullMsg });
  }));

  // ---- REAL HUAWEI LAN 1-4 PORT TOGGLE (EXACT lanport.asp FORMAT!) ----
  router.patch('/lan-ports/:portNumber', handleAsync(async (req, res) => {
    const portNumber = Number(req.params.portNumber);
    const existing = db.prepare('SELECT * FROM lan_ports WHERE port_number = ?').get(portNumber);
    if (!existing) return res.status(404).json({ error: 'Port not found' });
    const nextEnabled = req.body?.enabled !== undefined ? (req.body.enabled ? 1 : 0) : existing.enabled;

    if (portNumber < 1 || portNumber > 4) return res.status(400).json({ error: 'Select a LAN port.' });
    const allPorts = db.prepare('SELECT port_number, enabled FROM lan_ports WHERE port_number BETWEEN 1 AND 4').all();
    const map = {};
    for (const p of allPorts) map[p.port_number] = p.enabled === 1;

    map[portNumber] = Boolean(nextEnabled);
    const hw = await applyHuaweiLanPorts(map);
    if (hw.hardwareApplied) db.prepare('UPDATE lan_ports SET enabled = ? WHERE port_number = ?').run(nextEnabled, portNumber);
    addAuditLog('lan', `LAN ${portNumber} ${nextEnabled ? 'Enabled' : 'Disabled'}`, 'Huawei Modem', hw.hardwareMessage, hw.hardwareApplied && nextEnabled ? 'info' : 'warning', req.user.username);
    res.json({ ...db.prepare('SELECT * FROM lan_ports WHERE port_number = ?').get(portNumber), ...hw });
  }));

  // ---- LIVE UPNP PORT FORWARDS ----
  router.post('/port-forwards', handleAsync(async (req, res) => {
    let rule;
    try {
      rule = portForward(req.body || {});
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
    const { name, protocol, extPort, intIp, intPort } = rule;
    await addUpnpPortMapping(getSetting('router', {}).lan_ip, { protocol, extPort, intIp, intPort, description: name });
    const r = db.prepare("INSERT INTO port_forwards (name, protocol, ext_port, int_ip, int_port, enabled, category) VALUES (?, ?, ?, ?, ?, 1, 'UPnP (Live Modem)')")
      .run(name, protocol, extPort, intIp, intPort);
    addAuditLog('firewall', 'Added UPnP Port Forward', name, protocol + ' ' + extPort + ' -> ' + intIp, 'success', req.user.username);
    res.status(201).json({ ...db.prepare('SELECT * FROM port_forwards WHERE id = ?').get(r.lastInsertRowid), appliedToModem: true });
  }));

  router.delete('/port-forwards/:id', handleAsync(async (req, res) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM port_forwards WHERE id = ?').get(id);
    if (existing && /^\d+$/.test(String(existing.ext_port).trim())) {
      await deleteUpnpPortMapping(getSetting('router', {}).lan_ip, { protocol: existing.protocol, extPort: Number(existing.ext_port) });
    }
    db.prepare('DELETE FROM port_forwards WHERE id = ?').run(id);
    res.json({ ok: true });
  }));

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

  router.post('/system/factory-reset', handleAsync(async (req, res) => {
    if (approvalEnabled()) return res.status(409).json({ error: 'Turn off device approval before resetting.' });
    initCleanDatabase(true);
    await syncRealNetworkIntoDb({ fullSweep: false }).catch(() => {});
    res.json({ ok: true });
  }));

  router.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    res.status(500).json({ error: 'OneWiFi could not complete the request. Check the router connection and try again.' });
  });

  return router;
}
