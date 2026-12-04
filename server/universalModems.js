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
  const rawTitle = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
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
    if (!model || model === 'Wi-Fi Router') model = title || 'ZTE Fiber ONT';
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
        userDelete: false,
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
          macBlock: false,
          userDelete: false,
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
        macBlock: false,
        userDelete: false,
        lanPortControl: false,
        upnpPortForward: true,
        reboot: true,
        perIpSpeedCap: true,
        wifiFields: { channel: true, width: false, txPower: true, hideSsid: true, wmm: false },
      };
    case 'zte':
      return {
        wifiEdit: false,
        wifiBoost: false,
        macBlock: false,
        userDelete: false,
        lanPortControl: false,
        upnpPortForward: true,
        reboot: true,
        perIpSpeedCap: false,
        wifiFields: { channel: false, width: false, txPower: false, hideSsid: false, wmm: false },
      };
    default:
      return {
        wifiEdit: false,
        wifiBoost: false,
        macBlock: false,
        userDelete: false,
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
    if (updates.password && String(updates.password).length >= 8) await luciRpc(host, 'uci', token, 'set', ['wireless', radioDomain, 'key', String(updates.password)]);
    if (updates.enabled !== undefined) await luciRpc(host, 'uci', token, 'set', ['wireless', radioDomain, 'disabled', updates.enabled ? '0' : '1']);
    if (updates.hidden !== undefined) await luciRpc(host, 'uci', token, 'set', ['wireless', radioDomain, 'hidden', updates.hidden ? '1' : '0']);
    await luciRpc(host, 'uci', token, 'commit', ['wireless']);
    await luciRpc(host, 'sys', token, 'call', ['wifi reload']).catch(() => {});
    return { hardwareApplied: true, hardwareMessage: 'Applied Wi-Fi settings LIVE on OpenWrt router!' };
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
      if (updates.password && String(updates.password).length >= 8 && String(updates.password) !== curPass) {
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
            ? `Verified LIVE on Tenda 11N Router ("${nextSsid}")!`
            : 'Tenda 11N rejected change — check session or password (8+ chars).',
      };
    }

    // Modern Tenda AC/AX (/goform/setWifi)
    const body = new URLSearchParams();
    const suf = is5g ? '_5G' : '';
    if (updates.ssid !== undefined) body.append(`wifiSSID${suf}`, String(updates.ssid).trim());
    if (updates.password && String(updates.password).length >= 8) body.append(`wifiPwd${suf}`, String(updates.password));
    if (updates.enabled !== undefined) body.append(`wifiEn${suf}`, updates.enabled ? 'true' : 'false');
    if (updates.hidden !== undefined) body.append(`wifiHideSSID${suf}`, updates.hidden ? 'true' : 'false');
    if (updates.txPowerPct !== undefined) body.append(`wifiPower${suf}`, Number(updates.txPowerPct) >= 90 ? 'high' : 'normal');
    const r = await fetch(`http://${host}/goform/setWifi`, {
      method: 'POST',
      headers: hdrs,
      body: body.toString(),
      signal: AbortSignal.timeout(5000),
    });
    return { hardwareApplied: r.ok, hardwareMessage: r.ok ? 'Updated Wi-Fi LIVE on Tenda Router!' : `Tenda HTTP ${r.status}` };
  } catch (err) {
    return { hardwareApplied: false, hardwareMessage: err.message };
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
// ZTE FIBER ONT DRIVER (F660 / F670L / F680 / H298A)
// =========================================================================

export async function connectZte(host, username, password) {
  const baseUrl = `http://${host}`;
  const cookies = {};
  try {
    // 1. Check modern ZTE F670L Lua JSON login token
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
          return { ok: true, cookies, message: `Connected to ZTE Fiber ONT (${host}) as "${username}"` };
        }
      }
    }

    // 2. Classic ZTE F660 / F609 getpage.gch login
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
      return { ok: true, cookies, message: `Connected to ZTE ONT (${host}) as "${username}"` };
    }
    return { ok: false, error: 'ZTE modem rejected credentials. Verify username/password printed under your ZTE modem.' };
  } catch (err) {
    return { ok: false, error: `ZTE connection error: ${err.message}` };
  }
}

// =========================================================================
// UNIVERSAL STANDARD MODE (Works on ANY Wi-Fi Modem / Router!)
// =========================================================================

export async function connectUniversalRouter(host, username, password) {
  try {
    const headers = {};
    if (username && password) {
      headers.Authorization = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64');
    }
    const r = await fetch(`http://${host}/`, { headers, signal: AbortSignal.timeout(4000) });
    if (r.status === 401) {
      return { ok: false, error: 'Router rejected HTTP Basic username/password.' };
    }
    return {
      ok: true,
      cookies: {},
      message: `Connected to Router (${host}) in Universal Mode (Live UPnP, LAN Scan, Ping & Speed active).`,
    };
  } catch (err) {
    return { ok: false, error: `Could not reach router at http://${host}: ${err.message}` };
  }
}
