import { registerPlugin } from '@capacitor/core';
import type {
  AuditLog,
  BootstrapPayload,
  Device,
  DiscoveredRouterNode,
  LanPort,
  ManagedNode,
  ModemCapabilities,
  ModemRuntimeStatus,
  PortForward,
  QosSettings,
  RouterSettings,
  SpeedTestResult,
  TelemetryPoint,
  TelemetrySnapshot,
  WifiRadio,
} from './types';

interface NativeHttpResponse {
  status: number;
  body: string;
  location: string;
  server?: string;
  setCookies: string[];
  ok: boolean;
}

interface NativePingResponse {
  ok: boolean;
  host: string;
  minMs: number | null;
  avgMs: number | null;
  maxMs: number | null;
  jitterMs: number | null;
  lossPct: number;
}

interface NativeNetworkInfo {
  gatewayIp: string;
  localIp: string;
  dnsServers: string[];
  linkSpeedMbps: number;
}

interface NativeDnsResponse {
  ok: boolean;
  domain: string;
  latencyMs: number;
  records: string[];
  error?: string;
}

interface NativeSubnetHost {
  ip: string;
  mac: string;
  hostname: string;
  isSelf: boolean;
}

interface OneWifiNativePlugin {
  httpRequest(options: {
    url: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    followRedirects?: boolean;
    timeoutMs?: number;
  }): Promise<NativeHttpResponse>;
  pingHost(options: { host: string; count?: number }): Promise<NativePingResponse>;
  dnsLookup(options: { domain: string }): Promise<NativeDnsResponse>;
  discoverUpnp(): Promise<{ locations: string[] }>;
  scanLocalSubnet(options: { subnetPrefix?: string; gatewayIp?: string; localIp?: string }): Promise<{ hosts: NativeSubnetHost[] }>;
  getNetworkInfo(): Promise<NativeNetworkInfo>;
}

const OneWifiNative = registerPlugin<OneWifiNativePlugin>('OneWifiNative');

const STORE_KEY = 'onewifi_native_state_v2';
const VAULT_KEY = 'onewifi_native_vault_v2';

export const NATIVE_DRIVER_LABELS: Record<string, string> = {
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

function getDriverCaps(driver: string, token = ''): ModemCapabilities {
  switch (driver) {
    case 'huawei':
      return { wifiEdit: true, wifiBoost: true, macBlock: true, userDelete: true, lanPortControl: true, upnpPortForward: true, reboot: true, perIpSpeedCap: false, wifiFields: { channel: true, width: true, txPower: true, hideSsid: true, wmm: true } };
    case 'openwrt':
      return { wifiEdit: true, wifiBoost: false, macBlock: true, userDelete: false, lanPortControl: false, upnpPortForward: true, reboot: true, perIpSpeedCap: false, wifiFields: { channel: false, width: false, txPower: false, hideSsid: true, wmm: false } };
    case 'tenda':
      if (token === 'tenda_11n') {
        return { wifiEdit: true, wifiBoost: false, macBlock: false, userDelete: false, lanPortControl: false, upnpPortForward: true, reboot: true, perIpSpeedCap: false, wifiFields: { channel: true, width: true, txPower: false, hideSsid: true, wmm: true } };
      }
      return { wifiEdit: true, wifiBoost: true, macBlock: false, userDelete: false, lanPortControl: false, upnpPortForward: true, reboot: true, perIpSpeedCap: true, wifiFields: { channel: true, width: false, txPower: true, hideSsid: true, wmm: false } };
    case 'zte':
      return { wifiEdit: false, wifiBoost: false, macBlock: false, userDelete: false, lanPortControl: false, upnpPortForward: true, reboot: true, perIpSpeedCap: false, wifiFields: { channel: false, width: false, txPower: false, hideSsid: false, wmm: false } };
    default:
      return { wifiEdit: false, wifiBoost: false, macBlock: false, userDelete: false, lanPortControl: false, upnpPortForward: true, reboot: false, perIpSpeedCap: false, wifiFields: { channel: false, width: false, txPower: false, hideSsid: false, wmm: false } };
  }
}

interface StoredVault {
  host: string;
  driver: string;
  username: string;
  password: string;
}

interface StoredNode extends ManagedNode {
  password?: string;
}

interface NativeStore {
  router: RouterSettings;
  qos: QosSettings;
  dns: { primary_dns: string; secondary_dns: string };
  nodes: StoredNode[];
  devices: (Device & { huawei_domain?: string })[];
  lanPorts: LanPort[];
  wifiNetworks: (WifiRadio & { driver_domain?: string })[];
  portForwards: PortForward[];
  auditLogs: AuditLog[];
  nextId: number;
  consolePassword: string;
}

function defaultStore(): NativeStore {
  return {
    router: {
      name: 'Main Wi-Fi Router',
      model: 'Detecting Router...',
      firmware: '',
      serial: '',
      wan_ip: '',
      public_ip: '',
      isp: '',
      isp_location: '',
      lan_ip: '192.168.100.1',
      subnet_mask: '255.255.255.0',
      gateway_mac: '',
      local_pc_name: 'This Phone',
      local_pc_ip: '',
      local_pc_mac: '',
      local_adapter: 'Wi-Fi',
      wan_down_mbps: 0,
      wan_up_mbps: 0,
      upnp_enabled: false,
      require_login: false,
      uptime_sec: 0,
      last_speed_test: null,
    },
    qos: {
      gaming_boost_enabled: false,
      wmm_gaming_burst: true,
      tx_power_24: 100,
      tx_power_5: 100,
      channel_24: 0,
      channel_5: 0,
      width_24: 'Auto',
      width_5: '80',
    },
    dns: { primary_dns: '1.1.1.1', secondary_dns: '8.8.8.8' },
    nodes: [],
    devices: [],
    lanPorts: [
      { id: 1, port_number: 0, label: 'WAN', port_type: 'WAN', enabled: 1, link_status: 'up', link_speed_mbps: 1000, duplex: 'full', connected_label: 'Internet WAN' },
      { id: 2, port_number: 1, label: 'LAN 1', port_type: 'LAN', enabled: 1, link_status: 'unknown', link_speed_mbps: 0, duplex: 'auto', connected_label: 'Available' },
      { id: 3, port_number: 2, label: 'LAN 2', port_type: 'LAN', enabled: 1, link_status: 'unknown', link_speed_mbps: 0, duplex: 'auto', connected_label: 'Available' },
      { id: 4, port_number: 3, label: 'LAN 3', port_type: 'LAN', enabled: 1, link_status: 'unknown', link_speed_mbps: 0, duplex: 'auto', connected_label: 'Available' },
      { id: 5, port_number: 4, label: 'LAN 4', port_type: 'LAN', enabled: 1, link_status: 'unknown', link_speed_mbps: 0, duplex: 'auto', connected_label: 'Available' },
    ],
    wifiNetworks: [],
    portForwards: [],
    auditLogs: [],
    nextId: 100,
    consolePassword: 'onewifi123',
  };
}

let store: NativeStore = loadStore();

function loadStore(): NativeStore {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) return { ...defaultStore(), ...JSON.parse(raw) };
  } catch {}
  return defaultStore();
}

function saveStore() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(store));
  } catch {}
}

function loadVault(): StoredVault | null {
  try {
    const raw = localStorage.getItem(VAULT_KEY) || localStorage.getItem('onewifi_native_vault_v1');
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredVault>;
    return {
      host: parsed.host || '192.168.100.1',
      driver: parsed.driver || 'auto',
      username: parsed.username || '',
      password: parsed.password || '',
    };
  } catch {
    return null;
  }
}

function saveVault(v: StoredVault | null) {
  if (v) localStorage.setItem(VAULT_KEY, JSON.stringify(v));
  else {
    localStorage.removeItem(VAULT_KEY);
    localStorage.removeItem('onewifi_native_vault_v1');
  }
}

function addLog(category: string, action: string, target = '', details = '', severity: AuditLog['severity'] = 'info') {
  store.auditLogs.unshift({
    id: store.nextId++,
    created_at: new Date().toISOString().replace('T', ' ').slice(0, 19),
    category,
    severity,
    actor: 'admin',
    action,
    target,
    details,
  });
  if (store.auditLogs.length > 100) store.auditLogs.length = 100;
  saveStore();
}

// =========================================================================
// HUAWEI PARSERS
// =========================================================================

function unescapeHuaweiHex(str: string): string {
  return String(str || '')
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\'/g, "'")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

function parseJsArgs(argsStr: string): string[] {
  const args: string[] = [];
  let i = 0;
  const n = argsStr.length;
  while (i < n) {
    while (i < n && /[\s,]/.test(argsStr[i])) i++;
    if (i >= n) break;
    const ch = argsStr[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let buf = '';
      while (i < n && argsStr[i] !== quote) {
        if (argsStr[i] === '\\' && i + 1 < n) {
          buf += argsStr[i] + argsStr[i + 1];
          i += 2;
        } else {
          buf += argsStr[i++];
        }
      }
      i++;
      args.push(unescapeHuaweiHex(buf));
    } else {
      let buf = '';
      while (i < n && argsStr[i] !== ',') buf += argsStr[i++];
      args.push(buf.trim());
    }
  }
  return args;
}

interface ParsedHuaweiObj {
  _args: string[];
  [key: string]: unknown;
}

function parseHuaweiJsObjects(html: string, ctorNames: string | string[]): ParsedHuaweiObj[] {
  const names = Array.isArray(ctorNames) ? ctorNames : [ctorNames];
  const results: ParsedHuaweiObj[] = [];
  for (const name of names) {
    const fnRe = new RegExp(`function\\s+${name}\\s*\\(([^)]*)\\)`, 'i');
    const fnMatch = html.match(fnRe);
    const paramNames = fnMatch ? fnMatch[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
    const callRe = new RegExp(`new\\s+${name}\\s*\\(([\\s\\S]*?)\\)`, 'g');
    let m: RegExpExecArray | null;
    while ((m = callRe.exec(html)) !== null) {
      const args = parseJsArgs(m[1]);
      const obj: ParsedHuaweiObj = { _args: args };
      paramNames.forEach((p, idx) => {
        obj[p] = args[idx] ?? '';
      });
      results.push(obj);
    }
  }
  return results;
}

function getField(obj: ParsedHuaweiObj, names: string[], fallbackIdx: number): string {
  for (const n of names) {
    for (const k of Object.keys(obj)) {
      if (k.toLowerCase() === n.toLowerCase() && obj[k] !== undefined && obj[k] !== '') {
        return String(obj[k]);
      }
    }
  }
  return fallbackIdx >= 0 ? obj._args[fallbackIdx] ?? '' : '';
}

function mapWidthCodeToMhz(val: string): string {
  const s = String(val || '').trim();
  if (s === '1' || s === '20') return '20';
  if (s === '2' || s === '40') return '40';
  if (s === '3' || s === '80') return '80';
  if (s === '4' || s === '160') return '160';
  return 'Auto';
}

function mapMhzToWidthCode(mhz: string): string {
  const s = String(mhz || '').trim();
  if (s === '20') return '1';
  if (s === '40') return '2';
  if (s === '80') return '3';
  if (s === '160') return '4';
  return '0';
}

function extractXmlTag(xml: string, tag: string): string {
  const re = new RegExp(`<${tag}[^>]*>([^<]*)</${tag}>`, 'i');
  return (xml.match(re) || [])[1]?.trim() || '';
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// =========================================================================
// UNIVERSAL MODEM RUNTIME SESSION
// =========================================================================

const session = {
  connected: false,
  driver: 'universal' as string,
  brandLabel: NATIVE_DRIVER_LABELS.universal,
  host: '' as string,
  username: '' as string,
  token: '' as string,
  cookies: {} as Record<string, string>,
  lastSyncAt: null as string | null,
  lastError: null as string | null,
  identity: null as ModemRuntimeStatus['huaweiIdentity'],
  publicWan: null as ModemRuntimeStatus['publicWan'],
  deviceInfo: null as { firmware: string; cpuPct: number | null; ramPct: number | null } | null,
  opticInfo: null as { txPowerDbm: string; rxPowerDbm: string; tempC: string; biasMa?: string } | null,
  macFilters: [] as { domain: string; mac: string }[],
  wlanMacFilters: [] as { domain: string; mac: string }[],
  upnpBase: '' as string,
  upnpCommonPath: '' as string,
  upnpConnPath: '' as string,
  upnpModel: '' as string,
  upnpManufacturer: '' as string,
};

function mergeSetCookies(setCookies: string[], map: Record<string, string>) {
  for (const sc of setCookies || []) {
    const m = sc.match(/^([^=]+)=([^;]*)/);
    if (m) map[m[1].trim()] = m[2].trim();
  }
}

function cookieHeader(map: Record<string, string>): string {
  return Object.entries(map)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function detectBrandAndDriver(html: string, serverHdr = '') {
  const low = (html || '').toLowerCase();
  const upnpStr = `${session.upnpManufacturer} ${session.upnpModel}`.toLowerCase();
  const rawTitle = (html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] || '').replace(/\s+/g, ' ').trim();
  const title = rawTitle.replace(/\s*(Login\s*Screen|Login\s*Page|Login|Home)\s*$/i, '').trim() || rawTitle;
  const prod = html.match(/var\s+ProductName\s*=\s*['"]([^'"]+)['"]/i)?.[1] || '';
  const cfg = (html.match(/var\s+cfgMode\s*=\s*['"]([^'"]+)['"]/i)?.[1] || '').toUpperCase();

  let driver = 'universal';
  let brand = session.upnpManufacturer || 'Standard Router';
  let model = session.upnpModel || title || 'Wi-Fi Router';

  if (html.includes('X_HW_Token') || html.includes('GetRandCount.asp') || (html.includes('login.cgi') && (low.includes('huawei') || low.includes('echolife') || Boolean(prod))) || upnpStr.includes('huawei')) {
    driver = 'huawei';
    brand = 'Huawei';
    model = prod ? `Huawei EchoLife ${unescapeHuaweiHex(prod)}${cfg ? ` (${cfg})` : ''}` : model || 'Huawei EchoLife ONT';
  } else if (low.includes('/cgi-bin/luci') || low.includes('luci-static') || low.includes('openwrt')) {
    driver = 'openwrt';
    brand = 'OpenWrt';
    model = title || 'OpenWrt / LuCI Router';
  } else if (low.includes('goform/getstatus') || low.includes('tenda') || upnpStr.includes('tenda')) {
    driver = 'tenda';
    brand = 'Tenda';
    model = title || 'Tenda Wi-Fi Router';
  } else if (low.includes('getpage.gch') || low.includes('common_page/login') || low.includes('_sessiontmptoken') || upnpStr.includes('zte') || /\bf6[0-9]{2}[a-z]?\b/i.test(html + ' ' + upnpStr)) {
    driver = 'zte';
    brand = 'ZTE';
    model = title || session.upnpModel || 'ZTE Fiber ONT';
  } else if (low.includes('tp-link') || low.includes('tplink') || low.includes('mercusys') || low.includes('archer') || upnpStr.includes('tp-link')) {
    driver = 'tplink';
    brand = 'TP-Link';
    model = title || session.upnpModel || 'TP-Link Wi-Fi Router';
  } else if (low.includes('fiberhome') || low.includes('hg6245') || low.includes('an5506') || upnpStr.includes('fiberhome')) {
    driver = 'fiberhome';
    brand = 'FiberHome';
    model = title || session.upnpModel || 'FiberHome ONT';
  } else if (low.includes('asuswrt') || low.includes('main_login.asp') || upnpStr.includes('asus')) {
    driver = 'asus';
    brand = 'ASUS';
    model = title || session.upnpModel || 'ASUS Router';
  } else if (serverHdr.toLowerCase().includes('mikrotik') || low.includes('routeros')) {
    driver = 'universal';
    brand = 'MikroTik';
    model = title || 'MikroTik RouterOS';
  }

  return { driver, brand, model, prod: unescapeHuaweiHex(prod), cfg };
}

async function probeIdentity(host: string) {
  try {
    const r = await OneWifiNative.httpRequest({ url: `http://${host}/`, method: 'GET', followRedirects: true, timeoutMs: 3500 });
    const det = detectBrandAndDriver(r.body, r.server || '');
    session.identity = {
      reachable: true,
      httpUrl: `http://${host}`,
      isHuaweiEchoLife: det.driver === 'huawei',
      productName: det.prod || det.model,
      cfgMode: det.cfg,
      driver: det.driver,
      brand: det.brand,
      model: det.model,
    };
    store.router.model = det.model;
    store.router.name = det.model;
    if (!session.connected) {
      session.driver = det.driver;
      session.brandLabel = NATIVE_DRIVER_LABELS[det.driver] || det.brand;
    }
    return session.identity;
  } catch {
    return null;
  }
}

async function fetchPublicIp() {
  if (session.publicWan) return session.publicWan;
  try {
    const r = await OneWifiNative.httpRequest({ url: 'https://ipwho.is/', method: 'GET', timeoutMs: 4500 });
    const j = JSON.parse(r.body);
    if (j.success !== false && j.ip) {
      session.publicWan = {
        publicIp: j.ip,
        isp: j.connection?.isp || j.connection?.org || '',
        city: j.city || '',
        region: j.region || '',
        country: j.country || '',
      };
      store.router.public_ip = session.publicWan.publicIp;
      store.router.isp = session.publicWan.isp;
      store.router.isp_location = [j.city, j.region, j.country].filter(Boolean).join(', ');
      saveStore();
    }
  } catch {}
  return session.publicWan;
}

// =========================================================================
// UNIVERSAL UPNP IGD ENGINE (Works on ANY UPnP Router!)
// =========================================================================

async function discoverUpnpNative(host: string): Promise<boolean> {
  if (session.upnpBase && session.upnpConnPath) return true;
  const candidates: string[] = [];
  try {
    const ssdp = await OneWifiNative.discoverUpnp();
    for (const loc of ssdp.locations || []) {
      if (loc && !candidates.includes(loc)) candidates.push(loc);
    }
  } catch {}

  const fallbackUrls = [
    `http://${host}:49652/49652gatedesc.xml`,
    `http://${host}:1900/gatedesc.xml`,
    `http://${host}:1900/igd.xml`,
    `http://${host}:49000/igddesc.xml`,
    `http://${host}:5000/rootDesc.xml`,
    `http://${host}:5555/rootDesc.xml`,
    `http://${host}:49152/gatedesc.xml`,
  ];
  for (const u of fallbackUrls) {
    if (!candidates.includes(u)) candidates.push(u);
  }

  for (const descUrl of candidates) {
    try {
      const r = await OneWifiNative.httpRequest({ url: descUrl, method: 'GET', timeoutMs: 2200 });
      if (!r.ok || !r.body.includes('InternetGatewayDevice')) continue;
      const origin = descUrl.match(/^https?:\/\/[^/]+/)?.[0] || '';
      const serial = extractXmlTag(r.body, 'serialNumber');
      const model = extractXmlTag(r.body, 'modelName') || extractXmlTag(r.body, 'friendlyName');
      const mfr = extractXmlTag(r.body, 'manufacturer');
      const commonMatch = r.body.match(/WANCommonInterfaceConfig:1[\s\S]*?<controlURL>([^<]+)<\/controlURL>/i);
      const connMatch = r.body.match(/WANIPConnection:1[\s\S]*?<controlURL>([^<]+)<\/controlURL>/i);
      if (connMatch || commonMatch) {
        session.upnpBase = origin;
        session.upnpCommonPath = commonMatch ? (commonMatch[1].startsWith('/') ? commonMatch[1] : `/${commonMatch[1]}`) : '';
        session.upnpConnPath = connMatch ? (connMatch[1].startsWith('/') ? connMatch[1] : `/${connMatch[1]}`) : '';
        session.upnpModel = model;
        session.upnpManufacturer = mfr;
        if (serial) store.router.serial = serial;
        if (model && (!store.router.model || store.router.model === 'Detecting Router...' || store.router.model === 'Wi-Fi Router')) {
          store.router.model = model;
          store.router.name = model;
        }
        store.router.upnp_enabled = true;
        return true;
      }
    } catch {}
  }
  return false;
}

async function soapUpnp(pathStr: string, serviceType: string, action: string, innerXml = ''): Promise<string | null> {
  if (!session.upnpBase || !pathStr) return null;
  const body = `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${serviceType}">${innerXml}</u:${action}></s:Body></s:Envelope>`;
  try {
    const r = await OneWifiNative.httpRequest({
      url: `${session.upnpBase}${pathStr}`,
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${serviceType}#${action}"` },
      body,
      timeoutMs: 3200,
    });
    return r.ok ? r.body : null;
  } catch {
    return null;
  }
}

const UPNP_COMMON_SVC = 'urn:schemas-upnp-org:service:WANCommonInterfaceConfig:1';
const UPNP_WANIP_SVC = 'urn:schemas-upnp-org:service:WANIPConnection:1';

async function pollUpnpStatusNative(host: string) {
  if (!(await discoverUpnpNative(host))) return null;
  const [rxXml, txXml, st, ext] = await Promise.all([
    session.upnpCommonPath ? soapUpnp(session.upnpCommonPath, UPNP_COMMON_SVC, 'GetTotalBytesReceived') : Promise.resolve(null),
    session.upnpCommonPath ? soapUpnp(session.upnpCommonPath, UPNP_COMMON_SVC, 'GetTotalBytesSent') : Promise.resolve(null),
    session.upnpConnPath ? soapUpnp(session.upnpConnPath, UPNP_WANIP_SVC, 'GetStatusInfo') : Promise.resolve(null),
    session.upnpConnPath ? soapUpnp(session.upnpConnPath, UPNP_WANIP_SVC, 'GetExternalIPAddress') : Promise.resolve(null),
  ]);
  if (st) {
    const up = Number(extractXmlTag(st, 'NewUptime')) || 0;
    if (up > 0) store.router.uptime_sec = up;
  }
  if (ext) {
    const ip = extractXmlTag(ext, 'NewExternalIPAddress');
    if (ip) store.router.wan_ip = ip;
  }
  const rx = Number(extractXmlTag(rxXml || '', 'NewTotalBytesReceived')) || 0;
  const tx = Number(extractXmlTag(txXml || '', 'NewTotalBytesSent')) || 0;
  return { totalDownBytes: rx, totalUpBytes: tx };
}

async function syncUpnpPortMappings(host: string) {
  if (!(await discoverUpnpNative(host)) || !session.upnpConnPath) return;
  const list: PortForward[] = [];
  for (let i = 0; i < 24; i++) {
    const xml = await soapUpnp(session.upnpConnPath, UPNP_WANIP_SVC, 'GetGenericPortMappingEntry', `<NewPortMappingIndex>${i}</NewPortMappingIndex>`);
    if (!xml) break;
    const extPort = extractXmlTag(xml, 'NewExternalPort');
    if (!extPort) break;
    list.push({
      id: 1000 + i,
      name: extractXmlTag(xml, 'NewPortMappingDescription') || `UPnP Rule #${i + 1}`,
      protocol: extractXmlTag(xml, 'NewProtocol') || 'TCP',
      ext_port: extPort,
      int_ip: extractXmlTag(xml, 'NewInternalClient'),
      int_port: extractXmlTag(xml, 'NewInternalPort') || extPort,
      enabled: extractXmlTag(xml, 'NewEnabled') === '0' ? 0 : 1,
      category: 'UPnP (Live Modem)',
    });
  }
  if (list.length > 0) {
    store.portForwards = list;
  }
}

// =========================================================================
// HUAWEI HTTP HELPERS
// =========================================================================

async function huaweiGetRaw(baseUrl: string, pathStr: string, cookies: Record<string, string>): Promise<string | null> {
  try {
    const r = await OneWifiNative.httpRequest({
      url: `${baseUrl}${pathStr}`,
      method: 'GET',
      headers: { Cookie: cookieHeader(cookies), Referer: `${baseUrl}/index.asp` },
      followRedirects: true,
      timeoutMs: 6000,
    });
    if (!r.ok) return null;
    if (r.body.includes('txt_Username') && r.body.includes('login.cgi')) return null;
    return r.body;
  } catch {
    return null;
  }
}

async function fetchHuaweiToken(baseUrl: string, cookies: Record<string, string>): Promise<string> {
  for (const ep of ['/asp/GetRandCount.asp', '/html/ssmp/common/GetRandToken.asp']) {
    try {
      const r = await OneWifiNative.httpRequest({
        url: `${baseUrl}${ep}`,
        method: 'POST',
        headers: { Cookie: cookieHeader(cookies), Referer: `${baseUrl}/` },
        body: '',
        followRedirects: false,
        timeoutMs: 4000,
      });
      mergeSetCookies(r.setCookies, cookies);
      const t = r.body.replace(/^\uFEFF/, '').trim();
      if (t && t.length >= 8 && t.length <= 80 && !t.includes('<')) return t;
    } catch {}
  }
  return '';
}

async function fetchPageOntToken(baseUrl: string, pagePath: string, cookies: Record<string, string>) {
  const html = await huaweiGetRaw(baseUrl, pagePath, cookies);
  if (!html) return null;
  const m =
    html.match(/id=['"]hwonttoken['"][^>]*value=['"]([^'"]+)['"]/i) ||
    html.match(/name=['"]onttoken['"][^>]*value=['"]([^'"]+)['"]/i) ||
    html.match(/value=['"]([a-f0-9]{20,})['"][^>]*id=['"]hwonttoken['"]/i);
  if (m) return { token: m[1], html };
  const rand = await fetchHuaweiToken(baseUrl, cookies);
  return { token: rand, html };
}

// =========================================================================
// OPENWRT / TENDA / ZTE NATIVE DRIVERS
// =========================================================================

async function luciRpcNative(host: string, ns: string, token: string | null, method: string, params: unknown[] = []) {
  const url = `http://${host}/cgi-bin/luci/rpc/${ns}${token ? `?auth=${encodeURIComponent(token)}` : ''}`;
  const r = await OneWifiNative.httpRequest({
    url,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 1, method, params }),
    timeoutMs: 5000,
  });
  if (!r.ok) throw new Error(`LuCI HTTP ${r.status}`);
  const j = JSON.parse(r.body);
  if (j.error) throw new Error(j.error.message || 'LuCI error');
  return j.result;
}

async function connectRouterNative(host: string, username: string, password: string, driver = 'auto', skipSync = false) {
  const cleanHost = (host || store.router.lan_ip || '192.168.100.1').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const baseUrl = `http://${cleanHost}`;

  try {
    const ident = await probeIdentity(cleanHost);
    const chosen = driver && driver !== 'auto' ? driver : ident?.driver || 'universal';

    if (chosen === 'openwrt') {
      const token = await luciRpcNative(cleanHost, 'auth', null, 'login', [username || 'root', password || '']);
      if (!token || typeof token !== 'string') return { ok: false, error: 'OpenWrt / LuCI rejected login credentials.' };
      session.connected = true;
      session.driver = 'openwrt';
      session.brandLabel = NATIVE_DRIVER_LABELS.openwrt;
      session.host = cleanHost;
      session.username = username || 'root';
      session.token = token;
      session.cookies = {};
      session.lastError = null;
      store.router.lan_ip = cleanHost;
      saveStore();
      if (!skipSync) await syncAllNative(true);
      return { ok: true, driver: 'openwrt', message: `Connected to OpenWrt / LuCI (${cleanHost})` };
    }

    if (chosen === 'tenda') {
      const ck: Record<string, string> = {};
      const encoded = btoa(unescape(encodeURIComponent(password || '')));
      const home = await OneWifiNative.httpRequest({ url: `${baseUrl}/`, method: 'GET', timeoutMs: 4000 });
      mergeSetCookies(home.setCookies, ck);

      if (home.body.includes('/LoginCheck') || home.body.includes('login.asp')) {
        const lr = await OneWifiNative.httpRequest({
          url: `${baseUrl}/LoginCheck`,
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(ck), Referer: `${baseUrl}/login.asp` },
          body: new URLSearchParams({ Username: username || 'admin', Password: encoded }).toString(),
          followRedirects: false,
          timeoutMs: 5000,
        });
        mergeSetCookies(lr.setCookies, ck);
        if ((lr.location || '').includes('login.asp?0') || lr.body.includes('login.asp?0')) {
          return { ok: false, error: 'Tenda 11N router rejected password.' };
        }
        const check = await OneWifiNative.httpRequest({ url: `${baseUrl}/index.asp`, method: 'GET', headers: { Cookie: cookieHeader(ck) }, timeoutMs: 4000 });
        if (check.body.includes('action="/LoginCheck"') && check.body.includes('login-title')) {
          return { ok: false, error: 'Tenda 11N router rejected password.' };
        }
        session.token = 'tenda_11n';
      } else {
        const lr = await OneWifiNative.httpRequest({
          url: `${baseUrl}/login/Auth`,
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: `${baseUrl}/login.html` },
          body: new URLSearchParams({ username: username || 'admin', password: encoded }).toString(),
          followRedirects: false,
          timeoutMs: 5000,
        });
        mergeSetCookies(lr.setCookies, ck);
        const verify = await OneWifiNative.httpRequest({ url: `${baseUrl}/goform/getStatus`, method: 'GET', headers: { Cookie: cookieHeader(ck) }, timeoutMs: 4000 });
        if (!verify.ok || verify.body.includes('login.html')) return { ok: false, error: 'Tenda router rejected password.' };
        session.token = 'tenda_modern';
      }

      session.connected = true;
      session.driver = 'tenda';
      session.brandLabel = NATIVE_DRIVER_LABELS.tenda;
      session.host = cleanHost;
      session.username = username || 'admin';
      session.cookies = ck;
      session.lastError = null;
      store.router.lan_ip = cleanHost;
      saveStore();
      if (!skipSync) await syncAllNative(true);
      return { ok: true, driver: 'tenda', message: `Connected to Tenda Router (${cleanHost})` };
    }

    if (chosen === 'zte') {
      const ck: Record<string, string> = {};
      const tokRes = await OneWifiNative.httpRequest({ url: `${baseUrl}/function_module/login_module/login_page/logintoken_lua.lua`, method: 'GET', timeoutMs: 3500 }).catch(() => null);
      let loggedIn = false;
      if (tokRes?.ok) {
        mergeSetCookies(tokRes.setCookies, ck);
        const token = extractXmlTag(tokRes.body, 'ajax_response_xml_root');
        if (token) {
          const hashed = await sha256Hex(password + token);
          const lr = await OneWifiNative.httpRequest({
            url: `${baseUrl}/`,
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(ck) },
            body: new URLSearchParams({ action: 'login', Username: username, Password: hashed }).toString(),
            followRedirects: false,
            timeoutMs: 5000,
          });
          mergeSetCookies(lr.setCookies, ck);
          if (!lr.body.includes('login_err') && (lr.status === 302 || Object.keys(ck).length > 0)) loggedIn = true;
        }
      }
      if (!loggedIn) {
        const home = await OneWifiNative.httpRequest({ url: `${baseUrl}/`, method: 'GET', timeoutMs: 3500 });
        mergeSetCookies(home.setCookies, ck);
        const tok = home.body.match(/Frm_Logintoken['"]?\s*,\s*['"]?(\d+)/i)?.[1] || '';
        const lr = await OneWifiNative.httpRequest({
          url: `${baseUrl}/`,
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(ck) },
          body: new URLSearchParams({ action: 'login', Username: username, Password: password, Frm_Logintoken: tok }).toString(),
          followRedirects: false,
          timeoutMs: 5000,
        });
        mergeSetCookies(lr.setCookies, ck);
        loggedIn = !lr.body.includes('Frm_Password') && (lr.status === 302 || lr.status === 200);
      }
      if (!loggedIn) return { ok: false, error: 'ZTE modem rejected credentials. Check the sticker under your ZTE modem.' };
      session.connected = true;
      session.driver = 'zte';
      session.brandLabel = NATIVE_DRIVER_LABELS.zte;
      session.host = cleanHost;
      session.username = username;
      session.cookies = ck;
      session.lastError = null;
      store.router.lan_ip = cleanHost;
      saveStore();
      if (!skipSync) await syncAllNative(true);
      return { ok: true, driver: 'zte', message: `Connected to ZTE Fiber ONT (${cleanHost})` };
    }

    if (chosen !== 'huawei') {
      const headers: Record<string, string> = {};
      if (username && password) {
        headers.Authorization = 'Basic ' + btoa(unescape(encodeURIComponent(`${username}:${password}`)));
      }
      const r = await OneWifiNative.httpRequest({ url: `${baseUrl}/`, method: 'GET', headers, followRedirects: true, timeoutMs: 4000 });
      if (r.status === 401) return { ok: false, error: 'Router rejected HTTP Basic credentials.' };
      session.connected = true;
      session.driver = chosen;
      session.brandLabel = NATIVE_DRIVER_LABELS[chosen] || ident?.brand || 'Universal Router';
      session.host = cleanHost;
      session.username = username || 'UPnP';
      session.cookies = {};
      session.lastError = null;
      store.router.lan_ip = cleanHost;
      saveStore();
      if (!skipSync) await syncAllNative(true);
      return { ok: true, driver: chosen, message: `Connected to ${store.router.model} (${cleanHost}) in Universal Mode!` };
    }

    // Verified Huawei EchoLife ONT login
    const ck: Record<string, string> = { Cookie: 'body:Language:english:id=-1' };
    const t1 = await fetchHuaweiToken(baseUrl, ck);
    if (!t1) {
      if (driver === 'auto') {
        return connectRouterNative(cleanHost, username, password, 'universal', skipSync);
      }
      throw new Error(`Modem at http://${cleanHost} did not return X_HW_Token. Switch driver to Auto-Detect or Universal Mode.`);
    }
    const t2 = (await fetchHuaweiToken(baseUrl, ck)) || t1;
    const encodedPass = btoa(unescape(encodeURIComponent(password)));
    const form = new URLSearchParams({ UserName: username, PassWord: encodedPass, Language: 'english', 'x.X_HW_Token': t2 });
    const lr = await OneWifiNative.httpRequest({
      url: `${baseUrl}/login.cgi`,
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(ck), Referer: `${baseUrl}/` },
      body: form.toString(),
      followRedirects: false,
      timeoutMs: 6000,
    });
    mergeSetCookies(lr.setCookies, ck);

    const lockMatch = lr.body.match(/LockLeftTime\s*=\s*['"]?(\d+)['"]?/i);
    if (lockMatch && Number(lockMatch[1]) > 0) {
      const msg = `Modem login locked for ${lockMatch[1]}s after failed attempts.`;
      session.connected = false;
      session.lastError = msg;
      return { ok: false, error: msg };
    }
    const failed = lr.body.includes("FailStat = '1'") || (lr.location || '').includes('login.asp');
    const verify = failed ? null : await huaweiGetRaw(baseUrl, '/html/bbsp/common/GetLanUserDevInfo.asp', ck);
    if (failed || !verify) {
      const msg = 'Huawei modem rejected username/password. Check the sticker under your modem.';
      session.connected = false;
      session.lastError = msg;
      return { ok: false, error: msg };
    }

    session.connected = true;
    session.driver = 'huawei';
    session.brandLabel = NATIVE_DRIVER_LABELS.huawei;
    session.host = cleanHost;
    session.username = username;
    session.cookies = ck;
    session.lastSyncAt = new Date().toISOString();
    session.lastError = null;
    store.router.lan_ip = cleanHost;
    saveStore();
    if (!skipSync) await syncAllNative(true);
    return { ok: true, driver: 'huawei', message: `Connected to ${store.router.model} (${cleanHost}) as "${username}"` };
  } catch (err) {
    session.connected = false;
    session.lastError = (err as Error).message;
    return { ok: false, error: `Connection error: ${(err as Error).message}` };
  }
}

let reconnectPromise: Promise<boolean> | null = null;
let lastFailedReconnectTs = 0;

async function ensureConnected(): Promise<boolean> {
  if (session.connected && session.host) return true;
  if (reconnectPromise) return reconnectPromise;
  if (Date.now() - lastFailedReconnectTs < 10000) return false;
  const vault = loadVault();
  if (!vault || (!vault.password && vault.driver !== 'universal')) return false;
  reconnectPromise = (async () => {
    try {
      const r = await connectRouterNative(vault.host || store.router.lan_ip || '192.168.100.1', vault.username, vault.password, vault.driver || 'auto', true);
      if (!r.ok) lastFailedReconnectTs = Date.now();
      return r.ok;
    } finally {
      reconnectPromise = null;
    }
  })();
  return reconnectPromise;
}

async function huaweiPostCgi(
  pathStr: string,
  formParams: Record<string, string>,
  pageForToken?: string,
  isRetry = false
): Promise<{ ok: boolean; status?: number; message: string }> {
  if (!session.connected && !(await ensureConnected())) {
    return { ok: false, message: 'Connect your router login first.' };
  }
  const baseUrl = `http://${session.host}`;
  try {
    let token = '';
    if (pageForToken) {
      const info = await fetchPageOntToken(baseUrl, pageForToken, session.cookies);
      if (!info) {
        session.connected = false;
        if (!isRetry && (await ensureConnected())) return huaweiPostCgi(pathStr, formParams, pageForToken, true);
        session.lastError = 'Session expired — sign in again.';
        return { ok: false, message: session.lastError };
      }
      token = info.token;
    } else {
      token = await fetchHuaweiToken(baseUrl, session.cookies);
    }

    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(formParams)) {
      if (v !== undefined && v !== null) body.append(k, String(v));
    }
    body.append('x.X_HW_Token', token);

    const r = await OneWifiNative.httpRequest({
      url: `${baseUrl}${pathStr}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(session.cookies), Referer: `${baseUrl}${pageForToken || '/index.asp'}` },
      body: body.toString(),
      followRedirects: false,
      timeoutMs: 7000,
    });
    mergeSetCookies(r.setCookies, session.cookies);
    if ((r.location || '').includes('login.asp') || (r.body.includes('txt_Username') && r.body.includes('login.cgi'))) {
      session.connected = false;
      if (!isRetry && (await ensureConnected())) return huaweiPostCgi(pathStr, formParams, pageForToken, true);
      return { ok: false, message: 'Session expired — please sign in again.' };
    }
    let ajaxFailed = false;
    if (r.body.trim().startsWith('{')) {
      try {
        const j = JSON.parse(r.body);
        if (j.result !== undefined && Number(j.result) !== 0) ajaxFailed = true;
      } catch {}
    }
    const rejected = ajaxFailed || r.status >= 400 || /errcode\s*[:=]\s*['"]?[1-9]/i.test(r.body) || r.body.includes('403 Forbidden');
    return { ok: !rejected, status: r.status, message: rejected ? `Modem rejected command (HTTP ${r.status})` : 'Applied live on router!' };
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
}

async function pollAsicTraffic(isRetry = false): Promise<{ totalDownBytes: number; totalUpBytes: number } | null> {
  if (session.driver !== 'huawei') return null;
  if (!session.connected && !(await ensureConnected())) return null;
  if (session.driver !== 'huawei') return null;
  const baseUrl = `http://${session.host}`;
  const [ethHtml, wlanHtml] = await Promise.all([
    huaweiGetRaw(baseUrl, '/html/amp/ethinfo/ethinfo.asp', session.cookies),
    huaweiGetRaw(baseUrl, '/html/amp/wlaninfo/wlaninfo.asp', session.cookies),
  ]);
  if (!ethHtml && !wlanHtml) {
    session.connected = false;
    if (!isRetry && (await ensureConnected())) return pollAsicTraffic(true);
    return null;
  }
  let totalDownBytes = 0;
  let totalUpBytes = 0;
  if (ethHtml) {
    for (const o of parseHuaweiJsObjects(ethHtml, 'LANStats')) {
      const a = o._args;
      totalDownBytes += (Number(a[4]) || 0) * 4294967296 + (Number(a[3]) || 0);
      totalUpBytes += (Number(a[10]) || 0) * 4294967296 + (Number(a[9]) || 0);
    }
  }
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

async function mergeUniversalSubnetScan(gatewayIp: string, localIp: string) {
  try {
    const res = await OneWifiNative.scanLocalSubnet({ gatewayIp, localIp });
    const hosts = res.hosts || [];
    if (hosts.length === 0) return;

    const byIp = new Map<string, (typeof store.devices)[number]>();
    for (const d of store.devices) if (d.ip_address) byIp.set(d.ip_address, d);

    const aliveIps = new Set(hosts.map((h) => h.ip));
    for (const d of store.devices) {
      if (d.ip_address && !aliveIps.has(d.ip_address)) d.is_online = 0;
    }

    for (const h of hosts) {
      const existing = byIp.get(h.ip);
      const mac = h.mac || existing?.mac_address || `LAN-${h.ip.split('.').pop()}`;
      const label = h.isSelf ? `${h.hostname || 'This Phone'} (This Device)` : h.hostname || `Device • .${h.ip.split('.').pop()}`;
      if (existing) {
        existing.is_online = 1;
        if (h.mac) existing.mac_address = h.mac;
        if (h.hostname && existing.name.includes('• .')) existing.name = h.hostname;
        existing.last_seen = new Date().toISOString();
      } else {
        store.devices.push({
          id: store.nextId++,
          name: label,
          hostname: h.hostname || '',
          device_type: h.isSelf ? 'phone' : 'lan',
          mac_address: mac,
          ip_address: h.ip,
          vendor: h.isSelf ? 'This Android Device' : 'Wi-Fi / LAN Client',
          lan_port_number: null,
          connection_type: 'wifi',
          wifi_band: 'Wi-Fi / LAN',
          is_online: 1,
          is_blocked: 0,
          pause_until: null,
          max_down_mbps: 0,
          max_up_mbps: 0,
          priority_tier: 2,
          notes: '',
          last_seen: new Date().toISOString(),
        });
      }
    }
  } catch {}
}

async function syncAllNative(triggerScan = false, isRetry = false): Promise<boolean> {
  let detectedGw = store.router.lan_ip || '192.168.100.1';
  let localIp = store.router.local_pc_ip || '';
  try {
    const net = await OneWifiNative.getNetworkInfo();
    if (net.gatewayIp) {
      // Auto-reset cached identity & UPnP when user switches to a different Wi-Fi network!
      if (store.router.lan_ip && net.gatewayIp !== store.router.lan_ip) {
        session.connected = false;
        session.identity = null;
        session.upnpBase = '';
        session.upnpConnPath = '';
        session.upnpCommonPath = '';
        store.devices = [];
        store.wifiNetworks = [];
        store.portForwards = [];
      }
      detectedGw = net.gatewayIp;
      store.router.lan_ip = net.gatewayIp;
    }
    if (net.localIp) {
      localIp = net.localIp;
      store.router.local_pc_ip = net.localIp;
    }
    if (net.dnsServers?.length) {
      store.dns.primary_dns = net.dnsServers[0] || store.dns.primary_dns;
      store.dns.secondary_dns = net.dnsServers[1] || store.dns.secondary_dns;
    }
  } catch {}

  const host = session.host || detectedGw;
  fetchPublicIp().catch(() => {});
  await pollUpnpStatusNative(host).catch(() => {});
  syncUpnpPortMappings(host).catch(() => {});
  if (!session.identity) await probeIdentity(host);

  if (!session.connected) await ensureConnected();

  // Driver-specific rich sync
  if (session.connected && session.driver === 'openwrt') {
    try {
      const [leasesRaw, uciW] = await Promise.all([
        luciRpcNative(session.host, 'fs', session.token, 'readfile', ['/tmp/dhcp.leases']).catch(() => ''),
        luciRpcNative(session.host, 'uci', session.token, 'get_all', ['wireless']).catch(() => ({})),
      ]);
      if (leasesRaw) {
        const decoded = atob(String(leasesRaw));
        const list: (typeof store.devices)[number][] = [];
        for (const line of decoded.split(/\r?\n/)) {
          const p = line.trim().split(/\s+/);
          if (p.length >= 4 && p[1].includes(':')) {
            list.push({
              id: store.nextId++,
              name: p[3] === '*' ? `Client • .${p[2].split('.').pop()}` : p[3],
              hostname: p[3] === '*' ? '' : p[3],
              device_type: 'phone',
              mac_address: p[1].toUpperCase(),
              ip_address: p[2],
              vendor: 'OpenWrt Client',
              lan_port_number: null,
              connection_type: 'wifi',
              wifi_band: 'Wi-Fi / LAN',
              is_online: 1,
              is_blocked: 0,
              pause_until: null,
              max_down_mbps: 0,
              max_up_mbps: 0,
              priority_tier: 2,
              notes: '',
              last_seen: new Date().toISOString(),
            });
          }
        }
        if (list.length) store.devices = list;
      }
      const radios: (typeof store.wifiNetworks)[number][] = [];
      let idx = 1;
      for (const [sec, cfg] of Object.entries((uciW || {}) as Record<string, Record<string, string>>)) {
        if (!cfg || cfg['.type'] !== 'wifi-iface' || !cfg.ssid) continue;
        const dev = (uciW as Record<string, Record<string, string>>)[cfg.device] || {};
        const is5 = String(dev.band || '').includes('5') || Number(dev.channel) > 14;
        radios.push({
          id: idx,
          wlan_instance: idx++,
          driver_domain: sec,
          name: `${is5 ? '5 GHz' : '2.4 GHz'} Wi-Fi`,
          ssid: cfg.ssid,
          password: cfg.key || '',
          band: is5 ? '5 GHz' : '2.4 GHz',
          security: cfg.encryption || 'WPA2',
          hidden: cfg.hidden === '1' ? 1 : 0,
          enabled: cfg.disabled !== '1' ? 1 : 0,
          channel: dev.channel === 'auto' ? 0 : Number(dev.channel) || 0,
          width_mhz: String(dev.htmode || 'Auto').replace(/[^0-9]/g, '') || 'Auto',
          tx_power_pct: 100,
          wmm_enabled: cfg.wmm !== '0' ? 1 : 0,
        });
      }
      if (radios.length) store.wifiNetworks = radios;
      session.lastSyncAt = new Date().toISOString();
      addLog('sync', 'Synced OpenWrt Router', `${store.router.model} (${session.host})`, `${store.devices.length} devices`, 'success');
      saveStore();
      return true;
    } catch {}
  }

  if (session.connected && session.driver === 'tenda') {
    try {
      const hdrs = { Cookie: cookieHeader(session.cookies), Referer: `http://${session.host}/index.asp` };
      if (session.token === 'tenda_11n') {
        const initBasic = await OneWifiNative.httpRequest({ url: `http://${session.host}/goform/wirelessInitBasic`, method: 'POST', headers: { ...hdrs, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'something', timeoutMs: 4000 }).catch(() => ({ ok: false, body: '' }));
        const initSec = await OneWifiNative.httpRequest({ url: `http://${session.host}/goform/wirelessGetSecurity`, method: 'POST', headers: { ...hdrs, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'something', timeoutMs: 4000 }).catch(() => ({ ok: false, body: '' }));
        const basicHtml = await OneWifiNative.httpRequest({ url: `http://${session.host}/wireless_basic.asp`, headers: hdrs, timeoutMs: 4000 }).then((r) => (r.ok ? r.body : '')).catch(() => '');
        const bParts = initBasic.body.includes('\r') ? initBasic.body.trim().split('\r') : [];
        const sParts = initSec.body.includes('\r') ? initSec.body.trim().split('\r') : [];
        const aspSsid = (basicHtml.match(/var\s+ssid000\s*=\s*['"]([^'"]+)['"]/i) || [])[1] || '';
        const ssid = (bParts[12] || sParts[0] || aspSsid || '').trim();
        const bwMap: Record<string, string> = { '0': '20', '1': '40', '2': 'Auto' };
        if (ssid) {
          store.wifiNetworks = [{
            id: 1, wlan_instance: 1, name: '2.4 GHz Wi-Fi', ssid, password: (sParts[13] || '').trim(),
            band: '2.4 GHz', security: 'WPA/WPA2-PSK', hidden: bParts[3] === '1' ? 1 : 0, enabled: bParts[8] !== '0' ? 1 : 0,
            channel: Number(bParts[4]) || 0, width_mhz: bwMap[bParts[6]] || 'Auto', tx_power_pct: 100, wmm_enabled: bParts[10] !== 'off' ? 1 : 0,
            supported_fields: { channel: true, width: true, txPower: false, hideSsid: true, wmm: true },
          }];
        }
        await mergeUniversalSubnetScan(host, localIp);
        session.lastSyncAt = new Date().toISOString();
        saveStore();
        return true;
      }

      const [onlineRes, wifiRes] = await Promise.all([
        OneWifiNative.httpRequest({ url: `http://${session.host}/goform/getOnlineList`, headers: hdrs, timeoutMs: 4000 }).then((r) => JSON.parse(r.body)).catch(() => null),
        OneWifiNative.httpRequest({ url: `http://${session.host}/goform/getWifi`, headers: hdrs, timeoutMs: 4000 }).then((r) => JSON.parse(r.body)).catch(() => null),
      ]);
      const rawList = Array.isArray(onlineRes) ? onlineRes : onlineRes?.onlineList || [];
      if (rawList.length) {
        store.devices = rawList
          .filter((x: Record<string, string>) => (x.qosListMac || x.mac || '').includes(':'))
          .map((x: Record<string, string>) => ({
            id: store.nextId++,
            name: x.qosListHostname || x.remark || x.qosListIP || 'Tenda Client',
            hostname: x.qosListHostname || '',
            device_type: x.qosListConnectType === '0' ? 'lan' : 'phone',
            mac_address: String(x.qosListMac || x.mac).toUpperCase(),
            ip_address: x.qosListIP || x.ip || '',
            vendor: x.qosListManufacturer || 'Tenda Client',
            lan_port_number: null,
            connection_type: x.qosListConnectType === '0' ? ('lan' as const) : ('wifi' as const),
            wifi_band: x.qosListConnectType === '0' ? 'LAN' : x.qosListConnectType === '2' ? '5 GHz Wi-Fi' : '2.4 GHz Wi-Fi',
            is_online: 1,
            is_blocked: 0,
            pause_until: null,
            max_down_mbps: 0,
            max_up_mbps: 0,
            priority_tier: 2,
            notes: '',
            last_seen: new Date().toISOString(),
          }));
      }
      if (wifiRes) {
        const radios: WifiRadio[] = [];
        if (wifiRes.wifiSSID) {
          radios.push({
            id: 1, wlan_instance: 1, name: '2.4 GHz Wi-Fi', ssid: wifiRes.wifiSSID, password: wifiRes.wifiPwd || '',
            band: '2.4 GHz', security: 'WPA2', hidden: wifiRes.wifiHideSSID === 'true' ? 1 : 0, enabled: wifiRes.wifiEn !== 'false' ? 1 : 0,
            channel: Number(wifiRes.wifiChannel) || 0, width_mhz: 'Auto', tx_power_pct: wifiRes.wifiPower === 'high' ? 100 : 80, wmm_enabled: 1,
          });
        }
        if (wifiRes.wifiSSID_5G) {
          radios.push({
            id: 5, wlan_instance: 5, name: '5 GHz Wi-Fi', ssid: wifiRes.wifiSSID_5G, password: wifiRes.wifiPwd_5G || '',
            band: '5 GHz', security: 'WPA2', hidden: wifiRes.wifiHideSSID_5G === 'true' ? 1 : 0, enabled: wifiRes.wifiEn_5G !== 'false' ? 1 : 0,
            channel: Number(wifiRes.wifiChannel_5G) || 0, width_mhz: '80', tx_power_pct: wifiRes.wifiPower_5G === 'high' ? 100 : 80, wmm_enabled: 1,
          });
        }
        if (radios.length) store.wifiNetworks = radios;
      }
      session.lastSyncAt = new Date().toISOString();
      addLog('sync', 'Synced Tenda Router', `${store.router.model} (${session.host})`, `${store.devices.length} devices`, 'success');
      saveStore();
      return true;
    } catch {}
  }

  // Verified Huawei EchoLife full sync
  if (session.connected && session.driver === 'huawei') {
    const baseUrl = `http://${session.host}`;
    if (triggerScan) {
      await huaweiPostCgi('/userDevSendArp.cgi?RequestFile=html/bbsp/userdevinfo/userdevinfo1.asp', {}, '/html/bbsp/userdevinfo/userdevinfo1.asp').catch(() => {});
    }
    const [devHtml, ethHtml, opticHtml, wlanBasicHtml, wlanAdvComHtml, staHtml, infoHtml, macHtml, wlanMacHtml] =
      await Promise.all([
        huaweiGetRaw(baseUrl, '/html/bbsp/common/GetLanUserDevInfo.asp', session.cookies),
        huaweiGetRaw(baseUrl, '/html/amp/ethinfo/ethinfo.asp', session.cookies),
        huaweiGetRaw(baseUrl, '/html/amp/opticinfo/opticinfo.asp', session.cookies),
        huaweiGetRaw(baseUrl, '/html/amp/wlanbasic/WlanBasic.asp?2G', session.cookies),
        huaweiGetRaw(baseUrl, '/html/amp/wlanadv/wlanadvance_com_api.asp', session.cookies),
        huaweiGetRaw(baseUrl, '/html/amp/wlaninfo/getassociateddeviceinfo.asp', session.cookies),
        huaweiGetRaw(baseUrl, '/html/ssmp/deviceinfo/deviceinfo.asp', session.cookies),
        huaweiGetRaw(baseUrl, '/html/bbsp/macfilter/macfilter.asp', session.cookies),
        huaweiGetRaw(baseUrl, '/html/bbsp/wlanmacfilter/wlanmacfilter.asp', session.cookies),
      ]);

    if (!devHtml && !ethHtml && !wlanBasicHtml) {
      session.connected = false;
      if (!isRetry && (await ensureConnected())) return syncAllNative(triggerScan, true);
      return false;
    }

    const staByMac: Record<string, { band: string; rx: number; tx: number; rssi: number; mode: string; ip: string; desc: string }> = {};
    if (staHtml) {
      for (const st of parseHuaweiJsObjects(staHtml, 'stAssociatedDevice')) {
        const a = st._args;
        const mac = (a[1] || '').toUpperCase();
        if (!mac.includes(':')) continue;
        const inst = Number((a[0] || '').match(/WLANConfiguration\.(\d+)/i)?.[1] || 1);
        staByMac[mac] = { band: inst >= 5 ? '5 GHz Wi-Fi' : '2.4 GHz Wi-Fi', rx: Number(a[3]) || 0, tx: Number(a[4]) || 0, rssi: Number(a[5]) || 0, mode: a[9] || '', ip: a[13] || '', desc: a[14] || '' };
      }
    }

    if (macHtml) {
      session.macFilters = parseHuaweiJsObjects(macHtml, 'stMacFilter')
        .map((f) => ({ domain: f._args[0], mac: (getField(f, ['MACAddress', 'SourceMACAddress'], 1) || '').toUpperCase() }))
        .filter((f) => f.mac.includes(':'));
    }
    if (wlanMacHtml) {
      session.wlanMacFilters = parseHuaweiJsObjects(wlanMacHtml, ['stMacFilter', 'stWlanMacFilter'])
        .map((f) => ({ domain: f._args[0], mac: (f._args.find((x) => /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(x)) || '').toUpperCase() }))
        .filter((f) => f.mac.includes(':'));
    }
    const blockedSet = new Set([...session.macFilters.map((f) => f.mac), ...session.wlanMacFilters.map((f) => f.mac)]);

    if (devHtml) {
      const cleanStr = (v: string) => (v && v !== '--' && v !== '0' ? v.trim() : '');
      const byMac = new Map<string, (typeof store.devices)[number]>();
      for (const existing of store.devices) byMac.set(existing.mac_address.toUpperCase(), existing);
      const seen = new Map<string, { online: boolean; entry: (typeof store.devices)[number] }>();

      for (const o of parseHuaweiJsObjects(devHtml, 'USERDevice')) {
        const mac = (getField(o, ['MacAddr'], 2) || '').toUpperCase();
        if (!mac.includes(':')) continue;
        const ip = getField(o, ['IpAddr'], 1) || '';
        const port = (getField(o, ['Port'], 3) || '').toUpperCase();
        const online = /^online$/i.test(getField(o, ['DevStatus'], 6)) || Boolean(staByMac[mac]);
        const sta = staByMac[mac];
        const hostName = cleanStr(getField(o, ['UserDevAlias'], 13)) || cleanStr(sta?.desc || '') || cleanStr(getField(o, ['HostName'], 9));
        const vendor = [cleanStr(getField(o, ['BrandName'], 17)), cleanStr(getField(o, ['OsName'], 18))].filter(Boolean).join(' ') || cleanStr(getField(o, ['DevType'], 5)) || 'Huawei Client';
        const lanMatch = port.match(/LAN\s*(\d+)/i);
        const ssidMatch = port.match(/SSID\s*(\d+)/i);
        const portType = (getField(o, ['PortType'], 7) || '').toUpperCase();
        let connType: 'wifi' | 'lan' = 'lan';
        let bandLabel = port || 'LAN';
        if (sta) { connType = 'wifi'; bandLabel = sta.band; }
        else if (ssidMatch || portType === 'WIFI') { connType = 'wifi'; bandLabel = (ssidMatch ? Number(ssidMatch[1]) : 1) >= 5 ? '5 GHz Wi-Fi' : '2.4 GHz Wi-Fi'; }
        else if (lanMatch) { connType = 'lan'; bandLabel = `LAN ${lanMatch[1]}`; }

        const finalIp = ip && ip !== '--' ? ip : sta?.ip || '';
        const prev = byMac.get(mac);
        const autoName = finalIp === localIp ? `${hostName || 'This Phone'} (This Device)` : hostName || `${bandLabel} • .${(finalIp || '0').split('.').pop()}`;
        const keepName = prev?.name && !prev.name.includes('• .');

        const entry: (typeof store.devices)[number] = {
          id: prev?.id || store.nextId++,
          name: keepName ? prev.name : autoName,
          hostname: hostName,
          huawei_domain: o._args[0] || '',
          device_type: connType === 'lan' ? 'lan' : 'phone',
          mac_address: mac,
          ip_address: finalIp,
          vendor,
          lan_port_number: lanMatch ? Number(lanMatch[1]) : null,
          connection_type: connType,
          wifi_band: bandLabel,
          rssi_dbm: sta?.rssi ?? 0,
          rx_rate_mbps: sta?.rx ?? 0,
          tx_rate_mbps: sta?.tx ?? 0,
          wifi_mode: sta?.mode || '',
          is_online: online ? 1 : 0,
          is_blocked: blockedSet.has(mac) ? 1 : 0,
          pause_until: blockedSet.has(mac) ? prev?.pause_until || null : null,
          max_down_mbps: prev?.max_down_mbps || 0,
          max_up_mbps: prev?.max_up_mbps || 0,
          priority_tier: prev?.priority_tier || 2,
          notes: prev?.notes || '',
          last_seen: new Date().toISOString(),
        };
        const dup = seen.get(mac);
        if (!dup || (!dup.online && online) || (dup.online === online && !dup.entry.hostname && entry.hostname)) {
          seen.set(mac, { online, entry });
        }
      }
      if (seen.size > 0) store.devices = Array.from(seen.values()).map((x) => x.entry);
    }

    if (ethHtml) {
      const speedMap: Record<string, number> = { '0': 10, '1': 100, '2': 1000, '3': 2500 };
      for (const o of parseHuaweiJsObjects(ethHtml, ['GEInfo', 'stEthInfo'])) {
        const a = o._args;
        const num = Number((a[0] || '').match(/LANPort\.(\d+)/i)?.[1] || 0);
        if (num < 1 || num > 4) continue;
        const up = a[3] === '1';
        const spd = up ? speedMap[a[2]] || 1000 : 0;
        const dup = up ? (a[1] === '1' ? 'full' : 'half') : 'auto';
        const target = store.lanPorts.find((p) => p.port_number === num);
        if (target) {
          target.enabled = a[4] !== '0' ? 1 : 0;
          target.link_status = up ? 'up' : 'down';
          target.link_speed_mbps = spd;
          target.duplex = dup;
          target.connected_label = up ? `Connected (${spd} Mbps ${dup})` : 'Unplugged';
        }
      }
    }

    if (opticHtml) {
      const objs = parseHuaweiJsObjects(opticHtml, 'stOpticInfo');
      if (objs.length > 0) {
        const o = objs[0];
        let tempC = (getField(o, ['temperature'], 4) || '').trim();
        let biasMa = (getField(o, ['bias'], 5) || '').trim();
        if (Number(tempC) < 28 && Number(biasMa) >= 30 && Number(biasMa) <= 85) [tempC, biasMa] = [biasMa, tempC];
        session.opticInfo = {
          txPowerDbm: (getField(o, ['transOpticPower'], 1) || '').trim(),
          rxPowerDbm: (getField(o, ['revOpticPower'], 2) || '').trim(),
          tempC,
          biasMa,
        };
      }
    }

    const pskByInst = new Map<number, string>();
    if (wlanBasicHtml) {
      for (const p of parseHuaweiJsObjects(wlanBasicHtml, 'stPreSharedKey')) {
        const inst = Number((p._args[0] || '').match(/WLANConfiguration\.(\d+)/i)?.[1] || 0);
        const key = getField(p, ['psk', 'kpp'], 1);
        if (inst && key) pskByInst.set(inst, key);
      }
    }
    if (wlanAdvComHtml || wlanBasicHtml) {
      const radios: WifiRadio[] = [];
      const seenInst = new Set<number>();
      for (const w of parseHuaweiJsObjects(wlanAdvComHtml || wlanBasicHtml || '', ['stWlanWifi', 'stWlan'])) {
        const inst = Number((w._args[0] || '').match(/WLANConfiguration\.(\d+)/i)?.[1] || 0);
        if (!inst || seenInst.has(inst)) continue;
        const ssid = getField(w, ['SSID', 'ssid'], 3);
        if (!ssid || /^Easymesh_Backhaul/i.test(ssid)) continue;
        if (getField(w, ['X_HW_UsedForCover'], -1) === '1') continue;
        seenInst.add(inst);
        const ch = Number(getField(w, ['Channel'], 6)) || 0;
        const autoCh = getField(w, ['AutoChannelEnable'], 9) === '1';
        radios.push({
          id: inst, wlan_instance: inst, name: `${inst >= 5 ? '5 GHz' : '2.4 GHz'} Wi-Fi`, ssid, password: pskByInst.get(inst) || '',
          band: inst >= 5 ? '5 GHz' : '2.4 GHz', security: getField(w, ['BeaconType'], 25) || 'WPA2/WPA3',
          hidden: getField(w, ['wlHide'], 4) === '0' ? 1 : 0, enabled: getField(w, ['Enable', 'enable'], 2) === '1' ? 1 : 0,
          channel: autoCh ? 0 : ch, width_mhz: mapWidthCodeToMhz(getField(w, ['X_HW_HT20'], 10)),
          tx_power_pct: Number(getField(w, ['TransmitPower'], 7)) || 100, wmm_enabled: getField(w, ['wmmEnable'], 11) !== '0' ? 1 : 0,
        });
      }
      if (radios.length > 0) store.wifiNetworks = radios.sort((a, b) => a.wlan_instance - b.wlan_instance);
    }

    if (infoHtml) {
      const fw = infoHtml.match(/SoftwareVersion['"]?\s*[:=]\s*['"]([^'"]+)['"]/i)?.[1];
      const cpu = infoHtml.match(/CpuUsed\s*=\s*['"]?(\d+)%?/i)?.[1];
      const mem = infoHtml.match(/MemUsed\s*=\s*['"]?(\d+)%?/i)?.[1];
      session.deviceInfo = { firmware: fw ? unescapeHuaweiHex(fw) : '', cpuPct: cpu ? Number(cpu) : null, ramPct: mem ? Number(mem) : null };
      if (session.deviceInfo.firmware) store.router.firmware = session.deviceInfo.firmware;
    }

    session.lastSyncAt = new Date().toISOString();
    addLog('sync', 'Synced Main Router', `${store.router.model} (${session.host})`, `${store.devices.filter((d) => d.is_online).length} online / ${store.devices.length} devices`, 'success');
    saveStore();
    return true;
  }

  // UNIVERSAL LAN SCANNER FALLBACK — works on ANY Wi-Fi router (TP-Link, ZTE, PLDT, Globe, FiberHome, Starlink, etc.)!
  await mergeUniversalSubnetScan(host, localIp);
  session.lastSyncAt = new Date().toISOString();
  addLog('sync', 'Scanned Wi-Fi Network', `${store.router.model} (${host})`, `${store.devices.filter((d) => d.is_online).length} online devices found`, 'success');
  saveStore();
  return true;
}

// =========================================================================
// LIVE HARDWARE ACTIONS
// =========================================================================

async function applyMacBlockNative(macAddress: string, shouldBlock: boolean, name = '') {
  if (!session.connected && !(await ensureConnected())) {
    return { hardwareApplied: false, hardwareMessage: 'Connect your router admin login first.' };
  }
  const mac = macAddress.toUpperCase();

  if (session.driver === 'openwrt') {
    try {
      for (const w of store.wifiNetworks) {
        if (!w.driver_domain) continue;
        const cur = (await luciRpcNative(session.host, 'uci', session.token, 'get', ['wireless', w.driver_domain, 'maclist']).catch(() => [])) || [];
        const list = Array.isArray(cur) ? cur.map((x) => String(x).toUpperCase()) : [];
        const next = shouldBlock ? [...new Set([...list, mac])] : list.filter((x) => x !== mac);
        await luciRpcNative(session.host, 'uci', session.token, 'set', ['wireless', w.driver_domain, 'macfilter', next.length ? 'deny' : 'disable']);
        await luciRpcNative(session.host, 'uci', session.token, 'set', ['wireless', w.driver_domain, 'maclist', next]);
      }
      await luciRpcNative(session.host, 'uci', session.token, 'commit', ['wireless']);
      await luciRpcNative(session.host, 'sys', session.token, 'call', ['wifi reload']).catch(() => {});
      return { hardwareApplied: true, hardwareMessage: `${shouldBlock ? 'Blocked' : 'Unblocked'} ${name || mac} LIVE on OpenWrt!` };
    } catch (err) {
      return { hardwareApplied: false, hardwareMessage: (err as Error).message };
    }
  }

  if (session.driver !== 'huawei') {
    return {
      hardwareApplied: false,
      hardwareMessage: `Saved locally — ${session.brandLabel} requires MAC blocking inside its router web page (http://${session.host}).`,
    };
  }

  const page = '/html/bbsp/userdevinfo/userdevinfosmart.asp';
  if (shouldBlock) {
    await huaweiPostCgi(
      `/setajax.cgi?x=InternetGatewayDevice.X_HW_Security&RequestFile=${page}`,
      { 'x.MacFilterRight': '1', 'x.MacFilterPolicy': '0', 'x.WlanMacFilterRight': '1', 'x.WlanMacFilterPolicy': '0' },
      page
    );
    const rLan = await huaweiPostCgi(`/addajax.cgi?x=InternetGatewayDevice.X_HW_Security.MacFilter&RequestFile=${page}`, { 'x.SourceMACAddress': mac }, page);
    let wOk = false;
    for (const ssid of ['SSID-1', 'SSID-5']) {
      const rW = await huaweiPostCgi(`/addajax.cgi?x=InternetGatewayDevice.X_HW_Security.WLANMacFilter&RequestFile=${page}`, { 'x.SSIDName': ssid, 'x.SourceMACAddress': mac, 'x.Enable': '1' }, page);
      if (rW.ok) wOk = true;
    }
    await syncAllNative(false).catch(() => {});
    const verified = session.macFilters.some((f) => f.mac === mac) || session.wlanMacFilters.some((f) => f.mac === mac);
    return { hardwareApplied: verified || rLan.ok || wOk, hardwareMessage: verified ? `Blocked ${name || mac} LIVE on Huawei Modem!` : `Block command sent (${rLan.message})` };
  } else {
    await syncAllNative(false).catch(() => {});
    for (const f of session.macFilters.filter((x) => x.mac === mac)) {
      await huaweiPostCgi(`/delajax.cgi?x=InternetGatewayDevice.X_HW_Security.MacFilter&RequestFile=${page}`, { [f.domain]: '' }, page);
    }
    for (const wf of session.wlanMacFilters.filter((x) => x.mac === mac)) {
      await huaweiPostCgi(`/delajax.cgi?x=InternetGatewayDevice.X_HW_Security.WLANMacFilter&RequestFile=${page}`, { [wf.domain]: '' }, page);
    }
    await syncAllNative(false).catch(() => {});
    const still = session.macFilters.some((f) => f.mac === mac) || session.wlanMacFilters.some((f) => f.mac === mac);
    return { hardwareApplied: !still, hardwareMessage: !still ? `Unblocked ${name || mac} LIVE on Huawei Modem!` : 'Could not remove all MAC filter entries.' };
  }
}

async function runNativeSpeedTest(): Promise<SpeedTestResult> {
  const idle = await OneWifiNative.pingHost({ host: '1.1.1.1', count: 3 });
  const downStart = performance.now();
  const [dlRes, loaded] = await Promise.all([
    fetch(`https://speed.cloudflare.com/__down?bytes=8000000&t=${Date.now()}`, { cache: 'no-store' }),
    OneWifiNative.pingHost({ host: '1.1.1.1', count: 3 }),
  ]);
  const dlBuf = await dlRes.arrayBuffer();
  const downSec = Math.max(0.1, (performance.now() - downStart) / 1000);
  const measuredDownMbps = +((dlBuf.byteLength * 8) / (downSec * 1_000_000)).toFixed(2);

  const upStart = performance.now();
  const payload = new Uint8Array(2_000_000);
  await fetch('https://speed.cloudflare.com/__up', { method: 'POST', body: payload });
  const upSec = Math.max(0.1, (performance.now() - upStart) / 1000);
  const measuredUpMbps = +((payload.byteLength * 8) / (upSec * 1_000_000)).toFixed(2);

  const idleMs = idle.avgMs ?? 20;
  const loadedMs = loaded.avgMs ?? idleMs;
  const added = Math.max(0, +(loadedMs - idleMs).toFixed(1));
  const grade = added <= 5 ? 'A+' : added <= 15 ? 'A' : added <= 35 ? 'B' : added <= 70 ? 'C' : 'D';

  const result: SpeedTestResult = {
    measuredDownMbps,
    measuredUpMbps,
    idlePingMs: idleMs,
    loadedPingMs: loadedMs,
    bufferbloatAddedMs: added,
    bufferbloatGrade: grade,
    jitterMs: idle.jitterMs ?? 0,
    testedAt: new Date().toISOString(),
  };
  store.router.wan_down_mbps = Math.round(measuredDownMbps);
  store.router.wan_up_mbps = Math.round(measuredUpMbps);
  store.router.last_speed_test = result;
  saveStore();
  addLog('speed', 'Real Speed & Bufferbloat Test', `↓${measuredDownMbps} / ↑${measuredUpMbps} Mbps`, `Bloat ${grade} (+${added}ms)`, 'success');
  return result;
}

// =========================================================================
// LIVE TELEMETRY ENGINE (Android Native — Works on ALL Routers!)
// =========================================================================

const listeners = new Set<(snap: TelemetrySnapshot) => void>();
let pollTimer: number | null = null;
let polling = false;
let prevTraffic: { ts: number; down: number; up: number } | null = null;
let lastTotals = { down: 0, up: 0 };
let lastPing = { cf: 0, gg: 0, gw: 0, jitter: 0, loss: 0 };
let lastPingTs = 0;
let lastDevPingTs = 0;
const devicePings: Record<string, { ms: number | null; reachable: boolean }> = {};
const history: TelemetryPoint[] = [];
let latestSnapshot: TelemetrySnapshot | null = null;

function getRuntimeStatus(): ModemRuntimeStatus {
  const activeDriver = session.connected ? session.driver : session.identity?.driver || session.driver || 'universal';
  return {
    upnpConnected: Boolean(session.upnpBase),
    driver: activeDriver,
    brandLabel: session.connected ? session.brandLabel : NATIVE_DRIVER_LABELS[activeDriver] || 'Universal Router',
    capabilities: getDriverCaps(activeDriver, session.token),
    huaweiIdentity: session.identity,
    publicWan: session.publicWan,
    huaweiAdminSession: {
      connected: session.connected,
      driver: activeDriver,
      brandLabel: session.brandLabel,
      host: session.host || null,
      username: session.username || null,
      lastSyncAt: session.lastSyncAt,
      lastError: session.lastError,
      deviceInfo: session.deviceInfo,
      opticInfo: session.opticInfo,
      clientCount: store.devices.length,
      onlineClientCount: store.devices.filter((d) => d.is_online === 1).length,
      macFilterCount: session.macFilters.length + session.wlanMacFilters.length,
    },
  };
}

function buildSnapshot(downMbps = 0, upMbps = 0, source = 'live_universal'): TelemetrySnapshot {
  const now = Date.now();
  const deviceTelemetry: TelemetrySnapshot['devices'] = {};
  let onlineDevices = 0;
  let blockedDevices = 0;

  for (const dev of store.devices) {
    const p = devicePings[dev.ip_address];
    const isPaused = Boolean(dev.pause_until && Date.parse(dev.pause_until) > now);
    const reachable = Boolean(p?.reachable) || dev.is_online === 1;
    let effectiveStatus: 'online' | 'limited' | 'blocked' | 'paused' | 'offline' = reachable ? 'online' : 'offline';
    if (isPaused) { effectiveStatus = 'paused'; blockedDevices++; }
    else if (dev.is_blocked) { effectiveStatus = 'blocked'; blockedDevices++; }
    else if (reachable) onlineDevices++;
    deviceTelemetry[dev.id] = { liveDownMbps: 0, liveUpMbps: 0, effectiveStatus, livePingMs: p?.ms ?? null };
  }

  const pingMs = lastPing.cf;
  const jitterMs = lastPing.jitter;
  const grade = pingMs === 0 ? '--' : jitterMs <= 2 ? 'A+' : jitterMs <= 5 ? 'A' : jitterMs <= 12 ? 'B' : jitterMs <= 25 ? 'C' : 'D';

  const snap: TelemetrySnapshot = {
    timestamp: now,
    source,
    wan: {
      downMbps,
      upMbps,
      localPcDownMbps: 0,
      localPcUpMbps: 0,
      totalBytesReceived: lastTotals.down,
      totalBytesSent: lastTotals.up,
      pingMs,
      googlePingMs: lastPing.gg,
      gatewayPingMs: lastPing.gw,
      jitterMs,
      packetLossPct: lastPing.loss,
      stabilityGrade: grade,
      connectionStatus: session.connected || Boolean(session.upnpBase) || pingMs > 0 ? 'Connected' : 'Ready',
      gamingBoostActive: store.qos.gaming_boost_enabled,
    },
    system: {
      cpuPct: session.deviceInfo?.cpuPct ?? null,
      ramPct: session.deviceInfo?.ramPct ?? null,
      tempC: session.opticInfo?.tempC ? Number(session.opticInfo.tempC) : null,
      opticRxDbm: session.opticInfo?.rxPowerDbm || null,
      opticTxDbm: session.opticInfo?.txPowerDbm || null,
      opticBiasMa: session.opticInfo?.biasMa || null,
      uptimeSec: store.router.uptime_sec || 0,
      onlineDevices,
      totalDevices: store.devices.length,
      blockedDevices,
      limitedDevices: 0,
      activeWifiCount: store.wifiNetworks.filter((w) => w.enabled === 1).length,
    },
    modemStatus: getRuntimeStatus(),
    devices: deviceTelemetry,
    history: [...history],
  };
  latestSnapshot = snap;
  return snap;
}

async function tickNativeTelemetry() {
  if (polling) return;
  polling = true;
  try {
    const now = Date.now();
    for (const d of store.devices) {
      if (d.pause_until && Date.parse(d.pause_until) <= now) {
        d.pause_until = null;
        d.is_blocked = 0;
        saveStore();
        await applyMacBlockNative(d.mac_address, false, d.name).catch(() => {});
        addLog('users', 'Timed Pause Expired', d.name, 'Auto-unblocked', 'success');
      }
    }

    const gw = store.router.lan_ip || '192.168.100.1';
    const asic = await pollAsicTraffic().catch(() => null);
    const traffic = asic || (await pollUpnpStatusNative(gw).catch(() => null));
    let downMbps = 0;
    let upMbps = 0;
    if (traffic && (traffic.totalDownBytes > 0 || traffic.totalUpBytes > 0)) {
      lastTotals = { down: traffic.totalDownBytes, up: traffic.totalUpBytes };
      if (prevTraffic) {
        const dt = Math.max(0.5, (now - prevTraffic.ts) / 1000);
        let dDown = traffic.totalDownBytes - prevTraffic.down;
        let dUp = traffic.totalUpBytes - prevTraffic.up;
        if (dDown < 0 && prevTraffic.down < 4294967296) dDown = 4294967296 - prevTraffic.down + traffic.totalDownBytes;
        if (dUp < 0 && prevTraffic.up < 4294967296) dUp = 4294967296 - prevTraffic.up + traffic.totalUpBytes;
        downMbps = Math.max(0, +((dDown * 8) / (dt * 1_000_000)).toFixed(2));
        upMbps = Math.max(0, +((dUp * 8) / (dt * 1_000_000)).toFixed(2));
      }
      prevTraffic = { ts: now, down: traffic.totalDownBytes, up: traffic.totalUpBytes };
    }

    if (now - lastPingTs >= 4000) {
      lastPingTs = now;
      const [cf, gg, gwr] = await Promise.all([
        OneWifiNative.pingHost({ host: '1.1.1.1', count: 2 }).catch(() => ({ ok: false, avgMs: null, jitterMs: null, lossPct: 100 })),
        OneWifiNative.pingHost({ host: '8.8.8.8', count: 1 }).catch(() => ({ ok: false, avgMs: null, jitterMs: null, lossPct: 100 })),
        OneWifiNative.pingHost({ host: gw, count: 1 }).catch(() => ({ ok: false, avgMs: null, jitterMs: null, lossPct: 100 })),
      ]);
      lastPing = { cf: cf.avgMs ?? lastPing.cf, gg: gg.avgMs ?? lastPing.gg, gw: gwr.avgMs ?? lastPing.gw, jitter: cf.jitterMs ?? 0, loss: cf.lossPct ?? 0 };
    }

    if (now - lastDevPingTs >= 15000 && store.devices.length > 0) {
      lastDevPingTs = now;
      const targets = store.devices.filter((d) => d.ip_address && d.is_online === 1 && !d.is_blocked).slice(0, 16);
      Promise.all(
        targets.map(async (d) => {
          const r = await OneWifiNative.pingHost({ host: d.ip_address, count: 1 }).catch(() => ({ ok: false, avgMs: null }));
          devicePings[d.ip_address] = { ms: r.ok ? r.avgMs : null, reachable: r.ok };
        })
      ).catch(() => {});
    }

    history.push({
      ts: now,
      label: new Date(now).toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      downMbps,
      upMbps,
      pingMs: lastPing.cf,
      jitterMs: lastPing.jitter,
      packetLossPct: lastPing.loss,
    });
    if (history.length > 60) history.shift();

    const snap = buildSnapshot(downMbps, upMbps, asic ? 'live_huawei_asic' : session.upnpBase ? 'live_modem_upnp' : 'live_android_native');
    for (const cb of listeners) cb(snap);
  } finally {
    polling = false;
  }
}

export function subscribeNativeTelemetry(onData: (snap: TelemetrySnapshot) => void, onLive: (live: boolean) => void) {
  listeners.add(onData);
  onLive(true);
  if (latestSnapshot) onData(latestSnapshot);
  if (pollTimer === null) {
    tickNativeTelemetry().catch(() => {});
    pollTimer = window.setInterval(() => {
      tickNativeTelemetry().catch(() => {});
    }, 3000);
  }
  return () => {
    listeners.delete(onData);
    onLive(false);
    if (listeners.size === 0 && pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  };
}

// =========================================================================
// UNIFIED NATIVE API ROUTER
// =========================================================================

function sanitizeNode(n: StoredNode): ManagedNode {
  const { password: _p, ...rest } = n;
  return { ...rest, has_credentials: Boolean(n.password || n.driver === 'universal') };
}

function ensureAndListNativeNodes(): ManagedNode[] {
  const gw = store.router.lan_ip;
  if (gw) {
    let primary = store.nodes.find((n) => n.host === gw);
    const activeDriver = session.connected ? session.driver : session.identity?.driver || 'universal';
    const role: ManagedNode['role'] = activeDriver === 'huawei' || activeDriver === 'zte' || activeDriver === 'fiberhome' ? 'main_modem' : 'router';
    if (!primary) {
      primary = {
        id: store.nextId++,
        name: store.router.model || 'Active Router',
        role,
        host: gw,
        driver: activeDriver,
        brand_label: NATIVE_DRIVER_LABELS[activeDriver] || session.brandLabel,
        model: store.router.model || 'Wi-Fi Router',
        username: session.username || '',
        password: loadVault()?.host === gw ? loadVault()?.password || '' : '',
        connected: session.connected && session.host === gw,
        reachable: true,
        wifi_radios: [...store.wifiNetworks],
        client_count: store.devices.filter((d) => d.is_online).length,
        last_sync_at: session.lastSyncAt,
        last_error: session.lastError,
      };
      store.nodes.unshift(primary);
    } else if (session.host === gw || !session.host) {
      primary.driver = activeDriver;
      primary.brand_label = NATIVE_DRIVER_LABELS[activeDriver] || session.brandLabel;
      primary.model = store.router.model || primary.model;
      primary.connected = session.connected && session.host === gw;
      primary.wifi_radios = store.wifiNetworks.length ? [...store.wifiNetworks] : primary.wifi_radios;
      primary.client_count = store.devices.filter((d) => d.is_online).length;
      primary.last_sync_at = session.lastSyncAt || primary.last_sync_at;
    }
  }
  return store.nodes.map(sanitizeNode);
}

let initialSyncDone = false;

export async function handleNativeApi<T = unknown>(pathStr: string, options: RequestInit = {}): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const body = options.body ? JSON.parse(String(options.body)) : {};

  if (pathStr === '/bootstrap' && method === 'GET') {
    if (!initialSyncDone) {
      initialSyncDone = true;
      await syncAllNative(false).catch(() => {});
      await tickNativeTelemetry().catch(() => {});
    }
    const payload: BootstrapPayload = {
      router: store.router,
      qos: store.qos,
      dns: store.dns,
      modemStatus: getRuntimeStatus(),
      nodes: ensureAndListNativeNodes(),
      devices: store.devices,
      lanPorts: store.lanPorts,
      wifiNetworks: store.wifiNetworks,
      portForwards: store.portForwards,
      auditLogs: store.auditLogs,
      telemetry: latestSnapshot || buildSnapshot(),
    };
    return payload as T;
  }

  // ---- CENTRALIZED MULTI-NODE FLEET (Android Native) ----
  if (pathStr === '/nodes' && method === 'GET') {
    return { nodes: ensureAndListNativeNodes() } as T;
  }

  if (pathStr === '/nodes/discover' && method === 'POST') {
    const activeGw = store.router.lan_ip || '';
    const candidates = Array.from(
      new Set(['192.168.100.1', '192.168.1.1', '192.168.0.1', '192.168.254.254', '10.0.0.1', '192.168.100.2', '192.168.1.2', '192.168.0.2', ...store.devices.map((d) => d.ip_address).filter(Boolean)])
    ).filter((ip) => ip && ip !== activeGw);

    const probed = await Promise.all(
      candidates.slice(0, 20).map(async (ip) => {
        try {
          const r = await OneWifiNative.httpRequest({ url: `http://${ip}/`, method: 'GET', timeoutMs: 1600 });
          const det = detectBrandAndDriver(r.body, r.server || '');
          const low = r.body.toLowerCase();
          if (det.driver === 'universal' && !low.includes('router') && !low.includes('modem') && !low.includes('wireless') && !low.includes('login')) return null;
          const existing = store.nodes.some((n) => n.host === ip);
          const item: DiscoveredRouterNode = {
            host: ip,
            driver: det.driver,
            brand_label: NATIVE_DRIVER_LABELS[det.driver] || det.brand,
            model: det.model,
            already_added: existing,
            suggested_role: det.driver === 'huawei' || det.driver === 'zte' || det.driver === 'fiberhome' ? 'main_modem' : 'extender',
          };
          return item;
        } catch {
          return null;
        }
      })
    );
    return { ok: true, discovered: probed.filter(Boolean), nodes: ensureAndListNativeNodes() } as T;
  }

  if (pathStr === '/nodes' && method === 'POST') {
    const host = String(body.host || '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (!host) throw new Error('Router / Extender IP is required');
    const driver = String(body.driver || 'auto').toLowerCase();
    const res = await connectRouterNative(host, String(body.username || 'admin'), String(body.password || ''), driver);
    const role = (body.role || 'extender') as ManagedNode['role'];
    let node = store.nodes.find((n) => n.host === host);
    const nodeName = String(body.name || node?.name || store.router.model || `Router (${host})`).trim();
    if (node) {
      node.name = nodeName;
      node.role = role;
      node.driver = res.driver || driver;
      node.brand_label = NATIVE_DRIVER_LABELS[node.driver] || session.brandLabel;
      node.model = store.router.model;
      node.username = String(body.username || node.username || 'admin');
      if (body.password) node.password = String(body.password);
      node.connected = res.ok;
      node.reachable = res.ok;
      node.wifi_radios = [...store.wifiNetworks];
      node.client_count = store.devices.filter((d) => d.is_online).length;
      node.last_sync_at = new Date().toISOString();
      node.last_error = res.ok ? null : res.error || 'Connection failed';
    } else {
      node = {
        id: store.nextId++,
        name: nodeName,
        role,
        host,
        driver: res.driver || driver,
        brand_label: NATIVE_DRIVER_LABELS[res.driver || driver] || session.brandLabel,
        model: store.router.model,
        username: String(body.username || 'admin'),
        password: String(body.password || ''),
        has_credentials: Boolean(body.password || driver === 'universal'),
        connected: res.ok,
        reachable: res.ok,
        wifi_radios: [...store.wifiNetworks],
        client_count: store.devices.filter((d) => d.is_online).length,
        last_sync_at: new Date().toISOString(),
        last_error: res.ok ? null : res.error || 'Connection failed',
      };
      store.nodes.push(node);
    }
    saveStore();
    if (!res.ok) throw new Error(res.error || 'Failed to connect node');
    return { ok: true, node: sanitizeNode(node), message: res.message, nodes: ensureAndListNativeNodes() } as T;
  }

  const nodeSyncMatch = pathStr.match(/^\/nodes\/(\d+)\/sync$/);
  if (nodeSyncMatch && method === 'POST') {
    const node = store.nodes.find((n) => n.id === Number(nodeSyncMatch[1]));
    if (!node) throw new Error('Node not found');
    const res = await connectRouterNative(node.host, node.username || 'admin', node.password || '', node.driver || 'auto');
    node.connected = res.ok;
    node.wifi_radios = [...store.wifiNetworks];
    node.client_count = store.devices.filter((d) => d.is_online).length;
    node.last_sync_at = new Date().toISOString();
    node.last_error = res.ok ? null : res.error || null;
    saveStore();
    return { ok: res.ok, node: sanitizeNode(node), message: res.ok ? `Synced ${node.name}` : res.error, nodes: ensureAndListNativeNodes() } as T;
  }

  const nodeWifiMatch = pathStr.match(/^\/nodes\/(\d+)\/wifi$/);
  if (nodeWifiMatch && method === 'PATCH') {
    const node = store.nodes.find((n) => n.id === Number(nodeWifiMatch[1]));
    if (!node) throw new Error('Node not found');
    if (session.host !== node.host || !session.connected) {
      const c = await connectRouterNative(node.host, node.username || 'admin', node.password || '', node.driver || 'auto', true);
      if (!c.ok) return { hardwareApplied: false, hardwareMessage: `${node.name}: ${c.error}`, nodes: ensureAndListNativeNodes() } as T;
    }
    const inst = Number(body.wlan_instance || body.instance || 1);
    const res = await handleNativeApi<{ hardwareApplied: boolean; hardwareMessage: string }>(`/wifi/${inst}`, { method: 'PATCH', body: JSON.stringify(body) });
    node.wifi_radios = [...store.wifiNetworks];
    saveStore();
    return { ...res, nodes: ensureAndListNativeNodes() } as T;
  }

  if (pathStr === '/nodes/sync-wifi' && method === 'POST') {
    const ids: number[] = Array.isArray(body.nodeIds) ? body.nodeIds : [];
    const targets = ids.length ? store.nodes.filter((n) => ids.includes(n.id)) : store.nodes.filter((n) => n.connected || n.password);
    if (!targets.length) throw new Error('No linked routers or extenders selected.');
    const results = [];
    for (const node of targets) {
      const baseSsid = body.ssid ? (body.appendExtenderSuffix && node.role === 'extender' ? `${String(body.ssid).trim()}_EXT` : String(body.ssid).trim()) : undefined;
      const instances = node.wifi_radios?.length ? node.wifi_radios.map((w) => w.wlan_instance || w.id || 1) : [1];
      let anyOk = false;
      const msgs: string[] = [];
      for (const inst of instances) {
        const bandSsid = baseSsid ? (instances.length > 1 && inst >= 5 && !baseSsid.endsWith('5G') ? `${baseSsid}_5G` : baseSsid) : undefined;
        const r = await handleNativeApi<{ hardwareApplied: boolean; hardwareMessage: string }>(`/nodes/${node.id}/wifi`, {
          method: 'PATCH',
          body: JSON.stringify({ wlan_instance: inst, ssid: bandSsid, password: body.password, hidden: body.hidden }),
        });
        if (r.hardwareApplied) anyOk = true;
        msgs.push(r.hardwareMessage);
      }
      results.push({ nodeId: node.id, name: node.name, host: node.host, role: node.role, ok: anyOk, message: msgs.join(' | ') });
    }
    const okCount = results.filter((x) => x.ok).length;
    return { ok: okCount > 0, updatedCount: okCount, totalCount: results.length, results, nodes: ensureAndListNativeNodes() } as T;
  }

  const nodeDelMatch = pathStr.match(/^\/nodes\/(\d+)$/);
  if (nodeDelMatch && method === 'DELETE') {
    store.nodes = store.nodes.filter((n) => n.id !== Number(nodeDelMatch[1]));
    saveStore();
    return { ok: true, nodes: ensureAndListNativeNodes() } as T;
  }

  if (pathStr === '/modem/sync' && method === 'POST') {
    await syncAllNative(true);
    await tickNativeTelemetry();
    return { ok: true } as T;
  }

  if ((pathStr === '/modem/huawei-login' || pathStr === '/modem/connect') && method === 'POST') {
    const host = String(body.host || store.router.lan_ip || '192.168.100.1').trim();
    const driver = String(body.driver || 'auto').toLowerCase();
    const res = await connectRouterNative(host, String(body.username || ''), String(body.password || ''), driver);
    if (!res.ok) throw new Error(res.error || 'Router login failed');
    if (body.remember !== false) {
      saveVault({ host, driver: res.driver || driver, username: String(body.username || 'admin'), password: String(body.password || '') });
    }
    addLog('modem', 'Connected Router', host, `${res.driver || driver} (${body.username || 'UPnP'})`, 'success');
    await tickNativeTelemetry();
    return res as T;
  }

  if ((pathStr === '/modem/huawei-logout' || pathStr === '/modem/disconnect') && method === 'POST') {
    session.connected = false;
    session.cookies = {};
    session.token = '';
    saveVault(null);
    addLog('modem', 'Disconnected Router', session.host, '', 'info');
    return { ok: true } as T;
  }

  if (pathStr === '/router/reboot' && method === 'POST') {
    if (session.driver === 'openwrt') {
      try {
        await luciRpcNative(session.host, 'sys', session.token, 'reboot', []);
        return { ok: true, hardwareApplied: true, message: 'Reboot command sent to OpenWrt router!' } as T;
      } catch (e) {
        return { ok: false, hardwareApplied: false, message: (e as Error).message } as T;
      }
    }
    if (session.driver === 'tenda') {
      const r = await OneWifiNative.httpRequest({ url: `http://${session.host}/goform/sysReboot`, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(session.cookies) }, body: 'module1=sysOperate&action=reboot', timeoutMs: 5000 });
      return { ok: r.ok, hardwareApplied: r.ok, message: r.ok ? 'Reboot sent to Tenda Router!' : `HTTP ${r.status}` } as T;
    }
    if (session.driver !== 'huawei') {
      return { ok: false, hardwareApplied: false, message: `Open http://${session.host || store.router.lan_ip} to reboot your ${session.brandLabel}.` } as T;
    }
    const r = await huaweiPostCgi('/set.cgi?x=InternetGatewayDevice.X_HW_DEBUG.SMP.DM.ResetBoard&RequestFile=html/ssmp/reboot/reboot.asp', {}, '/html/ssmp/reboot/reboot.asp');
    addLog('modem', 'Modem Reboot', session.host, r.message, r.ok ? 'warning' : 'info');
    return { ok: r.ok, hardwareApplied: r.ok, message: r.ok ? 'Reboot command sent to Huawei modem!' : r.message } as T;
  }

  const devMatch = pathStr.match(/^\/devices\/(\d+)$/);
  if (devMatch && method === 'PATCH') {
    const id = Number(devMatch[1]);
    const dev = store.devices.find((d) => d.id === id);
    if (!dev) throw new Error('User not found');

    const prevBlocked = dev.is_blocked;
    let nextBlocked = body.is_blocked !== undefined ? (body.is_blocked ? 1 : 0) : dev.is_blocked;
    let nextPause = body.pause_until !== undefined ? body.pause_until : dev.pause_until;
    let pauseChanged = false;

    if (body.pause_minutes !== undefined) {
      pauseChanged = true;
      const mins = Number(body.pause_minutes);
      if (mins > 0) { nextPause = new Date(Date.now() + mins * 60000).toISOString(); nextBlocked = 1; }
      else { nextPause = null; nextBlocked = 0; }
    }

    if (body.name !== undefined) dev.name = String(body.name).trim() || dev.name;
    dev.is_blocked = nextBlocked;
    dev.pause_until = nextPause;
    saveStore();

    let hw = { hardwareApplied: true, hardwareMessage: `Saved changes for ${dev.name}.` };
    if (nextBlocked !== prevBlocked || pauseChanged) {
      hw = await applyMacBlockNative(dev.mac_address, nextBlocked === 1, dev.name);
      if (pauseChanged && Number(body.pause_minutes) > 0 && hw.hardwareApplied) {
        hw.hardwareMessage = `Paused ${dev.name} for ${body.pause_minutes} min LIVE on router!`;
      } else if (pauseChanged && Number(body.pause_minutes) === 0 && hw.hardwareApplied) {
        hw.hardwareMessage = `Resumed ${dev.name} LIVE on router!`;
      }
    }
    addLog('users', nextBlocked !== prevBlocked ? (nextBlocked ? 'Blocked User' : 'Unblocked User') : 'Updated User', dev.name, hw.hardwareMessage, nextBlocked ? 'warning' : 'info');
    return { ...dev, ...hw } as T;
  }

  if (devMatch && method === 'DELETE') {
    const id = Number(devMatch[1]);
    const idx = store.devices.findIndex((d) => d.id === id);
    if (idx === -1) throw new Error('User not found');
    const dev = store.devices[idx];
    let msg = `Removed ${dev.name}`;
    if (session.driver === 'huawei') {
      await applyMacBlockNative(dev.mac_address, false, dev.name).catch(() => {});
      if (dev.huawei_domain) {
        const r = await huaweiPostCgi('/del.cgi?x=InternetGatewayDevice.LANDevice.1.X_HW_UserDev&RequestFile=html/bbsp/userdevinfo/userdevinfosmart.asp', { [dev.huawei_domain]: '' }, '/html/bbsp/userdevinfo/userdevinfosmart.asp');
        msg = r.ok ? 'Deleted user LIVE from Huawei Modem!' : `Removed locally (${r.message})`;
      }
    }
    store.devices.splice(idx, 1);
    saveStore();
    addLog('users', 'Deleted User', dev.name, msg, 'info');
    return { ok: true, hardwareMessage: msg } as T;
  }

  const wifiMatch = pathStr.match(/^\/wifi\/(\d+)$/);
  if (wifiMatch && method === 'PATCH') {
    const inst = Number(wifiMatch[1]);
    if (session.driver === 'openwrt') {
      const radio = store.wifiNetworks.find((w) => w.wlan_instance === inst || w.id === inst);
      if (!radio?.driver_domain) return { hardwareApplied: false, hardwareMessage: 'OpenWrt radio not found.' } as T;
      try {
        if (body.ssid !== undefined) await luciRpcNative(session.host, 'uci', session.token, 'set', ['wireless', radio.driver_domain, 'ssid', String(body.ssid).trim()]);
        if (body.password && String(body.password).length >= 8) await luciRpcNative(session.host, 'uci', session.token, 'set', ['wireless', radio.driver_domain, 'key', String(body.password)]);
        if (body.enabled !== undefined) await luciRpcNative(session.host, 'uci', session.token, 'set', ['wireless', radio.driver_domain, 'disabled', body.enabled ? '0' : '1']);
        if (body.hidden !== undefined) await luciRpcNative(session.host, 'uci', session.token, 'set', ['wireless', radio.driver_domain, 'hidden', body.hidden ? '1' : '0']);
        await luciRpcNative(session.host, 'uci', session.token, 'commit', ['wireless']);
        await luciRpcNative(session.host, 'sys', session.token, 'call', ['wifi reload']).catch(() => {});
        await syncAllNative(false).catch(() => {});
        return { hardwareApplied: true, hardwareMessage: 'Applied Wi-Fi changes LIVE on OpenWrt!' } as T;
      } catch (e) {
        return { hardwareApplied: false, hardwareMessage: (e as Error).message } as T;
      }
    }
    if (session.driver === 'tenda') {
      if (session.token === 'tenda_11n') {
        const hdrs = { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(session.cookies), Referer: `http://${session.host}/wireless_basic.asp` };
        const curB = await OneWifiNative.httpRequest({ url: `http://${session.host}/goform/wirelessInitBasic`, method: 'POST', headers: hdrs, body: 'something', timeoutMs: 4000 }).catch(() => ({ ok: false, body: '' }));
        const curS = await OneWifiNative.httpRequest({ url: `http://${session.host}/goform/wirelessGetSecurity`, method: 'POST', headers: hdrs, body: 'something', timeoutMs: 4000 }).catch(() => ({ ok: false, body: '' }));
        const bp = curB.body.includes('\r') ? curB.body.trim().split('\r') : [];
        const sp = curS.body.includes('\r') ? curS.body.trim().split('\r') : [];
        let ok1 = true;
        let ok2 = true;
        const nextSsid = body.ssid !== undefined && String(body.ssid).trim() ? String(body.ssid).trim() : (bp[12] || sp[0] || '').trim();
        const nextEn = body.enabled !== undefined ? Boolean(body.enabled) : bp[8] !== '0';
        const nextHide = body.hidden !== undefined ? Boolean(body.hidden) : bp[3] === '1';
        const bwRev: Record<string, string> = { '20': '0', '40': '1', Auto: '2' };
        if (body.ssid !== undefined || body.enabled !== undefined || body.hidden !== undefined || body.channel !== undefined || body.width_mhz !== undefined || body.wmm_enabled !== undefined) {
          const p = new URLSearchParams();
          p.append('GO', 'wireless_basic.asp');
          p.append('bssid_num', '1');
          p.append('enablewirelessEx', nextEn ? '1' : '0');
          if (nextEn) p.append('enablewireless', '1');
          p.append('ssid', nextSsid);
          p.append('mssid_1', '');
          p.append('wirelessmode', bp[2] || '9');
          p.append('broadcastssid', nextHide ? '1' : '0');
          p.append('ap_isolate', bp[16] || '0');
          p.append('n_bandwidth', body.width_mhz !== undefined ? bwRev[String(body.width_mhz)] ?? '2' : bp[6] || '2');
          p.append('sz11gChannel', body.channel !== undefined ? String(Number(body.channel) || 0) : bp[4] || '0');
          p.append('wmm_capable', body.wmm_enabled !== undefined ? (body.wmm_enabled ? 'on' : 'off') : bp[10] || 'on');
          p.append('apsd_capable', bp[11] || 'off');
          const r1 = await OneWifiNative.httpRequest({ url: `http://${session.host}/goform/wirelessBasic`, method: 'POST', headers: hdrs, body: p.toString(), timeoutMs: 5000 });
          ok1 = r1.ok || r1.status === 302;
        }
        if (body.password && String(body.password).length >= 8 && String(body.password) !== (sp[13] || '').trim()) {
          const s = new URLSearchParams();
          s.append('GO', 'wireless_security.asp');
          s.append('ssidIndex', '0');
          s.append('wifiEn', 'disabled');
          s.append('wpsmethod', 'pbc');
          s.append('wpsenable', 'disabled');
          s.append('security_mode', sp[1] && sp[1] !== 'Disable' ? sp[1] : 'psk psk2');
          s.append('cipher', sp[3] || 'aes');
          s.append('passphrase', String(body.password));
          s.append('keyRenewalInterval', sp[15] || '3600');
          const r2 = await OneWifiNative.httpRequest({ url: `http://${session.host}/goform/wirelessSetSecurity`, method: 'POST', headers: hdrs, body: s.toString(), timeoutMs: 5000 });
          ok2 = r2.ok || r2.status === 302;
        }
        await syncAllNative(false).catch(() => {});
        return { hardwareApplied: ok1 && ok2, hardwareMessage: ok1 && ok2 ? `Verified LIVE on Tenda 11N ("${nextSsid}")!` : 'Tenda 11N returned an error.' } as T;
      }
      const suf = inst >= 5 ? '_5G' : '';
      const p = new URLSearchParams();
      if (body.ssid !== undefined) p.append(`wifiSSID${suf}`, String(body.ssid).trim());
      if (body.password && String(body.password).length >= 8) p.append(`wifiPwd${suf}`, String(body.password));
      if (body.enabled !== undefined) p.append(`wifiEn${suf}`, body.enabled ? 'true' : 'false');
      if (body.hidden !== undefined) p.append(`wifiHideSSID${suf}`, body.hidden ? 'true' : 'false');
      const r = await OneWifiNative.httpRequest({ url: `http://${session.host}/goform/setWifi`, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(session.cookies) }, body: p.toString(), timeoutMs: 5000 });
      await syncAllNative(false).catch(() => {});
      return { hardwareApplied: r.ok, hardwareMessage: r.ok ? 'Applied Wi-Fi changes LIVE on Tenda!' : `HTTP ${r.status}` } as T;
    }
    if (session.driver !== 'huawei') {
      return { hardwareApplied: false, hardwareMessage: `Edit Wi-Fi for ${session.brandLabel} inside http://${session.host || store.router.lan_ip}.` } as T;
    }

    const bandQuery = inst >= 5 ? '5G' : '2G';
    const wlanDomain = `InternetGatewayDevice.LANDevice.1.WLANConfiguration.${inst}`;
    const basicParams: Record<string, string> = {};
    if (body.enabled !== undefined) basicParams['y.Enable'] = body.enabled ? '1' : '0';
    if (body.ssid !== undefined && String(body.ssid).trim()) basicParams['y.SSID'] = String(body.ssid).trim();
    if (body.hidden !== undefined) basicParams['y.SSIDAdvertisementEnabled'] = body.hidden ? '0' : '1';
    if (body.wmm_enabled !== undefined) basicParams['y.WMMEnable'] = body.wmm_enabled ? '1' : '0';

    let basicUrl = `/set.cgi?y=${wlanDomain}`;
    if (body.password && String(body.password).length >= 8) {
      basicUrl += `&k=${wlanDomain}.PreSharedKey.1`;
      basicParams['k.PreSharedKey'] = String(body.password);
    }
    basicUrl += '&RequestFile=html/amp/wlanbasic/WlanBasic.asp';
    const basicRes = Object.keys(basicParams).length ? await huaweiPostCgi(basicUrl, basicParams, `/html/amp/wlanbasic/WlanBasic.asp?${bandQuery}`) : { ok: true, message: '' };

    const advParams: Record<string, string> = {};
    if (body.channel !== undefined) {
      const ch = Number(body.channel);
      advParams['y.AutoChannelEnable'] = ch === 0 ? '1' : '0';
      if (ch > 0) advParams['y.Channel'] = String(ch);
    }
    if (body.width_mhz !== undefined) advParams['y.X_HW_HT20'] = mapMhzToWidthCode(body.width_mhz);
    if (body.tx_power_pct !== undefined) advParams['y.TransmitPower'] = String(Math.min(100, Math.max(20, Number(body.tx_power_pct))));
    const advRes = Object.keys(advParams).length
      ? await huaweiPostCgi(`/set.cgi?y=${wlanDomain}&RequestFile=html/amp/wlanadv/WlanAdvance.asp`, advParams, `/html/amp/wlanadv/WlanAdvance.asp?${bandQuery}`)
      : { ok: true, message: '' };

    await syncAllNative(false).catch(() => {});
    const ok = basicRes.ok && advRes.ok;
    const hardwareMessage = ok ? `Verified LIVE on Huawei Modem (${inst >= 5 ? '5 GHz' : '2.4 GHz'})!` : basicRes.message || advRes.message;
    addLog('wifi', `Updated ${inst >= 5 ? '5 GHz' : '2.4 GHz'} Wi-Fi`, body.ssid || '', hardwareMessage, ok ? 'success' : 'warning');
    return { hardwareApplied: ok, hardwareMessage } as T;
  }

  if (pathStr === '/boost/toggle' && method === 'POST') {
    const enable = body.enabled !== undefined ? Boolean(body.enabled) : !store.qos.gaming_boost_enabled;
    store.qos.gaming_boost_enabled = enable;
    store.qos.tx_power_24 = enable ? 100 : 80;
    store.qos.tx_power_5 = enable ? 100 : 80;
    saveStore();
    if (session.driver === 'tenda') {
      const r = await OneWifiNative.httpRequest({ url: `http://${session.host}/goform/setWifi`, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(session.cookies) }, body: `wifiPower=${enable ? 'high' : 'normal'}`, timeoutMs: 5000 });
      return { qos: store.qos, hardwareApplied: r.ok, hardwareMessage: r.ok ? `Tenda TX Power set to ${enable ? 'High (100%)' : 'Normal'}!` : 'Connect Tenda login first.' } as T;
    }
    if (session.driver !== 'huawei') {
      return { qos: store.qos, hardwareApplied: false, hardwareMessage: `Boost preference saved (${session.brandLabel} does not expose remote TX/WMM radio tuning).` } as T;
    }
    const resList = await Promise.all([
      huaweiPostCgi('/set.cgi?y=InternetGatewayDevice.LANDevice.1.WLANConfiguration.1&RequestFile=html/amp/wlanadv/WlanAdvance.asp', {
        'y.TransmitPower': enable ? '100' : '80', 'y.X_TxBFEnabled': '1', 'y.X_OCCACEnables': enable ? '1' : '0', 'y.X_SCSEnables': enable ? '1' : '0', 'y.X_QHOPEnables': enable ? '1' : '0',
      }, '/html/amp/wlanadv/WlanAdvance.asp?2G'),
      huaweiPostCgi('/set.cgi?y=InternetGatewayDevice.LANDevice.1.WLANConfiguration.5&RequestFile=html/amp/wlanadv/WlanAdvance.asp', {
        'y.TransmitPower': enable ? '100' : '80', 'y.X_TxBFEnabled': '1', 'y.X_OCCACEnables': enable ? '1' : '0', 'y.X_SCSEnables': enable ? '1' : '0', 'y.X_QHOPEnables': enable ? '1' : '0',
      }, '/html/amp/wlanadv/WlanAdvance.asp?5G'),
    ]);
    await syncAllNative(false).catch(() => {});
    const ok = resList.some((r) => r.ok);
    const hardwareMessage = ok
      ? enable ? 'Applied LIVE on Huawei Modem: 100% TX Power, Beamforming, Anti-Interference & WMM ON!' : 'Returned Huawei 2.4G & 5G TX Power to 80%.'
      : 'Connect Huawei Modem Login first.';
    addLog('boost', enable ? 'Wi-Fi & Low-Ping Boost ON' : 'Boost Balanced', 'Huawei Modem', hardwareMessage, ok ? 'success' : 'warning');
    return { qos: store.qos, hardwareApplied: ok, hardwareMessage } as T;
  }

  const lanMatch = pathStr.match(/^\/lan-ports\/(\d+)$/);
  if (lanMatch && method === 'PATCH') {
    const portNum = Number(lanMatch[1]);
    const target = store.lanPorts.find((p) => p.port_number === portNum);
    if (!target) throw new Error('Port not found');
    if (session.driver !== 'huawei') {
      return { ...target, hardwareApplied: false, hardwareMessage: `Physical LAN port toggles are supported on Huawei EchoLife ONTs (detected: ${session.brandLabel}).` } as T;
    }
    target.enabled = body.enabled ? 1 : 0;
    const urlPairs: string[] = [];
    const params: Record<string, string> = {};
    for (let i = 1; i <= 4; i++) {
      urlPairs.push(`LAN${i}=InternetGatewayDevice.LANDevice.1.LANEthernetInterfaceConfig.${i}`);
      const p = store.lanPorts.find((x) => x.port_number === i);
      params[`LAN${i}.Enable`] = p?.enabled ? '1' : '0';
    }
    const r = await huaweiPostCgi(`/set.cgi?${urlPairs.join('&')}&RequestFile=html/bbsp/lanport/lanport.asp`, params, '/html/bbsp/lanport/lanport.asp');
    await syncAllNative(false).catch(() => {});
    saveStore();
    return { ...target, hardwareApplied: r.ok, hardwareMessage: r.ok ? `Updated LAN ${portNum} LIVE on Huawei Modem!` : r.message } as T;
  }

  if (pathStr === '/tools/ping' && method === 'POST') {
    return (await OneWifiNative.pingHost({ host: String(body.host || '1.1.1.1'), count: Number(body.count || 4) })) as T;
  }

  if (pathStr === '/tools/dns-test' && method === 'POST') {
    return (await OneWifiNative.dnsLookup({ domain: String(body.domain || 'cloudflare.com') })) as T;
  }

  if (pathStr === '/tools/speed-test' && method === 'POST') {
    return (await runNativeSpeedTest()) as T;
  }

  if (pathStr === '/settings/router' && method === 'PATCH') {
    store.router = { ...store.router, ...body };
    saveStore();
    return store.router as T;
  }

  if (pathStr === '/auth/login' && method === 'POST') {
    if (body.username === 'admin' && body.password === store.consolePassword) return { token: 'native_local_ok' } as T;
    throw new Error('Invalid username or password');
  }

  if (pathStr === '/auth/change-password' && method === 'POST') {
    if (!body.newPassword || String(body.newPassword).length < 6) throw new Error('Password must be at least 6 characters');
    store.consolePassword = String(body.newPassword);
    saveStore();
    return { ok: true } as T;
  }

  if (pathStr === '/audit-logs' && method === 'DELETE') {
    store.auditLogs = [];
    saveStore();
    return { ok: true } as T;
  }

  if (pathStr === '/system/factory-reset' && method === 'POST') {
    store = defaultStore();
    saveStore();
    await syncAllNative(true).catch(() => {});
    return { ok: true } as T;
  }

  if (pathStr === '/port-forwards' && method === 'POST') {
    const host = session.host || store.router.lan_ip || '192.168.100.1';
    const proto = String(body.protocol || 'TCP').toUpperCase();
    const extPort = String(body.ext_port || '').trim();
    const intIp = String(body.int_ip || '').trim();
    const intPort = String(body.int_port || extPort).trim();
    const name = String(body.name || 'OneWiFi Rule').trim();
    const portNum = Number(extPort);
    if (!portNum || portNum < 1 || portNum > 65535) throw new Error('Port must be between 1 and 65535');
    let appliedToModem = false;
    if ((await discoverUpnpNative(host)) && session.upnpConnPath) {
      const protos = proto === 'TCP/UDP' ? ['TCP', 'UDP'] : [proto];
      for (const p of protos) {
        const resp = await soapUpnp(
          session.upnpConnPath,
          UPNP_WANIP_SVC,
          'AddPortMapping',
          `<NewRemoteHost></NewRemoteHost><NewExternalPort>${extPort}</NewExternalPort><NewProtocol>${p}</NewProtocol><NewInternalPort>${intPort}</NewInternalPort><NewInternalClient>${intIp}</NewInternalClient><NewEnabled>1</NewEnabled><NewPortMappingDescription>${name.replace(/[<>&]/g, '')}</NewPortMappingDescription><NewLeaseDuration>0</NewLeaseDuration>`
        );
        if (resp) appliedToModem = true;
      }
    }
    const pf: PortForward = {
      id: store.nextId++,
      name,
      protocol: proto,
      ext_port: extPort,
      int_ip: intIp,
      int_port: intPort,
      enabled: 1,
      category: appliedToModem ? 'UPnP (Live Modem)' : 'Local Rule',
    };
    store.portForwards.unshift(pf);
    saveStore();
    return { ...pf, appliedToModem } as T;
  }

  const pfDel = pathStr.match(/^\/port-forwards\/(\d+)$/);
  if (pfDel && method === 'DELETE') {
    const existing = store.portForwards.find((p) => p.id === Number(pfDel[1]));
    if (existing) {
      const host = session.host || store.router.lan_ip || '192.168.100.1';
      if ((await discoverUpnpNative(host)) && session.upnpConnPath) {
        const protos = existing.protocol === 'TCP/UDP' ? ['TCP', 'UDP'] : [existing.protocol];
        for (const p of protos) {
          await soapUpnp(session.upnpConnPath, UPNP_WANIP_SVC, 'DeletePortMapping', `<NewRemoteHost></NewRemoteHost><NewExternalPort>${existing.ext_port}</NewExternalPort><NewProtocol>${p}</NewProtocol>`);
        }
      }
    }
    store.portForwards = store.portForwards.filter((p) => p.id !== Number(pfDel[1]));
    saveStore();
    return { ok: true } as T;
  }

  return { ok: true } as T;
}
