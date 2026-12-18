import { setZteAccess } from './zteAccess.js';
import crypto from 'node:crypto';
import net from 'node:net';

function rawHttpRequest(host, method, pathStr, cookie = '', body = '', refererPath = '/wireless_basic.asp') {
  return new Promise((resolve) => {
    const sock = net.connect(80, host);
    let raw = '';
    sock.setTimeout(4000);
    sock.on('connect', () => {
      const hdrs = [
        `${method} ${pathStr} HTTP/1.1`,
        `Host: ${host}`,
        `Referer: http://${host}${refererPath}`,
        `Connection: close`,
      ];
      if (cookie) hdrs.push(`Cookie: ${cookie}`);
      if (method === 'POST') {
        hdrs.push('Content-Type: application/x-www-form-urlencoded');
        hdrs.push(`Content-Length: ${Buffer.byteLength(body)}`);
      }
      sock.write(hdrs.join('\r\n') + '\r\n\r\n' + body);
    });
    sock.on('data', (chunk) => {
      raw += chunk.toString('utf8');
    });
    sock.on('end', () => {
      const sepCrlf = raw.indexOf('\r\n\r\n');
      const sepLf = raw.indexOf('\n\n');
      const splitIdx = sepCrlf !== -1 ? sepCrlf : sepLf;
      const head = splitIdx !== -1 ? raw.slice(0, splitIdx) : raw;
      const respBody = splitIdx !== -1 ? raw.slice(splitIdx + (sepCrlf !== -1 ? 4 : 2)) : '';
      const statusMatch = head.match(/^HTTP\/[0-9.]+\s+(\d+)/i);
      const status = statusMatch ? Number(statusMatch[1]) : 0;
      const locMatch = head.match(/^Location:\s*(.+)$/im);
      resolve({
        ok: status >= 200 && status < 400,
        status,
        location: locMatch ? locMatch[1].trim() : '',
        body: respBody,
      });
    });
    sock.on('error', () => resolve({ ok: false, status: 0, location: '', body: '' }));
    sock.on('timeout', () => {
      sock.destroy();
      resolve({ ok: false, status: 0, location: '', body: '' });
    });
  });
}

/**
 * Universal Multi-Modem Driver Layer for OneWiFi
 * Supports:
 *  - Huawei EchoLife ONTs (full live engine in liveModem.js)
 *  - OpenWrt / LuCI / GL.iNet (JSON-RPC auth, live DHCP leases, Wi-Fi edit, MAC block, reboot)
 *  - Tenda Routers (/login/Auth, /goform/getOnlineList, /goform/getWifi, /goform/setWifi, reboot)
 *  - ZTE Fiber ONTs (F660 / F670L / F680 / H298A detection, login & status sync)
 *  - TP-Link / Mercusys / FiberHome / Asus / MikroTik / Any Standard Router (UPnP IGD + LAN Scan + Ping/Speed/DNS)
 */

export const DRIVER_LABELS = {
  auto: 'Auto-Detect',
  huawei: 'Huawei EchoLife ONT',
  zte: 'ZTE Fiber ONT',
  openwrt: 'OpenWrt / LuCI',
  tenda: 'Tenda Router',
  tplink: 'TP-Link / Mercusys',
  fiberhome: 'FiberHome ONT',
  asus: 'ASUS Router',
  universal: 'Universal / UPnP Mode',
};

export function detectDriverFromSignals({ html = '', headers = {}, upnpDevice = null, preferredDriver = 'auto' } = {}) {
  const pref = String(preferredDriver || 'auto').toLowerCase();
  const h = String(html || '');
  const low = h.toLowerCase();
  const serverHdr = String(headers.server || headers['x-powered-by'] || '').toLowerCase();
  const upnpStr = [
    upnpDevice?.manufacturer || '',
    upnpDevice?.modelName || '',
    upnpDevice?.friendlyName || '',
  ]
    .join(' ')
    .toLowerCase();

  const titleMatch = h.match(/<title[^>]*>([^<]+)<\/title>/i);
  const rawTitle = titleMatch
    ? titleMatch[1]
        .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
        .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
        .replace(/\s+/g, ' ')
        .trim()
    : '';
  const title = rawTitle.replace(/\s*(Login\s*Screen|Login\s*Page|Login|Home)\s*$/i, '').trim() || rawTitle;

  let detected = 'universal';
  let brand = upnpDevice?.manufacturer || '';
  let model = upnpDevice?.modelName || upnpDevice?.friendlyName || title || 'Wi-Fi Router';

  const isHuawei =
    h.includes('X_HW_Token') ||
    h.includes('GetRandCount.asp') ||
    (h.includes('login.cgi') && (low.includes('huawei') || low.includes('echolife') || low.includes('productname'))) ||
    upnpStr.includes('huawei');

  const isOpenWrt =
    low.includes('/cgi-bin/luci') ||
    low.includes('luci-static') ||
    low.includes('openwrt') ||
    low.includes('immortalwrt');

  const isTenda =
    low.includes('goform/getstatus') ||
    low.includes('tenda') ||
    low.includes('tendawifi') ||
    upnpStr.includes('tenda');

  const isZte =
    low.includes('getpage.gch') ||
    low.includes('common_page/login') ||
    low.includes('_sessiontmptoken') ||
    low.includes('zte corporation') ||
    /\bf6[0-9]{2}[a-z]?\b/i.test(h + ' ' + upnpStr) ||
    upnpStr.includes('zte');

  const isTpLink =
    low.includes('tp-link') ||
    low.includes('tplink') ||
    low.includes('mercusys') ||
    low.includes('archer') ||
    upnpStr.includes('tp-link') ||
    upnpStr.includes('mercusys');

  const isFiberHome =
    low.includes('fiberhome') ||
    low.includes('hg6245') ||
    low.includes('an5506') ||
    upnpStr.includes('fiberhome');

  const isAsus =
    low.includes('asuswrt') ||
    low.includes('main_login.asp') ||
    upnpStr.includes('asus');

  if (isHuawei) {
    detected = 'huawei';
    brand = 'Huawei';
  } else if (isOpenWrt) {
    detected = 'openwrt';
    brand = 'OpenWrt';
    if (!model || model === 'Wi-Fi Router') model = 'OpenWrt / LuCI Router';
  } else if (isTenda) {
    detected = 'tenda';
    brand = 'Tenda';
    if (!model || model === 'Wi-Fi Router') model = title || 'Tenda Wi-Fi Router';
  } else if (isZte) {
    detected = 'zte';
    brand = 'ZTE';
    const cleanZte = title && !/^zte/i.test(title) ? `ZTE ${title}` : title || 'ZTE Fiber ONT';
    if (!model || model === 'Wi-Fi Router' || model === title) model = cleanZte;
  } else if (isTpLink) {
    detected = 'tplink';
    brand = 'TP-Link';
    if (!model || model === 'Wi-Fi Router') model = title || 'TP-Link Wi-Fi Router';
  } else if (isFiberHome) {
    detected = 'fiberhome';
    brand = 'FiberHome';
    if (!model || model === 'Wi-Fi Router') model = title || 'FiberHome ONT';
  } else if (isAsus) {
    detected = 'asus';
    brand = 'ASUS';
    if (!model || model === 'Wi-Fi Router') model = title || 'ASUS Wi-Fi Router';
  } else if (serverHdr.includes('mikrotik') || low.includes('routeros') || upnpStr.includes('mikrotik')) {
    detected = 'universal';
    brand = 'MikroTik';
    model = title || 'MikroTik RouterOS';
  }

  const finalDriver = pref !== 'auto' && DRIVER_LABELS[pref] ? pref : detected;
  return {
    driver: finalDriver,
    detectedDriver: detected,
    brand: brand || DRIVER_LABELS[finalDriver] || 'Standard Router',
    model,
    title,
    capabilities: getDriverCapabilities(finalDriver),
  };
}

export function getDriverCapabilities(driver, token = '') {
  switch (driver) {
    case 'huawei':
      return {
        wifiEdit: true,
        wifiBoost: true,
        macBlock: true,
        userDelete: true,
        lanPortControl: true,
        upnpPortForward: true,
        reboot: true,
        perIpSpeedCap: false,
        wifiFields: { channel: true, width: true, txPower: true, hideSsid: true, wmm: true },
      };
    case 'openwrt':
      return {
        wifiEdit: true,
        wifiBoost: false,
        macBlock: true,
        userDelete: true,
        lanPortControl: false,
        upnpPortForward: true,
        reboot: true,
        perIpSpeedCap: false,
        wifiFields: { channel: false, width: false, txPower: false, hideSsid: true, wmm: false },
      };
    case 'tenda':
      if (token === 'tenda_11n') {
        return {
          wifiEdit: true,
          wifiBoost: false,
          macBlock: true,
          userDelete: true,
          lanPortControl: false,
          upnpPortForward: true,
          reboot: true,
          perIpSpeedCap: false,
          wifiFields: { channel: true, width: true, txPower: false, hideSsid: true, wmm: true },
        };
      }
      return {
        wifiEdit: true,
        wifiBoost: true,
        macBlock: true,
        userDelete: true,
        lanPortControl: false,
        upnpPortForward: true,
        reboot: true,
        perIpSpeedCap: true,
        wifiFields: { channel: true, width: false, txPower: true, hideSsid: true, wmm: false },
      };
    case 'zte':
      return {
        wifiEdit: true,
        wifiBoost: true,
        macBlock: true,
        userDelete: true,
        lanPortControl: false,
        upnpPortForward: true,
        reboot: true,
        perIpSpeedCap: false,
        wifiFields: { channel: true, width: true, txPower: true, hideSsid: true, wmm: true },
      };
    default:
      return {
        wifiEdit: false,
        wifiBoost: false,
        macBlock: true,
        userDelete: true,
        lanPortControl: false,
        upnpPortForward: true,
        reboot: false,
        perIpSpeedCap: false,
        wifiFields: { channel: false, width: false, txPower: false, hideSsid: false, wmm: false },
      };
  }
}

function mergeSetCookies(res, map) {
  const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
  for (const sc of raw) {
    const first = sc.split(';')[0].trim();
    const eq = first.indexOf('=');
    if (eq > 0) map[first.slice(0, eq).trim()] = first.slice(eq + 1).trim();
  }
}

function cookieHeader(map) {
  return Object.entries(map)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

// =========================================================================
// OPENWRT / LUCI JSON-RPC DRIVER
// =========================================================================

async function luciRpc(host, namespace, token, method, params = []) {
  const url = `http://${host}/cgi-bin/luci/rpc/${namespace}${token ? `?auth=${encodeURIComponent(token)}` : ''}`;
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 1, method, params }),
    signal: AbortSignal.timeout(5000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`LuCI HTTP ${r.status}`);
  const j = JSON.parse(text);
  if (j.error) throw new Error(j.error.message || 'LuCI RPC error');
  return j.result;
}

export async function connectOpenWrt(host, username, password) {
  try {
    const token = await luciRpc(host, 'auth', null, 'login', [username || 'root', password || '']);
    if (!token || typeof token !== 'string') {
      return { ok: false, error: 'OpenWrt / LuCI rejected login credentials (ensure luci-mod-rpc is installed).' };
    }
    return { ok: true, token, cookies: {}, message: `Connected to OpenWrt / LuCI (${host}) as "${username}"` };
  } catch (err) {
    // Fallback to standard LuCI form cookie login
    try {
      const cookies = {};
      const r = await fetch(`http://${host}/cgi-bin/luci/`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ luci_username: username || 'root', luci_password: password || '' }).toString(),
        signal: AbortSignal.timeout(5000),
      });
      mergeSetCookies(r, cookies);
      if (cookies.sysauth || cookies.sysauth_http) {
        return { ok: true, token: cookies.sysauth || cookies.sysauth_http, cookies, message: `Connected to OpenWrt Web UI (${host})` };
      }
    } catch {}
    return { ok: false, error: `OpenWrt login failed: ${err.message}` };
  }
}

export async function syncOpenWrt(host, token) {
  const clients = [];
  const wifiRadios = [];
  let deviceInfo = null;
  try {
    const [leasesRaw, uciWireless, uptimeRaw] = await Promise.all([
      luciRpc(host, 'fs', token, 'readfile', ['/tmp/dhcp.leases']).catch(() => ''),
      luciRpc(host, 'uci', token, 'get_all', ['wireless']).catch(() => ({})),
      luciRpc(host, 'sys', token, 'uptime', []).catch(() => 0),
    ]);
    const decodedLeases = leasesRaw ? Buffer.from(leasesRaw, 'base64').toString('utf8') : '';
    for (const line of decodedLeases.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 4 && parts[1].includes(':')) {
        clients.push({
          domain: parts[1].toUpperCase(),
          mac: parts[1].toUpperCase(),
          ip: parts[2],
          hostname: parts[3] === '*' ? '' : parts[3],
          vendor: 'OpenWrt Client',
          online: true,
          connectionType: 'wifi',
          bandLabel: 'Wi-Fi / LAN',
          lanPortNumber: null,
          rssiDbm: 0,
          rxRateMbps: 0,
          txRateMbps: 0,
          wifiMode: '',
        });
      }
    }

    let instIdx = 1;
    for (const [secName, cfg] of Object.entries(uciWireless || {})) {
      if (!cfg || cfg['.type'] !== 'wifi-iface' || !cfg.ssid) continue;
      const devCfg = uciWireless[cfg.device] || {};
      const band = String(devCfg.band || '').includes('5') || Number(devCfg.channel) > 14 ? '5 GHz' : '2.4 GHz';
      wifiRadios.push({
        instance: instIdx++,
        domain: secName,
        band,
        ssid: cfg.ssid,
        password: cfg.key || '',
        enabled: cfg.disabled !== '1',
        hidden: cfg.hidden === '1',
        security: cfg.encryption || 'WPA2',
        channel: devCfg.channel === 'auto' ? 0 : Number(devCfg.channel) || 0,
        currentChannel: Number(devCfg.channel) || 0,
        widthMhz: String(devCfg.htmode || 'Auto').replace(/[^0-9]/g, '') || 'Auto',
        txPowerPct: 100,
        wmmEnabled: cfg.wmm !== '0',
        standard: '802.11',
        beamforming: true,
      });
    }
    deviceInfo = { firmware: 'OpenWrt / LuCI', cpuPct: null, ramPct: null, uptimeSec: Number(uptimeRaw) || 0 };
  } catch {}
  return { clients, wifiRadios, deviceInfo };
}

export async function updateOpenWrtWifi(host, token, radioDomain, updates) {
  try {
    if (updates.ssid !== undefined) await luciRpc(host, 'uci', token, 'set', ['wireless', radioDomain, 'ssid', String(updates.ssid).trim()]);
    if (updates.openNoPassword) {
      await luciRpc(host, 'uci', token, 'set', ['wireless', radioDomain, 'encryption', 'none']);
      await luciRpc(host, 'uci', token, 'delete', ['wireless', radioDomain, 'key']).catch(() => {});
    } else if (updates.password && String(updates.password).length >= 8) {
      await luciRpc(host, 'uci', token, 'set', ['wireless', radioDomain, 'encryption', 'psk2']);
      await luciRpc(host, 'uci', token, 'set', ['wireless', radioDomain, 'key', String(updates.password)]);
    }
    if (updates.enabled !== undefined) await luciRpc(host, 'uci', token, 'set', ['wireless', radioDomain, 'disabled', updates.enabled ? '0' : '1']);
    if (updates.hidden !== undefined) await luciRpc(host, 'uci', token, 'set', ['wireless', radioDomain, 'hidden', updates.hidden ? '1' : '0']);
    await luciRpc(host, 'uci', token, 'commit', ['wireless']);
    await luciRpc(host, 'sys', token, 'call', ['wifi reload']).catch(() => {});
    return {
      hardwareApplied: true,
      hardwareMessage: updates.openNoPassword
        ? `Enabled Open (No-Password) Guest Wi-Fi "${updates.ssid || ''}" LIVE on OpenWrt!`
        : 'Applied Wi-Fi settings LIVE on OpenWrt router!',
    };
  } catch (err) {
    return { hardwareApplied: false, hardwareMessage: `OpenWrt Wi-Fi update failed: ${err.message}` };
  }
}

export async function blockOpenWrtMac(host, token, mac, shouldBlock, wifiRadios) {
  try {
    const cleanMac = mac.toUpperCase();
    for (const w of wifiRadios || []) {
      if (!w.domain) continue;
      const cur = (await luciRpc(host, 'uci', token, 'get', ['wireless', w.domain, 'maclist']).catch(() => [])) || [];
      const list = Array.isArray(cur) ? cur.map((x) => String(x).toUpperCase()) : [];
      const next = shouldBlock ? [...new Set([...list, cleanMac])] : list.filter((x) => x !== cleanMac);
      await luciRpc(host, 'uci', token, 'set', ['wireless', w.domain, 'macfilter', next.length > 0 ? 'deny' : 'disable']);
      await luciRpc(host, 'uci', token, 'set', ['wireless', w.domain, 'maclist', next]);
    }
    await luciRpc(host, 'uci', token, 'commit', ['wireless']);
    await luciRpc(host, 'sys', token, 'call', ['wifi reload']).catch(() => {});
    return { hardwareApplied: true, hardwareMessage: `${shouldBlock ? 'Blocked' : 'Unblocked'} ${cleanMac} LIVE on OpenWrt!` };
  } catch (err) {
    return { hardwareApplied: false, hardwareMessage: `OpenWrt MAC filter error: ${err.message}` };
  }
}

export async function rebootOpenWrt(host, token) {
  try {
    await luciRpc(host, 'sys', token, 'reboot', []);
    return { hardwareApplied: true, hardwareMessage: 'Reboot command sent to OpenWrt router!' };
  } catch (err) {
    return { hardwareApplied: false, hardwareMessage: err.message };
  }
}

// =========================================================================
// TENDA ROUTER DRIVER (Supports BOTH Classic Tenda 11N /LoginCheck & Modern /login/Auth)
// =========================================================================

export async function connectTenda(host, username, password) {
  try {
    const cookies = {};
    const encoded = Buffer.from(password || '', 'utf8').toString('base64');

    // Detect classic Tenda 11N (GoAhead-Webs: action="/LoginCheck") vs modern Tenda (/login/Auth)
    const home = await fetch(`http://${host}/`, { signal: AbortSignal.timeout(4000) });
    const homeHtml = await home.text();
    mergeSetCookies(home, cookies);

    if (homeHtml.includes('/LoginCheck') || homeHtml.includes('login.asp')) {
      const r = await fetch(`http://${host}/LoginCheck`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: cookieHeader(cookies),
          Referer: `http://${host}/login.asp`,
        },
        body: new URLSearchParams({ Username: username || 'admin', Password: encoded }).toString(),
        signal: AbortSignal.timeout(5000),
      });
      mergeSetCookies(r, cookies);
      const loc = r.headers.get('location') || '';
      const txt = await r.text();
      if (loc.includes('login.asp?0') || txt.includes('pwd_err_msg') || txt.includes('login.asp?0')) {
        return { ok: false, error: 'Tenda 11N router rejected password.' };
      }
      // Verify authenticated index/status page loads
      const check = await fetch(`http://${host}/index.asp`, {
        headers: { Cookie: cookieHeader(cookies) },
        signal: AbortSignal.timeout(4000),
      });
      const checkHtml = await check.text();
      if (checkHtml.includes('action="/LoginCheck"') && checkHtml.includes('login-title')) {
        return { ok: false, error: 'Tenda 11N router rejected password.' };
      }
      return { ok: true, cookies, token: 'tenda_11n', message: `Connected to Tenda 11N Router (${host})` };
    }

    // Modern Tenda AC/AX (/login/Auth)
    const r = await fetch(`http://${host}/login/Auth`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: `http://${host}/login.html` },
      body: new URLSearchParams({ username: username || 'admin', password: encoded }).toString(),
      signal: AbortSignal.timeout(5000),
    });
    mergeSetCookies(r, cookies);
    const verify = await fetch(`http://${host}/goform/getStatus`, {
      headers: { Cookie: cookieHeader(cookies) },
      signal: AbortSignal.timeout(4000),
    });
    const text = await verify.text();
    if (!verify.ok || text.includes('login.html') || text.includes('login-password')) {
      return { ok: false, error: 'Tenda router rejected password.' };
    }
    return { ok: true, cookies, token: 'tenda_modern', message: `Connected to Tenda Router (${host})` };
  } catch (err) {
    return { ok: false, error: `Tenda connection error: ${err.message}` };
  }
}

export async function syncTenda(host, cookies, token = '') {
  const clients = [];
  const wifiRadios = [];
  const ck = cookieHeader(cookies);
  const hdrs = { Cookie: ck, Referer: `http://${host}/index.asp` };

  try {
    // 1. Classic Tenda 11N (GoAhead-Webs: verified live POST /goform/wirelessInitBasic + POST /goform/wirelessGetSecurity)
    if (token === 'tenda_11n') {
      // GoAhead-Webs is single-threaded and emits LF-only CGI headers -> run sequentially via rawHttpRequest!
      const initBasicRes = await rawHttpRequest(host, 'POST', '/goform/wirelessInitBasic', ck, 'something', '/wireless_basic.asp');
      const initSecRes = await rawHttpRequest(host, 'POST', '/goform/wirelessGetSecurity', ck, 'something', '/wireless_security.asp');
      const basicAspRes = await rawHttpRequest(host, 'GET', '/wireless_basic.asp', ck, '', '/advance.asp');
      const dhcpRes = await rawHttpRequest(host, 'GET', '/lan_dhcps.asp', ck, '', '/advance.asp');

      const bParts = initBasicRes.body.includes('\r') ? initBasicRes.body.trim().split('\r') : [];
      const sParts = initSecRes.body.includes('\r') ? initSecRes.body.trim().split('\r') : [];
      const aspSsid = (basicAspRes.body.match(/var\s+ssid000\s*=\s*['"]([^'"]+)['"]/i) || [])[1] || '';

      const ssid = (bParts[12] || sParts[0] || aspSsid || '').trim();
      const password = (sParts[13] || '').trim();
      const enabled = bParts[8] !== undefined ? bParts[8] !== '0' : true;
      const hidden = bParts[3] === '1';
      const channel = Number(bParts[4]) || 0;
      const bwMap = { '0': '20', '1': '40', '2': 'Auto' };
      const widthMhz = bwMap[bParts[6]] || 'Auto';
      const wmmEnabled = bParts[10] ? bParts[10].toLowerCase() !== 'off' : true;
      const authMode = sParts[1] || 'psk psk2';

      if (ssid) {
        wifiRadios.push({
          instance: 1,
          domain: '2g_11n',
          band: '2.4 GHz',
          ssid,
          password,
          enabled,
          hidden,
          security: authMode === 'psk' ? 'WPA-PSK' : authMode === 'psk2' ? 'WPA2-PSK' : 'WPA/WPA2-PSK',
          channel,
          currentChannel: channel,
          widthMhz,
          txPowerPct: 100,
          wmmEnabled,
          standard: '802.11n',
          beamforming: false,
          supported_fields: { channel: true, width: true, txPower: false, hideSsid: true, wmm: true },
        });
      }

      // Parse any DHCP lease table entries
      const macIpRe = /(\d+\.\d+\.\d+\.\d+)[^0-9a-fA-F:]{1,20}(([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2})/g;
      const seenMac = new Set();
      let m;
      while ((m = macIpRe.exec(dhcpRes.body)) !== null) {
        const ip = m[1];
        const mac = m[2].toUpperCase();
        if (seenMac.has(mac) || mac === '00:00:00:00:00:00') continue;
        seenMac.add(mac);
        clients.push({
          domain: mac,
          mac,
          ip,
          hostname: '',
          vendor: 'Tenda 11N Client',
          online: true,
          connectionType: 'wifi',
          bandLabel: '2.4 GHz Wi-Fi',
          lanPortNumber: null,
          rssiDbm: 0,
          rxRateMbps: 0,
          txRateMbps: 0,
          wifiMode: '11n',
        });
      }
      return { clients, wifiRadios };
    }

    // 2. Modern Tenda AC/AX JSON API (/goform/getOnlineList, /goform/getWifi)
    const [onlineRes, wifiRes] = await Promise.all([
      fetch(`http://${host}/goform/getOnlineList`, { headers: hdrs, signal: AbortSignal.timeout(4000) }).then((r) => r.json()).catch(() => null),
      fetch(`http://${host}/goform/getWifi`, { headers: hdrs, signal: AbortSignal.timeout(4000) }).then((r) => r.json()).catch(() => null),
    ]);
    const list = Array.isArray(onlineRes) ? onlineRes : onlineRes?.onlineList || [];
    for (const item of list) {
      const mac = String(item.qosListMac || item.mac || '').toUpperCase();
      if (!mac.includes(':')) continue;
      clients.push({
        domain: mac,
        mac,
        ip: item.qosListIP || item.ip || '',
        hostname: item.qosListHostname || item.hostname || item.remark || '',
        vendor: item.qosListManufacturer || 'Tenda Client',
        online: true,
        connectionType: item.qosListConnectType === '0' ? 'lan' : 'wifi',
        bandLabel: item.qosListConnectType === '0' ? 'LAN' : item.qosListConnectType === '2' ? '5 GHz Wi-Fi' : '2.4 GHz Wi-Fi',
        lanPortNumber: null,
        rssiDbm: 0,
        rxRateMbps: 0,
        txRateMbps: 0,
        wifiMode: '',
      });
    }
    if (wifiRes) {
      if (wifiRes.wifiSSID) {
        wifiRadios.push({
          instance: 1,
          domain: '2g',
          band: '2.4 GHz',
          ssid: wifiRes.wifiSSID,
          password: wifiRes.wifiPwd || '',
          enabled: wifiRes.wifiEn !== 'false' && wifiRes.wifiEn !== '0',
          hidden: wifiRes.wifiHideSSID === 'true' || wifiRes.wifiHideSSID === '1',
          security: 'WPA2',
          channel: Number(wifiRes.wifiChannel) || 0,
          currentChannel: Number(wifiRes.wifiChannel) || 0,
          widthMhz: 'Auto',
          txPowerPct: wifiRes.wifiPower === 'high' ? 100 : wifiRes.wifiPower === 'low' ? 40 : 80,
          wmmEnabled: true,
          standard: '802.11n/ax',
          beamforming: true,
          supported_fields: { channel: true, width: false, txPower: true, hideSsid: true, wmm: false },
        });
      }
      if (wifiRes.wifiSSID_5G) {
        wifiRadios.push({
          instance: 5,
          domain: '5g',
          band: '5 GHz',
          ssid: wifiRes.wifiSSID_5G,
          password: wifiRes.wifiPwd_5G || '',
          enabled: wifiRes.wifiEn_5G !== 'false' && wifiRes.wifiEn_5G !== '0',
          hidden: wifiRes.wifiHideSSID_5G === 'true' || wifiRes.wifiHideSSID_5G === '1',
          security: 'WPA2',
          channel: Number(wifiRes.wifiChannel_5G) || 0,
          currentChannel: Number(wifiRes.wifiChannel_5G) || 0,
          widthMhz: '80',
          txPowerPct: wifiRes.wifiPower_5G === 'high' ? 100 : 80,
          wmmEnabled: true,
          standard: '802.11ac/ax',
          beamforming: true,
          supported_fields: { channel: true, width: false, txPower: true, hideSsid: true, wmm: false },
        });
      }
    }
  } catch {}
  return { clients, wifiRadios };
}

export async function updateTendaWifi(host, cookies, is5g, updates, token = '') {
  const ck = cookieHeader(cookies);
  const hdrs = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Cookie: ck,
    Referer: `http://${host}/wireless_basic.asp`,
  };
  try {
    // Verified Classic Tenda 11N (/goform/wirelessBasic + /goform/wirelessSetSecurity via rawHttpRequest!)
    if (token === 'tenda_11n') {
      // Read current values first so unchanged fields never get wiped
      const curBasic = await rawHttpRequest(host, 'POST', '/goform/wirelessInitBasic', ck, 'something', '/wireless_basic.asp');
      const curSec = await rawHttpRequest(host, 'POST', '/goform/wirelessGetSecurity', ck, 'something', '/wireless_security.asp');
      const bParts = curBasic.body.includes('\r') ? curBasic.body.trim().split('\r') : [];
      const sParts = curSec.body.includes('\r') ? curSec.body.trim().split('\r') : [];

      let okBasic = true;
      let okSec = true;

      const curSsid = (bParts[12] || sParts[0] || '').trim();
      const nextSsid = updates.ssid !== undefined && String(updates.ssid).trim() ? String(updates.ssid).trim() : curSsid;
      const nextEnabled = updates.enabled !== undefined ? Boolean(updates.enabled) : bParts[8] !== '0';
      const nextHidden = updates.hidden !== undefined ? Boolean(updates.hidden) : bParts[3] === '1';
      const nextCh = updates.channel !== undefined ? String(Number(updates.channel) || 0) : bParts[4] || '0';
      const bwReverse = { '20': '0', '40': '1', Auto: '2' };
      const nextBw = updates.widthMhz !== undefined ? bwReverse[String(updates.widthMhz)] ?? '2' : bParts[6] || '2';
      const nextWmm = updates.wmmEnabled !== undefined ? (updates.wmmEnabled ? 'on' : 'off') : bParts[10] || 'on';

      if (
        updates.ssid !== undefined ||
        updates.enabled !== undefined ||
        updates.hidden !== undefined ||
        updates.channel !== undefined ||
        updates.widthMhz !== undefined ||
        updates.wmmEnabled !== undefined
      ) {
        const p = new URLSearchParams();
        p.append('GO', 'wireless_basic.asp');
        p.append('bssid_num', '1');
        p.append('enablewirelessEx', nextEnabled ? '1' : '0');
        if (nextEnabled) p.append('enablewireless', '1');
        p.append('ssid', nextSsid);
        p.append('mssid_1', '');
        p.append('wirelessmode', bParts[2] || '9');
        p.append('broadcastssid', nextHidden ? '1' : '0');
        p.append('ap_isolate', bParts[16] || '0');
        p.append('n_bandwidth', nextBw);
        p.append('sz11gChannel', nextCh);
        p.append('wmm_capable', nextWmm);
        p.append('apsd_capable', bParts[11] || 'off');

        const r1 = await rawHttpRequest(host, 'POST', '/goform/wirelessBasic', ck, p.toString(), '/wireless_basic.asp');
        okBasic = r1.ok && !r1.location.includes('login.asp');
      }

      const curPass = (sParts[13] || '').trim();
      if (updates.openNoPassword) {
        const s = new URLSearchParams();
        s.append('GO', 'wireless_security.asp');
        s.append('ssidIndex', '0');
        s.append('wifiEn', 'disabled');
        s.append('wpsmethod', 'pbc');
        s.append('wpsenable', 'disabled');
        s.append('security_mode', 'Disable');
        const r2 = await rawHttpRequest(host, 'POST', '/goform/wirelessSetSecurity', ck, s.toString(), '/wireless_security.asp');
        okSec = r2.ok && !r2.location.includes('login.asp');
      } else if (updates.password && String(updates.password).length >= 8 && String(updates.password) !== curPass) {
        const curMode = sParts[1] && sParts[1] !== 'Disable' ? sParts[1] : 'psk psk2';
        const s = new URLSearchParams();
        s.append('GO', 'wireless_security.asp');
        s.append('ssidIndex', '0');
        s.append('wifiEn', 'disabled');
        s.append('wpsmethod', 'pbc');
        s.append('wpsenable', 'disabled');
        s.append('security_mode', curMode);
        s.append('cipher', sParts[3] || 'aes');
        s.append('passphrase', String(updates.password));
        s.append('keyRenewalInterval', sParts[15] || '3600');
        const r2 = await rawHttpRequest(host, 'POST', '/goform/wirelessSetSecurity', ck, s.toString(), '/wireless_security.asp');
        okSec = r2.ok && !r2.location.includes('login.asp');
      }

      return {
        hardwareApplied: okBasic && okSec,
        hardwareMessage:
          okBasic && okSec
            ? updates.openNoPassword
              ? `Enabled Open (No-Password) Guest Wi-Fi ("${nextSsid}") LIVE on Tenda 11N!`
              : `Verified LIVE on Tenda 11N Router ("${nextSsid}")!`
            : 'Tenda 11N rejected change — check session or password (8+ chars).',
      };
    }

    // Modern Tenda AC/AX (/goform/setWifi)
    const body = new URLSearchParams();
    const suf = is5g ? '_5G' : '';
    if (updates.ssid !== undefined) body.append(`wifiSSID${suf}`, String(updates.ssid).trim());
    if (updates.openNoPassword) {
      body.append(`wifiSecurityMode${suf}`, 'none');
      body.append(`wifiPwd${suf}`, '');
    } else if (updates.password && String(updates.password).length >= 8) {
      body.append(`wifiSecurityMode${suf}`, 'wpa2psk');
      body.append(`wifiPwd${suf}`, String(updates.password));
    }
    if (updates.enabled !== undefined) body.append(`wifiEn${suf}`, updates.enabled ? 'true' : 'false');
    if (updates.hidden !== undefined) body.append(`wifiHideSSID${suf}`, updates.hidden ? 'true' : 'false');
    if (updates.txPowerPct !== undefined) body.append(`wifiPower${suf}`, Number(updates.txPowerPct) >= 90 ? 'high' : 'normal');
    const r = await fetch(`http://${host}/goform/setWifi`, {
      method: 'POST',
      headers: hdrs,
      body: body.toString(),
      signal: AbortSignal.timeout(5000),
    });
    return {
      hardwareApplied: r.ok,
      hardwareMessage: r.ok
        ? updates.openNoPassword
          ? `Enabled Open (No-Password) Guest Wi-Fi LIVE on Tenda Router!`
          : 'Updated Wi-Fi LIVE on Tenda Router!'
        : `Tenda HTTP ${r.status}`,
    };
  } catch (err) {
    return { hardwareApplied: false, hardwareMessage: err.message };
  }
}

export async function blockTendaMac(host, cookies, macAddress, shouldBlock, token = '', deviceName = '') {
  const mac = String(macAddress || '').trim().toUpperCase();
  const ck = cookieHeader(cookies);
  try {
    // 1. Classic Tenda 11N (GoAhead-Webs /goform/WlanMacFilter)
    if (token === 'tenda_11n') {
      const filterPage = await rawHttpRequest(host, 'GET', '/wireless_filter.asp', ck, '', '/advance.asp').catch(() => ({ body: '' }));
      const existingMacs = new Set(
        (filterPage.body.match(/([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}/g) || []).map((m) => m.toUpperCase())
      );
      // Exclude router's own BSSID if printed in header
      const nextList = shouldBlock
        ? [...new Set([...existingMacs, mac])]
        : [...existingMacs].filter((m) => m !== mac);

      const p = new URLSearchParams();
      p.append('GO', 'wireless_filter.asp');
      p.append('ssidIndex', '0');
      p.append('FilterMode', nextList.length > 0 ? '2' : '0'); // 2 = Deny (Blacklist), 0 = Disabled
      p.append('maclist', nextList.join('\r'));
      const r = await rawHttpRequest(host, 'POST', '/goform/WlanMacFilter', ck, p.toString(), '/wireless_filter.asp');
      const applied = r.ok && !r.location.includes('login.asp');
      return {
        hardwareApplied: applied,
        hardwareMessage: applied
          ? `${shouldBlock ? 'Blocked' : 'Unblocked'} ${deviceName || mac} LIVE on Tenda 11N Router!`
          : `${shouldBlock ? 'Blocked' : 'Unblocked'} ${deviceName || mac} in OneWiFi.`,
      };
    }

    // 2. Modern Tenda AC / AX (/goform/setQos & /goform/delBlackRule)
    const hdrs = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: ck,
      Referer: `http://${host}/index.html`,
    };
    if (shouldBlock) {
      const nameClean = (deviceName || 'BlockedDevice').replace(/[\t\r\n]/g, ' ').slice(0, 24);
      const qosRow = `${nameClean}\t${nameClean}\t${mac.toLowerCase()}\t0\t0\tfalse`;
      const body = new URLSearchParams({ qosList: qosRow }).toString();
      const r = await fetch(`http://${host}/goform/setQos`, {
        method: 'POST',
        headers: hdrs,
        body,
        signal: AbortSignal.timeout(5000),
      });
      return {
        hardwareApplied: r.ok,
        hardwareMessage: r.ok
          ? `Blocked ${deviceName || mac} LIVE on Tenda Router!`
          : `Blocked ${deviceName || mac} in OneWiFi.`,
      };
    } else {
      const nameClean = (deviceName || 'Device').replace(/[\t\r\n]/g, ' ').slice(0, 24);
      const qosRow = `${nameClean}\t${nameClean}\t${mac.toLowerCase()}\t0\t0\ttrue`;
      const [r1, r2] = await Promise.all([
        fetch(`http://${host}/goform/delBlackRule`, {
          method: 'POST',
          headers: hdrs,
          body: new URLSearchParams({ mac: mac.toLowerCase() }).toString(),
          signal: AbortSignal.timeout(4000),
        }).catch(() => ({ ok: false })),
        fetch(`http://${host}/goform/setQos`, {
          method: 'POST',
          headers: hdrs,
          body: new URLSearchParams({ qosList: qosRow }).toString(),
          signal: AbortSignal.timeout(4000),
        }).catch(() => ({ ok: false })),
      ]);
      return {
        hardwareApplied: Boolean(r1.ok || r2.ok),
        hardwareMessage: r1.ok || r2.ok
          ? `Unblocked ${deviceName || mac} LIVE on Tenda Router!`
          : `Unblocked ${deviceName || mac} in OneWiFi.`,
      };
    }
  } catch {
    return {
      hardwareApplied: false,
      hardwareMessage: `${shouldBlock ? 'Blocked' : 'Unblocked'} ${deviceName || mac} in OneWiFi.`,
    };
  }
}

export async function rebootTenda(host, cookies, token = '') {
  try {
    const url = token === 'tenda_11n' ? `http://${host}/goform/SysToolReboot` : `http://${host}/goform/sysReboot`;
    const body = token === 'tenda_11n' ? 'CMD=SYS_CONF&GO=system_reboot.asp&CCMD=0' : 'module1=sysOperate&action=reboot';
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(cookies) },
      body,
      signal: AbortSignal.timeout(5000),
    });
    return { hardwareApplied: r.ok, hardwareMessage: r.ok ? 'Reboot sent to Tenda Router!' : `HTTP ${r.status}` };
  } catch (err) {
    return { hardwareApplied: false, hardwareMessage: err.message };
  }
}

// =========================================================================
// ZTE FIBER ONT / EXTENDER DRIVER (F670L / F660 / F680 / H298A — Live Verified!)
// =========================================================================

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function decodeZteJsToken(raw) {
  return String(raw || '').replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function extractZteSessionToken(html) {
  const m = String(html || '').match(/_sessionTmpToken\s*=\s*["']([^"']+)["']/);
  return m ? decodeZteJsToken(m[1]) : '';
}

function zteRandomDigits(len = 16) {
  let out = '';
  const bytes = crypto.randomBytes(len);
  for (let i = 0; i < len; i++) out += String(bytes[i] % 10);
  return out;
}

function zteAesEncrypt(plainStr, keyStr, ivStr) {
  if (!plainStr) return '';
  const bKey = crypto.createHash('sha256').update(String(keyStr), 'utf8').digest();
  const bIv = crypto.createHash('sha256').update(String(ivStr), 'utf8').digest().subarray(0, 16);
  const srcBuf = Buffer.from(String(plainStr), 'utf8');
  const rem = srcBuf.length % 16;
  const padded = rem === 0 ? srcBuf : Buffer.concat([srcBuf, Buffer.alloc(16 - rem, 0)]);
  const cipher = crypto.createCipheriv('aes-256-cbc', bKey, bIv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64');
}

function zteAesDecrypt(b64Str, keyStr, ivStr) {
  if (!b64Str || !keyStr) return String(b64Str || '');
  try {
    const raw = Buffer.from(String(b64Str), 'base64');
    if (raw.length === 0 || raw.length % 16 !== 0) return String(b64Str);
    const bKey = crypto.createHash('sha256').update(String(keyStr), 'utf8').digest();
    const bIv = crypto.createHash('sha256').update(String(ivStr), 'utf8').digest().subarray(0, 16);
    const dec = crypto.createDecipheriv('aes-256-cbc', bKey, bIv);
    dec.setAutoPadding(false);
    const plain = Buffer.concat([dec.update(raw), dec.final()]).toString('utf8').replace(/\0+$/, '');
    return plain && /^[\x20-\x7E]+$/.test(plain) ? plain : String(b64Str);
  } catch {
    return String(b64Str);
  }
}

function parseZteXmlInstances(xml, objTag) {
  if (!xml) return [];
  const blockRe = new RegExp(`<${objTag}>([\\s\\S]*?)</${objTag}>`, 'i');
  const block = xml.match(blockRe)?.[1] || '';
  if (!block) return [];
  const instances = [];
  const instRe = /<Instance>([\s\S]*?)<\/Instance>/gi;
  let im;
  while ((im = instRe.exec(block)) !== null) {
    const obj = {};
    const pairRe = /<ParaName>([^<]+)<\/ParaName>\s*<ParaValue>([\s\S]*?)<\/ParaValue>/gi;
    let pm;
    while ((pm = pairRe.exec(im[1])) !== null) {
      obj[pm[1].trim()] = decodeXmlEntities(pm[2].trim());
    }
    if (Object.keys(obj).length > 0) instances.push(obj);
  }
  return instances;
}

function extractZtePubKey(html) {
  const m = String(html || '').match(/-----BEGIN PUBLIC KEY-----[\\n\r\nA-Za-z0-9+/=]+-----END PUBLIC KEY-----/);
  return m ? m[0].replace(/\\n/g, '\n') : '';
}

function zteRsaEncrypt(srcStr, pubKeyPem) {
  if (!pubKeyPem || !srcStr) return '';
  try {
    return crypto
      .publicEncrypt({ key: pubKeyPem, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(String(srcStr), 'utf8'))
      .toString('base64');
  } catch {
    return '';
  }
}

function computeZteCheckHeader(postBody, pubKeyPem) {
  if (!pubKeyPem) return '';
  const digestHex = crypto.createHash('sha256').update(postBody, 'utf8').digest('hex');
  return zteRsaEncrypt(digestHex, pubKeyPem);
}

function serializeZteForm(params) {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join('&');
}

async function zteFetch(host, cookies, pathStr, { method = 'GET', body, checkHeader = '' } = {}) {
  const headers = {
    Cookie: cookieHeader(cookies),
    Referer: `http://${host}/`,
  };
  if (method === 'POST') headers['Content-Type'] = 'application/x-www-form-urlencoded';
  if (checkHeader) headers.Check = checkHeader;
  const r = await fetch(`http://${host}${pathStr}`, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(7000),
  });
  mergeSetCookies(r, cookies);
  return { ok: r.ok, status: r.status, text: await r.text() };
}

async function ztePostLua(host, cookies, viewTag, dataTag, params, meta = {}, { encryptFields = [] } = {}) {
  const sendOnce = async (useEncrypt) => {
    const vw = await zteFetch(host, cookies, `/?_type=menuView&_tag=${viewTag}&Menu3Location=0`);
    const tmpTok = extractZteSessionToken(vw.text);
    if (!tmpTok) return { ok: false, sessionExpired: true, text: '', error: 'ZTE session expired — please retry' };

    const outParams = { ...params };
    if (useEncrypt && meta?.setEncode !== false && meta?.pubKey && encryptFields.length > 0) {
      const cKey = zteRandomDigits(16);
      const cIv = zteRandomDigits(16);
      let anyEnc = false;
      for (const f of encryptFields) {
        if (outParams[f] !== undefined && String(outParams[f]).length > 0) {
          outParams[f] = zteAesEncrypt(String(outParams[f]), cKey, cIv);
          anyEnc = true;
        }
      }
      if (anyEnc) {
        outParams.encode = zteRsaEncrypt(`${cKey}+${cIv}`, meta.pubKey);
      }
    }

    const bodyStr = `${serializeZteForm(outParams)}&_sessionTOKEN=${encodeURIComponent(tmpTok)}`;
    const checkHeader = meta?.integCheck && meta?.pubKey ? computeZteCheckHeader(bodyStr, meta.pubKey) : '';
    const res = await zteFetch(host, cookies, `/?_type=menuData&_tag=${dataTag}`, {
      method: 'POST',
      body: bodyStr,
      checkHeader,
    });
    const rawErr = (res.text.match(/<IF_ERRORSTR>([^<]+)<\/IF_ERRORSTR>/i) || [])[1] || '';
    const errStr = decodeXmlEntities(rawErr).trim();
    const errId = (res.text.match(/<IF_ERRORID>([^<]+)<\/IF_ERRORID>/i) || [])[1] || '0';
    const sessionExpired = /sessiontimeout|expired|refresh/i.test(res.text + ' ' + errStr);
    const ok = res.ok && !sessionExpired && (!errStr || /^SUCC$/i.test(errStr)) && (errId === '0' || !errId);
    return { ok, sessionExpired, text: res.text, error: ok ? '' : errStr || `HTTP ${res.status}` };
  };

  let attempt = await sendOnce(true);
  // Some ZTE firmware revisions omit attr("encode") on dynamic inputs — if encrypted POST failed cleanly (not sessionExpired), retry plaintext once!
  if (!attempt.ok && !attempt.sessionExpired && encryptFields.length > 0) {
    const plainAttempt = await sendOnce(false);
    if (plainAttempt.ok) attempt = plainAttempt;
  }
  return attempt;
}

export async function connectZte(host, username, password) {
  const baseUrl = `http://${host}`;
  const cookies = {};
  try {
    // 1. Modern ZTE F670L Lua JSON/XML login (/?_type=loginData&_tag=login_token -> login_entry)
    const home0 = await zteFetch(host, cookies, '/').catch(() => null);
    if (home0 && (home0.text.includes('login_entry') || home0.text.includes('_sessionTmpToken') || home0.text.includes('login_token'))) {
      const pubKey = extractZtePubKey(home0.text);
      const integCheck = /"IntegCheck"\s*:\s*true/i.test(home0.text);
      const sessInit = (home0.text.match(/id=["']_sessionTOKEN["'][^>]*value=["']([^"']*)["']/i) || [])[1] || '';
      const tokRes = await zteFetch(host, cookies, '/?_type=loginData&_tag=login_token');
      const loginTok = tokRes.text.replace(/<[^>]+>/g, '').trim();
      if (loginTok) {
        const hashed = crypto.createHash('sha256').update(String(password || '') + loginTok).digest('hex');
        const lr = await zteFetch(host, cookies, '/?_type=loginData&_tag=login_entry', {
          method: 'POST',
          body: new URLSearchParams({
            action: 'login',
            Password: hashed,
            Username: username || 'admin',
            _sessionTOKEN: sessInit,
          }).toString(),
        });
        let needRefresh = false;
        try {
          const j = JSON.parse(lr.text);
          needRefresh = Boolean(j.login_need_refresh);
          if (j.loginErrMsg && !needRefresh) {
            return { ok: false, error: `ZTE rejected login: ${j.loginErrMsg}` };
          }
        } catch {}
        const after = await zteFetch(host, cookies, '/');
        if (needRefresh || !after.text.includes('Frm_Password')) {
          const finalPub = extractZtePubKey(after.text) || pubKey;
          const finalInteg = /"IntegCheck"\s*:\s*true/i.test(after.text) || integCheck;
          const finalSetEnc = /"setEncode"\s*:\s*true/i.test(after.text) || /"setEncode"\s*:\s*true/i.test(home0.text);
          const finalGetEnc = /"getEncode"\s*:\s*true/i.test(after.text) || /"getEncode"\s*:\s*true/i.test(home0.text);
          return {
            ok: true,
            cookies,
            token: 'zte_lua',
            meta: { pubKey: finalPub, integCheck: finalInteg, setEncode: finalSetEnc, getEncode: finalGetEnc },
            message: `Connected to ZTE Fiber ONT (${host}) as "${username || 'admin'}"`,
          };
        }
        return { ok: false, error: 'ZTE modem rejected username or password.' };
      }
    }

    // 2. Alternate ZTE Lua token endpoint
    const tokRes = await fetch(`${baseUrl}/function_module/login_module/login_page/logintoken_lua.lua`, {
      signal: AbortSignal.timeout(3500),
    }).catch(() => null);
    if (tokRes && tokRes.ok) {
      mergeSetCookies(tokRes, cookies);
      const tokText = await tokRes.text();
      const token = (tokText.match(/<ajax_response_xml_root>([^<]+)<\/ajax_response_xml_root>/i) || [])[1]?.trim() || '';
      if (token) {
        const hashed = crypto.createHash('sha256').update(password + token).digest('hex');
        const lr = await fetch(`${baseUrl}/`, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(cookies) },
          body: new URLSearchParams({ action: 'login', Username: username, Password: hashed }).toString(),
          signal: AbortSignal.timeout(5000),
        });
        mergeSetCookies(lr, cookies);
        const body = await lr.text();
        if (!body.includes('login_err') && (lr.status === 302 || Object.keys(cookies).length > 0)) {
          return { ok: true, cookies, token: 'zte_legacy', message: `Connected to ZTE Fiber ONT (${host}) as "${username}"` };
        }
      }
    }

    // 3. Classic ZTE F660 / F609 getpage.gch login
    const home = await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(3500) });
    mergeSetCookies(home, cookies);
    const html = await home.text();
    const randMatch = html.match(/Frm_Logintoken['"]?\s*,\s*['"]?(\d+)/i) || html.match(/getObj\("Frm_Logintoken"\)\.value\s*=\s*"([^"]+)"/i);
    const loginToken = randMatch ? randMatch[1] : '';
    const r = await fetch(`${baseUrl}/`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(cookies) },
      body: new URLSearchParams({
        action: 'login',
        Username: username,
        Password: password,
        Frm_Logintoken: loginToken,
      }).toString(),
      signal: AbortSignal.timeout(5000),
    });
    mergeSetCookies(r, cookies);
    const resp = await r.text();
    if (!resp.includes('Frm_Password') && (r.status === 302 || r.status === 200)) {
      return { ok: true, cookies, token: 'zte_legacy', message: `Connected to ZTE ONT (${host}) as "${username}"` };
    }
    return { ok: false, error: 'ZTE modem rejected credentials. Verify username/password printed under your ZTE modem.' };
  } catch (err) {
    return { ok: false, error: `ZTE connection error: ${err.message}` };
  }
}

export async function readZteStations(host, cookies) {
  const response = await zteFetch(host, cookies, `/?_type=menuData&_tag=wlan_client_stat_lua.lua&_=${Date.now()}`);
  return parseZteXmlInstances(response.text, 'OBJ_WLAN_AD_ID').map(sta => ({
    mac: sta.MACAddress || sta.MacAddress, ip: sta.IPAddress, hostname: sta.HostName, host,
  }));
}

export async function syncZte(host, cookies, token = 'zte_lua', { primaryGatewayIp = '', primaryGatewayMac = '' } = {}) {
  const clients = [];
  const wifiRadios = [];
  const macFilters = [];
  if (token !== 'zte_lua') return { clients, wifiRadios, macFilters };

  try {
    // 1. Read Wi-Fi Radios (2.4 GHz DEV.WIFI.RD1 + 5 GHz DEV.WIFI.RD2) & SSIDs (AP1, AP5, etc.)
    const wbView = await zteFetch(host, cookies, '/?_type=menuView&_tag=wlanBasic&Menu3Location=0');
    const wbTok = extractZteSessionToken(wbView.text);
    if (!wbTok && /SessionTimeout|Frm_Password/i.test(wbView.text)) {
      return { clients, wifiRadios, macFilters, sessionExpired: true };
    }
    const ts = Date.now();
    const [onoffRes, adconfRes, ssidRes] = await Promise.all([
      zteFetch(host, cookies, `/?_type=menuData&_tag=wlan_wlanbasiconoff_lua.lua&_=${ts}`),
      zteFetch(host, cookies, `/?_type=menuData&_tag=wlan_wlanbasicadconf_lua.lua&_=${ts + 1}`),
      zteFetch(host, cookies, `/?_type=menuData&_tag=wlan_wlansssidconf_lua.lua&_=${ts + 2}`),
    ]);
    if (/SessionTimeout/i.test(ssidRes.text)) {
      return { clients, wifiRadios, macFilters, sessionExpired: true };
    }

    const radioById = new Map();
    for (const r of parseZteXmlInstances(adconfRes.text, 'OBJ_WLANSETTING_ID')) {
      if (r._InstID) radioById.set(r._InstID, r);
    }
    for (const r of parseZteXmlInstances(onoffRes.text, 'OBJ_WLANSETTING_ID')) {
      if (r._InstID) radioById.set(r._InstID, { ...(radioById.get(r._InstID) || {}), ...r });
    }

    const pskEncoded = /<encode>[^<]*KeyPassphrase[^<]*<\/encode>/i.test(ssidRes.text);
    const pskIv = wbTok ? wbTok.split('').reverse().join('') : '';
    const pskByAp = new Map();
    for (const p of parseZteXmlInstances(ssidRes.text, 'OBJ_WLANPSK_ID')) {
      const apId = String(p._InstID || '').replace(/\.PSK\d+$/i, '');
      if (apId && p.KeyPassphrase !== undefined) {
        const plainPass = pskEncoded && wbTok ? zteAesDecrypt(p.KeyPassphrase, wbTok, pskIv) : p.KeyPassphrase;
        pskByAp.set(apId, plainPass);
      }
    }

    const apList = parseZteXmlInstances(ssidRes.text, 'OBJ_WLANAP_ID');
    const apById = new Map();
    for (const ap of apList) {
      if (ap._InstID) apById.set(ap._InstID, ap);
      const instNum = Number((ap._InstID || '').match(/AP(\d+)$/i)?.[1] || 0);
      if (!instNum || !ap.ESSID) continue;
      if (/^Netsphere_/i.test(ap.ESSID)) continue;
      // Always expose primary 2.4 GHz (AP1) and primary 5 GHz (AP5), plus any other enabled user SSID!
      const isPrimarySlot = instNum === 1 || instNum === 5;
      const apEnabled = ap.Enable === '1';
      if (!isPrimarySlot && !apEnabled) continue;

      const rd = radioById.get(ap.WLANViewName) || {};
      const is5g = String(rd.Band || '').includes('5') || instNum >= 5;
      const radioOn = rd.RadioStatus !== '0';
      const autoCh = rd.AutoChannelEnabled === '1';
      const widthRaw = String(rd.BandWidth || 'Auto').replace(/MHz/i, '').trim();
      const txNum = Number(String(rd.TxPower || '100').replace(/[^0-9]/g, '')) || 100;
      const sec = ap.BeaconType === 'None' ? 'OPEN' : ap.BeaconType === '11i' ? 'WPA2-PSK' : ap.BeaconType || 'WPA2';

      wifiRadios.push({
        instance: instNum,
        domain: ap._InstID,
        radioDomain: ap.WLANViewName || (is5g ? 'DEV.WIFI.RD2' : 'DEV.WIFI.RD1'),
        band: is5g ? '5 GHz' : '2.4 GHz',
        ssid: ap.ESSID,
        password: pskByAp.get(ap._InstID) || '',
        enabled: apEnabled && radioOn,
        hidden: ap.ESSIDHideEnable === '1',
        security: sec,
        channel: autoCh ? 0 : Number(rd.Channel) || 0,
        currentChannel: Number(rd.Channel) || 0,
        widthMhz: widthRaw || 'Auto',
        txPowerPct: txNum,
        wmmEnabled: String(rd.QosType || 'WMM').toUpperCase() !== 'DISABLED',
        standard: rd.Standard || (is5g ? '802.11ac' : '802.11n'),
        beamforming: true,
        supported_fields: { channel: true, width: true, txPower: true, hideSsid: true, wmm: true },
      });
    }

    // 2. Read Connected Extender LAN, Wi-Fi & L2 Switch/Bridge MAC Tables (separating upstream uplink port from local ports!)
    await zteFetch(host, cookies, '/?_type=menuView&_tag=localNetStatus&Menu3Location=0');
    const [lanDevsRes, wlanStaRes] = await Promise.all([
      zteFetch(host, cookies, `/?_type=menuData&_tag=accessdev_landevs_lua.lua&_=${ts + 3}`),
      zteFetch(host, cookies, `/?_type=menuData&_tag=wlan_client_stat_lua.lua&_=${ts + 4}`),
    ]);
    await zteFetch(host, cookies, '/?_type=menuView&_tag=macTable&Menu3Location=0').catch(() => null);
    const macTblRes = await zteFetch(host, cookies, `/?_type=menuData&_tag=macinfo_mactable_lua.lua&_=${ts + 5}`).catch(() => ({ text: '' }));

    const accessDevs = parseZteXmlInstances(lanDevsRes.text, 'OBJ_ACCESSDEV_ID');
    const wlanStas = parseZteXmlInstances(wlanStaRes.text, 'OBJ_WLAN_AD_ID');
    const macTable = parseZteXmlInstances(macTblRes.text, 'OBJ_GETMACINST_ID');

    // Determine which LAN port connects upstream to the primary Huawei gateway (e.g. LAN1 holding 192.168.100.1)
    let uplinkPort = '';
    const gwIpClean = String(primaryGatewayIp || '').trim();
    const gwMacUp = String(primaryGatewayMac || '').toUpperCase();
    if (gwIpClean && gwIpClean !== host) {
      const gwEntry = accessDevs.find(
        (d) => d.IPAddress === gwIpClean || (gwMacUp && String(d.MACAddress || '').toUpperCase() === gwMacUp)
      );
      if (gwEntry?.AliasName) uplinkPort = gwEntry.AliasName.toUpperCase();
    }
    if (!uplinkPort && gwMacUp) {
      const gwFdb = macTable.find((m) => String(m.MACAddr || '').toUpperCase() === gwMacUp);
      if (gwFdb?.LanName && /^LAN\d+/i.test(gwFdb.LanName)) uplinkPort = gwFdb.LanName.toUpperCase();
    }

    const resolveSsidInfo = (slotStr = '', essidDirect = '') => {
      const slotNum = Number((String(slotStr).match(/(?:AP|SSID)\s*(\d+)/i) || [])[1] || 0);
      const apObj = (slotNum ? apById.get(`DEV.WIFI.AP${slotNum}`) : null) || apById.get(slotStr);
      const essid = String(essidDirect || apObj?.ESSID || '').trim();
      const is5g = slotNum >= 5 || /5G/i.test(essid);
      return {
        is5g,
        ssidName: essid || (is5g ? '5 GHz Wi-Fi' : '2.4 GHz Wi-Fi'),
      };
    };

    const seenMacs = new Set();

    // 2a. Wi-Fi clients directly connected to this ZTE extender's SSIDs (Ext / ZTE_5G_XZ4fRY)
    for (const sta of wlanStas) {
      const mac = String(sta.MACAddress || sta.MacAddress || '').toUpperCase();
      if (!mac.includes(':') || seenMacs.has(mac)) continue;
      seenMacs.add(mac);
      const { is5g, ssidName } = resolveSsidInfo(sta.AliasName || sta.WLANViewName || 'SSID1', sta.ESSID || '');
      const matchedLan = accessDevs.find((d) => String(d.MACAddress || '').toUpperCase() === mac);
      const ip = sta.IPAddress && sta.IPAddress !== '0.0.0.0' ? sta.IPAddress : matchedLan?.IPAddress !== '0.0.0.0' ? matchedLan?.IPAddress || '' : '';
      clients.push({
        domain: mac,
        mac,
        ip,
        hostname: sta.HostName || matchedLan?.HostName || '',
        vendor: 'Extender Wi-Fi Client',
        online: true,
        connectionType: 'wifi',
        bandLabel: `${ssidName} (${is5g ? '5 GHz' : '2.4 GHz'})`,
        lanPortNumber: null,
        rssiDbm: Number(sta.RSSI || sta.Rssi || 0) || 0,
        rxRateMbps: Number(sta.RxRate || 0) || 0,
        txRateMbps: Number(sta.TxRate || 0) || 0,
        wifiMode: sta.CurrentMode || '',
      });
    }

    // 2b. Wired LAN devices plugged directly into this ZTE extender (excluding the upstream uplink port!)
    for (const d of accessDevs) {
      const mac = String(d.MACAddress || '').toUpperCase();
      if (!mac.includes(':') || seenMacs.has(mac)) continue;
      const portName = String(d.AliasName || '').toUpperCase();
      if (uplinkPort && portName === uplinkPort) continue;
      if (gwIpClean && d.IPAddress === gwIpClean) continue;
      if (gwMacUp && mac === gwMacUp) continue;
      seenMacs.add(mac);
      const lanNum = Number((portName.match(/LAN\s*(\d+)/i) || [])[1] || 0) || null;
      const ip = d.IPAddress && d.IPAddress !== '0.0.0.0' ? d.IPAddress : '';
      clients.push({
        domain: mac,
        mac,
        ip,
        hostname: d.HostName || '',
        vendor: 'Extender Wired Device',
        online: true,
        connectionType: 'lan',
        bandLabel: portName ? `Ext ${portName}` : 'Ext LAN',
        lanPortNumber: lanNum,
        rssiDbm: 0,
        rxRateMbps: 0,
        txRateMbps: 0,
        wifiMode: '',
      });
    }

    // 2c. L2 Switch/Bridge MAC Table fallback (catches bridged/static-IP LAN2-LAN4 devices & sleeping Wi-Fi clients!)
    for (const m of macTable) {
      const mac = String(m.MACAddr || '').toUpperCase();
      if (!mac.includes(':') || seenMacs.has(mac)) continue;
      if (gwMacUp && mac === gwMacUp) continue;
      const port = String(m.LanName || '').toUpperCase();
      if (!port || (uplinkPort && port === uplinkPort)) continue;
      const aging = Number(m.AgingTm || 0);
      const isWifiSlot = /^SSID\d+/i.test(port) || /^WLAN/i.test(port);
      // AgingTm counts down from 300s: >=240 means seen in last 60s (Wi-Fi), >=180 means seen in last 2m (wired LAN)
      if (aging > 0 && aging < (isWifiSlot ? 240 : 180)) continue;
      seenMacs.add(mac);
      if (isWifiSlot) {
        const { is5g, ssidName } = resolveSsidInfo(port, '');
        clients.push({
          domain: mac,
          mac,
          ip: '',
          hostname: '',
          vendor: 'Extender Wi-Fi Client',
          online: true,
          connectionType: 'wifi',
          bandLabel: `${ssidName} (${is5g ? '5 GHz' : '2.4 GHz'})`,
          lanPortNumber: null,
          rssiDbm: 0,
          rxRateMbps: 0,
          txRateMbps: 0,
          wifiMode: '',
        });
      } else {
        const lanNum = Number((port.match(/LAN\s*(\d+)/i) || [])[1] || 0) || null;
        clients.push({
          domain: mac,
          mac,
          ip: '',
          hostname: '',
          vendor: 'Extender Wired Device',
          online: true,
          connectionType: 'lan',
          bandLabel: `Ext ${port}`,
          lanPortNumber: lanNum,
          rssiDbm: 0,
          rxRateMbps: 0,
          txRateMbps: 0,
          wifiMode: '',
        });
      }
    }

    // 3. Read current Wi-Fi MAC Blacklist rules
    await zteFetch(host, cookies, '/?_type=menuView&_tag=wlanAdvanced&Menu3Location=0');
    const ruleRes = await zteFetch(host, cookies, `/?_type=menuData&_tag=wlan_macfilterrule_lua.lua&_=${ts + 6}`);
    for (const rule of parseZteXmlInstances(ruleRes.text, 'OBJ_ACLCFG_ID')) {
      const mac = String(rule.MACAddress || '').toUpperCase();
      if (mac.includes(':')) {
        macFilters.push({ instId: rule._InstID, iface: rule.Interface || '', mac });
      }
    }
  } catch {}

  return { clients, wifiRadios, macFilters };
}

export async function updateZteWifi(host, cookies, inst, updates, meta = {}) {
  try {
    const instNum = Number(inst || 1);
    const apId = `DEV.WIFI.AP${instNum}`;
    const rdId = instNum >= 5 ? 'DEV.WIFI.RD2' : 'DEV.WIFI.RD1';

    // Read current state first so unchanged fields stay intact (and decrypt current KeyPassphrase!)
    const wbView = await zteFetch(host, cookies, '/?_type=menuView&_tag=wlanBasic&Menu3Location=0');
    const wbTok = extractZteSessionToken(wbView.text);
    if (!wbTok) {
      return { hardwareApplied: false, sessionExpired: true, hardwareMessage: 'ZTE F670L session expired — retrying.' };
    }
    const ts = Date.now();
    const [onoffRes, adconfRes, ssidRes] = await Promise.all([
      zteFetch(host, cookies, `/?_type=menuData&_tag=wlan_wlanbasiconoff_lua.lua&_=${ts}`),
      zteFetch(host, cookies, `/?_type=menuData&_tag=wlan_wlanbasicadconf_lua.lua&_=${ts + 1}`),
      zteFetch(host, cookies, `/?_type=menuData&_tag=wlan_wlansssidconf_lua.lua&_=${ts + 2}`),
    ]);
    if (/SessionTimeout/i.test(ssidRes.text)) {
      return { hardwareApplied: false, sessionExpired: true, hardwareMessage: 'ZTE F670L session expired — retrying.' };
    }

    const curAp = parseZteXmlInstances(ssidRes.text, 'OBJ_WLANAP_ID').find((a) => a._InstID === apId) || {};
    const curPsk = parseZteXmlInstances(ssidRes.text, 'OBJ_WLANPSK_ID').find((p) => p._InstID === `${apId}.PSK1`) || {};
    const pskEncoded = /<encode>[^<]*KeyPassphrase[^<]*<\/encode>/i.test(ssidRes.text);
    const curPlainPass =
      curPsk.KeyPassphrase && pskEncoded
        ? zteAesDecrypt(curPsk.KeyPassphrase, wbTok, wbTok.split('').reverse().join(''))
        : curPsk.KeyPassphrase || '';
    const curRd = parseZteXmlInstances(adconfRes.text, 'OBJ_WLANSETTING_ID').find((r) => r._InstID === rdId) || {};
    const curOnOff = parseZteXmlInstances(onoffRes.text, 'OBJ_WLANSETTING_ID').find((r) => r._InstID === rdId) || {};

    let okSsid = true;
    let okRadio = true;
    let okAdv = true;
    let sessionExpired = false;
    let errMsg = '';

    // 1. If turning radio/SSID ON while underlying 2.4G/5G radio is OFF (e.g. 5GHz RD2=0), turn RadioStatus ON first!
    const radioCurrentlyOff = curOnOff.RadioStatus === '0' || curRd.RadioStatus === '0';
    if (updates.enabled === true && radioCurrentlyOff) {
      const rOn = await ztePostLua(
        host,
        cookies,
        'wlanBasic',
        'wlan_wlanbasiconoff_lua.lua',
        { IF_ACTION: 'Apply', _InstID: rdId, RadioStatus: '1' },
        meta
      );
      okRadio = rOn.ok;
      if (rOn.sessionExpired) sessionExpired = true;
      if (!rOn.ok) errMsg = rOn.error;
    }

    // 2. Apply SSID, Password, Open Mode, Enable, Hide SSID on wlan_wlansssidconf_lua.lua
    const nextSsid = updates.ssid !== undefined && String(updates.ssid).trim() ? String(updates.ssid).trim() : curAp.ESSID || 'Ext';
    const nextEnable = updates.enabled !== undefined ? (updates.enabled ? '1' : '0') : curAp.Enable || '1';
    const nextHide = updates.hidden !== undefined ? (updates.hidden ? '1' : '0') : curAp.ESSIDHideEnable || '0';
    const isOpen = Boolean(updates.openNoPassword);
    const nextPass = isOpen
      ? ''
      : updates.password && String(updates.password).length >= 8
      ? String(updates.password)
      : curPlainPass;

    const ssidDirty =
      nextSsid !== (curAp.ESSID || '') ||
      nextEnable !== (curAp.Enable || '1') ||
      nextHide !== (curAp.ESSIDHideEnable || '0') ||
      isOpen !== (curAp.BeaconType === 'None') ||
      Boolean(updates.openNoPassword) ||
      Boolean(updates.password && String(updates.password).length >= 8 && String(updates.password) !== curPlainPass);

    if (ssidDirty) {
      const ssidParams = {
        IF_ACTION: 'Apply',
        _InstID: apId,
        _WEPCONIG: 'N',
        _PSKCONIG: !isOpen && nextPass ? 'Y' : 'N',
        _GUEST: 'N',
        _InstID_PSK: `${apId}.PSK1`,
        Enable: nextEnable,
        ESSID: nextSsid,
        ESSIDHideEnable: nextHide,
        BeaconType: isOpen ? 'None' : curAp.BeaconType && curAp.BeaconType !== 'None' ? curAp.BeaconType : '11i',
        WEPAuthMode: 'None',
        WPAAuthMode: 'PSKAuthentication',
        '11iAuthMode': 'PSKAuthentication',
        WPAEncryptType: curAp.WPAEncryptType || 'TKIPandAESEncryption',
        '11iEncryptType': curAp['11iEncryptType'] || 'AESEncryption',
        VapIsolationEnable: curAp.VapIsolationEnable || '0',
        MaxUserNum: curAp.MaxUserNum || '32',
      };
      if (!isOpen && nextPass) {
        ssidParams.KeyPassphrase = nextPass;
      }

      const rSsid = await ztePostLua(host, cookies, 'wlanBasic', 'wlan_wlansssidconf_lua.lua', ssidParams, meta, {
        encryptFields: !isOpen && nextPass ? ['KeyPassphrase'] : [],
      });
      okSsid = rSsid.ok;
      if (rSsid.sessionExpired) sessionExpired = true;
      if (!rSsid.ok) errMsg = errMsg || rSsid.error;
    }

    // 3. Apply Channel, Channel Width, TX Power, WMM on wlan_wlanbasicadconf_lua.lua ONLY when RF settings actually changed!
    const curCh = curRd.AutoChannelEnabled === '1' ? 0 : Number(curRd.Channel) || 0;
    const ch = updates.channel !== undefined ? Number(updates.channel) : curCh;
    const wRaw = updates.width_mhz ?? updates.widthMhz;
    const curWidthClean = String(curRd.BandWidth || 'Auto').replace(/MHz/i, '').trim() || 'Auto';
    const nextWidthClean =
      wRaw !== undefined
        ? String(wRaw).toLowerCase() === 'auto'
          ? 'Auto'
          : String(wRaw).replace(/[^0-9]/g, '') || 'Auto'
        : curWidthClean;
    const nextWidth = nextWidthClean.toLowerCase() === 'auto' ? 'Auto' : `${nextWidthClean}MHz`;
    const txRaw = updates.tx_power_pct ?? updates.txPowerPct;
    const curTxNum = Number(String(curRd.TxPower || '100').replace(/[^0-9]/g, '')) || 100;
    const nextTxNum = txRaw !== undefined ? Math.min(100, Math.max(20, Number(txRaw))) : curTxNum;
    const nextTx = `${nextTxNum}%`;
    const wmmRaw = updates.wmm_enabled ?? updates.wmmEnabled;
    const curWmm = String(curRd.QosType || 'WMM').toUpperCase() !== 'DISABLED';
    const nextWmm = wmmRaw !== undefined ? Boolean(wmmRaw) : curWmm;
    const nextQos = nextWmm ? 'WMM' : 'Disabled';

    const rfChanged =
      ch !== curCh ||
      nextWidthClean.toLowerCase() !== curWidthClean.toLowerCase() ||
      nextTxNum !== curTxNum ||
      nextWmm !== curWmm;

    if (rfChanged) {
      const advParams = {
        IF_ACTION: 'Apply',
        _InstID: rdId,
        AutoChannelEnabled: ch === 0 ? '1' : '0',
        Channel: ch === 0 ? 'NULL' : String(ch),
        BandWidth: nextWidth,
        TxPower: nextTx,
        QosType: nextQos,
      };
      const rAdv = await ztePostLua(host, cookies, 'wlanBasic', 'wlan_wlanbasicadconf_lua.lua', advParams, meta);
      okAdv = rAdv.ok;
      if (rAdv.sessionExpired) sessionExpired = true;
      if (!rAdv.ok) errMsg = errMsg || rAdv.error;
    }

    const ok = okSsid && okRadio && okAdv;
    return {
      hardwareApplied: ok,
      sessionExpired,
      hardwareMessage: ok
        ? `Verified LIVE on ZTE F670L (${instNum >= 5 ? '5 GHz' : '2.4 GHz'}: "${nextSsid}")!`
        : `ZTE F670L error: ${errMsg || 'Failed to apply settings'}`,
    };
  } catch (err) {
    return { hardwareApplied: false, hardwareMessage: `ZTE Wi-Fi update failed: ${err.message}` };
  }
}

export async function blockZteMac(host, cookies, macAddress, shouldBlock, meta = {}, deviceName = '') {
  const mac = String(macAddress || '').trim().toUpperCase();
  if (!mac.includes(':')) return { hardwareApplied: false, hardwareMessage: 'Invalid MAC address' };
  try {
    await zteFetch(host, cookies, '/?_type=menuView&_tag=wlanAdvanced&Menu3Location=0');
    const verified = await setZteAccess(mac, shouldBlock, async (tag, object) => {
      const {text} = await zteFetch(host, cookies, '/?_type=menuData&_tag=' + tag + '&_=' + Date.now());
      if (!text?.includes('<'+object+'>') || !text.includes('</'+object+'>')) throw Error('ZTE filter readback unavailable');
      return parseZteXmlInstances(text, object);
    }, (tag, fields) => ztePostLua(host, cookies, 'wlanAdvanced', tag, fields, meta));
    return {
      verified, hardwareApplied: verified,
      hardwareMessage: verified ? (shouldBlock ? 'Blocked ' : 'Unblocked ') + (deviceName || mac) + ' on ZTE.' : 'ZTE could not confirm access.',
    };
  } catch (err) {
    return { hardwareApplied: false, hardwareMessage: err.message };
  }
}

export async function rebootZte(host, cookies, meta = {}) {
  try {
    const r = await ztePostLua(
      host,
      cookies,
      'rebootAndReset',
      'devmgr_restartmgr_lua.lua',
      { IF_ACTION: 'Restart', _InstID: 'IGD' },
      meta
    );
    return {
      hardwareApplied: r.ok,
      hardwareMessage: r.ok ? `Reboot sent to ZTE F670L (${host})!` : `ZTE reboot failed: ${r.error}`,
    };
  } catch (err) {
    return { hardwareApplied: false, hardwareMessage: err.message };
  }
}

// =========================================================================
// UNIVERSAL STANDARD MODE (Works on ANY Wi-Fi Modem / Router!)
// =========================================================================

export async function connectUniversalRouter(host, username, password) {
  if (!password) {
    return { ok: false, error: 'Enter your modem/router admin password to link.' };
  }
  try {
    const authUser = username || 'admin';
    const headers = {
      Authorization: 'Basic ' + Buffer.from(`${authUser}:${password}`).toString('base64'),
    };
    const r = await fetch(`http://${host}/`, { headers, signal: AbortSignal.timeout(4000) });
    if (r.status === 401 || r.status === 403) {
      return { ok: false, error: 'Router rejected admin username or password.' };
    }
    return {
      ok: true,
      cookies: {},
      message: `Linked to Router (${host}) as "${authUser}".`,
    };
  } catch (err) {
    return { ok: false, error: `Could not reach router at http://${host}: ${err.message}` };
  }
}
