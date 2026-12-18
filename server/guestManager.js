import { approvalEnabled, bindGuest, checkGuest, expireApprovalPass, portalEnabled } from './admission.js';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { db, getSetting, addAuditLog, guestCodeIndex, readWifi, encryptLocalSecret, decryptLocalSecret } from './db.js';
import { blockManagedNodeMac } from './nodeManager.js';
import { syncHuaweiLiveData } from './liveModem.js';

const execFileAsync = promisify(execFile);
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function randomGuestCode() {
  const bytes = crypto.randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return `OW-${out}`;
}

function escapeWifiQr(val) {
  return String(val || '').replace(/([\\;,:"])/g, '\\$1');
}

function buildWifiQrPayload(ssid, password, security, hidden = false) {
  const cleanSsid = escapeWifiQr(ssid);
  const pwd = String(password || '');
  const sec = String(security || '').trim();
  const isOpen = !pwd || /^(none|open|disable)$/i.test(sec);
  if (isOpen) {
    return `WIFI:T:nopass;S:${cleanSsid};${hidden ? 'H:true;' : ''};`;
  }
  return `WIFI:T:WPA;S:${cleanSsid};P:${escapeWifiQr(pwd)};${hidden ? 'H:true;' : ''};`;
}

function resolveRadioForSsid(nodeId, ssid) {
  const cleanSsid = String(ssid || '').trim();
  const allNodes = db.prepare('SELECT * FROM managed_nodes ORDER BY id ASC').all();
  const allPrimaryRadios = db.prepare('SELECT * FROM wifi_networks ORDER BY wlan_instance ASC, id ASC').all().map(readWifi);

  const parseRadios = (node) => {
    try {
      const parsed = JSON.parse(node.wifi_json === '[]' ? '[]' : decryptLocalSecret(node.wifi_json) || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };

  // 1. Exact node_id + ssid match across managed_nodes
  if (nodeId) {
    const targetNode = allNodes.find((n) => n.id === Number(nodeId));
    if (targetNode) {
      const nRadios = parseRadios(targetNode);
      const exact = cleanSsid ? nRadios.find((r) => r.ssid === cleanSsid) : nRadios[0];
      if (exact) {
        return {
          node: targetNode,
          ssid: exact.ssid || cleanSsid,
          password: exact.password || '',
          security: exact.security || (exact.password ? 'WPA2' : 'OPEN'),
          hidden: Boolean(exact.hidden),
        };
      }
      // If node is primary gateway, check wifi_networks too
      const routerCfg = getSetting('router', {});
      if (targetNode.host === routerCfg.lan_ip) {
        const pr = cleanSsid ? allPrimaryRadios.find((r) => r.ssid === cleanSsid) : allPrimaryRadios[0];
        if (pr) {
          return {
            node: targetNode,
            ssid: pr.ssid || cleanSsid,
            password: pr.password || '',
            security: pr.security || (pr.password ? 'WPA2' : 'OPEN'),
            hidden: Boolean(pr.hidden),
          };
        }
      }
      return { node: targetNode, ssid: cleanSsid || 'Wi-Fi', password: '', security: 'OPEN', hidden: false };
    }
  }

  // 2. Match ssid across ALL managed_nodes (main modem + 2nd router + extenders)
  if (cleanSsid) {
    for (const n of allNodes) {
      const found = parseRadios(n).find((r) => r.ssid === cleanSsid);
      if (found) {
        return {
          node: n,
          ssid: found.ssid,
          password: found.password || '',
          security: found.security || (found.password ? 'WPA2' : 'OPEN'),
          hidden: Boolean(found.hidden),
        };
      }
    }
    const pr = allPrimaryRadios.find((r) => r.ssid === cleanSsid);
    if (pr) {
      const routerCfg = getSetting('router', {});
      const gwNode = allNodes.find((n) => n.host === routerCfg.lan_ip) || null;
      return {
        node: gwNode,
        ssid: pr.ssid,
        password: pr.password || '',
        security: pr.security || (pr.password ? 'WPA2' : 'OPEN'),
        hidden: Boolean(pr.hidden),
      };
    }
    return { node: allNodes[0] || null, ssid: cleanSsid, password: '', security: 'OPEN', hidden: false };
  }

  // 3. Fallback to first available enabled radio
  const firstPrimary = allPrimaryRadios.find((r) => r.enabled === 1) || allPrimaryRadios[0];
  if (firstPrimary) {
    const routerCfg = getSetting('router', {});
    const gwNode = allNodes.find((n) => n.host === routerCfg.lan_ip) || null;
    return {
      node: gwNode,
      ssid: firstPrimary.ssid,
      password: firstPrimary.password || '',
      security: firstPrimary.security || (firstPrimary.password ? 'WPA2' : 'OPEN'),
      hidden: Boolean(firstPrimary.hidden),
    };
  }
  return { node: allNodes[0] || null, ssid: 'Wi-Fi', password: '', security: 'OPEN', hidden: false };
}

function serializeGuestPass(row) {
  const now = Date.now();
  let remainingSeconds = null;
  let status = row.status;
  if (row.expires_at) {
    const expMs = Date.parse(row.expires_at);
    if (!Number.isNaN(expMs)) {
      remainingSeconds = Math.max(0, Math.round((expMs - now) / 1000));
      if (status === 'active' && remainingSeconds <= 0) {
        status = 'expired';
      }
    }
  }
  // Always look up latest live credentials for QR generation on the chosen SSID
  const liveRadio = resolveRadioForSsid(row.node_id, row.ssid);
  const effectivePass = decryptLocalSecret(row.wifi_password) || liveRadio.password || '';
  const effectiveSec = effectivePass ? row.wifi_security || liveRadio.security || 'WPA2' : 'OPEN';
  const qrWifiPayload = buildWifiQrPayload(row.ssid, effectivePass, effectiveSec, liveRadio.hidden);

  return {
    id: row.id,
    code: decryptLocalSecret(row.enc_code),
    label: row.label,
    node_id: row.node_id ?? liveRadio.node?.id ?? null,
    node_name: row.node_name || liveRadio.node?.name || '',
    ssid: row.ssid,
    // Keep plain-text Wi-Fi password hidden on code-only passes; QR auto-joins directly!
    wifi_password: row.code_only ? '' : effectivePass,
    wifi_security: effectivePass ? effectiveSec : 'OPEN',
    qr_wifi_payload: qrWifiPayload,
    code_only: Boolean(row.code_only ?? 1),
    auto_blocked: Boolean(row.auto_blocked),
    duration_minutes: row.duration_minutes,
    status,
    device_id: row.device_id,
    device_mac: row.device_mac,
    device_name: row.device_name,
    activated_at: row.activated_at,
    expires_at: row.expires_at,
    created_at: row.created_at,
    remaining_seconds: remainingSeconds,
  };
}

export function listGuestPasses() {
  const rows = db
    .prepare(
      `SELECT * FROM guest_passes
       ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'ready' THEN 1 ELSE 2 END, id DESC`
    )
    .all();
  return rows.map(serializeGuestPass);
}

export async function createGuestPasses({
  label = 'Guest',
  node_id = null,
  ssid = '',
  code_only = true,
  duration_minutes = 60,
  count = 1,
  device_id = null,
  start_now = false,
}) {
  const mins = Math.max(1, Math.min(43200, Math.round(Number(duration_minutes) || 60)));
  const qty = device_id ? 1 : Math.max(1, Math.min(10, Math.round(Number(count) || 1)));

  const resolved = resolveRadioForSsid(node_id, ssid);
  const targetNode = resolved.node;
  const isCodeOnly = code_only !== false;

  const finalSsid = String(ssid || resolved.ssid || 'Wi-Fi').trim();
  const wifiPass = resolved.password || '';
  const wifiSec = wifiPass ? resolved.security || 'WPA2' : 'OPEN';

  let boundDev = null;
  if (device_id) {
    boundDev = db.prepare('SELECT * FROM devices WHERE id = ?').get(Number(device_id));
  }

  if (boundDev) checkGuest(boundDev);
  const shouldActivate = Boolean(boundDev || start_now);
  const nowIso = new Date().toISOString();
  const expIso = shouldActivate ? new Date(Date.now() + mins * 60000).toISOString() : null;

  // Snapshot ALL currently online MACs right now (after a quick live router check!) so existing
  // family devices are NEVER mistakenly bound — only a NEW guest scanning the QR gets auto-tracked & blocked!
  const routerCfg = getSetting('router', {});
  const baselineSet = new Set(
    db
      .prepare("SELECT mac_address FROM devices WHERE is_online = 1 AND mac_address != ''")
      .all()
      .map((d) => String(d.mac_address).toUpperCase())
  );
  if (!boundDev && !approvalEnabled()) {
    const live = await syncHuaweiLiveData().catch(() => null);
    for (const c of live?.clients || []) {
      if (c.online && c.mac) baselineSet.add(String(c.mac).toUpperCase());
    }
  }
  if (routerCfg.local_pc_mac) baselineSet.add(String(routerCfg.local_pc_mac).toUpperCase());
  const baselineJson = JSON.stringify(Array.from(baselineSet));

  if (device_id && !boundDev) throw Error('Device not found.');
  const created = [];
  const ins = db.prepare(`
    INSERT INTO guest_passes (
      code, enc_code, label, node_id, node_name, ssid, wifi_password, wifi_security, code_only, duration_minutes,
      status, device_id, device_mac, device_name, activated_at, expires_at, baseline_macs, auto_blocked
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
  `);

  for (let i = 0; i < qty; i++) {
    let code = randomGuestCode();
    while (db.prepare('SELECT id FROM guest_passes WHERE code = ?').get(guestCodeIndex(code))) {
      code = randomGuestCode();
    }
    const itemLabel = qty > 1 ? `${String(label || 'Guest').trim()} #${i + 1}` : String(label || 'Guest').trim() || 'Guest';
    const r = ins.run(
      guestCodeIndex(code),
      encryptLocalSecret(code),
      itemLabel,
      targetNode?.id ?? (node_id ? Number(node_id) : null),
      targetNode?.name || '',
      finalSsid,
      encryptLocalSecret(wifiPass),
      wifiSec,
      isCodeOnly ? 1 : 0,
      mins,
      shouldActivate ? 'active' : 'ready',
      boundDev?.id ?? null,
      boundDev?.mac_address ?? '',
      boundDev?.name ?? '',
      shouldActivate ? nowIso : null,
      expIso,
      baselineJson
    );
    const row = db.prepare('SELECT * FROM guest_passes WHERE id = ?').get(r.lastInsertRowid);
    created.push(serializeGuestPass(row));
  }

  if (boundDev && approvalEnabled()) {
    bindGuest(boundDev, created[0].id, expIso);
  } else if (boundDev) {
    db.prepare('UPDATE devices SET is_blocked = 0, pause_until = NULL, notes = ? WHERE id = ?').run(
      `Guest Pass #${created[0].id}`,
      boundDev.id
    );
    await blockManagedNodeMac(targetNode?.id ?? (node_id ? Number(node_id) : null), boundDev.mac_address, false, boundDev.name).catch(() => {});
  }

  addAuditLog(
    'guests',
    qty > 1 ? `Generated ${qty} Guest Passes` : `Generated Guest Code #${created[0].id}`,
    `${finalSsid}${targetNode ? ` (${targetNode.name})` : ''}`,
    `${mins} min • QR & Code Access${boundDev ? ` • Bound to ${boundDev.name}` : ''}`,
    'success'
  );
  return created;
}

export async function activateOrBindGuestPass(passId, { device_id = null } = {}) {
  const row = db.prepare('SELECT * FROM guest_passes WHERE id = ?').get(Number(passId));
  if (!row) throw new Error('Guest code not found');

  let dev = null;
  if (device_id) {
    dev = db.prepare('SELECT * FROM devices WHERE id = ?').get(Number(device_id));
    if (!dev) throw new Error('Selected device not found');
  } else if (row.device_id) {
    dev = db.prepare('SELECT * FROM devices WHERE id = ?').get(row.device_id);
  }

  const now = Date.now();
  if (approvalEnabled()) {
    if (row.status === 'expired' || Date.parse(row.expires_at) <= now) throw Error('This code has expired.');
    if (row.device_mac && row.device_mac !== dev?.mac_address) throw Error('This pass already belongs to another device.');
    if (dev) checkGuest(dev, row.id);
  }
  const isAlreadyActive = row.status === 'active' && row.expires_at && Date.parse(row.expires_at) > now;
  const activatedAt = isAlreadyActive ? row.activated_at : new Date(now).toISOString();
  const expiresAt = isAlreadyActive ? row.expires_at : new Date(now + row.duration_minutes * 60000).toISOString();

  db.prepare(`
    UPDATE guest_passes SET
      status = 'active',
      device_id = ?,
      device_mac = ?,
      device_name = ?,
      activated_at = ?,
      expires_at = ?,
      auto_blocked = 0
    WHERE id = ?
  `).run(
    dev?.id ?? row.device_id ?? null,
    dev?.mac_address ?? row.device_mac ?? '',
    dev?.name ?? row.device_name ?? '',
    activatedAt,
    expiresAt,
    row.id
  );

  if (dev && approvalEnabled()) {
    bindGuest(dev, row.id, expiresAt);
  } else if (dev) {
    db.prepare('UPDATE devices SET is_blocked = 0, pause_until = NULL, notes = ? WHERE id = ?').run(
      `Guest Pass #${row.id}`,
      dev.id
    );
    await blockManagedNodeMac(row.node_id, dev.mac_address, false, dev.name).catch(() => {});
  }

  addAuditLog(
    'guests',
    `Activated Guest Code #${row.id}`,
    dev ? dev.name : row.label,
    `Allowed for ${row.duration_minutes}m`,
    'success'
  );
  return serializeGuestPass(db.prepare('SELECT * FROM guest_passes WHERE id = ?').get(row.id));
}

export async function extendGuestPass(passId, addMinutes = 30) {
  const row = db.prepare('SELECT * FROM guest_passes WHERE id = ?').get(Number(passId));
  if (!row) throw new Error('Guest code not found');
  const add = Math.max(1, Math.min(43200, Math.round(Number(addMinutes) || 30)));
  const now = Date.now();
  const baseMs = row.expires_at && Date.parse(row.expires_at) > now ? Date.parse(row.expires_at) : now;
  const guest = row.device_mac && approvalEnabled() ? db.prepare('SELECT * FROM devices WHERE mac_address=?').get(row.device_mac) : null;
  if (row.device_mac && approvalEnabled()) checkGuest(guest, row.id);
  const nextExp = new Date(baseMs + add * 60000).toISOString();

  db.prepare(`
    UPDATE guest_passes SET
      status = 'active',
      duration_minutes = duration_minutes + ?,
      activated_at = COALESCE(activated_at, ?),
      expires_at = ?,
      auto_blocked = 0
    WHERE id = ?
  `).run(add, new Date(now).toISOString(), nextExp, row.id);

  if (guest) {
    bindGuest(guest, row.id, nextExp);
  } else if (row.device_mac) {
    db.prepare('UPDATE devices SET is_blocked = 0, pause_until = NULL WHERE UPPER(mac_address) = UPPER(?)').run(row.device_mac);
    await blockManagedNodeMac(row.node_id, row.device_mac, false, row.device_name || row.label).catch(() => {});
  }

  addAuditLog('guests', `Extended Guest Code #${row.id}`, row.device_name || row.label, `+${add} min`, 'info');
  return serializeGuestPass(db.prepare('SELECT * FROM guest_passes WHERE id = ?').get(row.id));
}

export async function revokeGuestPassNow(passId) {
  const row = db.prepare('SELECT * FROM guest_passes WHERE id = ?').get(Number(passId));
  if (!row) throw new Error('Guest code not found');

  const nowIso = new Date().toISOString();
  db.prepare("UPDATE guest_passes SET status = 'expired', expires_at = ? WHERE id = ?").run(nowIso, row.id);

  let hw = { hardwareApplied: true, hardwareMessage: `Ended guest code #${row.id}.` };
  if (approvalEnabled()) {
    expireApprovalPass(row.id);
    hw = { hardwareApplied: false, hardwareMessage: 'Pass ended. Check Devices for router confirmation.' };
  } else if (row.device_mac) {
    db.prepare("UPDATE devices SET is_blocked = 1, pause_until = NULL, notes = 'Blocked: Guest Time Ended' WHERE UPPER(mac_address) = UPPER(?)").run(row.device_mac);
    hw = await blockManagedNodeMac(row.node_id, row.device_mac, true, row.device_name || row.label).catch(() => hw);
    if (hw.hardwareApplied) {
      db.prepare('UPDATE guest_passes SET auto_blocked = 1 WHERE id = ?').run(row.id);
    }
  }

  addAuditLog('guests', `Ended Guest Code #${row.id}`, row.device_name || row.label, hw.hardwareMessage, 'warning');
  return { pass: serializeGuestPass(db.prepare('SELECT * FROM guest_passes WHERE id = ?').get(row.id)), ...hw };
}

export function deleteGuestPass(passId) {
  const row = db.prepare('SELECT * FROM guest_passes WHERE id = ?').get(Number(passId));
  if (row) {
    if (approvalEnabled()) expireApprovalPass(row.id);
    db.prepare('DELETE FROM guest_passes WHERE id = ?').run(row.id);
    addAuditLog('guests', `Deleted Guest Code #${row.id}`, row.label, '', 'info');
  }
  return { ok: true };
}

// Auto-detect & bind any NEW phone/device that joins the Wi-Fi (e.g. via Join Wi-Fi QR scan)
// so its timer starts automatically and it is GUARANTEED to be blocked on Wi-Fi when time expires!
export function autoBindWaitingGuestPasses() {
  if (approvalEnabled()) return 0;
  const waiting = db
    .prepare(
      `SELECT * FROM guest_passes
       WHERE status IN ('ready', 'active')
         AND (device_mac IS NULL OR device_mac = '')
       ORDER BY id ASC`
    )
    .all();
  if (waiting.length === 0) return 0;

  const routerCfg = getSetting('router', {});
  const selfIp = String(routerCfg.local_pc_ip || '').trim();
  const selfMac = String(routerCfg.local_pc_mac || '').toUpperCase();

  const alreadyBoundMacs = new Set(
    db
      .prepare("SELECT device_mac FROM guest_passes WHERE status = 'active' AND device_mac != ''")
      .all()
      .map((r) => String(r.device_mac).toUpperCase())
  );

  const onlineDevices = db
    .prepare("SELECT * FROM devices WHERE is_online = 1 AND is_blocked = 0 AND mac_address LIKE '%:%' ORDER BY id DESC")
    .all();
  if (onlineDevices.length === 0) return 0;

  let boundCount = 0;
  const now = Date.now();

  for (const pass of waiting) {
    let baseline = new Set();
    try {
      const arr = JSON.parse(pass.baseline_macs || '[]');
      if (Array.isArray(arr)) baseline = new Set(arr.map((m) => String(m).toUpperCase()));
    } catch {}

    // Prefer a newly joined online device matching the pass's target node (if secondary) or any new Wi-Fi/LAN device
    const candidates = onlineDevices.filter((d) => {
      const mac = String(d.mac_address || '').toUpperCase();
      if (!mac || baseline.has(mac) || alreadyBoundMacs.has(mac)) return false;
      if (selfMac && mac === selfMac) return false;
      if (selfIp && d.ip_address === selfIp) return false;
      return true;
    });

    if (candidates.length === 0) continue;

    const matched =
      (pass.node_name && candidates.find((d) => d.node_label && d.node_label === pass.node_name)) ||
      candidates.find((d) => d.connection_type === 'wifi') ||
      candidates[0];

    if (!matched) continue;

    const macUp = String(matched.mac_address).toUpperCase();
    alreadyBoundMacs.add(macUp);

    const hasActiveExp = pass.status === 'active' && pass.expires_at && Date.parse(pass.expires_at) > now;
    const activatedAt = hasActiveExp && pass.activated_at ? pass.activated_at : new Date(now).toISOString();
    const expiresAt = hasActiveExp ? pass.expires_at : new Date(now + pass.duration_minutes * 60000).toISOString();

    db.prepare(`
      UPDATE guest_passes SET
        status = 'active',
        device_id = ?,
        device_mac = ?,
        device_name = ?,
        activated_at = ?,
        expires_at = ?,
        auto_blocked = 0
      WHERE id = ?
    `).run(matched.id, macUp, matched.name || macUp, activatedAt, expiresAt, pass.id);

    db.prepare('UPDATE devices SET notes = ? WHERE id = ?').run(`Guest Pass #${pass.id}`, matched.id);

    addAuditLog(
      'guests',
      `Guest Auto-Tracked (#${pass.id})`,
      `${matched.name || macUp} on ${pass.ssid}`,
      `Auto-blocks from Wi-Fi in ${pass.duration_minutes}m`,
      'success',
      'system'
    );
    boundCount++;
  }

  return boundCount;
}

export async function resolveMacForIp(ip) {
  const cleanIp = String(ip || '').replace(/^::ffff:/, '').trim();
  if (!cleanIp || cleanIp === '127.0.0.1' || cleanIp === '::1') return null;
  const matches = db.prepare('SELECT * FROM devices WHERE ip_address = ? AND is_online = 1').all(cleanIp);
  if (matches.length > 1) return null;
  const strict = approvalEnabled();
  if (matches.length === 1 && !strict) return matches[0];
  try {
    const { stdout } = await execFileAsync('arp', ['-a'], { timeout: 2500 });
    for (const line of stdout.split(/\r?\n/)) {
      if (line.split(/[^0-9.]+/).includes(cleanIp)) {
        const m = line.match(/([0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}/);
        if (m) {
          const mac = m[0].replace(/-/g, ':').toUpperCase();
          if (strict || approvalEnabled()) {
            const current = db.prepare('SELECT * FROM devices WHERE ip_address=? AND is_online=1').all(cleanIp);
            return current.length === 1 && current[0].mac_address.toUpperCase() === mac ? current[0] : null;
          }
          let dev = db.prepare('SELECT * FROM devices WHERE UPPER(mac_address) = ?').get(mac);
          if (!dev) {
            const ins = db
              .prepare(
                `INSERT INTO devices (name, hostname, device_type, mac_address, ip_address, vendor, connection_type, wifi_band, node_label, is_online)
                 VALUES (?, '', 'phone', ?, ?, 'Guest Device', 'wifi', 'Guest Wi-Fi', '', 1)`
              )
              .run(`Guest (.${cleanIp.split('.').pop()})`, mac, cleanIp);
            dev = db.prepare('SELECT * FROM devices WHERE id = ?').get(ins.lastInsertRowid);
          }
          return dev;
        }
      }
    }
  } catch {}
  return null;
}

export async function redeemGuestCodeByClient({ code, clientIp, approvedDevice }) {
  const norm = String(code || '').trim().toUpperCase();
  if (!norm) throw new Error('Enter your Guest Access Code.');

  if (!/^OW-[A-Z0-9]{6}$/.test(norm)) throw Error('Invalid guest code.');
  const strict = approvalEnabled();
  const clientDev = approvedDevice || await resolveMacForIp(clientIp);
  if (strict !== approvalEnabled()) throw Error('Access rules changed. Try again.');
  if (!clientDev) throw Error('Could not verify this device. Ask the host to redeem the code in Devices.');
  const row = db.prepare('SELECT * FROM guest_passes WHERE code = ?').get(guestCodeIndex(norm));
  if (!row) throw new Error('Invalid Guest Access Code. Check the code with your Wi-Fi host.');

  const now = Date.now();
  if (row.status === 'expired' || (row.expires_at && Date.parse(row.expires_at) <= now)) {
    db.prepare("UPDATE guest_passes SET status = 'expired' WHERE id = ?").run(row.id);
    throw new Error('This Guest Access Code has expired.');
  }

  checkGuest(clientDev, row.id);
  if (row.status === 'active' && row.device_mac && clientDev && row.device_mac.toUpperCase() !== clientDev.mac_address.toUpperCase()) {
    throw new Error('This Guest Code is already in use on another device.');
  }

  const activatedAt = row.status === 'active' && row.activated_at ? row.activated_at : new Date(now).toISOString();
  const expiresAt =
    row.status === 'active' && row.expires_at
      ? row.expires_at
      : new Date(now + row.duration_minutes * 60000).toISOString();

  db.prepare(`
    UPDATE guest_passes SET
      status = 'active',
      device_id = COALESCE(?, device_id),
      device_mac = CASE WHEN ? != '' THEN ? ELSE device_mac END,
      device_name = CASE WHEN ? != '' THEN ? ELSE device_name END,
      activated_at = ?,
      expires_at = ?
    WHERE id = ?
  `).run(
    clientDev?.id ?? null,
    clientDev?.mac_address || '',
    clientDev?.mac_address || '',
    clientDev?.name || '',
    clientDev?.name || '',
    activatedAt,
    expiresAt,
    row.id
  );

  if (approvalEnabled()) {
    bindGuest(clientDev, row.id, expiresAt);
  } else if (clientDev) {
    db.prepare('UPDATE devices SET is_blocked = 0, pause_until = NULL, notes = ? WHERE id = ?').run(
      `Guest Pass #${row.id}`,
      clientDev.id
    );
    await blockManagedNodeMac(row.node_id, clientDev.mac_address, false, clientDev.name).catch(() => {});
  }

  addAuditLog(
    'guests',
    `Guest Redeemed Code #${row.id}`,
    clientDev ? `${clientDev.name} (${clientDev.ip_address})` : clientIp || 'Guest',
    `Unlocked on ${row.ssid} until ${new Date(expiresAt).toLocaleTimeString()}`,
    'success',
    'guest'
  );
  const fresh = serializeGuestPass(db.prepare('SELECT * FROM guest_passes WHERE id = ?').get(row.id));
  return {
    ok: true,
    pending: approvalEnabled(),
    code: fresh.code,
    label: fresh.label,
    ssid: fresh.ssid,
    duration_minutes: fresh.duration_minutes,
    expires_at: fresh.expires_at,
    remaining_seconds: fresh.remaining_seconds,
  };
}

export function renderGuestPortalHtml(prefillCode = '') {
  const safeCode = String(prefillCode || '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 16);
  const matchedPass = safeCode
    ? db.prepare('SELECT ssid FROM guest_passes WHERE code = ? LIMIT 1').get(guestCodeIndex(safeCode))
    : null;
  const rawSsid = matchedPass?.ssid || 'OneWiFi';
  const guestSsid = String(rawSsid).replace(/[<>&"']/g, '');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <title>OneWiFi Guest Access</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: system-ui, -apple-system, sans-serif; }
    body { background: #050507; color: #f4f4f5; min-height: 100dvh; display: flex; align-items: center; justify-content: center; padding: 20px; }
    .card { width: 100%; max-width: 400px; background: #0b0b0e; border: 1px solid #1d1d24; border-radius: 22px; padding: 26px; }
    .badge { display: inline-block; padding: 5px 11px; border-radius: 99px; background: #14141b; border: 1px solid #272732; font-size: 12px; color: #d4d4d8; margin-bottom: 14px; }
    h1 { font-size: 22px; font-weight: 700; color: #fff; margin-bottom: 6px; }
    p { font-size: 14px; color: #a1a1aa; line-height: 1.5; margin-bottom: 20px; }
    input { width: 100%; min-height: 52px; background: #070709; border: 1px solid #282834; border-radius: 14px; padding: 12px 16px; color: #fff; font-size: 18px; font-family: ui-monospace, monospace; text-transform: uppercase; letter-spacing: 0.08em; text-align: center; margin-bottom: 14px; outline: none; }
    input:focus { border-color: #fff; }
    button { width: 100%; min-height: 50px; background: #6ce5ca; color: #09090b; border: 0; border-radius: 14px; font-size: 15px; font-weight: 600; cursor: pointer; }
    button:disabled { opacity: 0.5; }
    .err { background: #1c0d10; border: 1px solid #451a22; color: #f87171; padding: 11px 14px; border-radius: 12px; font-size: 13px; margin-bottom: 14px; display: none; }
    .timer-box { display: none; text-align: center; padding-top: 8px; }
    .time { font-size: 36px; font-weight: 700; font-family: ui-monospace, monospace; color: #34d399; margin: 12px 0; font-variant-numeric: tabular-nums; }
    .sub { font-size: 12px; color: #71717a; margin-top: 12px; }
  </style>
</head>
<body>
  <div class="card">
    <span class="badge">${guestSsid} • Code-Only Access</span>
    <div id="form-view">
      <h1>Sign in to Wi-Fi</h1>
      <p>Enter the guest code from your host. You can sign in here without mobile data.</p>
      <div id="err" role="alert" class="err"></div>
      <form id="f">
        <input id="code" aria-label="Guest code" autocapitalize="characters" spellcheck="false" maxlength="9" placeholder="OW-XXXXXX" value="${safeCode}" autocomplete="off" required />
        <button id="btn" type="submit">Use guest code</button>
      </form>
    </div>
    <div id="timer-view" class="timer-box">
      <h1 id="g-title">Internet Unlocked</h1>
      <div id="g-time" class="time">--:--</div>
      <p id="g-desc" style="margin-bottom:0"></p>
      <div class="sub">Keep this page open to see your remaining time.</div>
    </div>
  </div>
  <script>
    const code = new URLSearchParams(location.hash.slice(1)).get('code');
    if (code && /^OW-[A-Z0-9]{6}$/i.test(code)) document.getElementById('code').value = code;
    if (code || location.search) {
      try { history.replaceState(null, '', location.pathname); } catch {}
    }
    const f = document.getElementById('f');
    const err = document.getElementById('err');
    const btn = document.getElementById('btn');
    let expMs = 0;
    let timer;
    const portal = ${portalEnabled()};
    const form = document.getElementById('form-view');
    const result = document.getElementById('timer-view');
    const title = document.getElementById('g-title');
    const clock = document.getElementById('g-time');
    function showForm(message) {
      clearInterval(timer);
      form.style.display = 'block';
      result.style.display = 'none';
      err.textContent = message;
      err.style.display = 'block';
    }
    function countdown() {
      clearInterval(timer);
      const tick = () => {
        const left = Math.ceil((expMs - Date.now()) / 1000);
        if (left <= 0) return showForm('Your session ended. Enter a new guest code.');
        clock.textContent = fmt(left);
      };
      timer = setInterval(tick, 1000);
      tick();
    }
    async function checkAccess(attempt = 0) {
      try {
        const response = await fetch('/api/public/guest-status', { cache: 'no-store' });
        if (!response.ok) throw Error();
        const status = await response.json();
        if (!status.active) return showForm('The portal is off. Ask your host for access.');
        if (!status.captive) {
          form.style.display = 'none';
          result.style.display = 'block';
          title.textContent = 'Access granted';
          document.getElementById('g-desc').textContent = 'You can close this page.';
          if (status['seconds-remaining']) {
            expMs = Date.now() + status['seconds-remaining'] * 1000;
            countdown();
          } else clock.textContent = '';
          return;
        }
      } catch {}
      if (attempt >= 20) return showForm('Access has not been confirmed. Check with your host.');
      if (attempt > 0) setTimeout(() => checkAccess(attempt + 1), 2000);
    }
    if (portal) checkAccess();
    function fmt(sec) {
      if (sec <= 0) return 'EXPIRED';
      const h = Math.floor(sec / 3600);
      const m = Math.floor((sec % 3600) / 60);
      const s = sec % 60;
      return h > 0 ? h + 'h ' + String(m).padStart(2,'0') + 'm ' + String(s).padStart(2,'0') + 's' : String(m).padStart(2,'0') + ':' + String(s).padStart(2,'0');
    }
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.style.display = 'none';
      btn.disabled = true;
      btn.textContent = 'Checking code…';
      try {
        const r = await fetch('/api/public/guest-redeem', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: document.getElementById('code').value })
        });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || 'Activation failed');
        expMs = Date.parse(d.expires_at);
        document.getElementById('form-view').style.display = 'none';
        document.getElementById('timer-view').style.display = 'block';
        document.getElementById('g-title').textContent = d.label + (d.pending ? ' • Code accepted' : ' • Connected');
        document.getElementById('g-desc').textContent = d.ssid + ' (' + d.duration_minutes + ' min pass)';
        if (portal) {
          title.textContent = 'Confirming access…';
          clock.textContent = '';
          checkAccess(1);
        } else countdown();
      } catch (ex) {
        err.textContent = ex.message;
        err.style.display = 'block';
      } finally {
        btn.disabled = false;
        btn.textContent = 'Use guest code';
      }
    });
  </script>
</body>
</html>`;
}
