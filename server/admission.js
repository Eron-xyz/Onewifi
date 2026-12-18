import { addAuditLog, db, getSetting, setSetting } from './db.js';
import { applyHuaweiMacBlock, getModemRuntimeStatus } from './liveModem.js';
import { blockManagedNodeMac } from './nodeManager.js';
import { randomUUID } from 'node:crypto';

const read = () => getSetting('admission', { enabled: false, rules: {} });
function save(state) {
  setSetting('admission', state);
  if (schedulerEnabled && !running) scheduleApproval(state);
}
const macOf = value => String(value || '').toUpperCase().replaceAll('-', ':');
const devices = () => db.prepare('SELECT * FROM devices').all();
export const approvalEnabled = () => read().enabled;
function accessGroup(rule, enabled) {
  if (rule.mode === 'blocked') return 'blocked';
  if (!enabled) return null;
  if (rule.mode === 'pending') return rule.managed ? 'waiting' : null;
  if (rule.mode === 'trusted' || rule.mode === 'temporary') return rule.pending ? 'waiting' : 'approved';
  return null;
}

export function approvalAlerts(state = read()) {
  let count = 0;
  let latest = 0;
  if (state.enabled) {
    for (const rule of Object.values(state.rules)) {
      if (rule.mode !== 'pending' || !rule.managed) continue;
      count++;
      latest = Math.max(latest, rule.requestId || 0);
    }
  }
  return { count, latest };
}

function accessLog(mac, action, details = '', actor = 'Agent', severity = 'info') {
  const device = db.prepare("SELECT name FROM devices WHERE UPPER(REPLACE(mac_address, '-', ':'))=?").get(mac);
  return addAuditLog('access', action, device?.name || mac, [mac, details].filter(Boolean).join(' · '), severity, actor);
}
export const localAdmin = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);

function protectedHosts() {
  const router = getSetting('router', {});
  const hosts = db.prepare('SELECT host FROM managed_nodes').all().map(n => n.host);
  return device => {
    const mac = macOf(device.mac_address);
    return !/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac) || mac === '00:00:00:00:00:00' ||
      (parseInt(mac, 16) & 1) !== 0 || mac === macOf(router.local_pc_mac) || mac === macOf(router.gateway_mac) ||
      (device.ip_address && [router.local_pc_ip, router.lan_ip, ...hosts].includes(device.ip_address));
  };
}

export function portalEnabled() {
  const state = read();
  return Boolean(state.enabled && state.portal);
}

export function portalSession(device) {
  const state = read();
  if (!state.enabled || !state.portal) return { captive: false };
  const rule = device && state.rules[macOf(device.mac_address)];
  if (!rule || rule.pending || device.is_blocked || device.pause_until) return { captive: true };
  if (rule.mode === 'trusted') return { captive: false };
  const seconds = Math.floor((Date.parse(rule.until) - Date.now()) / 1000);
  return rule.mode === 'temporary' && seconds > 0
    ? { captive: false, 'seconds-remaining': seconds } : { captive: true };
}

export function approvalView(rows, req) {
  const state = read();
  const protectedDevice = protectedHosts();
  const rules = {};
  const saved = new Set(!state.enabled && (localAdmin(req) || req.linkedPhone) ? getSetting('saved_trusted_macs', []) : []);
  const savedIds = [];
  for (const device of rows) {
    const mac = macOf(device.mac_address);
    const entry = state.rules[mac];
    const rule = protectedDevice(device) ? { mode: 'protected' } :
      entry || { mode: device.is_blocked || device.pause_until ? 'blocked' : 'pending' };
    // Changing PC adapters can make an already trusted device the protected controller.
    const protectedTrust = rule.mode === 'protected' && state.enabled && entry?.mode === 'trusted' && !entry.pending;
    rules[device.id] = { ...rule, group: protectedTrust ? 'approved' : accessGroup(rule, state.enabled) };
    if (saved.has(mac) && rule.mode === 'pending' && !device.is_blocked && !device.pause_until) savedIds.push(device.id);
  }
  return {
    enabled: state.enabled, local: localAdmin(req) || Boolean(req.linkedPhone), rules,
    alerts: approvalAlerts(state),
    savedIds,
    serverTime: Date.now(),
    portal: Boolean(state.enabled && state.portal),
    portalAvailable: getModemRuntimeStatus().huaweiAdminSession.driver === 'huawei',
    portalOrigin: req.app?.locals.portalOrigin || '',
  };
}

function assign(state, mac, mode, until = null, passId = null) {
  const previous = state.rules[mac];
  const deny = mode === 'pending' || mode === 'blocked';
  const mustApply = state.enabled && (deny || previous?.managed);
  state.rules[mac] = { mode, until, passId, revision: randomUUID(), changedAt: Date.now(),
    managed: Boolean(mustApply), pending: Boolean(mustApply) };
}

function endPass(rule) {
  if (rule?.mode === 'temporary' && rule.passId) db.prepare("UPDATE guest_passes SET status='expired', expires_at=MIN(expires_at, ?) WHERE id=?")
    .run(new Date().toISOString(), rule.passId);
}

export function configureApproval(enabled, trustedIds, portal = false) {
  const state = read();
  if (typeof enabled !== 'boolean' || state.enabled === enabled) throw Error('Refresh the device list and try again.');
  if (enabled) {
    if (!Array.isArray(trustedIds) || !trustedIds.length) throw Error('Select at least one trusted device.');
    const rows = devices();
    const protectedDevice = protectedHosts();
    const trusted = rows.filter(d => trustedIds.includes(d.id) && !protectedDevice(d) && !d.is_blocked && !d.pause_until);
    if (trusted.length !== trustedIds.length) throw Error('A selected device is no longer eligible. Refresh and try again.');
    if (rows.some(d => d.pause_until)) throw Error('Resume timed pauses before enabling approval.');
    if (Object.values(state.rules).some(r => r.pending)) throw Error('Wait for router changes to finish.');
    state.portal = portal === true;
    if (state.portal) {
      const gateway = getModemRuntimeStatus().huaweiAdminSession;
      if (gateway.driver !== 'huawei' || !gateway.connected) throw Error('Connect the Huawei gateway first.');
      state.gateway = gateway.host;
    }
    state.rules = {};
    const active = db.prepare("SELECT * FROM guest_passes WHERE status='active' AND device_mac!=''").all();
    for (const pass of active) {
      if (trusted.some(d => macOf(d.mac_address) === macOf(pass.device_mac))) throw Error('End the active guest pass before trusting that device.');
      assign(state, macOf(pass.device_mac), 'temporary', pass.expires_at, pass.id);
    }
    for (const d of trusted) assign(state, macOf(d.mac_address), 'trusted');
    for (const d of rows) {
      if (protectedDevice(d)) continue;
      const mac = macOf(d.mac_address);
      if (d.is_blocked || d.pause_until) state.rules[mac] = { mode: 'blocked', manual: true };
    }
  } else {
    setSetting('saved_trusted_macs', Object.keys(state.rules).filter(mac => state.rules[mac].mode === 'trusted'));
    for (const [mac, entry] of Object.entries(state.rules)) {
      if (entry.passId && entry.mode === 'pending') db.prepare('UPDATE guest_passes SET auto_blocked=1 WHERE id=?').run(entry.passId);
      if (entry.mode !== 'blocked' && entry.managed) assign(state, mac, 'release');
      else if (!entry.pending) delete state.rules[mac];
    }
  }
  state.enabled = enabled;
  save(state);
  addAuditLog('users', enabled ? 'Device approval enabled' : 'Device approval disabled');
}

export function decideAccess(device, mode, minutes, actor = 'PC') {
  const state = read();
  if (!state.enabled || !device || protectedHosts()(device)) throw Error('This device cannot be managed here.');
  const mac = macOf(device.mac_address);
  if (!['trusted', 'temporary', 'blocked', 'pending'].includes(mode)) throw Error('Choose an access option.');
  if (mode === 'temporary' && (!Number.isInteger(minutes) || minutes < 1 || minutes > 43200)) throw Error('Choose 1 to 43200 minutes.');
  const previous = state.rules[mac];
  if (device.pause_until) throw Error('Resume the timed pause first.');
  // A local admin can take ownership of a pre-existing block. Queue its removal on both routers.
  if (previous?.manual || (device.is_blocked && !previous?.managed)) {
    state.rules[mac] = { ...previous, managed: true };
  }
  endPass(previous);
  if (previous?.passId) db.prepare('UPDATE guest_passes SET auto_blocked=1 WHERE id=?').run(previous.passId);
  assign(state, mac, mode, mode === 'temporary' ? new Date(Date.now() + minutes * 60000).toISOString() : null);
  const action = { trusted: 'Permanent access selected', temporary: 'Temporary access selected',
    blocked: 'Block requested', pending: 'Approval required' }[mode];
  accessLog(mac, action, mode === 'temporary' ? minutes + ' min' : '', actor);
  save(state);
}

export function checkGuest(device, passId) {
  if (!approvalEnabled()) return;
  if (!device || protectedHosts()(device)) throw Error('Select a guest device in OneWiFi.');
  const rule = read().rules[macOf(device.mac_address)];
  if (device.pause_until || (device.is_blocked && !rule?.managed) || rule?.mode === 'blocked' ||
      rule?.mode === 'trusted' || (rule?.mode === 'temporary' && rule.passId !== passId)) {
    throw Error('This device cannot use this guest code. Ask your host to review its access.');
  }
}

export function bindGuest(device, passId, until) {
  const state = read();
  const mac = macOf(device.mac_address);
  const extending = state.rules[mac]?.mode === 'temporary' && state.rules[mac].passId === passId;
  if (extending && state.rules[mac].until === until) return;
  if (extending) state.rules[mac].until = until;
  else assign(state, mac, 'temporary', until, passId);
  accessLog(mac, extending ? 'Guest time extended' : 'Guest pass activated',
    Math.ceil((Date.parse(until) - Date.now()) / 60000) + ' min', 'Guest pass');
  save(state);
}

export function expireApprovalPass(id) {
  const state = read();
  for (const [mac, rule] of Object.entries(state.rules)) {
    if (rule.passId === id && rule.mode === 'temporary') {
      assign(state, mac, 'pending', null, id);
      accessLog(mac, 'Guest pass ended');
    }
  }
  save(state);
}

function queueUnknown(state, mac) {
  assign(state, mac, 'pending');
  state.rules[mac].requestId = accessLog(mac, 'New device awaiting approval');
}

export function recordStations(stations) {
  const state = read();
  if (!state.enabled || !stations.length) return;
  const protectedDevice = protectedHosts();
  const find = db.prepare("SELECT * FROM devices WHERE UPPER(REPLACE(mac_address, '-', ':')) = ?");
  let changed = false;
  for (const station of stations) {
    const mac = macOf(station.mac);
    const rule = state.rules[mac];
    if (rule && (state.portal || !rule.managed || rule.pending || !['pending','blocked'].includes(rule.mode) ||
        Date.now() - (rule.confirmedAt || 0) < 60000)) continue;
    const ip = station.ip && station.ip !== '0.0.0.0' ? station.ip : '';
    const row = find.get(mac);
    if (protectedDevice({ mac_address: mac, ip_address: ip }) || (row && protectedDevice(row))) continue;
    if (row?.pause_until) continue;
    if (rule) {
      // A denied device still associated after a minute may have lost its router restriction.
      rule.pending = true;
      rule.failed = [];
      rule.retryAt = 0;
      changed = true;
      continue;
    }
    if (row) {
      if (!row.is_online) db.prepare("UPDATE devices SET is_online=1, last_seen=datetime('now') WHERE id=?").run(row.id);
    } else {
      db.prepare(`INSERT INTO devices(name,hostname,mac_address,ip_address,node_host,device_type)
        VALUES (?,?,?,?,?,'phone')`).run(station.hostname || 'Wi-Fi • ' + mac.slice(-5), station.hostname || '', mac, ip, station.host);
    }
    if (row?.is_blocked) state.rules[mac] = { mode: 'blocked', manual: true };
    else queueUnknown(state, mac);
    changed = true;
  }
  if (changed) save(state);
}

let running = false;
let schedulerEnabled = false;
let wake;
export function startApprovalScheduler() {
  schedulerEnabled = true;
  scheduleApproval(read());
}

function scheduleApproval(state, drained = false) {
  clearTimeout(wake);
  let next = Infinity;
  for (const rule of Object.values(state.rules)) {
    const retry = rule.retryAt || 0;
    if (rule.pending && (!drained || retry > Date.now())) next = Math.min(next, retry);
    const expiry = Date.parse(rule.until) || 0;
    if (state.enabled && rule.mode === 'temporary' && (!drained || expiry > Date.now())) next = Math.min(next, expiry);
  }
  if (next !== Infinity) {
    wake = setTimeout(() => reconcileApproval().catch(err => console.error('Device approval:', err.message)),
      Math.min(2147483647, Math.max(0, next - Date.now())));
  }
}

export async function reconcileApproval(apply = blockManagedNodeMac) {
  if (running) return;
  running = true;
  try {
    while (await applyNextApproval(apply)) {
      // Re-read decisions and expiry times after each pair of router writes.
    }
  } finally {
    running = false;
    if (schedulerEnabled) scheduleApproval(read(), true);
  }
}

async function applyNextApproval(apply) {
  const state = read();
  if (!state.enabled && !Object.keys(state.rules).length) return;
  const protectedDevice = protectedHosts();
  const rows = devices();
  const now = Date.now();
  let changed = false;
  if (state.enabled) {
    for (const d of rows) {
      const mac = macOf(d.mac_address);
      if (protectedDevice(d) || d.pause_until) continue;
      if (!d.is_online || state.rules[mac]) continue;
      if (d.is_blocked) state.rules[mac] = { mode: 'blocked', manual: true };
      else queueUnknown(state, mac);
      changed = true;
    }
    for (const [mac, rule] of Object.entries(state.rules)) {
      if (rule.mode === 'temporary' && !(Date.parse(rule.until) > now)) {
        endPass(rule);
        assign(state, mac, 'pending', null, rule.passId);
        accessLog(mac, 'Temporary access expired');
        changed = true;
      }
    }
  }
  if (changed) save(state);
  const job = Object.entries(state.rules).sort(([, a], [, b]) =>
    Number(b.mode === 'pending' || b.mode === 'blocked') - Number(a.mode === 'pending' || a.mode === 'blocked')
  ).find(([mac, rule]) =>
    rule.pending && !(rule.retryAt > now) && !rows.some(d => macOf(d.mac_address) === mac && protectedDevice(d)));
  if (!job) return;
  const [mac, rule] = job;
  const device = rows.find(d => macOf(d.mac_address) === mac);
  const deny = rule.mode === 'pending' || rule.mode === 'blocked';
  let result;
  if (state.portal) {
    // Both access points must bridge to this gateway. A WLAN ban would also cut off the guest page.
    const gateway = getModemRuntimeStatus().huaweiAdminSession;
    const response = gateway.connected && gateway.driver === 'huawei' && gateway.host === state.gateway
      ? await applyHuaweiMacBlock(mac, deny, device?.name, true).catch(() => null) : null;
    result = { allApplied: response?.verified, failed: response?.verified ? [] : [state.gateway] };
  } else {
    result = await apply(null, mac, deny, device?.name, rule.failed || []).catch(() => null);
  }
  const latest = read();
  const current = latest.rules[mac];
  if (!current || current.revision !== rule.revision || current.mode !== rule.mode ||
      current.until !== rule.until || current.passId !== rule.passId) return true;
  const firstAttempt = !current.attempts;
  current.pending = !result?.allApplied;
  current.failed = result?.failed || [];
  current.attempts = current.pending ? Math.min((current.attempts || 0) + 1, 5) : 0;
  current.retryAt = current.pending ? Date.now() + Math.min(30000, 2000 * 2 ** (current.attempts - 1)) : 0;
  if (!current.pending) {
    if (!current.confirmedAt || !firstAttempt) accessLog(mac, deny ? 'Block confirmed' : 'Access restored', '', 'Agent', 'success');
    current.confirmedAt = Date.now();
    db.prepare("UPDATE devices SET is_blocked=? WHERE UPPER(REPLACE(mac_address, '-', ':'))=?").run(deny ? 1 : 0, mac);
    if (deny && current.passId) db.prepare("UPDATE guest_passes SET auto_blocked=1 WHERE id=? AND status='expired'").run(current.passId);
    if (!deny) current.managed = false;
    if (!latest.enabled) delete latest.rules[mac];
  } else if (firstAttempt) {
    accessLog(mac, deny ? 'Block unconfirmed' : 'Access unconfirmed', 'Retrying automatically', 'Agent', 'warning');
  }
  save(latest);
  return true;
}
