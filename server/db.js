import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'onewifi.db');

fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

const LOCAL_CIPHER_KEY = crypto
  .createHash('sha256')
  .update(`onewifi-local-vault-${os.hostname()}-${os.userInfo().username}`)
  .digest();

export function encryptLocalSecret(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', LOCAL_CIPHER_KEY, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

export function decryptLocalSecret(stored) {
  if (!stored || stored.split(':').length !== 3) return '';
  try {
    const [ivHex, tagHex, dataHex] = stored.split(':');
    const decipher = crypto.createDecipheriv('aes-256-gcm', LOCAL_CIPHER_KEY, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, key] = stored.split(':');
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(key, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

export function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS admins (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'superadmin',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS lan_ports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      port_number INTEGER UNIQUE NOT NULL,
      label TEXT NOT NULL,
      port_type TEXT NOT NULL DEFAULT 'LAN',
      enabled INTEGER NOT NULL DEFAULT 1,
      link_status TEXT NOT NULL DEFAULT 'unknown',
      link_speed_mbps INTEGER NOT NULL DEFAULT 0,
      duplex TEXT NOT NULL DEFAULT 'auto',
      connected_label TEXT NOT NULL DEFAULT 'Unplugged'
    );

    CREATE TABLE IF NOT EXISTS devices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      hostname TEXT NOT NULL DEFAULT '',
      huawei_domain TEXT NOT NULL DEFAULT '',
      device_type TEXT NOT NULL DEFAULT 'device',
      mac_address TEXT UNIQUE NOT NULL,
      ip_address TEXT NOT NULL,
      vendor TEXT NOT NULL DEFAULT 'LAN Device',
      lan_port_number INTEGER,
      connection_type TEXT NOT NULL DEFAULT 'wifi',
      wifi_band TEXT NOT NULL DEFAULT 'Wi-Fi',
      rssi_dbm INTEGER NOT NULL DEFAULT 0,
      rx_rate_mbps INTEGER NOT NULL DEFAULT 0,
      tx_rate_mbps INTEGER NOT NULL DEFAULT 0,
      wifi_mode TEXT NOT NULL DEFAULT '',
      is_online INTEGER NOT NULL DEFAULT 1,
      is_blocked INTEGER NOT NULL DEFAULT 0,
      pause_until TEXT,
      max_down_mbps REAL NOT NULL DEFAULT 0,
      max_up_mbps REAL NOT NULL DEFAULT 0,
      priority_tier INTEGER NOT NULL DEFAULT 2,
      notes TEXT NOT NULL DEFAULT '',
      first_seen TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS wifi_networks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wlan_instance INTEGER UNIQUE,
      name TEXT NOT NULL,
      ssid TEXT NOT NULL,
      password TEXT NOT NULL DEFAULT '',
      band TEXT NOT NULL DEFAULT '2.4 GHz',
      security TEXT NOT NULL DEFAULT 'WPA2/WPA3',
      hidden INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      channel INTEGER NOT NULL DEFAULT 0,
      width_mhz TEXT NOT NULL DEFAULT 'Auto',
      tx_power_pct INTEGER NOT NULL DEFAULT 100,
      wmm_enabled INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS port_forwards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      protocol TEXT NOT NULL DEFAULT 'TCP',
      ext_port TEXT NOT NULL,
      int_ip TEXT NOT NULL,
      int_port TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      category TEXT NOT NULL DEFAULT 'UPnP'
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      category TEXT NOT NULL DEFAULT 'system',
      severity TEXT NOT NULL DEFAULT 'info',
      actor TEXT NOT NULL DEFAULT 'admin',
      action TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT '',
      details TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS managed_nodes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'extender',
      host TEXT UNIQUE NOT NULL,
      driver TEXT NOT NULL DEFAULT 'auto',
      brand_label TEXT NOT NULL DEFAULT 'Wi-Fi Router',
      model TEXT NOT NULL DEFAULT 'Wi-Fi Router',
      username TEXT NOT NULL DEFAULT '',
      enc_password TEXT NOT NULL DEFAULT '',
      wifi_json TEXT NOT NULL DEFAULT '[]',
      client_count INTEGER NOT NULL DEFAULT 0,
      connected INTEGER NOT NULL DEFAULT 0,
      reachable INTEGER NOT NULL DEFAULT 1,
      last_sync_at TEXT,
      last_error TEXT
    );
  `);

  // Safe migration for live device columns
  const devCols = db.prepare('PRAGMA table_info(devices)').all().map((c) => c.name);
  const migrations = [
    ['huawei_domain', "TEXT NOT NULL DEFAULT ''"],
    ['rssi_dbm', 'INTEGER NOT NULL DEFAULT 0'],
    ['rx_rate_mbps', 'INTEGER NOT NULL DEFAULT 0'],
    ['tx_rate_mbps', 'INTEGER NOT NULL DEFAULT 0'],
    ['wifi_mode', "TEXT NOT NULL DEFAULT ''"],
    ['node_label', "TEXT NOT NULL DEFAULT ''"],
  ];
  for (const [col, def] of migrations) {
    if (!devCols.includes(col)) {
      db.exec(`ALTER TABLE devices ADD COLUMN ${col} ${def};`);
    }
  }
}

export function getSetting(key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  try {
    return JSON.parse(row.value);
  } catch {
    return fallback;
  }
}

export function setSetting(key, value) {
  db.prepare(`
    INSERT INTO settings (key, value, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `).run(key, JSON.stringify(value));
  return value;
}

export function addAuditLog(category, action, target = '', details = '', severity = 'info', actor = 'admin') {
  db.prepare(`
    INSERT INTO audit_logs (category, severity, actor, action, target, details)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(category, severity, actor, action, target, details);
}

export const CLEAN_SETTINGS = {
  router: {
    name: 'Main Modem-Router',
    model: 'Detecting Modem...',
    firmware: '',
    serial: '',
    wan_ip: '',
    public_ip: '',
    isp: '',
    isp_location: '',
    lan_ip: '',
    subnet_mask: '255.255.255.0',
    gateway_mac: '',
    local_pc_name: '',
    local_pc_ip: '',
    local_pc_mac: '',
    local_adapter: '',
    wan_down_mbps: 0,
    wan_up_mbps: 0,
    upnp_enabled: true,
    require_login: false,
    uptime_sec: 0,
    last_speed_test: null,
  },
  qos: {
    gaming_boost_enabled: true,
    wmm_gaming_burst: true,
    tx_power_24: 100,
    tx_power_5: 100,
    channel_24: 0,
    channel_5: 0,
    width_24: '20',
    width_5: '80',
  },
  dns: {
    primary_dns: '',
    secondary_dns: '',
  },
};

export function initCleanDatabase(forceReset = false) {
  if (forceReset) {
    db.exec(`
      DELETE FROM devices;
      DELETE FROM lan_ports;
      DELETE FROM wifi_networks;
      DELETE FROM port_forwards;
      DELETE FROM audit_logs;
      DELETE FROM settings;
      DELETE FROM sqlite_sequence;
    `);
  }

  const adminCount = db.prepare('SELECT COUNT(*) as c FROM admins').get().c;
  if (adminCount === 0) {
    db.prepare('INSERT INTO admins (username, password_hash, role) VALUES (?, ?, ?)').run(
      'admin',
      hashPassword('onewifi123'),
      'superadmin'
    );
  }

  for (const [k, v] of Object.entries(CLEAN_SETTINGS)) {
    if (!getSetting(k)) setSetting(k, v);
  }

  db.exec('DROP TABLE IF EXISTS extenders;');
  db.exec('DROP TABLE IF EXISTS user_profiles;');

  const portCount = db.prepare('SELECT COUNT(*) as c FROM lan_ports').get().c;
  if (portCount === 0) {
    const ins = db.prepare(`
      INSERT INTO lan_ports (port_number, label, port_type, enabled, link_status, link_speed_mbps, duplex, connected_label)
      VALUES (?, ?, ?, 1, ?, ?, 'auto', ?)
    `);
    ins.run(0, 'WAN', 'WAN', 'up', 1000, 'Fiber Uplink');
    ins.run(1, 'LAN 1', 'LAN', 'unknown', 0, 'Sync modem to read');
    ins.run(2, 'LAN 2', 'LAN', 'unknown', 0, 'Sync modem to read');
    ins.run(3, 'LAN 3', 'LAN', 'unknown', 0, 'Sync modem to read');
    ins.run(4, 'LAN 4', 'LAN', 'unknown', 0, 'Sync modem to read');
  }
}
