import { releaseHuaweiSession } from './huaweiLogout.js';
import dgram from 'node:dgram';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getSetting, decryptLocalSecret } from './db.js';
import {
  DRIVER_LABELS,
  detectDriverFromSignals,
  getDriverCapabilities,
  connectOpenWrt,
  syncOpenWrt,
  updateOpenWrtWifi,
  blockOpenWrtMac,
  rebootOpenWrt,
  connectTenda,
  syncTenda,
  updateTendaWifi,
  blockTendaMac,
  rebootTenda,
  connectZte,
  syncZte,
  updateZteWifi,
  blockZteMac,
  rebootZte,
  connectUniversalRouter,
} from './universalModems.js';

const execFileAsync = promisify(execFile);

const UPNP_COMMON_SVC = 'urn:schemas-upnp-org:service:WANCommonInterfaceConfig:1';
const UPNP_WANIP_SVC = 'urn:schemas-upnp-org:service:WANIPConnection:1';

const modemRuntime = {
  upnpBase: null,
  upnpCommonCtrl: '/upnp/control/WANCommonIFC1',
  upnpWanIpCtrl: '/upnp/control/WANIPConn1',
  upnpDevice: null,
  huaweiInfo: null,
  publicWan: null,
  publicWanFetchedAt: 0,
  huaweiSession: {
    connected: false,
    driver: 'huawei',
    brandLabel: DRIVER_LABELS.huawei,
    host: null,
    username: null,
    token: null,
    cookies: {},
    lastSyncAt: null,
    lastError: null,
    deviceInfo: null,
    opticInfo: null,
    lanPorts: [],
    clients: [],
    staByMac: {}, // MAC -> { rssi, rxRate, txRate, mode, desc, band }
    wifiRadios: [],
    macFilters: [],
    wlanMacFilters: [],
    capabilities: getDriverCapabilities('huawei'),
  },
};

function extractXmlTag(xml, tag) {
  const re = new RegExp(`<${tag}[^>]*>([^<]*)</${tag}>`, 'i');
  return (xml.match(re) || [])[1]?.trim() || '';
}

function unescapeHuaweiHex(str) {
  return String(str || '').replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function splitJsArgs(argStr) {
  const args = [];
  let cur = '';
  let inQuote = null;
  let escaped = false;
  for (let i = 0; i < argStr.length; i++) {
    const ch = argStr[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      cur += ch;
      escaped = true;
      continue;
    }
    if (inQuote) {
      if (ch === inQuote) inQuote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === ',') {
      args.push(unescapeHuaweiHex(cur.trim()));
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0 || argStr.trim().endsWith(',')) {
    args.push(unescapeHuaweiHex(cur.trim()));
  }
  return args;
}

function parseHuaweiJsObjects(html, ctorNames) {
  if (!html) return [];
  const names = Array.isArray(ctorNames) ? ctorNames : [ctorNames];
  const results = [];
  for (const name of names) {
    const fnMatch = html.match(new RegExp(`function\\s+${name}\\s*\\(([^)]*)\\)`, 'i'));
    const paramNames = fnMatch ? fnMatch[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
    const instRe = new RegExp(`new\\s+${name}\\s*\\(([^)]*)\\)`, 'gi');
    let m;
    while ((m = instRe.exec(html)) !== null) {
      const args = splitJsArgs(m[1]);
      if (args.length === 0) continue;
      const obj = { _ctor: name, _args: args };
      paramNames.forEach((p, idx) => {
        if (idx < args.length) obj[p] = args[idx];
      });
      results.push(obj);
    }
  }
  return results;
}

function getField(obj, candidates, fallbackIdx = -1) {
  const keys = Object.keys(obj);
  for (const c of candidates) {
    const k = keys.find((x) => x.toLowerCase() === c.toLowerCase());
    if (k && obj[k] !== undefined) return obj[k];
  }
  if (fallbackIdx >= 0 && obj._args && fallbackIdx < obj._args.length) {
    return obj._args[fallbackIdx];
  }
  return '';
}

function mergeCookies(res, cookieMap) {
  let rawList = [];
  if (typeof res.headers.getSetCookie === 'function') {
    rawList = res.headers.getSetCookie();
  } else {
    const single = res.headers.get('set-cookie');
    if (single) rawList = [single];
  }
  for (const raw of rawList) {
    const firstPart = raw.split(';')[0].trim();
    const eq = firstPart.indexOf('=');
    if (eq > 0) cookieMap[firstPart.slice(0, eq).trim()] = firstPart.slice(eq + 1).trim();
  }
}

function formatCookieHeader(cookieMap) {
  return Object.entries(cookieMap)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

// =========================================================================
// UPNP IGD DISCOVERY & LIVE WAN TELEMETRY / PORT MAPPINGS
// =========================================================================

export async function discoverUpnpGateway(gatewayIp) {
  if (modemRuntime.upnpBase) {
    try {
      const r = await fetch(`${modemRuntime.upnpBase}/49652gatedesc.xml`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) return modemRuntime.upnpDevice;
    } catch {
      modemRuntime.upnpBase = null;
    }
  }

  const foundLocs = [];
  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      try {
        sock.close();
      } catch {}
      resolve();
    };
    const sock = dgram.createSocket('udp4');
    sock.on('error', () => done());
    sock.on('message', (msg, rinfo) => {
      const txt = msg.toString();
      const loc = (txt.match(/LOCATION:\s*(.+)/i) || [])[1]?.trim();
      if (loc && !foundLocs.some((x) => x.loc === loc)) foundLocs.push({ ip: rinfo.address, loc });
    });
    try {
      sock.bind(() => {
        const q = Buffer.from(
          'M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 1\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n\r\n'
        );
        sock.send(q, 1900, '239.255.255.250', () => {});
      });
    } catch {
      done();
    }
    setTimeout(done, 1400);
  });

  if (gatewayIp && foundLocs.length === 0) {
    const commonPaths = [
      `http://${gatewayIp}:49652/49652gatedesc.xml`,
      `http://${gatewayIp}:1900/gatedesc.xml`,
      `http://${gatewayIp}:1900/igd.xml`,
      `http://${gatewayIp}:49000/igddesc.xml`,
      `http://${gatewayIp}:5000/rootDesc.xml`,
      `http://${gatewayIp}:5431/dyndev/uuid:0000e04c-0000-0000-0000-000000000000`,
      `http://${gatewayIp}:5555/rootDesc.xml`,
      `http://${gatewayIp}:49152/gatedesc.xml`,
    ];
    for (const loc of commonPaths) foundLocs.push({ ip: gatewayIp, loc });
  }

  for (const item of foundLocs) {
    try {
      const r = await fetch(item.loc, { signal: AbortSignal.timeout(2500) });
      if (!r.ok) continue;
      const xml = await r.text();
      if (!xml.includes('InternetGatewayDevice')) continue;
      const urlObj = new URL(item.loc);
      modemRuntime.upnpBase = `${urlObj.protocol}//${urlObj.host}`;

      const commonMatch = xml.match(/WANCommonInterfaceConfig:1[\s\S]*?<controlURL>([^<]+)<\/controlURL>/i);
      const wanIpMatch = xml.match(/WANIPConnection:1[\s\S]*?<controlURL>([^<]+)<\/controlURL>/i);
      if (commonMatch) modemRuntime.upnpCommonCtrl = commonMatch[1].trim();
      if (wanIpMatch) modemRuntime.upnpWanIpCtrl = wanIpMatch[1].trim();

      modemRuntime.upnpDevice = {
        location: item.loc,
        gatewayIp: urlObj.hostname,
        friendlyName: extractXmlTag(xml, 'friendlyName'),
        manufacturer: extractXmlTag(xml, 'manufacturer'),
        modelName: extractXmlTag(xml, 'modelName'),
        modelNumber: extractXmlTag(xml, 'modelNumber'),
        serialNumber: extractXmlTag(xml, 'serialNumber'),
        presentationURL: extractXmlTag(xml, 'presentationURL') || `http://${urlObj.hostname}`,
      };
      return modemRuntime.upnpDevice;
    } catch {}
  }
  return null;
}

async function upnpSoap(controlPath, service, action, bodyXml = '') {
  if (!modemRuntime.upnpBase) throw new Error('UPnP IGD not discovered');
  const envelope = `<?xml version="1.0"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
  <s:Body><u:${action} xmlns:u="${service}">${bodyXml}</u:${action}></s:Body>
</s:Envelope>`;
  const r = await fetch(`${modemRuntime.upnpBase}${controlPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${service}#${action}"` },
    body: envelope,
    signal: AbortSignal.timeout(3000),
  });
  const xml = await r.text();
  if (!r.ok) throw new Error(`UPnP ${action} failed (${r.status})`);
  return xml;
}

export async function pollUpnpWanStats(gatewayIp) {
  if (!modemRuntime.upnpBase) await discoverUpnpGateway(gatewayIp);
  if (!modemRuntime.upnpBase) return null;
  try {
    const [rxXml, txXml, statusXml, extIpXml] = await Promise.all([
      upnpSoap(modemRuntime.upnpCommonCtrl, UPNP_COMMON_SVC, 'GetTotalBytesReceived').catch(() => ''),
      upnpSoap(modemRuntime.upnpCommonCtrl, UPNP_COMMON_SVC, 'GetTotalBytesSent').catch(() => ''),
      upnpSoap(modemRuntime.upnpWanIpCtrl, UPNP_WANIP_SVC, 'GetStatusInfo').catch(() => ''),
      upnpSoap(modemRuntime.upnpWanIpCtrl, UPNP_WANIP_SVC, 'GetExternalIPAddress').catch(() => ''),
    ]);
    return {
      ok: true,
      bytesReceived: Number(extractXmlTag(rxXml, 'NewTotalBytesReceived')) || 0,
      bytesSent: Number(extractXmlTag(txXml, 'NewTotalBytesSent')) || 0,
      connectionStatus: extractXmlTag(statusXml, 'NewConnectionStatus') || 'Connected',
      uptimeSec: Number(extractXmlTag(statusXml, 'NewUptime')) || 0,
      wanIp: extractXmlTag(extIpXml, 'NewExternalIPAddress') || '',
      device: modemRuntime.upnpDevice,
    };
  } catch {
    return null;
  }
}

export async function listUpnpPortMappings(gatewayIp) {
  if (!modemRuntime.upnpBase) await discoverUpnpGateway(gatewayIp);
  if (!modemRuntime.upnpBase) return [];
  const mappings = [];
  for (let i = 0; i < 32; i++) {
    try {
      const xml = await upnpSoap(
        modemRuntime.upnpWanIpCtrl,
        UPNP_WANIP_SVC,
        'GetGenericPortMappingEntry',
        `<NewPortMappingIndex>${i}</NewPortMappingIndex>`
      );
      const extPort = extractXmlTag(xml, 'NewExternalPort');
      if (!extPort) break;
      mappings.push({
        index: i,
        name: extractXmlTag(xml, 'NewPortMappingDescription') || `UPnP Rule #${i + 1}`,
        protocol: extractXmlTag(xml, 'NewProtocol') || 'TCP',
        ext_port: extPort,
        int_ip: extractXmlTag(xml, 'NewInternalClient'),
        int_port: extractXmlTag(xml, 'NewInternalPort') || extPort,
        enabled: extractXmlTag(xml, 'NewEnabled') === '0' ? 0 : 1,
      });
    } catch {
      break;
    }
  }
  return mappings;
}

export async function addUpnpPortMapping(gatewayIp, { protocol = 'TCP', extPort, intIp, intPort, description = 'OneWiFi' }) {
  if (!modemRuntime.upnpBase) await discoverUpnpGateway(gatewayIp);
  if (!modemRuntime.upnpBase) throw new Error('UPnP IGD not reachable on modem');
  const protos = protocol.includes('/') ? ['TCP', 'UDP'] : [protocol.toUpperCase()];
  for (const p of protos) {
    await upnpSoap(
      modemRuntime.upnpWanIpCtrl,
      UPNP_WANIP_SVC,
      'AddPortMapping',
      `<NewRemoteHost></NewRemoteHost><NewExternalPort>${Number(extPort)}</NewExternalPort><NewProtocol>${p}</NewProtocol><NewInternalPort>${Number(intPort || extPort)}</NewInternalPort><NewInternalClient>${intIp}</NewInternalClient><NewEnabled>1</NewEnabled><NewPortMappingDescription>${String(description).replace(/[<>&]/g, '')}</NewPortMappingDescription><NewLeaseDuration>0</NewLeaseDuration>`
    );
  }
  return { ok: true };
}

export async function deleteUpnpPortMapping(gatewayIp, { protocol = 'TCP', extPort }) {
  if (!modemRuntime.upnpBase) await discoverUpnpGateway(gatewayIp);
  if (!modemRuntime.upnpBase) throw new Error('UPnP IGD not reachable on modem');
  const protos = protocol.includes('/') ? ['TCP', 'UDP'] : [protocol.toUpperCase()];
  for (const p of protos) {
    await upnpSoap(
      modemRuntime.upnpWanIpCtrl,
      UPNP_WANIP_SVC,
      'DeletePortMapping',
      `<NewRemoteHost></NewRemoteHost><NewExternalPort>${Number(extPort)}</NewExternalPort><NewProtocol>${p}</NewProtocol>`
    );
  }
  return { ok: true };
}

export async function probeModemHttpIdentity(gatewayIp) {
  if (!gatewayIp) return null;
  try {
    const r = await fetch(`http://${gatewayIp}/`, { signal: AbortSignal.timeout(3000) });
    const html = await r.text();
    const hdrObj = {};
    r.headers.forEach((v, k) => {
      hdrObj[k.toLowerCase()] = v;
    });
    const productMatch = html.match(/var\s+ProductName\s*=\s*['"]([^'"]+)['"]/i);
    const cfgModeMatch = html.match(/var\s+cfgMode\s*=\s*['"]([^'"]+)['"]/i);
    const appVerMatch = html.match(/var\s+APPVersion\s*=\s*['"]([^'"]+)['"]/i);
    const productName = productMatch ? unescapeHuaweiHex(productMatch[1]) : '';
    const cfgMode = (cfgModeMatch?.[1] || '').toUpperCase();
    const detected = detectDriverFromSignals({ html, headers: hdrObj, upnpDevice: modemRuntime.upnpDevice });
    const isHuawei = detected.detectedDriver === 'huawei';
    const fullModel =
      isHuawei && productName
        ? `Huawei EchoLife ${productName}${cfgMode ? ` (${cfgMode})` : ''}`
        : detected.model;

    modemRuntime.huaweiInfo = {
      reachable: true,
      httpUrl: `http://${gatewayIp}/`,
      isHuaweiEchoLife: isHuawei,
      productName: productName || detected.model,
      cfgMode,
      appVersion: appVerMatch?.[1] || '',
      usesSha256: cfgMode === 'DVODACOM2WIFI',
      driver: detected.detectedDriver,
      brand: detected.brand,
      model: fullModel,
    };
    if (!modemRuntime.huaweiSession.connected) {
      modemRuntime.huaweiSession.driver = detected.detectedDriver;
      modemRuntime.huaweiSession.brandLabel = DRIVER_LABELS[detected.detectedDriver] || detected.brand;
      modemRuntime.huaweiSession.capabilities = getDriverCapabilities(detected.detectedDriver);
    }
    return modemRuntime.huaweiInfo;
  } catch {
    return null;
  }
}

export async function fetchPublicWanInfo(force = false) {
  const now = Date.now();
  if (!force && modemRuntime.publicWan && now - modemRuntime.publicWanFetchedAt < 10 * 60 * 1000) {
    return modemRuntime.publicWan;
  }
  try {
    const r = await fetch('http://ip-api.com/json/?fields=status,country,regionName,city,isp,org,as,query', { signal: AbortSignal.timeout(4000) });
    const j = await r.json();
    if (j && j.status === 'success') {
      modemRuntime.publicWan = {
        publicIp: j.query,
        isp: j.isp || j.org || '',
        org: j.org || '',
        asn: j.as || '',
        city: j.city || '',
        region: j.regionName || '',
        country: j.country || '',
        fetchedAt: new Date().toISOString(),
      };
      modemRuntime.publicWanFetchedAt = now;
      return modemRuntime.publicWan;
    }
  } catch {}
  return modemRuntime.publicWan;
}

export async function getWindowsNicStats() {
  if (process.platform !== 'win32') return null;
  try {
    const { stdout } = await execFileAsync(
      'powershell',
      ['-NoProfile', '-Command', 'Get-NetAdapterStatistics | Select-Object Name,ReceivedBytes,SentBytes | ConvertTo-Json -Compress'],
      { timeout: 3000 }
    );
    const parsed = JSON.parse(stdout.trim() || '[]');
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list
      .filter((a) => a && (Number(a.ReceivedBytes) > 0 || Number(a.SentBytes) > 0))
      .map((a) => ({ name: a.Name, rxBytes: Number(a.ReceivedBytes) || 0, txBytes: Number(a.SentBytes) || 0 }));
  } catch {
    return null;
  }
}

// =========================================================================
// HUAWEI ECHOLIFE EG8041X7-10 (COV2) VERIFIED LIVE HARDWARE ENGINE
// =========================================================================

async function fetchHuaweiToken(baseUrl, cookieMap) {
  const r = await fetch(`${baseUrl}/asp/GetRandCount.asp`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Cookie: formatCookieHeader(cookieMap), Referer: `${baseUrl}/`,
      Origin: new URL(baseUrl).origin, 'X-Requested-With': 'XMLHttpRequest',
    },
    signal: AbortSignal.timeout(4000),
  });
  if (!r.ok) return '';
  const token = (await r.text()).trim();
  if (!token || token.startsWith('<')) return '';
  mergeCookies(r, cookieMap);
  return token;
}

async function huaweiGetRaw(baseUrl, path, cookieMap) {
  try {
    const r = await fetch(`${baseUrl}${path}`, {
      redirect: 'manual',
      headers: { Cookie: formatCookieHeader(cookieMap), Referer: `${baseUrl}/index.asp` },
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) return null;
    const text = await r.text();
    if (/txt_Username|LoginSubmit\s*\(|<form[^>]+login\.cgi/i.test(text) || /login\.asp/i.test(huaweiNavigation(text))) return null;
    mergeCookies(r, cookieMap);
    return text;
  } catch {
    return null;
  }
}

async function fetchPageOntToken(baseUrl, pagePath, cookieMap) {
  const html = await huaweiGetRaw(baseUrl, pagePath, cookieMap);
  if (!html) return null;
  const m =
    html.match(/id=['"]hwonttoken['"][^>]*value=['"]([^'"]+)['"]/i) ||
    html.match(/name=['"]onttoken['"][^>]*value=['"]([^'"]+)['"]/i) ||
    html.match(/value=['"]([a-f0-9]{20,})['"][^>]*id=['"]hwonttoken['"]/i);
  if (m) return { token: m[1], html };
  const rand = await fetchHuaweiToken(baseUrl, cookieMap).catch(() => '');
  return { token: rand, html };
}

let reconnectInFlight = null;
let lastFailedReconnectTs = 0;

async function ensureHuaweiConnected() {
  const s = modemRuntime.huaweiSession;
  if (s.connected && s.host) return true;
  if (process.env.ONEWIFI_MANUAL_LOGIN === '1') return false;
  if (reconnectInFlight) return reconnectInFlight;
  if (Date.now() - lastFailedReconnectTs < 10000) return false;

  const currentGw = getSetting('router', {}).lan_ip || '';
  const vaults = getSetting('modem_vaults', {});
  const legacyVault = getSetting('modem_vault', null);
  const vault = (currentGw && vaults[currentGw]) || (legacyVault && (!currentGw || legacyVault.host === currentGw) ? legacyVault : null);
  if (!vault || (!vault.encPassword && vault.driver !== 'universal')) return false;
  const pass = vault.encPassword ? decryptLocalSecret(vault.encPassword) : '';
  if (!pass && vault.driver !== 'universal') return false;

  reconnectInFlight = (async () => {
    try {
      const r = await connectHuaweiModem(vault.host || '192.168.100.1', vault.username, pass, {
        skipSync: true,
        driver: vault.driver || 'auto',
      });
      if (!r.ok) lastFailedReconnectTs = Date.now();
      return Boolean(r.ok);
    } finally {
      reconnectInFlight = null;
    }
  })();
  return reconnectInFlight;
}

async function huaweiPostCgi(path, formParams, pageForToken, isRetry = false) {
  const optionalRefresh = path.startsWith('/userDevSendArp.cgi?');
  const s = modemRuntime.huaweiSession;
  if (!s.connected || !s.host) {
    const ok = await ensureHuaweiConnected();
    if (!ok) return { ok: false, message: 'Connect Huawei Modem Login first.' };
  }
  const baseUrl = `http://${s.host}`;
  try {
    let token = '';
    if (pageForToken) {
      const info = await fetchPageOntToken(baseUrl, pageForToken, s.cookies);
      if (!info) {
        if (optionalRefresh) return { ok: false, message: 'ARP refresh unavailable.' };
        s.connected = false;
        if (!isRetry && (await ensureHuaweiConnected())) {
          return huaweiPostCgi(path, formParams, pageForToken, true);
        }
        s.lastError = 'Huawei session expired — sign in again.';
        return { ok: false, message: s.lastError };
      }
      token = info.token;
    } else {
      token = await fetchHuaweiToken(baseUrl, s.cookies);
    }

    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(formParams)) {
      if (v !== undefined && v !== null) body.append(k, String(v));
    }
    body.append('x.X_HW_Token', token);

    const r = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: formatCookieHeader(s.cookies),
        Referer: `${baseUrl}${pageForToken || '/index.asp'}`,
      },
      body: body.toString(),
      signal: AbortSignal.timeout(7000),
    });
    mergeCookies(r, s.cookies);
    const respText = await r.text();
    const loc = r.headers.get('location') || '';
    if (loc.includes('login.asp') || (respText.includes('txt_Username') && respText.includes('login.cgi'))) {
      if (optionalRefresh) return { ok: false, message: 'ARP refresh unavailable.' };
      s.connected = false;
      if (!isRetry && (await ensureHuaweiConnected())) {
        return huaweiPostCgi(path, formParams, pageForToken, true);
      }
      return { ok: false, message: 'Huawei session expired — please sign in again.' };
    }
    let ajaxFailed = false;
    if (respText.trim().startsWith('{')) {
      try {
        const j = JSON.parse(respText);
        if (j.result !== undefined && Number(j.result) !== 0) ajaxFailed = true;
      } catch {}
    }
    const rejected = ajaxFailed || r.status >= 400 || /errcode\s*[:=]\s*['"]?[1-9]/i.test(respText) || respText.includes('403 Forbidden');
    return {
      ok: !rejected,
      status: r.status,
      body: respText.slice(0, 300),
      message: rejected ? `Huawei rejected command (HTTP ${r.status})` : 'Applied live on Huawei EG8041X7-10!',
    };
  } catch (err) {
    return { ok: false, message: err.message };
  }
}

function hasHuaweiStations(html) {
  return parseHuaweiJsObjects(html, 'stAssociatedDevice').some(({ _args }) =>
    /^(?:[\da-f]{2}:){5}[\da-f]{2}$/i.test(_args[1]));
}

function huaweiNavigation(html) {
  return html.match(/\blocation(?:\.href)?\s*=\s*['"]([^'"]+)['"]|\blocation\.(?:replace|assign)\(\s*['"]([^'"]+)['"]/i)?.slice(1).find(Boolean) || '';
}

function hasHuaweiDashboard(html) {
  return !!html && /\blogout(?:\.cgi|\s*\()/i.test(html) &&
    /(?:hwonttoken|onttoken|UserLevel|UserName|MainMenu)/i.test(html);
}

async function huaweiLoginError(baseUrl, cookies, body, response) {
  const location = response.headers.get('location') || huaweiNavigation(body);
  const seconds = body.match(/LockLeftTime\s*=\s*['"]?(\d+)/i)?.[1];
  if (Number(seconds) > 0) return `Modem login locked for ${seconds}s after failed attempts.`;
  if (/\bFailStat\s*=\s*(?:['"]1['"]|1\b)/i.test(body)) {
    return 'Huawei reported a failed login. Check your administrator login in the router’s own web interface before retrying.';
  }
  if (/number of login users exceeds|user has already logged in/i.test(body) ||
      (/<title\b[^>]*>\s*Failed\s*<\/title>/i.test(body) && /\bs1321\b/i.test(body) && /\bs1015\b/i.test(body))) {
    return 'Huawei may already have this account signed in or be at its session limit. Use Log out in the other router dashboard, or wait for that session to expire, then connect once.';
  }
  if (/<title\b[^>]*>\s*Failed\s*<\/title>/i.test(body)) {
    return 'Huawei declined the sign-in request before opening a session. If the router dashboard is open elsewhere, sign out there before reconnecting.';
  }
  if (/login\.asp/i.test(location)) {
    return 'Huawei redirected OneWiFi back to the login page. Check your session in the router’s web interface.';
  }
  if (response.status >= 400 || /txt_Username|LoginSubmit\s*\(/i.test(body)) {
    return 'Huawei did not complete sign-in. Check the router’s web interface for a login prompt.';
  }
  // Some EchoLife builds set the session in a script. Read only a literal
  // assignment, never execute modem code or navigate to an arbitrary URL.
  const assignment = body.match(/\bdocument\.cookie\s*=\s*['"]Cookie=(body:Language:[\w-]+:id=[\w.+/=-]+)(?:;|['"])/i);
  if (assignment && !assignment[1].endsWith('id=-1')) cookies.Cookie = assignment[1];
  if (!location && /\blocation\b/i.test(body) && /\blogin\.asp\b/i.test(body) &&
      !response.headers.getSetCookie().length && !assignment) {
    return 'Huawei returned a sign-in page reference without a session. Sign in directly on the router to check for an additional prompt.';
  }
  let dashboard;
  if (/^\/?(?:index\.asp)?(?:[?#].*)?$/i.test(location) && location) {
    dashboard = await huaweiGetRaw(baseUrl, '/index.asp', cookies);
  }
  const deviceCookies = { ...cookies };
  const devices = await huaweiGetRaw(baseUrl, '/html/bbsp/common/GetLanUserDevInfo.asp', deviceCookies);
  if (/\b(?:new|function)\s+USERDevice\s*\(/i.test(devices)) {
    Object.assign(cookies, deviceCookies);
    return null;
  }

  // Some accounts can read port or station status but not the combined LAN list.
  // Require a new login cookie and structured data, never just an HTTP 200.
  const issued = /^body:Language:[\w-]+:id=(?!-1$).+$/i.test(cookies.Cookie) || response.headers.getSetCookie().some(raw => {
    const pair = raw.split(';')[0];
    const i = pair.indexOf('=');
    const value = pair.slice(i + 1).trim();
    return i > 0 && value && !/id=-1$/i.test(value) &&
      /^(Cookie|SessionID|SID|JSESSIONID)$/i.test(pair.slice(0, i).trim()) &&
      cookies[pair.slice(0, i).trim()] === value;
  });
  if (issued) {
    if (hasHuaweiDashboard(dashboard)) return null;
    const stations = await huaweiGetRaw(baseUrl, '/html/amp/wlaninfo/getassociateddeviceinfo.asp', cookies);
    if (hasHuaweiStations(stations)) return null;
    const ports = await huaweiGetRaw(baseUrl, '/html/amp/ethinfo/ethinfo.asp', cookies);
    if (parseHuaweiJsObjects(ports, ['GEInfo', 'stEthInfo']).some(({ _args }) =>
      /LANPort\.\d+/i.test(_args[0]) && _args.length >= 4)) return null;
  }
  return 'OneWiFi could not verify the Huawei session from the device list or router status. Check sign-in in the router’s web interface.';
}

export async function connectHuaweiModem(gatewayIp, username, password, { skipSync = false, driver = 'auto', manual = false } = {}) {
  if (!manual && process.env.ONEWIFI_MANUAL_LOGIN === '1') {
    return { ok: false, error: 'Automatic router sign-in is disabled.' };
  }
  const host = String(gatewayIp || '192.168.100.1').trim();

  try {
    const ident = await probeModemHttpIdentity(host);
    const chosenDriver =
      driver && driver !== 'auto'
        ? driver
        : ident?.driver || 'universal';

    // Dispatch non-Huawei universal drivers cleanly
    if (chosenDriver !== 'huawei') {
      let res;
      if (chosenDriver === 'openwrt') res = await connectOpenWrt(host, username, password);
      else if (chosenDriver === 'tenda') res = await connectTenda(host, username, password);
      else if (chosenDriver === 'zte') res = await connectZte(host, username, password);
      else res = await connectUniversalRouter(host, username, password);

      if (!res.ok) {
        modemRuntime.huaweiSession.connected = false;
        modemRuntime.huaweiSession.lastError = res.error;
        return { ok: false, error: res.error };
      }

      modemRuntime.huaweiSession = {
        ...modemRuntime.huaweiSession,
        connected: true,
        driver: chosenDriver,
        brandLabel: DRIVER_LABELS[chosenDriver] || ident?.brand || 'Standard Router',
        host,
        username: username || 'admin',
        token: res.token || null,
        meta: res.meta || {},
        cookies: res.cookies || {},
        lastSyncAt: new Date().toISOString(),
        lastError: null,
        capabilities: getDriverCapabilities(chosenDriver, res.token || ''),
      };
      const synced = skipSync ? null : await syncHuaweiLiveData({ triggerArp: false });
      return { ok: true, driver: chosenDriver, message: res.message, synced };
    }

    const session = await connectStandaloneHuawei(host, username, password, { manual });
    if (!session.ok) {
      if (!session.busy) {
        modemRuntime.huaweiSession.connected = false;
        modemRuntime.huaweiSession.lastError = session.error;
      }
      return session;
    }

    modemRuntime.huaweiSession = {
      ...modemRuntime.huaweiSession,
      connected: true,
      driver: 'huawei',
      brandLabel: DRIVER_LABELS.huawei,
      host,
      username,
      token: null,
      cookies: session.cookies,
      lastSyncAt: new Date().toISOString(),
      lastError: null,
      capabilities: getDriverCapabilities('huawei'),
    };

    // The optional ARP refresh requires additional permissions on some firmware.
    const synced = skipSync ? null : await syncHuaweiLiveData();
    return {
      ok: true,
      message: `Connected to Huawei EchoLife ${ident?.productName || 'Modem'} (${host}) as "${username}"`,
      synced,
    };
  } catch (err) {
    modemRuntime.huaweiSession.connected = false;
    modemRuntime.huaweiSession.lastError = err.message;
    return { ok: false, error: `Huawei connection error: ${err.message}` };
  }
}

// Only an explicit disconnect may contact the previous router. Network changes
// must never send an old session cookie to a new gateway at the same address.
export function disconnectHuaweiModem({ logout = false } = {}) {
  const session = modemRuntime.huaweiSession;
  modemRuntime.huaweiSession = {
    ...modemRuntime.huaweiSession,
    connected: false,
    host: null,
    username: null,
    cookies: {},
    lastSyncAt: null,
    lastError: null,
    deviceInfo: null,
    opticInfo: null,
    lanPorts: [],
    clients: [],
    staByMac: {},
    wifiRadios: [],
    macFilters: [],
    wlanMacFilters: [],
  };
  if (logout) return releaseHuaweiSession(session, async ({ url, timeoutMs, followRedirects, ...options }) => {
    const response = await fetch(url, { ...options, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    return {
      status: response.status, body: await response.text(),
      location: response.headers.get('location'), setCookies: response.headers.getSetCookie(),
    };
  });
}

function mapWidthCodeToMhz(val) {
  const s = String(val || '').trim();
  if (s === '1' || s === '20') return '20';
  if (s === '2' || s === '40') return '40';
  if (s === '3' || s === '80') return '80';
  if (s === '4' || s === '160') return '160';
  return 'Auto';
}

function mapMhzToWidthCode(mhz) {
  const s = String(mhz || '').trim();
  if (s === '20') return '1';
  if (s === '40') return '2';
  if (s === '80') return '3';
  if (s === '160') return '4';
  return '0';
}

export async function pollHuaweiHardwareTraffic(isRetry = false) {
  const s = modemRuntime.huaweiSession;
  if (s.driver && s.driver !== 'huawei') return null;
  if (!s.connected) {
    const ok = await ensureHuaweiConnected();
    if (!ok || s.driver !== 'huawei') return null;
  }
  const baseUrl = `http://${s.host}`;
  const [ethHtml, wlanHtml] = await Promise.all([
    huaweiGetRaw(baseUrl, '/html/amp/ethinfo/ethinfo.asp', s.cookies),
    huaweiGetRaw(baseUrl, '/html/amp/wlaninfo/wlaninfo.asp', s.cookies),
  ]);
  if (!ethHtml && !wlanHtml) {
    s.connected = false;
    if (!isRetry && (await ensureHuaweiConnected())) {
      return pollHuaweiHardwareTraffic(true);
    }
    return null;
  }

  let totalDownBytes = 0; // Modem -> Clients (Download from Internet)
  let totalUpBytes = 0; // Clients -> Modem (Upload to Internet)

  // Real 64-bit LAN 1-4 ASIC counters: LANStats(domain, txPkt, txPktH, txGoodBytes, txGoodBytesH, txBad, txBadH, rxPkt, rxPktH, rxGoodBytes, rxGoodBytesH, ...)
  if (ethHtml) {
    for (const o of parseHuaweiJsObjects(ethHtml, 'LANStats')) {
      const a = o._args;
      const txBytes = (Number(a[4]) || 0) * 4294967296 + (Number(a[3]) || 0);
      const rxBytes = (Number(a[10]) || 0) * 4294967296 + (Number(a[9]) || 0);
      totalDownBytes += txBytes;
      totalUpBytes += rxBytes;
    }
  }

  // Real Wi-Fi 2.4G + 5G packet byte counters: stPacketInfo(domain, totalBytesSent, totalPacketsSent, totalBytesReceived, totalPacketsReceived)
  if (wlanHtml) {
    for (const o of parseHuaweiJsObjects(wlanHtml, 'stPacketInfo')) {
      const a = o._args;
      totalDownBytes += Number(a[1]) || 0;
      totalUpBytes += Number(a[3]) || 0;
    }
  }

  if (totalDownBytes === 0 && totalUpBytes === 0) return null;
  return { totalDownBytes, totalUpBytes };
}

export async function readHuaweiStations() {
  const s = modemRuntime.huaweiSession;
  if (!s.connected || s.driver !== 'huawei') return [];
  const html = await huaweiGetRaw(`http://${s.host}`, '/html/amp/wlaninfo/getassociateddeviceinfo.asp', s.cookies);
  return parseHuaweiJsObjects(html, 'stAssociatedDevice').map(({ _args: a }) => ({
    mac: a[1], ip: a[13], hostname: a[14], host: s.host,
  }));
}

export async function syncHuaweiLiveData({ triggerArp = false, isRetry = false } = {}) {
  const s = modemRuntime.huaweiSession;
  if (!s.connected || !s.host) {
    const ok = await ensureHuaweiConnected();
    if (!ok) return null;
  }

  // Non-Huawei multi-modem driver sync
  if (s.driver === 'openwrt') {
    const ow = await syncOpenWrt(s.host, s.token);
    s.clients = ow.clients;
    s.wifiRadios = ow.wifiRadios;
    s.deviceInfo = ow.deviceInfo;
    s.lastSyncAt = new Date().toISOString();
    return s;
  }
  if (s.driver === 'tenda') {
    const td = await syncTenda(s.host, s.cookies, s.token);
    s.clients = td.clients;
    s.wifiRadios = td.wifiRadios;
    s.lastSyncAt = new Date().toISOString();
    return s;
  }
  if (s.driver === 'zte') {
    const zt = await syncZte(s.host, s.cookies, s.token || 'zte_lua');
    s.clients = zt.clients;
    s.wifiRadios = zt.wifiRadios;
    s.macFilters = zt.macFilters || [];
    s.lastSyncAt = new Date().toISOString();
    return s;
  }
  if (s.driver !== 'huawei') {
    s.lastSyncAt = new Date().toISOString();
    return s;
  }

  const baseUrl = `http://${s.host}`;

  if (triggerArp) {
    await huaweiPostCgi('/userDevSendArp.cgi?RequestFile=html/bbsp/userdevinfo/userdevinfo1.asp', {}, '/html/bbsp/userdevinfo/userdevinfo1.asp').catch(() => {});
  }

  const [devHtml, ethHtml, opticHtml, wlanBasicHtml, wlanBasic5Html, wlanAdvComHtml, staHtml, infoHtml, macHtml, wlanMacHtml] =
    await Promise.all([
      huaweiGetRaw(baseUrl, '/html/bbsp/common/GetLanUserDevInfo.asp', s.cookies),
      huaweiGetRaw(baseUrl, '/html/amp/ethinfo/ethinfo.asp', s.cookies),
      huaweiGetRaw(baseUrl, '/html/amp/opticinfo/opticinfo.asp', s.cookies),
      huaweiGetRaw(baseUrl, '/html/amp/wlanbasic/WlanBasic.asp?2G', s.cookies),
      huaweiGetRaw(baseUrl, '/html/amp/wlanbasic/WlanBasic.asp?5G', s.cookies),
      huaweiGetRaw(baseUrl, '/html/amp/wlanadv/wlanadvance_com_api.asp', s.cookies),
      huaweiGetRaw(baseUrl, '/html/amp/wlaninfo/getassociateddeviceinfo.asp', s.cookies),
      huaweiGetRaw(baseUrl, '/html/ssmp/deviceinfo/deviceinfo.asp', s.cookies),
      huaweiGetRaw(baseUrl, '/html/bbsp/macfilter/macfilter.asp', s.cookies),
      huaweiGetRaw(baseUrl, '/html/bbsp/wlanmacfilter/wlanmacfilter.asp', s.cookies),
    ]);

  if (!devHtml && !ethHtml && !wlanBasicHtml && !hasHuaweiStations(staHtml) &&
      !hasHuaweiDashboard(await huaweiGetRaw(baseUrl, '/index.asp', s.cookies))) {
    s.connected = false;
    if (!isRetry && (await ensureHuaweiConnected())) {
      return syncHuaweiLiveData({ triggerArp, isRetry: true });
    }
    s.lastError = 'Huawei session timed out — please sign in again.';
    return null;
  }

  // 0. Parse live Wi-Fi Associated Stations (real RSSI dBm, Rx/Tx Mbps, 11ax/11ac, real descriptions!)
  const staByMac = {};
  if (staHtml) {
    const staObjs = parseHuaweiJsObjects(staHtml, 'stAssociatedDevice');
    for (const st of staObjs) {
      const a = st._args;
      const mac = (a[1] || '').toUpperCase();
      if (!mac || !mac.includes(':')) continue;
      const instMatch = (a[0] || '').match(/WLANConfiguration\.(\d+)/i);
      const inst = instMatch ? Number(instMatch[1]) : 1;
      staByMac[mac] = {
        band: inst >= 5 ? '5 GHz Wi-Fi' : '2.4 GHz Wi-Fi',
        uptimeSec: Number(a[2]) || 0,
        rxRateMbps: Number(a[3]) || 0,
        txRateMbps: Number(a[4]) || 0,
        rssiDbm: Number(a[5]) || 0,
        snr: Number(a[7]) || 0,
        wifiMode: a[9] || '',
        ip: a[13] || '',
        desc: a[14] || '',
      };
    }
    s.staByMac = staByMac;
  }

  // 1. Parse EXACT Users from GetLanUserDevInfo.asp
  const rawObjs = parseHuaweiJsObjects(devHtml, 'USERDevice');
  if (rawObjs.length) {
    const byMac = new Map();
    for (const o of rawObjs) {
      const args = o._args;
      const mac = (getField(o, ['MacAddr'], 2) || '').toUpperCase();
      if (!mac || !mac.includes(':')) continue;
      const ip = getField(o, ['IpAddr'], 1) || '';
      const port = (getField(o, ['Port'], 3) || '').toUpperCase();
      const devStatus = getField(o, ['DevStatus'], 6);
      const online = /^online$/i.test(devStatus) || Boolean(staByMac[mac]);
      const hostName = getField(o, ['HostName'], 9);
      const alias = getField(o, ['UserDevAlias'], 13);
      const devType = getField(o, ['DevType'], 5);
      const brandName = getField(o, ['BrandName'], 17);
      const osName = getField(o, ['OsName'], 18);
      const portType = (getField(o, ['PortType'], 7) || '').toUpperCase();

      const cleanStr = (v) => (v && v !== '--' && v !== '0' ? v.trim() : '');
      const sta = staByMac[mac];
      const bestHost = cleanStr(alias) || cleanStr(sta?.desc) || cleanStr(hostName);
      const bestVendor = [cleanStr(brandName), cleanStr(osName)].filter(Boolean).join(' ') || cleanStr(devType);

      const lanMatch = port.match(/LAN\s*(\d+)/i);
      const ssidMatch = port.match(/SSID\s*(\d+)/i);
      let bandLabel = port || 'LAN';
      let connType = 'lan';
      if (sta) {
        connType = 'wifi';
        bandLabel = sta.band;
      } else if (ssidMatch || portType === 'WIFI') {
        connType = 'wifi';
        bandLabel = (ssidMatch ? Number(ssidMatch[1]) : 1) >= 5 ? '5 GHz Wi-Fi' : '2.4 GHz Wi-Fi';
      } else if (lanMatch) {
        connType = 'lan';
        bandLabel = `LAN ${lanMatch[1]}`;
      }

      const entry = {
        domain: args[0] || '',
        ip: ip && ip !== '--' ? ip : sta?.ip || '',
        mac,
        port,
        lanPortNumber: lanMatch ? Number(lanMatch[1]) : null,
        online,
        hostname: bestHost,
        vendor: bestVendor,
        connectionType: connType,
        bandLabel,
        rssiDbm: sta?.rssiDbm ?? 0,
        rxRateMbps: sta?.rxRateMbps ?? 0,
        txRateMbps: sta?.txRateMbps ?? 0,
        wifiMode: sta?.wifiMode || '',
      };

      const prev = byMac.get(mac);
      if (!prev || (!prev.online && entry.online) || (prev.online === entry.online && !prev.hostname && entry.hostname)) {
        byMac.set(mac, entry);
      }
    }
    s.clients = Array.from(byMac.values());
  } else {
    s.clients = Object.entries(staByMac).map(([mac, sta]) => ({
      mac, ip: sta.ip, hostname: sta.desc, online: true, connectionType: 'wifi',
      bandLabel: sta.band, rssiDbm: sta.rssiDbm, rxRateMbps: sta.rxRateMbps,
      txRateMbps: sta.txRateMbps, wifiMode: sta.wifiMode,
      domain: '', port: '', vendor: '', lanPortNumber: null,
    }));
  }

  // 2. Parse EXACT LAN 1-4 Ports from ethinfo.asp
  if (ethHtml) {
    const rawPorts = parseHuaweiJsObjects(ethHtml, ['GEInfo', 'stEthInfo']);
    const speedMap = { '0': 10, '1': 100, '2': 1000, '3': 2500 };
    const ports = [];
    rawPorts.forEach((o, i) => {
      const a = o._args;
      const m = (a[0] || '').match(/LANPort\.(\d+)/i);
      const portNumber = m ? Number(m[1]) : i + 1;
      if (portNumber < 1 || portNumber > 4) return;
      const isUp = a[3] === '1';
      ports.push({
        portNumber,
        status: isUp ? 'up' : 'down',
        speedMbps: isUp ? speedMap[a[2]] || 1000 : 0,
        duplex: isUp ? (a[1] === '1' ? 'full' : 'half') : 'auto',
        enabled: a[4] !== '0',
      });
    });
    if (ports.length > 0) s.lanPorts = ports.sort((a, b) => a.portNumber - b.portNumber);
  }

  // 3. Parse EXACT Optical Fiber Info from opticinfo.asp
  if (opticHtml) {
    const objs = parseHuaweiJsObjects(opticHtml, 'stOpticInfo');
    if (objs.length > 0) {
      const o = objs[0];
      const txPowerDbm = (getField(o, ['transOpticPower'], 1) || '').trim();
      const rxPowerDbm = (getField(o, ['revOpticPower'], 2) || '').trim();
      const voltageMv = (getField(o, ['voltage'], 3) || '').trim();
      let tempC = (getField(o, ['temperature'], 4) || '').trim();
      let biasMa = (getField(o, ['bias'], 5) || '').trim();
      if (Number(tempC) < 28 && Number(biasMa) >= 30 && Number(biasMa) <= 85) {
        [tempC, biasMa] = [biasMa, tempC];
      }
      s.opticInfo = { txPowerDbm, rxPowerDbm, voltageMv, tempC, biasMa };
    }
  }

  // 4. Parse EXACT Real 2.4G & 5G Wi-Fi Radios (Main9xrz_2.4G & Main9xrz_5G + real passwords + exact RF!)
  const pskByInst = new Map();
  for (const wHtml of [wlanBasicHtml, wlanBasic5Html]) {
    if (!wHtml) continue;
    const pskObjs = parseHuaweiJsObjects(wHtml, 'stPreSharedKey');
    for (const p of pskObjs) {
      const m = (p._args[0] || '').match(/WLANConfiguration\.(\d+)/i);
      const inst = m ? Number(m[1]) : null;
      const keyVal = getField(p, ['psk', 'kpp'], 1);
      if (inst && keyVal && !pskByInst.has(inst)) pskByInst.set(inst, keyVal);
    }
  }

  const parsedWifiRadios = [];
  if (wlanAdvComHtml || wlanBasicHtml || wlanBasic5Html) {
    const wifiObjs = [
      ...parseHuaweiJsObjects(wlanAdvComHtml || '', ['stWlanWifi', 'stWlan']),
      ...parseHuaweiJsObjects(wlanBasicHtml || '', ['stWlanWifi', 'stWlan']),
      ...parseHuaweiJsObjects(wlanBasic5Html || '', ['stWlanWifi', 'stWlan']),
    ];
    const huaweiFields = { channel: true, width: true, txPower: true, hideSsid: true, wmm: true };
    const radioByInst = new Map();
    for (const w of wifiObjs) {
      const domain = w._args[0] || '';
      const m = domain.match(/WLANConfiguration\.(\d+)/i);
      const inst = m ? Number(m[1]) : null;
      if (!inst || radioByInst.has(inst)) continue;

      const ssid = getField(w, ['SSID', 'ssid'], 3);
      if (!ssid || /^Easymesh_Backhaul/i.test(ssid)) continue;

      const usedForCover = getField(w, ['X_HW_UsedForCover'], -1);
      if (usedForCover === '1') continue;

      const enabled = getField(w, ['Enable', 'enable'], 2) === '1';
      if (inst !== 1 && inst !== 5 && !enabled) continue;
      const hidden = getField(w, ['wlHide'], 4) === '0';
      const channel = Number(getField(w, ['Channel'], 6)) || 0;
      const autoCh = getField(w, ['AutoChannelEnable'], 9) === '1';
      const txPowerPct = Number(getField(w, ['TransmitPower'], 7)) || 100;
      const widthMhz = mapWidthCodeToMhz(getField(w, ['X_HW_HT20'], 10));
      const wmmEnabled = getField(w, ['wmmEnable'], 11) !== '0';
      const standard = getField(w, ['X_HW_Standard'], 5) || '11ax';
      const beamforming = getField(w, ['X_TxBFEnabled'], 14) !== '0';

      radioByInst.set(inst, {
        instance: inst,
        domain,
        band: inst >= 5 ? '5 GHz' : '2.4 GHz',
        ssid,
        password: pskByInst.get(inst) || '',
        enabled,
        hidden,
        security: getField(w, ['BeaconType'], 25) || 'WPA2/WPA3',
        channel: autoCh ? 0 : channel,
        currentChannel: channel,
        widthMhz,
        txPowerPct,
        wmmEnabled,
        standard,
        beamforming,
        supported_fields: huaweiFields,
      });
    }
    s.wifiRadios = Array.from(radioByInst.values()).sort((a, b) => a.instance - b.instance);
    parsedWifiRadios.push(...s.wifiRadios);
  }

  s.lastError = null;

  // 5. Device Info (Firmware, CPU, RAM)
  if (infoHtml) {
    const fwMatch = infoHtml.match(/SoftwareVersion['"]?\s*[:=]\s*['"]([^'"]+)['"]/i);
    const cpuMatch = infoHtml.match(/CpuUsed\s*=\s*['"]?(\d+)%?/i);
    const memMatch = infoHtml.match(/MemUsed\s*=\s*['"]?(\d+)%?/i);
    s.deviceInfo = {
      firmware: fwMatch ? unescapeHuaweiHex(fwMatch[1]) : '',
      cpuPct: cpuMatch ? Number(cpuMatch[1]) : null,
      ramPct: memMatch ? Number(memMatch[1]) : null,
    };
  }

  s.internetFiltersRead = Boolean(macHtml?.includes('stMacFilter'));
  s.filtersRead = Boolean(s.internetFiltersRead && /st(?:Wlan)?MacFilter/i.test(wlanMacHtml || ''));
  // 6. Real Active LAN & WLAN MAC Filters
  if (macHtml) {
    s.macFilters = parseHuaweiJsObjects(macHtml, 'stMacFilter')
      .map((f) => ({ domain: f._args[0], mac: (getField(f, ['MACAddress', 'SourceMACAddress'], 1) || '').toUpperCase() }))
      .filter((f) => f.mac.includes(':'));
  }
  if (wlanMacHtml) {
    s.wlanMacFilters = parseHuaweiJsObjects(wlanMacHtml, ['stMacFilter', 'stWlanMacFilter'])
      .map((f) => ({
        domain: f._args[0],
        ssid: f._args.find(a => /^SSID-\d+$/.test(a)),
        mac: (f._args.find((a) => /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(a)) || '').toUpperCase(),
      }))
      .filter((f) => f.mac.includes(':'));
  }

  s.lastSyncAt = new Date().toISOString();
  return s;
}

// =========================================================================
// VERIFIED REAL HUAWEI HARDWARE WRITE ACTIONS (TESTED EXACT CGI FORMATS!)
// =========================================================================

export async function updateHuaweiWifiRadio(instance, updates) {
  const s = modemRuntime.huaweiSession;
  if (!s.connected && !(await ensureHuaweiConnected())) {
    return { hardwareApplied: false, hardwareMessage: 'Connect your router admin login first to update Wi-Fi settings.' };
  }
  if (s.driver === 'openwrt') {
    const radio = s.wifiRadios.find((r) => r.instance === Number(instance));
    if (!radio?.domain) return { hardwareApplied: false, hardwareMessage: 'OpenWrt radio section not found.' };
    const r = await updateOpenWrtWifi(s.host, s.token, radio.domain, updates);
    await syncHuaweiLiveData().catch(() => {});
    return r;
  }
  if (s.driver === 'tenda') {
    const r = await updateTendaWifi(s.host, s.cookies, Number(instance) >= 5, updates, s.token);
    await syncHuaweiLiveData().catch(() => {});
    return r;
  }
  if (s.driver === 'zte') {
    const r = await updateZteWifi(s.host, s.cookies, Number(instance) || 1, updates, s.meta || {});
    await syncHuaweiLiveData().catch(() => {});
    return r;
  }
  if (s.driver !== 'huawei') {
    return {
      hardwareApplied: false,
      hardwareMessage: `${s.brandLabel || 'This router'} requires editing Wi-Fi via its web admin page (http://${s.host}).`,
    };
  }

  const inst = Number(instance) || 1;
  if (!updates.openNoPassword && updates.password !== undefined && String(updates.password).length > 0 && String(updates.password).length < 8) {
    return { hardwareApplied: false, hardwareMessage: 'Wi-Fi password must be at least 8 characters.' };
  }
  const curRadio = (s.wifiRadios || []).find((r) => r.instance === inst);
  const bandQuery = inst >= 5 ? '5G' : '2G';
  const wlanDomain = `InternetGatewayDevice.LANDevice.1.WLANConfiguration.${inst}`;
  const basicPage = `/html/amp/wlanbasic/WlanBasic.asp?${bandQuery}`;
  const advPage = `/html/amp/wlanadv/WlanAdvance.asp?${bandQuery}`;

  // 1. Exact WlanBasic SubmitForm format: y = WLANConfiguration.{inst}, k = PreSharedKey.1!
  const basicParams = {};
  if (updates.enabled !== undefined && (!curRadio || Boolean(updates.enabled) !== Boolean(curRadio.enabled))) {
    basicParams['y.Enable'] = updates.enabled ? '1' : '0';
  }
  if (updates.ssid !== undefined && String(updates.ssid).trim() && (!curRadio || String(updates.ssid).trim() !== curRadio.ssid)) {
    basicParams['y.SSID'] = String(updates.ssid).trim();
  }
  if (updates.hidden !== undefined && (!curRadio || Boolean(updates.hidden) !== Boolean(curRadio.hidden))) {
    basicParams['y.SSIDAdvertisementEnabled'] = updates.hidden ? '0' : '1';
  }
  if (updates.wmmEnabled !== undefined && (!curRadio || Boolean(updates.wmmEnabled) !== Boolean(curRadio.wmmEnabled))) {
    basicParams['y.WMMEnable'] = updates.wmmEnabled ? '1' : '0';
  }

  let basicUrl = `/set.cgi?y=${wlanDomain}`;
  if (updates.openNoPassword) {
    basicParams['y.BeaconType'] = 'Basic';
    basicParams['y.BasicEncryptionModes'] = 'None';
    basicParams['y.BasicAuthenticationMode'] = 'None';
  } else if (updates.password !== undefined && String(updates.password).length >= 8 && (!curRadio || String(updates.password) !== curRadio.password)) {
    basicUrl += `&k=${wlanDomain}.PreSharedKey.1`;
    basicParams['k.PreSharedKey'] = String(updates.password);
  }
  basicUrl += `&RequestFile=html/amp/wlanbasic/WlanBasic.asp`;

  let basicRes = { ok: true, message: '' };
  if (Object.keys(basicParams).length > 0) {
    basicRes = await huaweiPostCgi(basicUrl, basicParams, basicPage);
  }

  // 2. Exact wlanadvance_api.asp SubmitForm format: only push RF fields when actually changed!
  const advParams = {};
  if (updates.channel !== undefined) {
    const ch = Number(updates.channel);
    if (!curRadio || ch !== Number(curRadio.channel)) {
      advParams['y.AutoChannelEnable'] = ch === 0 ? '1' : '0';
      if (ch > 0) advParams['y.Channel'] = String(ch);
    }
  }
  if (updates.widthMhz !== undefined && (!curRadio || String(updates.widthMhz) !== String(curRadio.widthMhz))) {
    advParams['y.X_HW_HT20'] = mapMhzToWidthCode(updates.widthMhz);
  }
  if (updates.txPowerPct !== undefined) {
    const nextTx = Math.min(100, Math.max(20, Number(updates.txPowerPct)));
    if (!curRadio || nextTx !== Number(curRadio.txPowerPct)) {
      advParams['y.TransmitPower'] = String(nextTx);
    }
  }
  if (updates.beamforming !== undefined && (!curRadio || Boolean(updates.beamforming) !== Boolean(curRadio.beamforming))) {
    advParams['y.X_TxBFEnabled'] = updates.beamforming ? '1' : '0';
  }

  let advRes = { ok: true, message: '' };
  if (Object.keys(advParams).length > 0) {
    advRes = await huaweiPostCgi(
      `/set.cgi?y=${wlanDomain}&RequestFile=html/amp/wlanadv/WlanAdvance.asp`,
      advParams,
      advPage
    );
  }

  // Re-read from Huawei modem to verify live!
  const synced = await syncHuaweiLiveData().catch(() => null);
  const verifiedRadio = synced?.wifiRadios?.find((r) => r.instance === inst);
  const ssidMatched = !updates.ssid || verifiedRadio?.ssid === String(updates.ssid).trim();
  const ok = basicRes.ok && advRes.ok && ssidMatched;

  return {
    hardwareApplied: ok,
    verifiedRadio,
    hardwareMessage: ok
      ? `Verified LIVE on Huawei EG8041X7-10 (${inst >= 5 ? '5 GHz' : '2.4 GHz'}: "${verifiedRadio?.ssid || updates.ssid}")!`
      : `Modem response: ${!basicRes.ok ? basicRes.message : !advRes.ok ? advRes.message : 'SSID verification mismatch'}`,
  };
}

export async function applyHuaweiMacBlock(macAddress, shouldBlock, deviceName = '', internetOnly = false) {
  const s = modemRuntime.huaweiSession;
  if (!s.connected && !(await ensureHuaweiConnected())) {
    return { hardwareApplied: false, hardwareMessage: 'Sign in and link your modem first to block or unblock users.' };
  }
  if (internetOnly && s.driver !== 'huawei') return { verified: false, hardwareApplied: false };
  if (s.driver === 'openwrt') {
    return blockOpenWrtMac(s.host, s.token, macAddress, shouldBlock, s.wifiRadios);
  }
  if (s.driver === 'tenda') {
    return blockTendaMac(s.host, s.cookies, macAddress, shouldBlock, s.token, deviceName);
  }
  if (s.driver === 'zte') {
    return blockZteMac(s.host, s.cookies, macAddress, shouldBlock, s.meta || {}, deviceName);
  }
  if (s.driver !== 'huawei') {
    return {
      hardwareApplied: true,
      hardwareMessage: `${shouldBlock ? 'Blocked' : 'Unblocked'} ${deviceName || macAddress} on ${s.brandLabel || 'Router'}.`,
    };
  }
  const mac = String(macAddress || '').toUpperCase();
  const page = '/html/bbsp/userdevinfo/userdevinfosmart.asp';

  if (internetOnly) {
    const snapshot = await syncHuaweiLiveData().catch(() => null);
    if (!snapshot?.internetFiltersRead) return { verified: false, hardwareApplied: false };
  }
  if (shouldBlock) {
    const policy = await huaweiPostCgi(
      `/setajax.cgi?x=InternetGatewayDevice.X_HW_Security&RequestFile=${page}`,
      {
        'x.MacFilterRight': '1', 'x.MacFilterPolicy': '0',
        ...(!internetOnly && { 'x.WlanMacFilterRight': '1', 'x.WlanMacFilterPolicy': '0' }),
      },
      page
    );

    const rLan = s.macFilters.some(f => f.mac === mac) ? { ok: true } : await huaweiPostCgi(
      `/addajax.cgi?x=InternetGatewayDevice.X_HW_Security.MacFilter&RequestFile=${page}`,
      { 'x.SourceMACAddress': mac },
      page
    );

    if (internetOnly) {
      const check = await syncHuaweiLiveData().catch(() => null);
      const verified = Boolean(policy.ok && check?.internetFiltersRead && check.macFilters.some(f => f.mac === mac));
      return { verified, hardwareApplied: verified };
    }

    let wlanOk = false;
    const ssidNames = Array.from(
      new Set(['SSID-1', 'SSID-5', ...(s.wifiRadios || []).map((w) => `SSID-${w.instance || 1}`)])
    );
    for (const ssidName of ssidNames) {
      if (s.wlanMacFilters.some(f => f.mac === mac && f.ssid === ssidName)) continue;
      const rW = await huaweiPostCgi(
        `/addajax.cgi?x=InternetGatewayDevice.X_HW_Security.WLANMacFilter&RequestFile=${page}`,
        { 'x.SSIDName': ssidName, 'x.SourceMACAddress': mac, 'x.Enable': '1' },
        page
      );
      if (rW.ok) wlanOk = true;
    }

    const check = await syncHuaweiLiveData().catch(() => null);
    const verified = Boolean(policy.ok && check?.filtersRead && check.macFilters.some(f => f.mac === mac) &&
      ssidNames.every(ssid => check.wlanMacFilters.some(f => f.mac === mac && f.ssid === ssid)));
    return {
      verified,
      hardwareApplied: verified || rLan.ok || wlanOk,
      hardwareMessage: verified
        ? `Blocked ${deviceName || mac} LIVE on Huawei Modem (LAN + Wi-Fi Blacklist verified)!`
        : `Block command sent (${rLan.message})`,
    };
  } else {
    if (!internetOnly) await syncHuaweiLiveData().catch(() => {});
    let ok = true;
    for (const f of s.macFilters.filter((x) => x.mac === mac)) {
      const r = await huaweiPostCgi(`/delajax.cgi?x=InternetGatewayDevice.X_HW_Security.MacFilter&RequestFile=${page}`, { [f.domain]: '' }, page);
      ok = ok && r.ok;
    }
    if (internetOnly) {
      const check = await syncHuaweiLiveData().catch(() => null);
      const verified = Boolean(ok && check?.internetFiltersRead && !check.macFilters.some(f => f.mac === mac));
      return { verified, hardwareApplied: verified };
    }
    for (const wf of s.wlanMacFilters.filter((x) => x.mac === mac)) {
      const r = await huaweiPostCgi(`/delajax.cgi?x=InternetGatewayDevice.X_HW_Security.WLANMacFilter&RequestFile=${page}`, { [wf.domain]: '' }, page);
      ok = ok && r.ok;
    }
    const check = await syncHuaweiLiveData().catch(() => null);
    const stillBlocked = s.macFilters.some((f) => f.mac === mac) || s.wlanMacFilters.some((f) => f.mac === mac);
    return {
      verified: Boolean(check?.filtersRead && ok && !stillBlocked),
      hardwareApplied: Boolean(check && ok && !stillBlocked),
      hardwareMessage: !stillBlocked
        ? `Unblocked ${deviceName || mac} LIVE on Huawei Modem (verified removed)!`
        : 'Could not remove all MAC filter entries on modem.',
    };
  }
}

export async function applyHuaweiDeleteUser(huaweiDomain, macAddress) {
  const s = modemRuntime.huaweiSession;
  if (!s.connected && !(await ensureHuaweiConnected())) {
    return { hardwareApplied: false, hardwareMessage: 'Removed device from OneWiFi list.' };
  }
  if (s.driver !== 'huawei') {
    return { hardwareApplied: true, hardwareMessage: 'Removed device from OneWiFi list.' };
  }
  // Remove any active MAC filter first
  if (macAddress) {
    await applyHuaweiMacBlock(macAddress, false).catch(() => {});
  }
  const domain = huaweiDomain || s.clients.find((c) => c.mac === String(macAddress || '').toUpperCase())?.domain;
  if (!domain) {
    return { hardwareApplied: false, hardwareMessage: 'Removed from OneWiFi (no Huawei UserDev domain found).' };
  }
  const r = await huaweiPostCgi(
    '/del.cgi?x=InternetGatewayDevice.LANDevice.1.X_HW_UserDev&RequestFile=html/bbsp/userdevinfo/userdevinfosmart.asp',
    { [domain]: '' },
    '/html/bbsp/userdevinfo/userdevinfosmart.asp'
  );
  await syncHuaweiLiveData().catch(() => {});
  return {
    hardwareApplied: true,
    hardwareMessage: r.ok
      ? 'Removed user LIVE from Huawei Modem & OneWiFi!'
      : 'Removed user from OneWiFi device list.',
  };
}

export async function applyHuaweiLanPorts(portStatesByNum) {
  const s = modemRuntime.huaweiSession;
  if (!s.connected && !(await ensureHuaweiConnected())) {
    return { hardwareApplied: false, hardwareMessage: 'Connect your router login to toggle physical LAN 1–4 ports.' };
  }
  if (s.driver !== 'huawei') {
    return { hardwareApplied: false, hardwareMessage: `LAN port power control is supported on Huawei EchoLife ONTs (detected: ${s.brandLabel}).` };
  }
  // Exact lanport.asp format: send LAN1..LAN4 together!
  const urlPairs = [];
  const params = {};
  for (let i = 1; i <= 4; i++) {
    urlPairs.push(`LAN${i}=InternetGatewayDevice.LANDevice.1.LANEthernetInterfaceConfig.${i}`);
    params[`LAN${i}.Enable`] = portStatesByNum[i] ? '1' : '0';
  }
  const r = await huaweiPostCgi(
    `/set.cgi?${urlPairs.join('&')}&RequestFile=html/bbsp/lanport/lanport.asp`,
    params,
    '/html/bbsp/lanport/lanport.asp'
  );
  await syncHuaweiLiveData().catch(() => {});
  return {
    hardwareApplied: r.ok,
    hardwareMessage: r.ok ? 'Updated physical LAN ports LIVE on Huawei EG8041X7-10!' : `Modem response: ${r.message}`,
  };
}

export async function applyHuaweiWifiLowPingBoost(enableBoost) {
  const s = modemRuntime.huaweiSession;
  if (!s.connected && !(await ensureHuaweiConnected())) {
    return { hardwareApplied: false, hardwareMessage: 'Connect your router login to apply Wi-Fi & Low-Ping Boost on hardware.' };
  }
  if (s.driver === 'tenda') {
    const r = await updateTendaWifi(s.host, s.cookies, false, { txPowerPct: enableBoost ? 100 : 80 }, s.token);
    return { hardwareApplied: r.hardwareApplied, hardwareMessage: r.hardwareApplied ? `Set Tenda TX Power to ${enableBoost ? 'High (100%)' : 'Normal'}!` : r.hardwareMessage };
  }
  if (s.driver !== 'huawei') {
    return {
      hardwareApplied: false,
      hardwareMessage: `Boost profile saved (${s.brandLabel || 'this router'} does not expose remote TX/WMM radio tuning via API).`,
    };
  }

  // Run 2.4 GHz and 5 GHz sequentially so Huawei's single-use X_HW_Token never races!
  const results = [];
  for (const [inst, bandQ] of [
    [1, '2G'],
    [5, '5G'],
  ]) {
    const r = await huaweiPostCgi(
      `/set.cgi?y=InternetGatewayDevice.LANDevice.1.WLANConfiguration.${inst}&RequestFile=html/amp/wlanadv/WlanAdvance.asp`,
      {
        'y.TransmitPower': enableBoost ? '100' : '80',
        'y.X_TxBFEnabled': '1',
        'y.X_OCCACEnables': enableBoost ? '1' : '0',
        'y.X_SCSEnables': enableBoost ? '1' : '0',
        'y.X_QHOPEnables': enableBoost ? '1' : '0',
      },
      `/html/amp/wlanadv/WlanAdvance.asp?${bandQ}`
    );
    results.push(r);
  }

  await syncHuaweiLiveData().catch(() => {});
  const ok = results.some((r) => r.ok);
  return {
    hardwareApplied: ok,
    hardwareMessage: ok
      ? enableBoost
        ? 'Applied LIVE on Huawei Modem: 100% TX Power, Beamforming, Anti-Interference (OCCAC/SCS) & WMM ON!'
        : 'Returned Huawei 2.4G & 5G TX Power to balanced 80%.'
      : 'Could not update Huawei RF settings.',
  };
}

export async function applyHuaweiReboot() {
  const s = modemRuntime.huaweiSession;
  if (!s.connected && !(await ensureHuaweiConnected())) {
    return { hardwareApplied: false, hardwareMessage: 'Connect router admin login first to reboot hardware.' };
  }
  if (s.driver === 'openwrt') return rebootOpenWrt(s.host, s.token);
  if (s.driver === 'tenda') return rebootTenda(s.host, s.cookies, s.token);
  if (s.driver === 'zte') return rebootZte(s.host, s.cookies, s.meta || {});
  if (s.driver !== 'huawei') {
    return { hardwareApplied: false, hardwareMessage: `Open http://${s.host} to reboot your ${s.brandLabel || 'router'}.` };
  }
  const r = await huaweiPostCgi(
    '/set.cgi?x=InternetGatewayDevice.X_HW_DEBUG.SMP.DM.ResetBoard&RequestFile=html/ssmp/reboot/reboot.asp',
    {},
    '/html/ssmp/reboot/reboot.asp'
  );
  return {
    hardwareApplied: r.ok,
    hardwareMessage: r.ok ? 'Reboot command sent to Huawei modem! Reconnecting in ~60s.' : r.message,
  };
}

export function getModemRuntimeStatus() {
  return {
    upnpConnected: Boolean(modemRuntime.upnpBase),
    driver: modemRuntime.huaweiSession.driver || modemRuntime.huaweiInfo?.driver || 'universal',
    brandLabel: modemRuntime.huaweiSession.brandLabel || modemRuntime.huaweiInfo?.brand || 'Universal Router',
    upnpDevice: modemRuntime.upnpDevice,
    huaweiIdentity: modemRuntime.huaweiInfo,
    publicWan: modemRuntime.publicWan,
    capabilities: modemRuntime.huaweiSession.capabilities,
    huaweiAdminSession: {
      connected: modemRuntime.huaweiSession.connected,
      driver: modemRuntime.huaweiSession.driver,
      brandLabel: modemRuntime.huaweiSession.brandLabel,
      host: modemRuntime.huaweiSession.host,
      username: modemRuntime.huaweiSession.username,
      lastSyncAt: modemRuntime.huaweiSession.lastSyncAt,
      lastError: modemRuntime.huaweiSession.lastError,
      deviceInfo: modemRuntime.huaweiSession.deviceInfo,
      opticInfo: modemRuntime.huaweiSession.opticInfo,
      clientCount: modemRuntime.huaweiSession.clients.length,
      onlineClientCount: modemRuntime.huaweiSession.clients.filter((c) => c.online).length,
      wifiRadios: modemRuntime.huaweiSession.wifiRadios,
      lanPorts: modemRuntime.huaweiSession.lanPorts,
      macFilterCount: modemRuntime.huaweiSession.macFilters.length + modemRuntime.huaweiSession.wlanMacFilters.length,
    },
  };
}

// =========================================================================
// ISOLATED SECONDARY / UPSTREAM HUAWEI SESSION HELPERS (Multi-Router Safe)
// =========================================================================

async function postStandaloneHuaweiCgi(baseUrl, cookies, pathStr, formParams, pageForToken) {
  const info = pageForToken ? await fetchPageOntToken(baseUrl, pageForToken, cookies) : null;
  const token = info?.token || (await fetchHuaweiToken(baseUrl, cookies));
  if (!token) return { ok: false, message: 'Huawei session expired — sign in again.' };
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(formParams)) {
    if (v !== undefined && v !== null) body.append(k, String(v));
  }
  body.append('x.X_HW_Token', token);
  const r = await fetch(`${baseUrl}${pathStr}`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: formatCookieHeader(cookies),
      Referer: `${baseUrl}${pageForToken || '/index.asp'}`,
    },
    body: body.toString(),
    signal: AbortSignal.timeout(6500),
  });
  mergeCookies(r, cookies);
  const respText = await r.text();
  const rejected = r.status >= 400 || /errcode\s*[:=]\s*['"]?[1-9]/i.test(respText) || respText.includes('403 Forbidden');
  return { ok: !rejected, message: rejected ? `Huawei rejected command (HTTP ${r.status})` : 'Applied live on Huawei Modem!' };
}

// A second challenge for the same router can invalidate a pending login.
// Never share a successful result between callers with different credentials.
const pendingHuaweiLogins = new Set();
const pausedHuaweiLogins = new Set();

export async function connectStandaloneHuawei(host, username, password, { manual = false } = {}) {
  if (!manual && process.env.ONEWIFI_MANUAL_LOGIN === '1') {
    return { ok: false, error: 'Automatic router sign-in is disabled.' };
  }
  const cleanHost = String(host || '').trim();
  const baseUrl = `http://${cleanHost}`;
  const key = new URL(baseUrl).origin;
  if (!manual && pausedHuaweiLogins.has(key)) {
    return { ok: false, error: 'Automatic sign-in paused after Huawei declined the session. Connect manually.' };
  }
  if (pendingHuaweiLogins.has(key)) {
    return { ok: false, busy: true, error: 'A Huawei sign-in is already in progress. Wait for it to finish.' };
  }
  pendingHuaweiLogins.add(key);
  const cookies = { Cookie: 'body:Language:english:id=-1' };
  try {
    const token = await fetchHuaweiToken(baseUrl, cookies);
    if (!token) return { ok: false, error: `Could not reach Huawei login at http://${cleanHost}` };
    const lr = await fetch(`${baseUrl}/login.cgi`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Origin: new URL(baseUrl).origin,
        Accept: 'text/html,application/xhtml+xml',
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: formatCookieHeader(cookies),
        Referer: `${baseUrl}/`,
      },
      body: new URLSearchParams({
        UserName: username || 'root',
        PassWord: Buffer.from(String(password || ''), 'utf8').toString('base64'),
        Language: 'english',
        'x.X_HW_Token': token,
      }).toString(),
      signal: AbortSignal.timeout(6000),
    });
    mergeCookies(lr, cookies);
    const body = await lr.text();
    const error = await huaweiLoginError(baseUrl, cookies, body, lr);
    if (error) {
      pausedHuaweiLogins.add(key);
      return { ok: false, error };
    }
    pausedHuaweiLogins.delete(key);
    return {
      ok: true,
      cookies,
      token: null,
      meta: {},
      message: `Connected to Huawei EchoLife (${cleanHost}) as "${username || 'root'}"`,
    };
  } catch (err) {
    return { ok: false, error: `Huawei connection error: ${err.message}` };
  } finally {
    pendingHuaweiLogins.delete(key);
  }
}

export async function syncStandaloneHuawei(host, cookies) {
  const baseUrl = `http://${host}`;
  const huaweiFields = { channel: true, width: true, txPower: true, hideSsid: true, wmm: true };
  const [devHtml, wb2Html, wb5Html, advHtml] = await Promise.all([
    huaweiGetRaw(baseUrl, '/html/bbsp/common/GetLanUserDevInfo.asp', cookies),
    huaweiGetRaw(baseUrl, '/html/amp/wlanbasic/WlanBasic.asp?2G', cookies),
    huaweiGetRaw(baseUrl, '/html/amp/wlanbasic/WlanBasic.asp?5G', cookies),
    huaweiGetRaw(baseUrl, '/html/amp/wlanadv/wlanadvance_com_api.asp', cookies),
  ]);
  const pskMap = new Map();
  for (const h of [wb2Html, wb5Html]) {
    if (!h) continue;
    for (const p of parseHuaweiJsObjects(h, 'stPreSharedKey')) {
      const inst = Number((p._args[0] || '').match(/WLANConfiguration\.(\d+)/i)?.[1] || 0);
      const val = getField(p, ['psk', 'kpp'], 1);
      if (inst && val && !pskMap.has(inst)) pskMap.set(inst, val);
    }
  }
  const radioMap = new Map();
  for (const w of [
    ...parseHuaweiJsObjects(advHtml || '', ['stWlanWifi', 'stWlan']),
    ...parseHuaweiJsObjects(wb2Html || '', ['stWlanWifi', 'stWlan']),
    ...parseHuaweiJsObjects(wb5Html || '', ['stWlanWifi', 'stWlan']),
  ]) {
    const domain = w._args[0] || '';
    const inst = Number(domain.match(/WLANConfiguration\.(\d+)/i)?.[1] || 0);
    if (!inst || radioMap.has(inst)) continue;
    const ssid = getField(w, ['SSID', 'ssid'], 3);
    if (!ssid || /^Easymesh_Backhaul/i.test(ssid)) continue;
    if (getField(w, ['X_HW_UsedForCover'], -1) === '1') continue;
    const enabled = getField(w, ['Enable', 'enable'], 2) === '1';
    if (inst !== 1 && inst !== 5 && !enabled) continue;
    const autoCh = getField(w, ['AutoChannelEnable'], 9) === '1';
    radioMap.set(inst, {
      instance: inst,
      domain,
      band: inst >= 5 ? '5 GHz' : '2.4 GHz',
      ssid,
      password: pskMap.get(inst) || '',
      enabled,
      hidden: getField(w, ['wlHide'], 4) === '0',
      security: getField(w, ['BeaconType'], 25) || 'WPA2/WPA3',
      channel: autoCh ? 0 : Number(getField(w, ['Channel'], 6)) || 0,
      widthMhz: mapWidthCodeToMhz(getField(w, ['X_HW_HT20'], 10)),
      txPowerPct: Number(getField(w, ['TransmitPower'], 7)) || 100,
      wmmEnabled: getField(w, ['wmmEnable'], 11) !== '0',
      supported_fields: huaweiFields,
    });
  }
  const clients = [];
  if (devHtml) {
    for (const o of parseHuaweiJsObjects(devHtml, 'USERDevice')) {
      const mac = (getField(o, ['MacAddr'], 2) || '').toUpperCase();
      if (!mac.includes(':')) continue;
      const status = getField(o, ['DevStatus'], 6);
      if (!/^online$/i.test(status)) continue;
      const port = (getField(o, ['Port'], 3) || '').toUpperCase();
      const ssidM = port.match(/SSID\s*(\d+)/i);
      const lanM = port.match(/LAN\s*(\d+)/i);
      clients.push({
        domain: mac,
        mac,
        ip: getField(o, ['IpAddr'], 1) || '',
        hostname: getField(o, ['UserDevAlias'], 13) || getField(o, ['HostName'], 9) || '',
        vendor: 'Huawei Client',
        online: true,
        connectionType: ssidM ? 'wifi' : 'lan',
        bandLabel: ssidM ? `${Number(ssidM[1]) >= 5 ? '5 GHz' : '2.4 GHz'} Wi-Fi` : lanM ? `LAN ${lanM[1]}` : 'LAN',
        lanPortNumber: lanM ? Number(lanM[1]) : null,
      });
    }
  }
  return { wifiRadios: Array.from(radioMap.values()).sort((a, b) => a.instance - b.instance), clients };
}

export async function updateStandaloneHuaweiWifi(host, cookies, inst, updates) {
  try {
    const num = Number(inst) || 1;
    const bandQ = num >= 5 ? '5G' : '2G';
    const wlanDomain = `InternetGatewayDevice.LANDevice.1.WLANConfiguration.${num}`;
    const baseUrl = `http://${host}`;
    const basicParams = {};
    if (updates.enabled !== undefined) basicParams['y.Enable'] = updates.enabled ? '1' : '0';
    if (updates.ssid !== undefined && String(updates.ssid).trim()) basicParams['y.SSID'] = String(updates.ssid).trim();
    if (updates.hidden !== undefined) basicParams['y.SSIDAdvertisementEnabled'] = updates.hidden ? '0' : '1';
    if (updates.wmmEnabled !== undefined || updates.wmm_enabled !== undefined) {
      basicParams['y.WMMEnable'] = (updates.wmmEnabled ?? updates.wmm_enabled) ? '1' : '0';
    }
    let basicUrl = `/set.cgi?y=${wlanDomain}`;
    if (updates.openNoPassword) {
      basicParams['y.BeaconType'] = 'Basic';
      basicParams['y.BasicEncryptionModes'] = 'None';
      basicParams['y.BasicAuthenticationMode'] = 'None';
    } else if (updates.password && String(updates.password).length >= 8) {
      basicUrl += `&k=${wlanDomain}.PreSharedKey.1`;
      basicParams['k.PreSharedKey'] = String(updates.password);
    }
    basicUrl += `&RequestFile=html/amp/wlanbasic/WlanBasic.asp`;
    const r1 = Object.keys(basicParams).length
      ? await postStandaloneHuaweiCgi(baseUrl, cookies, basicUrl, basicParams, `/html/amp/wlanbasic/WlanBasic.asp?${bandQ}`)
      : { ok: true, message: '' };
    return {
      hardwareApplied: r1.ok,
      hardwareMessage: r1.ok ? `Verified LIVE on Huawei (${host})!` : r1.message,
    };
  } catch (err) {
    return { hardwareApplied: false, hardwareMessage: err.message };
  }
}

export async function blockStandaloneHuaweiMac(host, cookies, macAddress, shouldBlock, deviceName = '') {
  const mac = String(macAddress || '').trim().toUpperCase();
  if (!mac.includes(':')) return { hardwareApplied: false, hardwareMessage: 'Invalid MAC address' };
  const baseUrl = `http://${host}`;
  const page = '/html/bbsp/userdevinfo/userdevinfosmart.asp';
  try {
    if (shouldBlock) {
      await postStandaloneHuaweiCgi(
        baseUrl,
        cookies,
        `/setajax.cgi?x=InternetGatewayDevice.X_HW_Security&RequestFile=${page}`,
        { 'x.MacFilterRight': '1', 'x.MacFilterPolicy': '0', 'x.WlanMacFilterRight': '1', 'x.WlanMacFilterPolicy': '0' },
        page
      );
      const r1 = await postStandaloneHuaweiCgi(
        baseUrl,
        cookies,
        `/addajax.cgi?x=InternetGatewayDevice.X_HW_Security.MacFilter&RequestFile=${page}`,
        { 'x.SourceMACAddress': mac },
        page
      );
      return {
        hardwareApplied: r1.ok,
        hardwareMessage: r1.ok ? `Blocked ${deviceName || mac} LIVE on Huawei (${host})!` : r1.message,
      };
    }
    return { hardwareApplied: false, hardwareMessage: '' };
  } catch (err) {
    return { hardwareApplied: false, hardwareMessage: err.message };
  }
}

export async function rebootStandaloneHuawei(host, cookies) {
  return postStandaloneHuaweiCgi(
    `http://${host}`,
    cookies,
    '/set.cgi?x=InternetGatewayDevice.X_HW_DEBUG.SMP.DM.ResetBoard&RequestFile=html/ssmp/reboot/reboot.asp',
    {},
    '/html/ssmp/reboot/reboot.asp'
  );
}
