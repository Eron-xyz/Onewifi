import { setZteAccess } from '../server/zteAccess.js';
import { pendingAccess, writeAccess } from '../server/deviceAccess.js';
import { syncWifi } from '../server/wifiSync.js';
import { releaseHuaweiSession, logoutWarning } from '../server/huaweiLogout.js';
import { pauseExpiry, portForward } from '../server/validation.js';
import { registerPlugin } from '@capacitor/core';
import type {
  AuditLog,
  BootstrapPayload,
  Device,
  DiscoveredRouterNode,
  GuestPass,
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

interface AgentStatus {
  paired:boolean; running:boolean; worker?:string; trusted?:number; updated?:number;
  huawei?:boolean; zte?:boolean; cloud?:string; queued?:number; temporary?:number;
  pending?:{id:string;name:string;mac:string}[]; issue?:string;
}
export function agentCommand(args:Record<string,unknown>) {
  return OneWifiNative.agent(args);
}

interface OneWifiNativePlugin {
  findDesktop():Promise<{hosts:string[]}>;
  approvalAlerts(options:{action:string; host?:string; key?:string; token?:string; latest?:number}):Promise<{running:boolean}>;
  agent(args:Record<string,unknown>):Promise<AgentStatus>;
  readSecureState(options?: { scope: 'desktop' }): Promise<{ value?: string }>;
  writeSecureState(options: { value: string; scope?: 'desktop' }): Promise<void>;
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

export const OneWifiNative = registerPlugin<OneWifiNativePlugin>('OneWifiNative');

let agentTransport: OneWifiNativePlugin['httpRequest'] | undefined;
const nativeHttp: OneWifiNativePlugin['httpRequest'] = options => {
  if (agentTransport) return agentTransport(options);
  if (phonePaired) return Promise.reject(Error('Phone agent owns router access.'));
  return OneWifiNative.httpRequest(options);
};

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
      return { wifiEdit: true, wifiBoost: false, macBlock: true, userDelete: true, lanPortControl: false, upnpPortForward: true, reboot: true, perIpSpeedCap: false, wifiFields: { channel: false, width: false, txPower: false, hideSsid: true, wmm: false } };
    case 'tenda':
      if (token === 'tenda_11n') {
        return { wifiEdit: true, wifiBoost: false, macBlock: true, userDelete: true, lanPortControl: false, upnpPortForward: true, reboot: true, perIpSpeedCap: false, wifiFields: { channel: true, width: true, txPower: false, hideSsid: true, wmm: true } };
      }
      return { wifiEdit: true, wifiBoost: true, macBlock: true, userDelete: true, lanPortControl: false, upnpPortForward: true, reboot: true, perIpSpeedCap: true, wifiFields: { channel: true, width: false, txPower: true, hideSsid: true, wmm: false } };
    case 'zte':
      return { wifiEdit: true, wifiBoost: true, macBlock: true, userDelete: true, lanPortControl: false, upnpPortForward: true, reboot: true, perIpSpeedCap: false, wifiFields: { channel: true, width: true, txPower: true, hideSsid: true, wmm: true } };
    default:
      return { wifiEdit: false, wifiBoost: false, macBlock: true, userDelete: true, lanPortControl: false, upnpPortForward: true, reboot: false, perIpSpeedCap: false, wifiFields: { channel: false, width: false, txPower: false, hideSsid: false, wmm: false } };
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

interface StoredGuestPass extends GuestPass {
  baseline_macs?: string[];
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
  guestPasses: StoredGuestPass[];
  dismissedMacs: string[];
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
    guestPasses: [],
    dismissedMacs: [],
    auditLogs: [],
    nextId: 100,
    consolePassword: 'onewifi123',
  };
}

let store = defaultStore();
let savedVault: StoredVault | null = null;
let initialized: Promise<void> | undefined;
let pendingSave = Promise.resolve();

async function loadStore() {
  const { value } = await OneWifiNative.readSecureState();
  const legacy = 'onewifi_native_vault_v1';
  if (value !== undefined) {
    const state = JSON.parse(value);
    if (!state?.store?.router) throw new Error('Invalid OneWiFi storage.');
    store = { ...defaultStore(), ...state.store };
    savedVault = state.vault;
  } else {
    const raw = localStorage.getItem(STORE_KEY);
    const vault = localStorage.getItem(VAULT_KEY) || localStorage.getItem(legacy);
    store = { ...defaultStore(), ...(raw ? JSON.parse(raw) : {}) };
    savedVault = vault ? {
      host: '192.168.100.1', driver: 'auto', username: '', password: '', ...JSON.parse(vault),
    } : null;
    saveStore();
    await pendingSave;
    const check = await OneWifiNative.readSecureState();
    if (check.value !== JSON.stringify({ store, vault: savedVault })) throw new Error('Cannot verify OneWiFi storage.');
  }
  for (const key of [STORE_KEY, VAULT_KEY, legacy]) localStorage.removeItem(key);
}

function saveStore() {
  if (agentTransport) return;
  const value = JSON.stringify({ store, vault: savedVault });
  pendingSave = pendingSave.catch(() => {}).then(() => OneWifiNative.writeSecureState({ value }));
  // Background telemetry also saves. API calls await the original promise below.
  void pendingSave.catch(() => {});
}

function loadVault() {
  return savedVault;
}

function saveVault(v: StoredVault | null) {
  savedVault = v;
  saveStore();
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
// PURE-TS ZTE F670L LUA/XML + RSA-2048 CHECK HEADER ENGINE (Android Native)
// =========================================================================

function modPowBigInt(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    e >>= 1n;
    b = (b * b) % mod;
  }
  return result;
}

function parseSpkiRsaPem(pem: string): { n: bigint; e: bigint; k: number } | null {
  try {
    const b64 = pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    let pos = 0;
    const readLen = () => {
      let l = bytes[pos++];
      if (l & 0x80) {
        const cnt = l & 0x7f;
        l = 0;
        for (let i = 0; i < cnt; i++) l = (l << 8) | bytes[pos++];
      }
      return l;
    };
    const skipTag = (expected?: number) => {
      const t = bytes[pos++];
      if (expected !== undefined && t !== expected) throw new Error('ASN1');
      return readLen();
    };
    skipTag(0x30); // SPKI SEQ
    const algLen = skipTag(0x30); // AlgorithmIdentifier
    pos += algLen;
    skipTag(0x03); // BIT STRING
    pos++; // unused bits byte (0)
    skipTag(0x30); // RSAPublicKey SEQ
    const nLen = skipTag(0x02);
    let nStart = pos;
    let nBytes = bytes.slice(nStart, nStart + nLen);
    pos += nLen;
    while (nBytes.length > 0 && nBytes[0] === 0) nBytes = nBytes.slice(1);
    const eLen = skipTag(0x02);
    const eBytes = bytes.slice(pos, pos + eLen);
    let n = 0n;
    for (const byte of nBytes) n = (n << 8n) | BigInt(byte);
    let e = 0n;
    for (const byte of eBytes) e = (e << 8n) | BigInt(byte);
    return { n, e, k: nBytes.length };
  } catch {
    return null;
  }
}

function decodeXmlEntitiesNative(str: string): string {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function decodeZteJsTokenNative(raw: string): string {
  return String(raw || '').replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function extractZteSessionTokenNative(html: string): string {
  const m = String(html || '').match(/_sessionTmpToken\s*=\s*["']([^"']+)["']/);
  return m ? decodeZteJsTokenNative(m[1]) : '';
}

function zteRsaEncryptNative(srcStr: string, pubKeyPem: string): string {
  const key = parseSpkiRsaPem(pubKeyPem);
  if (!key || !srcStr) return '';
  const msg = new TextEncoder().encode(srcStr);
  const padLen = key.k - msg.length - 3;
  if (padLen < 8) return '';
  const em = new Uint8Array(key.k);
  em[0] = 0x00;
  em[1] = 0x02;
  const rnd = new Uint8Array(padLen);
  crypto.getRandomValues(rnd);
  for (let i = 0; i < padLen; i++) em[2 + i] = rnd[i] === 0 ? 1 : rnd[i];
  em[2 + padLen] = 0x00;
  em.set(msg, 3 + padLen);
  let m = 0n;
  for (const byte of em) m = (m << 8n) | BigInt(byte);
  const c = modPowBigInt(m, key.e, key.n);
  const out = new Uint8Array(key.k);
  let tmp = c;
  for (let i = key.k - 1; i >= 0; i--) {
    out[i] = Number(tmp & 0xffn);
    tmp >>= 8n;
  }
  let s = '';
  for (const byte of out) s += String.fromCharCode(byte);
  return btoa(s);
}

async function computeZteNativeCheck(postBody: string, pubKeyPem: string): Promise<string> {
  if (!pubKeyPem) return '';
  const digestHex = await sha256Hex(postBody);
  return zteRsaEncryptNative(digestHex, pubKeyPem);
}

async function zteAesEncryptNative(plainStr: string, keyStr: string, ivStr: string): Promise<string> {
  if (!plainStr) return '';
  const enc = new TextEncoder();
  const keyHash = await crypto.subtle.digest('SHA-256', enc.encode(keyStr));
  const ivHash = await crypto.subtle.digest('SHA-256', enc.encode(ivStr));
  const aesKey = await crypto.subtle.importKey('raw', keyHash, { name: 'AES-CBC' }, false, ['encrypt']);
  const src = enc.encode(plainStr);
  const rem = src.length % 16;
  const padded = new Uint8Array(rem === 0 ? src.length : src.length + (16 - rem));
  padded.set(src);
  const full = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv: new Uint8Array(ivHash).slice(0, 16) }, aesKey, padded));
  const trimmed = full.slice(0, padded.length);
  let s = '';
  for (const b of trimmed) s += String.fromCharCode(b);
  return btoa(s);
}

async function zteAesDecryptNative(b64Str: string, keyStr: string, ivStr: string): Promise<string> {
  if (!b64Str || !keyStr) return b64Str;
  try {
    const bin = atob(b64Str);
    const raw = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) raw[i] = bin.charCodeAt(i);
    if (raw.length === 0 || raw.length % 16 !== 0) return b64Str;
    const enc = new TextEncoder();
    const keyHash = await crypto.subtle.digest('SHA-256', enc.encode(keyStr));
    const ivHash = await crypto.subtle.digest('SHA-256', enc.encode(ivStr));
    const iv = new Uint8Array(ivHash).slice(0, 16);
    const aesKey = await crypto.subtle.importKey('raw', keyHash, { name: 'AES-CBC' }, false, ['encrypt', 'decrypt']);
    const lastBlock = raw.slice(raw.length - 16);
    const padPlain = new Uint8Array(16).fill(16);
    const forgedEnc = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv: lastBlock }, aesKey, padPlain)).slice(0, 16);
    const combined = new Uint8Array(raw.length + 16);
    combined.set(raw, 0);
    combined.set(forgedEnc, raw.length);
    const dec = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, aesKey, combined));
    const plain = new TextDecoder().decode(dec).replace(/\0+$/, '');
    return plain && /^[\x20-\x7E]+$/.test(plain) ? plain : b64Str;
  } catch {
    return b64Str;
  }
}

function zteRandomDigitsNative(len = 16): string {
  const b = new Uint8Array(len);
  crypto.getRandomValues(b);
  let s = '';
  for (let i = 0; i < len; i++) s += String(b[i] % 10);
  return s;
}

function serializeZteFormNative(params: Record<string, string>): string {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join('&');
}

function parseZteXmlNative(xml: string, objTag: string): Record<string, string>[] {
  const block = xml.match(new RegExp(`<${objTag}>([\\s\\S]*?)</${objTag}>`, 'i'))?.[1] || '';
  if (!block) return [];
  const list: Record<string, string>[] = [];
  const instRe = /<Instance>([\s\S]*?)<\/Instance>/gi;
  let im: RegExpExecArray | null;
  while ((im = instRe.exec(block)) !== null) {
    const obj: Record<string, string> = {};
    const pairRe = /<ParaName>([^<]+)<\/ParaName>\s*<ParaValue>([\s\S]*?)<\/ParaValue>/gi;
    let pm: RegExpExecArray | null;
    while ((pm = pairRe.exec(im[1])) !== null) {
      obj[pm[1].trim()] = decodeXmlEntitiesNative(pm[2].trim());
    }
    if (Object.keys(obj).length > 0) list.push(obj);
  }
  return list;
}

interface ZteNativeSess {
  host: string;
  cookies: Record<string, string>;
  pubKey: string;
  integCheck: boolean;
  setEncode: boolean;
}

async function zteNativeConnect(host: string, username: string, password: string): Promise<{ ok: boolean; sess?: ZteNativeSess; error?: string }> {
  const baseUrl = `http://${host}`;
  const ck: Record<string, string> = {};
  try {
    const home0 = await nativeHttp({ url: `${baseUrl}/`, method: 'GET', timeoutMs: 4000 });
    mergeSetCookies(home0.setCookies, ck);
    const pubKey0 = (home0.body.match(/-----BEGIN PUBLIC KEY-----[\\n\r\nA-Za-z0-9+/=]+-----END PUBLIC KEY-----/)?.[0] || '').replace(/\\n/g, '\n');
    const integ0 = /"IntegCheck"\s*:\s*true/i.test(home0.body);
    const setEnc0 = /"setEncode"\s*:\s*true/i.test(home0.body);
    const sessInit = home0.body.match(/id=["']_sessionTOKEN["'][^>]*value=["']([^"']*)["']/i)?.[1] || '';
    const tokRes = await nativeHttp({ url: `${baseUrl}/?_type=loginData&_tag=login_token`, method: 'GET', headers: { Cookie: cookieHeader(ck), Referer: `${baseUrl}/` }, timeoutMs: 4000 });
    mergeSetCookies(tokRes.setCookies, ck);
    const loginTok = tokRes.body.replace(/<[^>]+>/g, '').trim();
    if (!loginTok) return { ok: false, error: 'ZTE login token unavailable' };
    const hashed = await sha256Hex((password || '') + loginTok);
    const lr = await nativeHttp({
      url: `${baseUrl}/?_type=loginData&_tag=login_entry`,
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(ck), Referer: `${baseUrl}/` },
      body: new URLSearchParams({ action: 'login', Password: hashed, Username: username || 'admin', _sessionTOKEN: sessInit }).toString(),
      timeoutMs: 5000,
    });
    mergeSetCookies(lr.setCookies, ck);
    const after = await nativeHttp({ url: `${baseUrl}/`, method: 'GET', headers: { Cookie: cookieHeader(ck), Referer: `${baseUrl}/` }, timeoutMs: 4500 });
    mergeSetCookies(after.setCookies, ck);
    if (after.body.includes('Frm_Password') && !lr.body.includes('login_need_refresh')) {
      return { ok: false, error: 'ZTE modem rejected username or password.' };
    }
    const pubKey = (after.body.match(/-----BEGIN PUBLIC KEY-----[\\n\r\nA-Za-z0-9+/=]+-----END PUBLIC KEY-----/)?.[0] || '').replace(/\\n/g, '\n') || pubKey0;
    const integCheck = /"IntegCheck"\s*:\s*true/i.test(after.body) || integ0;
    const setEncode = /"setEncode"\s*:\s*true/i.test(after.body) || setEnc0;
    return { ok: true, sess: { host, cookies: ck, pubKey, integCheck, setEncode } };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

async function zteNativePost(sess: ZteNativeSess, viewTag: string, dataTag: string, params: Record<string, string>, encryptFields: string[] = []) {
  const baseUrl = `http://${sess.host}`;
  const sendOnce = async (useEnc: boolean) => {
    const vw = await nativeHttp({ url: `${baseUrl}/?_type=menuView&_tag=${viewTag}&Menu3Location=0`, method: 'GET', headers: { Cookie: cookieHeader(sess.cookies), Referer: `${baseUrl}/` }, timeoutMs: 5000 });
    mergeSetCookies(vw.setCookies, sess.cookies);
    const tmpTok = extractZteSessionTokenNative(vw.body);
    if (!tmpTok) return { ok: false, expired: true, error: 'ZTE session token expired' };
    const outParams: Record<string, string> = { ...params };
    if (useEnc && sess.setEncode && sess.pubKey && encryptFields.length > 0) {
      const cKey = zteRandomDigitsNative(16);
      const cIv = zteRandomDigitsNative(16);
      let anyEnc = false;
      for (const f of encryptFields) {
        if (outParams[f]) {
          outParams[f] = await zteAesEncryptNative(outParams[f], cKey, cIv);
          anyEnc = true;
        }
      }
      if (anyEnc) {
        outParams.encode = zteRsaEncryptNative(`${cKey}+${cIv}`, sess.pubKey);
      }
    }
    const bodyStr = `${serializeZteFormNative(outParams)}&_sessionTOKEN=${encodeURIComponent(tmpTok)}`;
    const hdrs: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(sess.cookies), Referer: `${baseUrl}/` };
    if (sess.integCheck && sess.pubKey) {
      const chk = await computeZteNativeCheck(bodyStr, sess.pubKey);
      if (chk) hdrs.Check = chk;
    }
    const r = await nativeHttp({ url: `${baseUrl}/?_type=menuData&_tag=${dataTag}`, method: 'POST', headers: hdrs, body: bodyStr, timeoutMs: 6500 });
    mergeSetCookies(r.setCookies, sess.cookies);
    const rawErr = r.body.match(/<IF_ERRORSTR>([^<]+)<\/IF_ERRORSTR>/i)?.[1] || '';
    const errStr = decodeXmlEntitiesNative(rawErr).trim();
    const errId = r.body.match(/<IF_ERRORID>([^<]+)<\/IF_ERRORID>/i)?.[1] || '0';
    const expired = /sessiontimeout|expired|refresh/i.test(r.body + ' ' + errStr);
    const ok = r.ok && !expired && (!errStr || /^SUCC$/i.test(errStr)) && (errId === '0' || !errId);
    return { ok, expired, error: ok ? '' : errStr || `HTTP ${r.status}` };
  };
  let attempt = await sendOnce(true);
  if (!attempt.ok && !attempt.expired && encryptFields.length > 0) {
    const plainAttempt = await sendOnce(false);
    if (plainAttempt.ok) attempt = plainAttempt;
  }
  return attempt;
}

async function zteNativeSync(sess: ZteNativeSess, primaryGwIp: string, nodeName: string) {
  const baseUrl = `http://${sess.host}`;
  const get = async (p: string) => {
    const r = await nativeHttp({ url: `${baseUrl}${p}`, method: 'GET', headers: { Cookie: cookieHeader(sess.cookies), Referer: `${baseUrl}/` }, timeoutMs: 5500 });
    mergeSetCookies(r.setCookies, sess.cookies);
    return r.body;
  };
  const wbHtml = await get('/?_type=menuView&_tag=wlanBasic&Menu3Location=0');
  const wbTok = extractZteSessionTokenNative(wbHtml);
  const ts = Date.now();
  const [onoffXml, adXml, ssidXml] = await Promise.all([
    get(`/?_type=menuData&_tag=wlan_wlanbasiconoff_lua.lua&_=${ts}`),
    get(`/?_type=menuData&_tag=wlan_wlanbasicadconf_lua.lua&_=${ts + 1}`),
    get(`/?_type=menuData&_tag=wlan_wlansssidconf_lua.lua&_=${ts + 2}`),
  ]);
  const rdMap = new Map<string, Record<string, string>>();
  for (const r of parseZteXmlNative(adXml, 'OBJ_WLANSETTING_ID')) if (r._InstID) rdMap.set(r._InstID, r);
  for (const r of parseZteXmlNative(onoffXml, 'OBJ_WLANSETTING_ID')) if (r._InstID) rdMap.set(r._InstID, { ...(rdMap.get(r._InstID) || {}), ...r });
  const pskEncoded = /<encode>[^<]*KeyPassphrase[^<]*<\/encode>/i.test(ssidXml);
  const pskIv = wbTok ? wbTok.split('').reverse().join('') : '';
  const pskMap = new Map<string, string>();
  for (const p of parseZteXmlNative(ssidXml, 'OBJ_WLANPSK_ID')) {
    const apId = (p._InstID || '').replace(/\.PSK\d+$/i, '');
    if (apId && p.KeyPassphrase !== undefined) {
      const plain = pskEncoded && wbTok ? await zteAesDecryptNative(p.KeyPassphrase, wbTok, pskIv) : p.KeyPassphrase;
      pskMap.set(apId, plain);
    }
  }
  const radios: (WifiRadio & { driver_domain?: string })[] = [];
  const apMap = new Map<string, Record<string, string>>();
  for (const ap of parseZteXmlNative(ssidXml, 'OBJ_WLANAP_ID')) {
    if (ap._InstID) apMap.set(ap._InstID, ap);
    const instNum = Number((ap._InstID || '').match(/AP(\d+)$/i)?.[1] || 0);
    if (!instNum || !ap.ESSID || /^Netsphere_/i.test(ap.ESSID)) continue;
    if (instNum !== 1 && instNum !== 5 && ap.Enable !== '1') continue;
    const rd = rdMap.get(ap.WLANViewName) || {};
    const is5 = String(rd.Band || '').includes('5') || instNum >= 5;
    radios.push({
      id: instNum,
      wlan_instance: instNum,
      driver_domain: ap._InstID,
      name: `${is5 ? '5 GHz' : '2.4 GHz'} Wi-Fi`,
      ssid: ap.ESSID,
      password: pskMap.get(ap._InstID) || '',
      band: is5 ? '5 GHz' : '2.4 GHz',
      security: ap.BeaconType === 'None' ? 'OPEN' : 'WPA2-PSK',
      hidden: ap.ESSIDHideEnable === '1' ? 1 : 0,
      enabled: ap.Enable === '1' && rd.RadioStatus !== '0' ? 1 : 0,
      channel: rd.AutoChannelEnabled === '1' ? 0 : Number(rd.Channel) || 0,
      width_mhz: String(rd.BandWidth || 'Auto').replace(/MHz/i, '').trim() || 'Auto',
      tx_power_pct: Number(String(rd.TxPower || '100').replace(/[^0-9]/g, '')) || 100,
      wmm_enabled: String(rd.QosType || 'WMM').toUpperCase() !== 'DISABLED' ? 1 : 0,
      supported_fields: { channel: true, width: true, txPower: true, hideSsid: true, wmm: true },
    });
  }

  await get('/?_type=menuView&_tag=localNetStatus&Menu3Location=0');
  const [lanXml, staXml] = await Promise.all([
    get(`/?_type=menuData&_tag=accessdev_landevs_lua.lua&_=${ts + 3}`),
    get(`/?_type=menuData&_tag=wlan_client_stat_lua.lua&_=${ts + 4}`),
  ]);
  await get('/?_type=menuView&_tag=macTable&Menu3Location=0').catch(() => '');
  const macXml = await get(`/?_type=menuData&_tag=macinfo_mactable_lua.lua&_=${ts + 5}`).catch(() => '');

  const lanDevs = parseZteXmlNative(lanXml, 'OBJ_ACCESSDEV_ID');
  const staDevs = parseZteXmlNative(staXml, 'OBJ_WLAN_AD_ID');
  const macTable = parseZteXmlNative(macXml, 'OBJ_GETMACINST_ID');

  let uplinkPort = '';
  const gwMacUp = (store.router.gateway_mac || '').toUpperCase();
  if (primaryGwIp && primaryGwIp !== sess.host) {
    const gwRow = lanDevs.find(
      (d) => d.IPAddress === primaryGwIp || (gwMacUp && (d.MACAddress || '').toUpperCase() === gwMacUp)
    );
    if (gwRow?.AliasName) uplinkPort = gwRow.AliasName.toUpperCase();
  }
  if (!uplinkPort && gwMacUp) {
    const gwFdb = macTable.find((m) => (m.MACAddr || '').toUpperCase() === gwMacUp);
    if (gwFdb?.LanName && /^LAN\d+/i.test(gwFdb.LanName)) uplinkPort = gwFdb.LanName.toUpperCase();
  }

  const resolveSsid = (slotStr = '', essidDirect = '') => {
    const slotNum = Number((slotStr.match(/(?:AP|SSID)\s*(\d+)/i) || [])[1] || 0);
    const apObj = (slotNum ? apMap.get(`DEV.WIFI.AP${slotNum}`) : undefined) || apMap.get(slotStr);
    const essid = (essidDirect || apObj?.ESSID || '').trim();
    const is5 = slotNum >= 5 || /5G/i.test(essid);
    return { is5, ssidName: essid || (is5 ? '5 GHz Wi-Fi' : '2.4 GHz Wi-Fi') };
  };

  const seen = new Set<string>();
  const clients: (Device & { huawei_domain?: string })[] = [];
  for (const s of staDevs) {
    const mac = (s.MACAddress || s.MacAddress || '').toUpperCase();
    if (!mac.includes(':') || seen.has(mac)) continue;
    seen.add(mac);
    const { is5, ssidName } = resolveSsid(s.AliasName || s.WLANViewName || 'SSID1', s.ESSID || '');
    const lanMatch = lanDevs.find((d) => (d.MACAddress || '').toUpperCase() === mac);
    const ip = s.IPAddress && s.IPAddress !== '0.0.0.0' ? s.IPAddress : lanMatch?.IPAddress !== '0.0.0.0' ? lanMatch?.IPAddress || '' : '';
    const macTail = mac.split(':').slice(-2).join(':');
    const bandLabel = `${ssidName} (${is5 ? '5 GHz' : '2.4 GHz'})`;
    clients.push({
      id: store.nextId++,
      name: s.HostName || lanMatch?.HostName || (ip ? `${bandLabel} • .${ip.split('.').pop()}` : `${bandLabel} • ${macTail}`),
      hostname: s.HostName || lanMatch?.HostName || '',
      device_type: 'phone',
      mac_address: mac,
      ip_address: ip,
      vendor: 'Extender Wi-Fi Client',
      lan_port_number: null,
      connection_type: 'wifi',
      wifi_band: bandLabel,
      rssi_dbm: Number(s.RSSI || s.Rssi || 0) || 0,
      rx_rate_mbps: Number(s.RxRate || 0) || 0,
      tx_rate_mbps: Number(s.TxRate || 0) || 0,
      wifi_mode: s.CurrentMode || '',
      node_label: nodeName,
      node_host: sess.host,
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
  for (const d of lanDevs) {
    const mac = (d.MACAddress || '').toUpperCase();
    if (!mac.includes(':') || seen.has(mac)) continue;
    const port = (d.AliasName || '').toUpperCase();
    if (uplinkPort && port === uplinkPort) continue;
    if (primaryGwIp && d.IPAddress === primaryGwIp) continue;
    if (gwMacUp && mac === gwMacUp) continue;
    seen.add(mac);
    const ip = d.IPAddress && d.IPAddress !== '0.0.0.0' ? d.IPAddress : '';
    const lanNum = Number((port.match(/LAN\s*(\d+)/i) || [])[1] || 0) || null;
    const macTail = mac.split(':').slice(-2).join(':');
    const bandLabel = port ? `Ext ${port}` : 'Ext LAN';
    clients.push({
      id: store.nextId++,
      name: d.HostName || (ip ? `${bandLabel} • .${ip.split('.').pop()}` : `${bandLabel} • ${macTail}`),
      hostname: d.HostName || '',
      device_type: 'lan',
      mac_address: mac,
      ip_address: ip,
      vendor: 'Extender Wired Device',
      lan_port_number: lanNum,
      connection_type: 'lan',
      wifi_band: bandLabel,
      node_label: nodeName,
      node_host: sess.host,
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
  // L2 Switch/Bridge MAC Table fallback (catches bridged/static-IP LAN2-LAN4 devices & sleeping Wi-Fi clients!)
  for (const m of macTable) {
    const mac = (m.MACAddr || '').toUpperCase();
    if (!mac.includes(':') || seen.has(mac)) continue;
    if (gwMacUp && mac === gwMacUp) continue;
    const port = (m.LanName || '').toUpperCase();
    if (!port || (uplinkPort && port === uplinkPort)) continue;
    const aging = Number(m.AgingTm || 0);
    const isWifiSlot = /^SSID\d+/i.test(port) || /^WLAN/i.test(port);
    if (aging > 0 && aging < (isWifiSlot ? 240 : 180)) continue;
    seen.add(mac);
    const macTail = mac.split(':').slice(-2).join(':');
    if (isWifiSlot) {
      const { is5, ssidName } = resolveSsid(port, '');
      const bandLabel = `${ssidName} (${is5 ? '5 GHz' : '2.4 GHz'})`;
      clients.push({
        id: store.nextId++,
        name: `${bandLabel} • ${macTail}`,
        hostname: '',
        device_type: 'phone',
        mac_address: mac,
        ip_address: '',
        vendor: 'Extender Wi-Fi Client',
        lan_port_number: null,
        connection_type: 'wifi',
        wifi_band: bandLabel,
        node_label: nodeName,
        node_host: sess.host,
        is_online: 1,
        is_blocked: 0,
        pause_until: null,
        max_down_mbps: 0,
        max_up_mbps: 0,
        priority_tier: 2,
        notes: '',
        last_seen: new Date().toISOString(),
      });
    } else {
      const lanNum = Number((port.match(/LAN\s*(\d+)/i) || [])[1] || 0) || null;
      const bandLabel = `Ext ${port}`;
      clients.push({
        id: store.nextId++,
        name: `${bandLabel} • ${macTail}`,
        hostname: '',
        device_type: 'lan',
        mac_address: mac,
        ip_address: '',
        vendor: 'Extender Wired Device',
        lan_port_number: lanNum,
        connection_type: 'lan',
        wifi_band: bandLabel,
        node_label: nodeName,
        node_host: sess.host,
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
  return { radios, clients };
}

function mergeNativeExtenderClients(nodeHost: string, nodeName: string, clients: (Device & { huawei_domain?: string })[]) {
  const seen = new Set<string>();
  const dismissed = new Set((store.dismissedMacs || []).map((m) => m.toUpperCase()));
  for (const c of clients) {
    const mac = c.mac_address.toUpperCase();
    if (dismissed.has(mac)) continue;
    seen.add(mac);
    const existing = store.devices.find((d) => d.mac_address.toUpperCase() === mac);
    if (existing) {
      if (c.ip_address && c.ip_address !== '0.0.0.0') existing.ip_address = c.ip_address;
      if (c.hostname && (existing.name.includes('• .') || /• [0-9A-F]{2}:[0-9A-F]{2}$/i.test(existing.name))) {
        existing.name = c.hostname;
      }
      existing.connection_type = c.connection_type;
      existing.wifi_band = c.wifi_band;
      existing.lan_port_number = c.lan_port_number ?? existing.lan_port_number;
      existing.node_label = nodeName;
      existing.node_host = nodeHost;
      existing.is_online = 1;
      existing.last_seen = new Date().toISOString();
    } else {
      store.devices.push(c);
    }
  }
  const gw = store.router.lan_ip || '';
  if (gw && nodeHost !== gw) {
    for (const d of store.devices) {
      if (d.node_host === nodeHost && !seen.has(d.mac_address.toUpperCase())) {
        const bandLow = (d.wifi_band || '').toLowerCase();
        if (bandLow.startsWith('ext')) {
          d.is_online = 0;
        } else {
          d.node_host = gw;
          d.node_label = '';
        }
      }
    }
  }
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
  wlanMacFilters: [] as { domain: string; mac: string; ssid?: string }[],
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
  const rawTitle = (html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] || '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\s+/g, ' ')
    .trim();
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
    model = (title && !/^zte/i.test(title) ? `ZTE ${title}` : title) || session.upnpModel || 'ZTE Fiber ONT';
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
    const r = await nativeHttp({ url: `http://${host}/`, method: 'GET', followRedirects: true, timeoutMs: 3500 });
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
    const r = await nativeHttp({ url: 'https://ipwho.is/', method: 'GET', timeoutMs: 4500 });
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
      const r = await nativeHttp({ url: descUrl, method: 'GET', timeoutMs: 2200 });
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
    const r = await nativeHttp({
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
    const r = await nativeHttp({
      url: `${baseUrl}${pathStr}`,
      method: 'GET',
      headers: { Cookie: cookieHeader(cookies), Referer: `${baseUrl}/index.asp` },
      followRedirects: true,
      timeoutMs: 6000,
    });
    mergeSetCookies(r.setCookies, cookies);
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
      const r = await nativeHttp({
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
  const r = await nativeHttp({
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
      const home = await nativeHttp({ url: `${baseUrl}/`, method: 'GET', timeoutMs: 4000 });
      mergeSetCookies(home.setCookies, ck);

      if (home.body.includes('/LoginCheck') || home.body.includes('login.asp')) {
        const lr = await nativeHttp({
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
        const check = await nativeHttp({ url: `${baseUrl}/index.asp`, method: 'GET', headers: { Cookie: cookieHeader(ck) }, timeoutMs: 4000 });
        if (check.body.includes('action="/LoginCheck"') && check.body.includes('login-title')) {
          return { ok: false, error: 'Tenda 11N router rejected password.' };
        }
        session.token = 'tenda_11n';
      } else {
        const lr = await nativeHttp({
          url: `${baseUrl}/login/Auth`,
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: `${baseUrl}/login.html` },
          body: new URLSearchParams({ username: username || 'admin', password: encoded }).toString(),
          followRedirects: false,
          timeoutMs: 5000,
        });
        mergeSetCookies(lr.setCookies, ck);
        const verify = await nativeHttp({ url: `${baseUrl}/goform/getStatus`, method: 'GET', headers: { Cookie: cookieHeader(ck) }, timeoutMs: 4000 });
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
      const tokRes = await nativeHttp({ url: `${baseUrl}/function_module/login_module/login_page/logintoken_lua.lua`, method: 'GET', timeoutMs: 3500 }).catch(() => null);
      let loggedIn = false;
      if (tokRes?.ok) {
        mergeSetCookies(tokRes.setCookies, ck);
        const token = extractXmlTag(tokRes.body, 'ajax_response_xml_root');
        if (token) {
          const hashed = await sha256Hex(password + token);
          const lr = await nativeHttp({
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
        const home = await nativeHttp({ url: `${baseUrl}/`, method: 'GET', timeoutMs: 3500 });
        mergeSetCookies(home.setCookies, ck);
        const tok = home.body.match(/Frm_Logintoken['"]?\s*,\s*['"]?(\d+)/i)?.[1] || '';
        const lr = await nativeHttp({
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
      if (!password) {
        return { ok: false, error: 'Enter your router admin password to link.' };
      }
      const headers: Record<string, string> = {};
      if (username && password) {
        headers.Authorization = 'Basic ' + btoa(unescape(encodeURIComponent(`${username}:${password}`)));
      }
      const r = await nativeHttp({ url: `${baseUrl}/`, method: 'GET', headers, followRedirects: true, timeoutMs: 4000 });
      if (r.status === 401 || r.status === 403) return { ok: false, error: 'Router rejected username or password.' };
      session.connected = true;
      session.driver = chosen;
      session.brandLabel = NATIVE_DRIVER_LABELS[chosen] || ident?.brand || 'Universal Router';
      session.host = cleanHost;
      session.username = username || 'admin';
      session.cookies = {};
      session.lastError = null;
      store.router.lan_ip = cleanHost;
      saveStore();
      if (!skipSync) await syncAllNative(true);
      return { ok: true, driver: chosen, message: `Linked ${store.router.model} (${cleanHost}).` };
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
    const lr = await nativeHttp({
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

    const r = await nativeHttp({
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
    const dismissed = new Set((store.dismissedMacs || []).map((m) => m.toUpperCase()));

    const aliveIps = new Set(hosts.map((h) => h.ip));
    for (const d of store.devices) {
      if (d.ip_address && !aliveIps.has(d.ip_address)) d.is_online = 0;
    }

    for (const h of hosts) {
      const existing = byIp.get(h.ip);
      const mac = h.mac || existing?.mac_address || `LAN-${h.ip.split('.').pop()}`;
      if (dismissed.has(mac.toUpperCase())) continue;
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
  if (!session.identity) await probeIdentity(host);
  if (!session.connected) await ensureConnected();

  // STRICT MODEM-LINK GATE: If not signed in / linked to the modem, do not scan devices, UPnP, or expose info!
  if (!session.connected) {
    return false;
  }

  if (triggerScan) store.dismissedMacs = [];
  fetchPublicIp().catch(() => {});
  await pollUpnpStatusNative(host).catch(() => {});
  syncUpnpPortMappings(host).catch(() => {});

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
        const initBasic = await nativeHttp({ url: `http://${session.host}/goform/wirelessInitBasic`, method: 'POST', headers: { ...hdrs, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'something', timeoutMs: 4000 }).catch(() => ({ ok: false, body: '' }));
        const initSec = await nativeHttp({ url: `http://${session.host}/goform/wirelessGetSecurity`, method: 'POST', headers: { ...hdrs, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'something', timeoutMs: 4000 }).catch(() => ({ ok: false, body: '' }));
        const basicHtml = await nativeHttp({ url: `http://${session.host}/wireless_basic.asp`, headers: hdrs, timeoutMs: 4000 }).then((r) => (r.ok ? r.body : '')).catch(() => '');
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
        nativeHttp({ url: `http://${session.host}/goform/getOnlineList`, headers: hdrs, timeoutMs: 4000 }).then((r) => JSON.parse(r.body)).catch(() => null),
        nativeHttp({ url: `http://${session.host}/goform/getWifi`, headers: hdrs, timeoutMs: 4000 }).then((r) => JSON.parse(r.body)).catch(() => null),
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
    const [devHtml, ethHtml, opticHtml, wlanBasicHtml, wlanBasic5Html, wlanAdvComHtml, staHtml, infoHtml, macHtml, wlanMacHtml] =
      await Promise.all([
        huaweiGetRaw(baseUrl, '/html/bbsp/common/GetLanUserDevInfo.asp', session.cookies),
        huaweiGetRaw(baseUrl, '/html/amp/ethinfo/ethinfo.asp', session.cookies),
        huaweiGetRaw(baseUrl, '/html/amp/opticinfo/opticinfo.asp', session.cookies),
        huaweiGetRaw(baseUrl, '/html/amp/wlanbasic/WlanBasic.asp?2G', session.cookies),
        huaweiGetRaw(baseUrl, '/html/amp/wlanbasic/WlanBasic.asp?5G', session.cookies),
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

    const filtersRead = updateHuaweiFilters(macHtml, wlanMacHtml);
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
          is_blocked: !filtersRead || pendingAccess(mac) || prev?.pause_until ? prev?.is_blocked || 0 : blockedSet.has(mac) ? 1 : 0,
          pause_until: prev?.pause_until || null,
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
      // A successful block can remove the client from Huawei's station list.
      if (seen.size > 0) {
        for (const [mac, entry] of byMac) {
          if (!seen.has(mac) && (entry.is_blocked || entry.pause_until || pendingAccess(mac))) {
            seen.set(mac, { online: false, entry: { ...entry, is_online: 0 } });
          }
        }
        store.devices = Array.from(seen.values()).map(x => x.entry);
      }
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
    for (const wbHtml of [wlanBasicHtml, wlanBasic5Html]) {
      if (!wbHtml) continue;
      for (const p of parseHuaweiJsObjects(wbHtml, 'stPreSharedKey')) {
        const inst = Number((p._args[0] || '').match(/WLANConfiguration\.(\d+)/i)?.[1] || 0);
        const key = getField(p, ['psk', 'kpp'], 1);
        if (inst && key && !pskByInst.has(inst)) pskByInst.set(inst, key);
      }
    }
    if (wlanAdvComHtml || wlanBasicHtml || wlanBasic5Html) {
      const radios: WifiRadio[] = [];
      const seenInst = new Set<number>();
      const huaweiFields = { channel: true, width: true, txPower: true, hideSsid: true, wmm: true };
      const rawWlanObjs = [
        ...parseHuaweiJsObjects(wlanAdvComHtml || '', ['stWlanWifi', 'stWlan']),
        ...parseHuaweiJsObjects(wlanBasicHtml || '', ['stWlanWifi', 'stWlan']),
        ...parseHuaweiJsObjects(wlanBasic5Html || '', ['stWlanWifi', 'stWlan']),
      ];
      for (const w of rawWlanObjs) {
        const inst = Number((w._args[0] || '').match(/WLANConfiguration\.(\d+)/i)?.[1] || 0);
        if (!inst || seenInst.has(inst)) continue;
        const ssid = getField(w, ['SSID', 'ssid'], 3);
        if (!ssid || /^Easymesh_Backhaul/i.test(ssid)) continue;
        if (getField(w, ['X_HW_UsedForCover'], -1) === '1') continue;
        const enabled = getField(w, ['Enable', 'enable'], 2) === '1';
        if (inst !== 1 && inst !== 5 && !enabled) continue;
        seenInst.add(inst);
        const ch = Number(getField(w, ['Channel'], 6)) || 0;
        const autoCh = getField(w, ['AutoChannelEnable'], 9) === '1';
        radios.push({
          id: inst, wlan_instance: inst, name: `${inst >= 5 ? '5 GHz' : '2.4 GHz'} Wi-Fi`, ssid, password: pskByInst.get(inst) || '',
          band: inst >= 5 ? '5 GHz' : '2.4 GHz', security: getField(w, ['BeaconType'], 25) || 'WPA2/WPA3',
          hidden: getField(w, ['wlHide'], 4) === '0' ? 1 : 0, enabled: enabled ? 1 : 0,
          channel: autoCh ? 0 : ch, width_mhz: mapWidthCodeToMhz(getField(w, ['X_HW_HT20'], 10)),
          tx_power_pct: Number(getField(w, ['TransmitPower'], 7)) || 100, wmm_enabled: getField(w, ['wmmEnable'], 11) !== '0' ? 1 : 0,
          supported_fields: huaweiFields,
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
    // Tag devices without an extender owner to primary gateway & refresh any linked ZTE secondary extenders!
    for (const d of store.devices) {
      if (!d.node_host) d.node_host = session.host;
    }
    for (const n of store.nodes) {
      if (n.host && n.host !== session.host && n.driver === 'zte' && n.password) {
        const zc = await zteNativeConnect(n.host, n.username || 'admin', n.password).catch(() => ({ ok: false as const }));
        if (zc.ok && zc.sess) {
          const zs = await zteNativeSync(zc.sess, session.host, n.name).catch(() => null);
          if (zs) {
            n.connected = true;
            n.reachable = true;
            n.wifi_radios = zs.radios;
            n.client_count = zs.clients.length;
            n.last_sync_at = new Date().toISOString();
            mergeNativeExtenderClients(n.host, n.name, zs.clients);
          }
        }
      }
    }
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

function updateHuaweiFilters(macHtml: string | null, wlanMacHtml: string | null) {
  if (!macHtml?.includes('stMacFilter') || !wlanMacHtml || !/st(?:Wlan)?MacFilter/i.test(wlanMacHtml)) return false;
  session.macFilters = parseHuaweiJsObjects(macHtml, 'stMacFilter')
    .map((f) => ({ domain: f._args[0], mac: (getField(f, ['MACAddress', 'SourceMACAddress'], 1) || '').toUpperCase() }))
    .filter((f) => f.mac.includes(':'));
  session.wlanMacFilters = parseHuaweiJsObjects(wlanMacHtml, ['stMacFilter', 'stWlanMacFilter'])
    .map((f) => ({ domain: f._args[0], ssid: f._args.find(a => /^SSID-\d+$/.test(a)), mac: (f._args.find((x) => /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(x)) || '').toUpperCase() }))
    .filter((f) => f.mac.includes(':'));
  return true;
}

async function refreshHuaweiFilters() {
  const base = 'http://' + session.host;
  const [lan, wifi] = await Promise.all([
    huaweiGetRaw(base, '/html/bbsp/macfilter/macfilter.asp', session.cookies),
    huaweiGetRaw(base, '/html/bbsp/wlanmacfilter/wlanmacfilter.asp', session.cookies),
  ]);
  return updateHuaweiFilters(lan, wifi);
}

async function applyMacBlockNative(macAddress: string, shouldBlock: boolean, name = '') {
  if (!macAddress || (!session.connected && !(await ensureConnected()))) {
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

  if (session.driver === 'tenda') {
    const ck = cookieHeader(session.cookies);
    const hdrs = { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: ck, Referer: `http://${session.host}/wireless_filter.asp` };
    if (session.token === 'tenda_11n') {
      const filterRes = await nativeHttp({ url: `http://${session.host}/wireless_filter.asp`, headers: hdrs, timeoutMs: 4000 }).catch(() => ({ body: '' }));
      const existingMacs = new Set((filterRes.body.match(/([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}/g) || []).map((m) => m.toUpperCase()));
      const nextList = shouldBlock ? [...new Set([...existingMacs, mac])] : [...existingMacs].filter((m) => m !== mac);
      const p = new URLSearchParams();
      p.append('GO', 'wireless_filter.asp');
      p.append('ssidIndex', '0');
      p.append('FilterMode', nextList.length > 0 ? '2' : '0');
      p.append('maclist', nextList.join('\r'));
      const r = await nativeHttp({ url: `http://${session.host}/goform/WlanMacFilter`, method: 'POST', headers: hdrs, body: p.toString(), timeoutMs: 5000 }).catch(() => ({ ok: false, status: 0 }));
      return {
        hardwareApplied: r.ok || r.status === 302,
        hardwareMessage: r.ok || r.status === 302 ? `${shouldBlock ? 'Blocked' : 'Unblocked'} ${name || mac} LIVE on Tenda 11N!` : `${shouldBlock ? 'Blocked' : 'Unblocked'} ${name || mac} in OneWiFi.`,
      };
    }
    const cname = (name || 'BlockedDevice').replace(/[\t\r\n]/g, ' ').slice(0, 24);
    const row = `${cname}\t${cname}\t${mac.toLowerCase()}\t0\t0\t${shouldBlock ? 'false' : 'true'}`;
    const r = await nativeHttp({ url: `http://${session.host}/goform/setQos`, method: 'POST', headers: hdrs, body: new URLSearchParams({ qosList: row }).toString(), timeoutMs: 5000 }).catch(() => ({ ok: false }));
    return {
      hardwareApplied: Boolean(r.ok),
      hardwareMessage: r.ok ? `${shouldBlock ? 'Blocked' : 'Unblocked'} ${name || mac} LIVE on Tenda Router!` : `${shouldBlock ? 'Blocked' : 'Unblocked'} ${name || mac} in OneWiFi.`,
    };
  }

  if (session.driver !== 'huawei' || !await refreshHuaweiFilters()) {
    return { hardwareApplied: false, hardwareMessage: 'MAC filters unavailable.' };
  }

  const page = '/html/bbsp/userdevinfo/userdevinfosmart.asp';
  if (shouldBlock) {
    const policy = await huaweiPostCgi(
      `/setajax.cgi?x=InternetGatewayDevice.X_HW_Security&RequestFile=${page}`,
      { 'x.MacFilterRight': '1', 'x.MacFilterPolicy': '0', 'x.WlanMacFilterRight': '1', 'x.WlanMacFilterPolicy': '0' },
      page
    );
    if (!session.macFilters.some(f => f.mac === mac)) await huaweiPostCgi(`/addajax.cgi?x=InternetGatewayDevice.X_HW_Security.MacFilter&RequestFile=${page}`, { 'x.SourceMACAddress': mac }, page);
    const ssidNames = Array.from(
      new Set(['SSID-1', 'SSID-5', ...store.wifiNetworks.map((w) => `SSID-${w.wlan_instance || 1}`)])
    );
    for (const ssid of ssidNames) {
      if (session.wlanMacFilters.some(f => f.mac === mac && f.ssid === ssid)) continue;
      await huaweiPostCgi(`/addajax.cgi?x=InternetGatewayDevice.X_HW_Security.WLANMacFilter&RequestFile=${page}`, { 'x.SSIDName': ssid, 'x.SourceMACAddress': mac, 'x.Enable': '1' }, page);
    }
    const verified = policy.ok && await refreshHuaweiFilters() && session.macFilters.some(f => f.mac === mac) &&
      ssidNames.every(ssid => session.wlanMacFilters.some(f => f.mac === mac && f.ssid === ssid));
    return { hardwareApplied: verified, hardwareMessage: verified ? 'Huawei block verified.' : 'Block could not be verified.' };
  } else {
    for (const f of session.macFilters.filter((x) => x.mac === mac)) {
      await huaweiPostCgi(`/delajax.cgi?x=InternetGatewayDevice.X_HW_Security.MacFilter&RequestFile=${page}`, { [f.domain]: '' }, page);
    }
    for (const wf of session.wlanMacFilters.filter((x) => x.mac === mac)) {
      await huaweiPostCgi(`/delajax.cgi?x=InternetGatewayDevice.X_HW_Security.WLANMacFilter&RequestFile=${page}`, { [wf.domain]: '' }, page);
    }
    const still = !await refreshHuaweiFilters() || session.macFilters.some((f) => f.mac === mac) || session.wlanMacFilters.some((f) => f.mac === mac);
    return { hardwareApplied: !still, hardwareMessage: !still ? `Unblocked ${name || mac} LIVE on Huawei Modem!` : 'Could not remove all MAC filter entries.' };
  }
}

async function applySecondaryNodeMacBlock(node: StoredNode, macAddress: string, shouldBlock: boolean, name = '') {
  const mac = macAddress.toUpperCase();
  if (!node.host || (!node.password && node.driver !== 'universal')) {
    return { hardwareApplied: false, hardwareMessage: '' };
  }
  const baseUrl = `http://${node.host}`;
  try {
    if (node.driver === 'openwrt') {
      const tok = await luciRpcNative(node.host, 'auth', null, 'login', [node.username || 'root', node.password || '']);
      if (!tok) return { hardwareApplied: false, hardwareMessage: '' };
      const uciW = (await luciRpcNative(node.host, 'uci', tok, 'get_all', ['wireless']).catch(() => ({}))) as Record<string, Record<string, string>>;
      for (const [sec, cfg] of Object.entries(uciW || {})) {
        if (!cfg || cfg['.type'] !== 'wifi-iface') continue;
        const cur = (await luciRpcNative(node.host, 'uci', tok, 'get', ['wireless', sec, 'maclist']).catch(() => [])) || [];
        const list = Array.isArray(cur) ? cur.map((x) => String(x).toUpperCase()) : [];
        const next = shouldBlock ? [...new Set([...list, mac])] : list.filter((x) => x !== mac);
        await luciRpcNative(node.host, 'uci', tok, 'set', ['wireless', sec, 'macfilter', next.length ? 'deny' : 'disable']);
        await luciRpcNative(node.host, 'uci', tok, 'set', ['wireless', sec, 'maclist', next]);
      }
      await luciRpcNative(node.host, 'uci', tok, 'commit', ['wireless']);
      await luciRpcNative(node.host, 'sys', tok, 'call', ['wifi reload']).catch(() => {});
      return { hardwareApplied: true, hardwareMessage: `${shouldBlock ? 'Blocked' : 'Unblocked'} ${name || mac} LIVE on ${node.name}!` };
    }
    if (node.driver === 'tenda') {
      const ck: Record<string, string> = {};
      const encoded = btoa(unescape(encodeURIComponent(node.password || '')));
      const home = await nativeHttp({ url: `${baseUrl}/`, method: 'GET', timeoutMs: 3500 });
      mergeSetCookies(home.setCookies, ck);
      const is11n = home.body.includes('/LoginCheck') || home.body.includes('login.asp');
      if (is11n) {
        const lr = await nativeHttp({
          url: `${baseUrl}/LoginCheck`,
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(ck), Referer: `${baseUrl}/login.asp` },
          body: new URLSearchParams({ Username: node.username || 'admin', Password: encoded }).toString(),
          followRedirects: false,
          timeoutMs: 4500,
        });
        mergeSetCookies(lr.setCookies, ck);
        const hdrs = { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(ck), Referer: `${baseUrl}/wireless_filter.asp` };
        const filterRes = await nativeHttp({ url: `${baseUrl}/wireless_filter.asp`, headers: hdrs, timeoutMs: 3500 }).catch(() => ({ body: '' }));
        const existingMacs = new Set((filterRes.body.match(/([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}/g) || []).map((m) => m.toUpperCase()));
        const nextList = shouldBlock ? [...new Set([...existingMacs, mac])] : [...existingMacs].filter((m) => m !== mac);
        const p = new URLSearchParams();
        p.append('GO', 'wireless_filter.asp');
        p.append('ssidIndex', '0');
        p.append('FilterMode', nextList.length > 0 ? '2' : '0');
        p.append('maclist', nextList.join('\r'));
        const r = await nativeHttp({ url: `${baseUrl}/goform/WlanMacFilter`, method: 'POST', headers: hdrs, body: p.toString(), timeoutMs: 4500 });
        return {
          hardwareApplied: r.ok || r.status === 302,
          hardwareMessage: r.ok || r.status === 302 ? `${shouldBlock ? 'Blocked' : 'Unblocked'} ${name || mac} LIVE on ${node.name}!` : '',
        };
      }
      const lr = await nativeHttp({
        url: `${baseUrl}/login/Auth`,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: `${baseUrl}/login.html` },
        body: new URLSearchParams({ username: node.username || 'admin', password: encoded }).toString(),
        followRedirects: false,
        timeoutMs: 4500,
      });
      mergeSetCookies(lr.setCookies, ck);
      const cname = (name || 'GuestDevice').replace(/[\t\r\n]/g, ' ').slice(0, 24);
      const row = `${cname}\t${cname}\t${mac.toLowerCase()}\t0\t0\t${shouldBlock ? 'false' : 'true'}`;
      const r = await nativeHttp({
        url: `${baseUrl}/goform/setQos`,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(ck) },
        body: new URLSearchParams({ qosList: row }).toString(),
        timeoutMs: 4500,
      });
      return {
        hardwareApplied: Boolean(r.ok),
        hardwareMessage: r.ok ? `${shouldBlock ? 'Blocked' : 'Unblocked'} ${name || mac} LIVE on ${node.name}!` : '',
      };
    }
    if (node.driver === 'zte') {
      const zc = await zteNativeConnect(node.host, node.username || 'admin', node.password || '');
      if (!zc.ok || !zc.sess) return { hardwareApplied: false, hardwareMessage: '' };
      const sess = zc.sess;
      await nativeHttp({ url: `http://${node.host}/?_type=menuView&_tag=wlanAdvanced&Menu3Location=0`, headers: { Cookie: cookieHeader(sess.cookies), Referer: `http://${node.host}/` }, timeoutMs: 4500 });
      const verified = await setZteAccess(mac, shouldBlock, async (tag: string, object: string) => {
        const response = await nativeHttp({
          url: baseUrl + '/?_type=menuData&_tag=' + tag + '&_=' + Date.now(),
          headers: { Cookie: cookieHeader(sess.cookies), Referer: baseUrl + '/' }, timeoutMs: 4500,
        });
        if (!response.body.includes('<' + object + '>') || !response.body.includes('</' + object + '>')) {
          throw new Error('ZTE filter readback unavailable');
        }
        return parseZteXmlNative(response.body, object);
      }, (tag: string, fields: Record<string, string>) => zteNativePost(sess, 'wlanAdvanced', tag, fields));
      return { hardwareApplied: verified, hardwareMessage: verified ? 'ZTE access verified.' : 'ZTE access unconfirmed.' };
    }
  } catch {}
  return { hardwareApplied: false, hardwareMessage: '' };
}

async function blockNativeNodeMac(nodeId: number | null | undefined, macAddress: string, shouldBlock: boolean, name = '') {
  const primaryRes = await applyMacBlockNative(macAddress, shouldBlock, name).catch(() => ({
    hardwareApplied: false,
    hardwareMessage: '',
  }));
  const secondaryNodes = store.nodes.filter((n) => n.host && n.host !== session.host && (n.password || n.driver === 'universal'));
  const target = nodeId ? store.nodes.find((n) => n.id === Number(nodeId)) : null;
  if (target && target.host !== session.host && !secondaryNodes.some((n) => n.id === target.id)) {
    secondaryNodes.push(target);
  }
  const appliedExt: string[] = [];
  for (const n of secondaryNodes) {
    const r = await applySecondaryNodeMacBlock(n, macAddress, shouldBlock, name).catch(() => ({ hardwareApplied: false, hardwareMessage: '' }));
    if (r.hardwareApplied) appliedExt.push(`${n.name} (${n.host})`);
  }
  const applied = primaryRes.hardwareApplied && appliedExt.length === secondaryNodes.length;
  return {
    hardwareApplied: applied,
    hardwareMessage: applied ? (shouldBlock ? 'Blocked ' : 'Unblocked ') + (name || macAddress) + ' on all routers.' : 'Access update incomplete.',
  };
}

async function expireNativePauses(now: number) {
  for (const d of store.devices) {
    const expiry = d.pause_until;
    if (!expiry || !(Date.parse(expiry) <= now)) continue;
    if (!store.devices.some(item => item.mac_address === d.mac_address && item.pause_until === expiry)) continue;
    const owner = d.node_host ? store.nodes.find(n => n.host === d.node_host) : null;
    const hw = await writeAccess(d.mac_address, () => blockNativeNodeMac(owner?.id, d.mac_address, false, d.name), expiry);
    const current = store.devices.find(item => item.id === d.id && item.mac_address === d.mac_address);
    if (!hw || !current || current.pause_until !== expiry) continue;
    if (!hw.hardwareApplied) {
      addLog('users', 'Auto-unblock pending', current.name, hw.hardwareMessage, 'warning');
      continue;
    }
    current.pause_until = null;
    current.is_blocked = 0;
    saveStore();
    addLog('users', 'Timed Pause Expired', current.name, 'Auto-unblocked', 'success');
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
let lastGuestPollTs = 0;
let lastSecondaryNativePollTs = 0;
const nativeGuestBlockRetries = new Map<number, number>();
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

function autoBindNativeWaitingGuestPasses(): number {
  const waiting = (store.guestPasses || []).filter(
    (g) => (g.status === 'ready' || g.status === 'active') && !g.device_mac
  );
  if (waiting.length === 0) return 0;

  const selfIp = store.router.local_pc_ip || '';
  const selfMac = (store.router.local_pc_mac || '').toUpperCase();
  const alreadyBound = new Set(
    (store.guestPasses || [])
      .filter((g) => g.status === 'active' && g.device_mac)
      .map((g) => g.device_mac.toUpperCase())
  );
  const onlineDevs = store.devices.filter(
    (d) => d.is_online === 1 && !d.is_blocked && d.mac_address && d.mac_address.includes(':')
  );
  if (onlineDevs.length === 0) return 0;

  let boundCount = 0;
  const now = Date.now();
  for (const pass of waiting) {
    const baseline = new Set((pass.baseline_macs || []).map((m) => m.toUpperCase()));
    const candidates = onlineDevs.filter((d) => {
      const mac = d.mac_address.toUpperCase();
      if (baseline.has(mac) || alreadyBound.has(mac)) return false;
      if (selfMac && mac === selfMac) return false;
      if (selfIp && d.ip_address === selfIp) return false;
      return true;
    });
    if (candidates.length === 0) continue;
    const matched = candidates.find((d) => d.connection_type === 'wifi') || candidates[0];
    const macUp = matched.mac_address.toUpperCase();
    alreadyBound.add(macUp);
    const hasActiveExp = pass.status === 'active' && pass.expires_at && Date.parse(pass.expires_at) > now;
    pass.status = 'active';
    pass.device_id = matched.id;
    pass.device_mac = macUp;
    pass.device_name = matched.name || macUp;
    pass.activated_at = hasActiveExp && pass.activated_at ? pass.activated_at : new Date(now).toISOString();
    pass.expires_at = hasActiveExp ? pass.expires_at : new Date(now + pass.duration_minutes * 60000).toISOString();
    pass.auto_blocked = false;
    matched.notes = `Guest Code: ${pass.code}`;
    addLog('guests', `Guest Auto-Tracked (${pass.code})`, `${matched.name || macUp} on ${pass.ssid}`, `Auto-blocks from Wi-Fi in ${pass.duration_minutes}m`, 'success');
    boundCount++;
  }
  if (boundCount > 0) saveStore();
  return boundCount;
}

async function tickNativeTelemetry() {
  if (phonePaired || polling) return;
  polling = true;
  try {
    const now = Date.now();
    if (!session.connected) {
      const emptySnap = buildSnapshot(0, 0, 'unlinked');
      emptySnap.wan = {
        downMbps: 0, upMbps: 0, localPcDownMbps: 0, localPcUpMbps: 0,
        totalBytesReceived: 0, totalBytesSent: 0, pingMs: 0, googlePingMs: 0, gatewayPingMs: 0,
        jitterMs: 0, packetLossPct: 0, stabilityGrade: '--', connectionStatus: 'Unlinked', gamingBoostActive: false,
      };
      emptySnap.system = {
        cpuPct: null, ramPct: null, tempC: null, opticRxDbm: null, opticTxDbm: null, opticBiasMa: null,
        uptimeSec: 0, onlineDevices: 0, totalDevices: 0, blockedDevices: 0, limitedDevices: 0, activeWifiCount: 0,
      };
      emptySnap.devices = {};
      emptySnap.history = [];
      latestSnapshot = emptySnap;
      for (const cb of listeners) cb(emptySnap);
      return;
    }

    // Poll live clients while a QR Guest Pass is waiting for a new phone to connect
    const hasWaitingGuest = (store.guestPasses || []).some(
      (g) => (g.status === 'ready' || g.status === 'active') && !g.device_mac
    );
    if (hasWaitingGuest && now - lastGuestPollTs >= 6000) {
      lastGuestPollTs = now;
      await syncAllNative(false).catch(() => {});
      autoBindNativeWaitingGuestPasses();
    }

    // Auto-expire Guest Codes & block guest device on Wi-Fi hardware the moment custom time runs out
    for (const g of store.guestPasses || []) {
      if (g.status === 'active' && g.expires_at && Date.parse(g.expires_at) <= now) {
        if (!g.device_mac) autoBindNativeWaitingGuestPasses();
        g.status = 'expired';
        let hw = { hardwareApplied: false, hardwareMessage: '' };
        if (g.device_mac) {
          const d = store.devices.find((x) => x.mac_address.toUpperCase() === g.device_mac.toUpperCase());
          if (d) {
            d.is_blocked = 1;
            d.pause_until = null;
            d.notes = 'Blocked: Guest Time Ended';
          }
          hw = await blockNativeNodeMac(g.node_id, g.device_mac, true, g.device_name || g.label).catch(() => ({
            hardwareApplied: false,
            hardwareMessage: '',
          }));
          if (hw.hardwareApplied) {
            g.auto_blocked = true;
            nativeGuestBlockRetries.delete(g.id);
          } else {
            nativeGuestBlockRetries.set(g.id, 1);
          }
        }
        saveStore();
        addLog(
          'guests',
          'Guest Time Finished — Blocked from Wi-Fi',
          `${g.label} (${g.code})`,
          hw.hardwareMessage || `Expired after ${g.duration_minutes}m`,
          'warning'
        );
      } else if (g.status === 'expired' && g.device_mac && !g.auto_blocked) {
        const tries = nativeGuestBlockRetries.get(g.id) || 0;
        if (tries >= 3) {
          g.auto_blocked = true;
          nativeGuestBlockRetries.delete(g.id);
          saveStore();
        } else {
          const hw = await blockNativeNodeMac(g.node_id, g.device_mac, true, g.device_name || g.label).catch(() => ({
            hardwareApplied: false,
          }));
          if (hw.hardwareApplied) {
            g.auto_blocked = true;
            nativeGuestBlockRetries.delete(g.id);
            saveStore();
          } else {
            nativeGuestBlockRetries.set(g.id, tries + 1);
          }
        }
      }
    }

    await expireNativePauses(now);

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

    if (now - lastSecondaryNativePollTs >= 20000) {
      lastSecondaryNativePollTs = now;
      const extNodes = store.nodes.filter((n) => n.host && n.host !== session.host && n.driver === 'zte' && n.password);
      if (extNodes.length > 0) {
        (async () => {
          for (const n of extNodes) {
            const zc = await zteNativeConnect(n.host, n.username || 'admin', n.password || '').catch(() => ({ ok: false as const }));
            if (zc.ok && zc.sess) {
              const zs = await zteNativeSync(zc.sess, session.host, n.name).catch(() => null);
              if (zs) {
                n.connected = true;
                n.reachable = true;
                n.wifi_radios = zs.radios;
                n.client_count = zs.clients.length;
                n.last_sync_at = new Date().toISOString();
                mergeNativeExtenderClients(n.host, n.name, zs.clients);
              }
            }
          }
          saveStore();
        })().catch(() => {});
      }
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

function escapeWifiQrNative(val: string): string {
  return String(val || '').replace(/([\\;,:"])/g, '\\$1');
}

function buildWifiQrPayloadNative(ssid: string, password: string, security: string, hidden = false): string {
  const cleanSsid = escapeWifiQrNative(ssid);
  const pwd = String(password || '');
  const sec = String(security || '').trim();
  const isOpen = !pwd || /^(none|open|disable)$/i.test(sec);
  if (isOpen) {
    return `WIFI:T:nopass;S:${cleanSsid};${hidden ? 'H:true;' : ''};`;
  }
  return `WIFI:T:WPA;S:${cleanSsid};P:${escapeWifiQrNative(pwd)};${hidden ? 'H:true;' : ''};`;
}

function resolveNativeRadioForSsid(nodeId: number | null | undefined, ssid: string) {
  const cleanSsid = String(ssid || '').trim();
  if (nodeId) {
    const n = store.nodes.find((x) => x.id === Number(nodeId));
    if (n) {
      const r = cleanSsid ? (n.wifi_radios || []).find((w) => w.ssid === cleanSsid) : n.wifi_radios?.[0];
      if (r) {
        return { node: n, ssid: r.ssid || cleanSsid, password: r.password || '', security: r.security || (r.password ? 'WPA2' : 'OPEN'), hidden: r.hidden === 1 };
      }
      if (n.host === store.router.lan_ip) {
        const pr = cleanSsid ? store.wifiNetworks.find((w) => w.ssid === cleanSsid) : store.wifiNetworks[0];
        if (pr) {
          return { node: n, ssid: pr.ssid || cleanSsid, password: pr.password || '', security: pr.security || (pr.password ? 'WPA2' : 'OPEN'), hidden: pr.hidden === 1 };
        }
      }
      return { node: n, ssid: cleanSsid || 'Wi-Fi', password: '', security: 'OPEN', hidden: false };
    }
  }
  if (cleanSsid) {
    for (const n of store.nodes) {
      const r = (n.wifi_radios || []).find((w) => w.ssid === cleanSsid);
      if (r) {
        return { node: n, ssid: r.ssid, password: r.password || '', security: r.security || (r.password ? 'WPA2' : 'OPEN'), hidden: r.hidden === 1 };
      }
    }
    const pr = store.wifiNetworks.find((w) => w.ssid === cleanSsid);
    if (pr) {
      const gwNode = store.nodes.find((n) => n.host === store.router.lan_ip) || null;
      return { node: gwNode, ssid: pr.ssid, password: pr.password || '', security: pr.security || (pr.password ? 'WPA2' : 'OPEN'), hidden: pr.hidden === 1 };
    }
    return { node: store.nodes[0] || null, ssid: cleanSsid, password: '', security: 'OPEN', hidden: false };
  }
  const first = store.wifiNetworks.find((w) => w.enabled === 1) || store.wifiNetworks[0];
  const gwNode = store.nodes.find((n) => n.host === store.router.lan_ip) || null;
  if (first) {
    return { node: gwNode, ssid: first.ssid, password: first.password || '', security: first.security || (first.password ? 'WPA2' : 'OPEN'), hidden: first.hidden === 1 };
  }
  return { node: gwNode, ssid: 'Wi-Fi', password: '', security: 'OPEN', hidden: false };
}

function serializeNativeGuestPass(g: StoredGuestPass): GuestPass {
  const { baseline_macs: _b, ...clean } = g;
  const isCodeOnly = g.code_only !== false;
  const liveRadio = resolveNativeRadioForSsid(g.node_id, g.ssid);
  const effectivePass = g.wifi_password || liveRadio.password || '';
  const effectiveSec = effectivePass ? g.wifi_security || liveRadio.security || 'WPA2' : 'OPEN';
  return {
    ...clean,
    node_id: g.node_id ?? liveRadio.node?.id ?? null,
    node_name: g.node_name || liveRadio.node?.name || '',
    code_only: isCodeOnly,
    auto_blocked: Boolean(g.auto_blocked),
    wifi_password: isCodeOnly ? '' : effectivePass,
    wifi_security: effectiveSec,
    qr_wifi_payload: buildWifiQrPayloadNative(g.ssid, effectivePass, effectiveSec, liveRadio.hidden),
    remaining_seconds: g.expires_at ? Math.max(0, Math.round((Date.parse(g.expires_at) - Date.now()) / 1000)) : null,
  };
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

let phonePaired = false;
let initialSync: Promise<void> | undefined;
let consoleUnlocked = false;

export async function handleNativeApi<T = unknown>(pathStr: string, options: RequestInit = {}): Promise<T> {
  initialized ??= loadStore().catch(error => {
    initialized = undefined;
    throw error;
  });
  await initialized;
  const result = await dispatchNativeApi<T>(pathStr, options);
  await pendingSave;
  return result;
}

async function dispatchNativeApi<T = unknown>(pathStr: string, options: RequestInit = {}): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const body = options.body ? JSON.parse(String(options.body)) : {};

  if (pathStr === '/auth/login' && method === 'POST') {
    if (body.username !== 'admin' || body.password !== store.consolePassword) {
      throw new Error('Invalid username or password');
    }
    consoleUnlocked = true;
    return { token: 'native_local_ok' } as T;
  }
  if (store.router.require_login && !consoleUnlocked) throw new Error('UNAUTHORIZED');

  if (pathStr === '/bootstrap' && method === 'GET') {
    if (typeof OneWifiNative.agent === 'function') phonePaired = (await agentCommand({action:'status'})).paired;
    if (phonePaired) return {
      phonePaired, router:defaultStore().router, modemStatus:getRuntimeStatus(), nodes:[], devices:[], guestPasses:[],
      wifiNetworks:[], telemetry:buildSnapshot(0,0,'unlinked'),
    } as T;
    initialSync ??= (async () => {
      await syncAllNative(false).catch(() => {});
      await tickNativeTelemetry().catch(() => {});
    })();
    await initialSync;
    if (!session.connected) {
      return {
        router: {
          ...defaultStore().router,
          lan_ip: store.router.lan_ip || '',
          model: store.router.model || 'Modem Not Linked',
          require_login: store.router.require_login,
        },
        qos: store.qos,
        dns: { primary_dns: '', secondary_dns: '' },
        modemStatus: { ...getRuntimeStatus(), upnpConnected: false, publicWan: null },
        nodes: [],
        devices: [],
        lanPorts: [],
        wifiNetworks: [],
        portForwards: [],
        guestPasses: [],
        auditLogs: [],
        telemetry: latestSnapshot || buildSnapshot(0, 0, 'unlinked'),
      } as T;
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
      guestPasses: (store.guestPasses || []).map(serializeNativeGuestPass),
      auditLogs: store.auditLogs,
      telemetry: latestSnapshot || buildSnapshot(),
    };
    return payload as T;
  }

  // ---- GUEST WI-FI CODES (Android Native — Multi-SSID + QR Auto-Connect) ----
  if (pathStr === '/guest-passes' && method === 'POST') {
    const mins = Math.max(1, Math.min(43200, Math.round(Number(body.duration_minutes) || 60)));
    const qty = body.device_id ? 1 : Math.max(1, Math.min(10, Math.round(Number(body.count) || 1)));
    const resolved = resolveNativeRadioForSsid(body.node_id ? Number(body.node_id) : null, String(body.ssid || ''));
    const targetNode = resolved.node;
    const isCodeOnly = body.code_only !== false;
    const dev = body.device_id ? store.devices.find((d) => d.id === Number(body.device_id)) : null;
    const active = Boolean(dev || body.start_now);
    const nowIso = new Date().toISOString();
    const expIso = active ? new Date(Date.now() + mins * 60000).toISOString() : null;
    const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    const created: GuestPass[] = [];
    if (!store.guestPasses) store.guestPasses = [];
    const finalSsid = String(body.ssid || resolved.ssid || 'Wi-Fi').trim();
    const storedPass = resolved.password || '';
    const storedSec = storedPass ? resolved.security || 'WPA2' : 'OPEN';

    if (!dev) {
      await syncAllNative(false).catch(() => {});
    }
    const baselineMacs = Array.from(
      new Set([
        ...store.devices.filter((d) => d.is_online === 1 && d.mac_address).map((d) => d.mac_address.toUpperCase()),
        ...(store.router.local_pc_mac ? [store.router.local_pc_mac.toUpperCase()] : []),
      ])
    );

    for (let i = 0; i < qty; i++) {
      let c = 'OW-';
      for (let j = 0; j < 6; j++) c += chars[Math.floor(Math.random() * chars.length)];
      const item: StoredGuestPass = {
        id: store.nextId++,
        code: c,
        label: qty > 1 ? `${String(body.label || 'Guest').trim()} #${i + 1}` : String(body.label || 'Guest').trim() || 'Guest',
        node_id: targetNode?.id ?? (body.node_id ? Number(body.node_id) : null),
        node_name: targetNode?.name || '',
        ssid: finalSsid,
        wifi_password: storedPass,
        wifi_security: storedSec,
        code_only: isCodeOnly,
        auto_blocked: false,
        baseline_macs: baselineMacs,
        duration_minutes: mins,
        status: active ? 'active' : 'ready',
        device_id: dev?.id ?? null,
        device_mac: dev?.mac_address ?? '',
        device_name: dev?.name ?? '',
        activated_at: active ? nowIso : null,
        expires_at: expIso,
        created_at: nowIso,
        remaining_seconds: active ? mins * 60 : null,
      };
      store.guestPasses.unshift(item);
      created.push(serializeNativeGuestPass(item));
    }
    if (dev) {
      dev.is_blocked = 0;
      dev.pause_until = null;
      await blockNativeNodeMac(targetNode?.id ?? (body.node_id ? Number(body.node_id) : null), dev.mac_address, false, dev.name).catch(() => {});
    }
    saveStore();
    return { ok: true, created, guestPasses: store.guestPasses.map(serializeNativeGuestPass) } as T;
  }

  const gActMatch = pathStr.match(/^\/guest-passes\/(\d+)\/activate$/);
  if (gActMatch && method === 'POST') {
    const g = (store.guestPasses || []).find((x) => x.id === Number(gActMatch[1]));
    if (!g) throw new Error('Guest code not found');
    const dev = body.device_id ? store.devices.find((d) => d.id === Number(body.device_id)) : g.device_id ? store.devices.find((d) => d.id === g.device_id) : null;
    g.status = 'active';
    g.auto_blocked = false;
    g.device_id = dev?.id ?? g.device_id;
    g.device_mac = dev?.mac_address ?? g.device_mac;
    g.device_name = dev?.name ?? g.device_name;
    g.activated_at = g.activated_at || new Date().toISOString();
    g.expires_at = g.expires_at && Date.parse(g.expires_at) > Date.now() ? g.expires_at : new Date(Date.now() + g.duration_minutes * 60000).toISOString();
    g.remaining_seconds = Math.max(0, Math.round((Date.parse(g.expires_at) - Date.now()) / 1000));
    if (dev) {
      dev.is_blocked = 0;
      dev.pause_until = null;
      await blockNativeNodeMac(g.node_id, dev.mac_address, false, dev.name).catch(() => {});
    }
    saveStore();
    return { ok: true, pass: serializeNativeGuestPass(g), guestPasses: store.guestPasses.map(serializeNativeGuestPass) } as T;
  }

  const gExtMatch = pathStr.match(/^\/guest-passes\/(\d+)\/extend$/);
  if (gExtMatch && method === 'POST') {
    const g = (store.guestPasses || []).find((x) => x.id === Number(gExtMatch[1]));
    if (!g) throw new Error('Guest code not found');
    const add = Math.max(1, Math.round(Number(body.minutes) || 30));
    const base = g.expires_at && Date.parse(g.expires_at) > Date.now() ? Date.parse(g.expires_at) : Date.now();
    g.status = 'active';
    g.auto_blocked = false;
    g.duration_minutes += add;
    g.activated_at = g.activated_at || new Date().toISOString();
    g.expires_at = new Date(base + add * 60000).toISOString();
    g.remaining_seconds = Math.max(0, Math.round((Date.parse(g.expires_at) - Date.now()) / 1000));
    if (g.device_mac) await blockNativeNodeMac(g.node_id, g.device_mac, false, g.device_name).catch(() => {});
    saveStore();
    return { ok: true, pass: serializeNativeGuestPass(g), guestPasses: store.guestPasses.map(serializeNativeGuestPass) } as T;
  }

  const gRevMatch = pathStr.match(/^\/guest-passes\/(\d+)\/revoke$/);
  if (gRevMatch && method === 'POST') {
    const g = (store.guestPasses || []).find((x) => x.id === Number(gRevMatch[1]));
    if (!g) throw new Error('Guest code not found');
    g.status = 'expired';
    g.expires_at = new Date().toISOString();
    g.remaining_seconds = 0;
    if (g.device_mac) {
      const d = store.devices.find((x) => x.mac_address.toUpperCase() === g.device_mac.toUpperCase());
      if (d) { d.is_blocked = 1; d.pause_until = null; d.notes = 'Blocked: Guest Time Ended'; }
      const hw = await blockNativeNodeMac(g.node_id, g.device_mac, true, g.device_name || g.label).catch(() => ({ hardwareApplied: false }));
      if (hw.hardwareApplied) g.auto_blocked = true;
    }
    saveStore();
    return { ok: true, pass: serializeNativeGuestPass(g), guestPasses: store.guestPasses.map(serializeNativeGuestPass) } as T;
  }

  const gDelMatch = pathStr.match(/^\/guest-passes\/(\d+)$/);
  if (gDelMatch && method === 'DELETE') {
    store.guestPasses = (store.guestPasses || []).filter((x) => x.id !== Number(gDelMatch[1]));
    saveStore();
    return { ok: true, guestPasses: store.guestPasses.map(serializeNativeGuestPass) } as T;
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
          const r = await nativeHttp({ url: `http://${ip}/`, method: 'GET', timeoutMs: 1600 });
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
    const isSecondary = Boolean(store.router.lan_ip && host !== store.router.lan_ip);
    const probe = await nativeHttp({ url: `http://${host}/`, method: 'GET', timeoutMs: 3500 }).catch(() => null);
    const det = probe ? detectBrandAndDriver(probe.body, probe.server || '') : null;
    const reqDriver = String(body.driver || 'auto').toLowerCase();
    const chosenDriver = reqDriver !== 'auto' ? reqDriver : det?.driver || 'universal';
    const role = (body.role || 'extender') as ManagedNode['role'];
    let node = store.nodes.find((n) => n.host === host);
    const effectivePass = String(body.password || node?.password || '');
    const effectiveUser = String(body.username || node?.username || 'admin');
    const nodeName = String(body.name || node?.name || det?.model || `Router (${host})`).trim();

    if (isSecondary && chosenDriver === 'zte') {
      const zc = await zteNativeConnect(host, effectiveUser, effectivePass);
      if (!zc.ok || !zc.sess) throw new Error(zc.error || 'Failed to connect to ZTE extender');
      const zs = await zteNativeSync(zc.sess, store.router.lan_ip, nodeName);
      if (node) {
        node.name = nodeName; node.role = role; node.driver = 'zte'; node.brand_label = NATIVE_DRIVER_LABELS.zte;
        node.model = det?.model || 'ZTE F670L'; node.username = effectiveUser; if (effectivePass) node.password = effectivePass;
        node.connected = true; node.reachable = true; node.wifi_radios = zs.radios; node.client_count = zs.clients.length;
        node.last_sync_at = new Date().toISOString(); node.last_error = null;
      } else {
        node = {
          id: store.nextId++, name: nodeName, role, host, driver: 'zte', brand_label: NATIVE_DRIVER_LABELS.zte,
          model: det?.model || 'ZTE F670L', username: effectiveUser, password: effectivePass, has_credentials: true,
          connected: true, reachable: true, wifi_radios: zs.radios, client_count: zs.clients.length,
          last_sync_at: new Date().toISOString(), last_error: null,
        };
        store.nodes.push(node);
      }
      mergeNativeExtenderClients(host, nodeName, zs.clients);
      saveStore();
      return { ok: true, node: sanitizeNode(node), message: `Connected to ${nodeName} (${host})`, nodes: ensureAndListNativeNodes() } as T;
    }

    const res = await connectRouterNative(host, effectiveUser, effectivePass, chosenDriver);
    if (node) {
      node.name = nodeName;
      node.role = role;
      node.driver = res.driver || chosenDriver;
      node.brand_label = NATIVE_DRIVER_LABELS[node.driver] || session.brandLabel;
      node.model = det?.model || store.router.model;
      node.username = effectiveUser;
      if (effectivePass) node.password = effectivePass;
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
        driver: res.driver || chosenDriver,
        brand_label: NATIVE_DRIVER_LABELS[res.driver || chosenDriver] || session.brandLabel,
        model: det?.model || store.router.model,
        username: effectiveUser,
        password: effectivePass,
        has_credentials: Boolean(effectivePass || chosenDriver === 'universal'),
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
    if (node.driver === 'zte' && node.host !== store.router.lan_ip) {
      const zc = await zteNativeConnect(node.host, node.username || 'admin', node.password || '');
      if (!zc.ok || !zc.sess) {
        node.connected = false;
        node.last_error = zc.error || 'ZTE connection failed';
        saveStore();
        return { ok: false, node: sanitizeNode(node), message: node.last_error, nodes: ensureAndListNativeNodes() } as T;
      }
      const zs = await zteNativeSync(zc.sess, store.router.lan_ip, node.name);
      node.connected = true; node.reachable = true; node.wifi_radios = zs.radios; node.client_count = zs.clients.length;
      node.last_sync_at = new Date().toISOString(); node.last_error = null;
      mergeNativeExtenderClients(node.host, node.name, zs.clients);
      saveStore();
      return { ok: true, node: sanitizeNode(node), message: `Synced ${node.name}`, nodes: ensureAndListNativeNodes() } as T;
    }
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
    const inst = Number(body.wlan_instance || body.instance || 1);
    if (node.driver === 'zte') {
      const zc = await zteNativeConnect(node.host, node.username || 'admin', node.password || '');
      if (!zc.ok || !zc.sess) return { hardwareApplied: false, hardwareMessage: `${node.name}: ${zc.error}`, nodes: ensureAndListNativeNodes() } as T;
      const sess = zc.sess;
      const apId = `DEV.WIFI.AP${inst}`;
      const rdId = inst >= 5 ? 'DEV.WIFI.RD2' : 'DEV.WIFI.RD1';
      const wbRes = await nativeHttp({ url: `http://${node.host}/?_type=menuView&_tag=wlanBasic&Menu3Location=0`, headers: { Cookie: cookieHeader(sess.cookies), Referer: `http://${node.host}/` }, timeoutMs: 4500 });
      mergeSetCookies(wbRes.setCookies, sess.cookies);
      const wbTok = extractZteSessionTokenNative(wbRes.body);
      const ts = Date.now();
      const [onoffRes, adRes, ssidRes] = await Promise.all([
        nativeHttp({ url: `http://${node.host}/?_type=menuData&_tag=wlan_wlanbasiconoff_lua.lua&_=${ts}`, headers: { Cookie: cookieHeader(sess.cookies), Referer: `http://${node.host}/` }, timeoutMs: 4500 }),
        nativeHttp({ url: `http://${node.host}/?_type=menuData&_tag=wlan_wlanbasicadconf_lua.lua&_=${ts + 1}`, headers: { Cookie: cookieHeader(sess.cookies), Referer: `http://${node.host}/` }, timeoutMs: 4500 }),
        nativeHttp({ url: `http://${node.host}/?_type=menuData&_tag=wlan_wlansssidconf_lua.lua&_=${ts + 2}`, headers: { Cookie: cookieHeader(sess.cookies), Referer: `http://${node.host}/` }, timeoutMs: 4500 }),
      ]);
      const curAp = parseZteXmlNative(ssidRes.body, 'OBJ_WLANAP_ID').find((a) => a._InstID === apId) || {};
      const curPsk = parseZteXmlNative(ssidRes.body, 'OBJ_WLANPSK_ID').find((p) => p._InstID === `${apId}.PSK1`) || {};
      const pskEncoded = /<encode>[^<]*KeyPassphrase[^<]*<\/encode>/i.test(ssidRes.body);
      const curPlainPass = curPsk.KeyPassphrase && pskEncoded && wbTok ? await zteAesDecryptNative(curPsk.KeyPassphrase, wbTok, wbTok.split('').reverse().join('')) : curPsk.KeyPassphrase || '';
      const curRd = parseZteXmlNative(adRes.body, 'OBJ_WLANSETTING_ID').find((r) => r._InstID === rdId) || {};
      const curOnOff = parseZteXmlNative(onoffRes.body, 'OBJ_WLANSETTING_ID').find((r) => r._InstID === rdId) || {};
      if (body.enabled === true && (curOnOff.RadioStatus === '0' || curRd.RadioStatus === '0')) {
        await zteNativePost(sess, 'wlanBasic', 'wlan_wlanbasiconoff_lua.lua', { IF_ACTION: 'Apply', _InstID: rdId, RadioStatus: '1' }).catch(() => {});
      }
      let ok1 = true;
      let ok2 = true;
      let errMsg = '';
      const nextEnable = body.enabled !== undefined ? (body.enabled ? '1' : '0') : curAp.Enable || '1';
      const nextSsid = body.ssid !== undefined && String(body.ssid).trim() ? String(body.ssid).trim() : curAp.ESSID || 'Ext';
      const nextHide = body.hidden !== undefined ? (body.hidden ? '1' : '0') : curAp.ESSIDHideEnable || '0';
      const isOpen = Boolean(body.openNoPassword);
      const nextPass = isOpen ? '' : body.password && String(body.password).length >= 8 ? String(body.password) : curPlainPass;
      const ssidDirty =
        nextSsid !== (curAp.ESSID || '') ||
        nextEnable !== (curAp.Enable || '1') ||
        nextHide !== (curAp.ESSIDHideEnable || '0') ||
        isOpen !== (curAp.BeaconType === 'None') ||
        Boolean(body.openNoPassword) ||
        Boolean(body.password && String(body.password).length >= 8 && String(body.password) !== curPlainPass);
      if (ssidDirty) {
        const sp: Record<string, string> = {
          IF_ACTION: 'Apply', _InstID: apId, _WEPCONIG: 'N', _PSKCONIG: !isOpen && nextPass ? 'Y' : 'N', _GUEST: 'N', _InstID_PSK: `${apId}.PSK1`,
          Enable: nextEnable,
          ESSID: nextSsid,
          ESSIDHideEnable: nextHide,
          BeaconType: isOpen ? 'None' : curAp.BeaconType && curAp.BeaconType !== 'None' ? curAp.BeaconType : '11i',
          WEPAuthMode: 'None', WPAAuthMode: 'PSKAuthentication', '11iAuthMode': 'PSKAuthentication',
          WPAEncryptType: curAp.WPAEncryptType || 'TKIPandAESEncryption', '11iEncryptType': curAp['11iEncryptType'] || 'AESEncryption',
          VapIsolationEnable: curAp.VapIsolationEnable || '0', MaxUserNum: curAp.MaxUserNum || '32',
        };
        if (!isOpen && nextPass) sp.KeyPassphrase = nextPass;
        const r1 = await zteNativePost(sess, 'wlanBasic', 'wlan_wlansssidconf_lua.lua', sp, !isOpen && nextPass ? ['KeyPassphrase'] : []);
        ok1 = r1.ok;
        if (!r1.ok) errMsg = r1.error;
      }
      const curCh = curRd.AutoChannelEnabled === '1' ? 0 : Number(curRd.Channel) || 0;
      const ch = body.channel !== undefined ? Number(body.channel) : curCh;
      const curWidthClean = String(curRd.BandWidth || 'Auto').replace(/MHz/i, '').trim() || 'Auto';
      const nextWidthClean = body.width_mhz !== undefined ? (String(body.width_mhz).toLowerCase() === 'auto' ? 'Auto' : String(body.width_mhz).replace(/[^0-9]/g, '') || 'Auto') : curWidthClean;
      const curTx = Number(String(curRd.TxPower || '100').replace(/[^0-9]/g, '')) || 100;
      const nextTx = body.tx_power_pct !== undefined ? Math.min(100, Math.max(20, Number(body.tx_power_pct))) : curTx;
      const curWmm = String(curRd.QosType || 'WMM').toUpperCase() !== 'DISABLED';
      const nextWmm = body.wmm_enabled !== undefined ? Boolean(body.wmm_enabled) : curWmm;
      if (ch !== curCh || nextWidthClean.toLowerCase() !== curWidthClean.toLowerCase() || nextTx !== curTx || nextWmm !== curWmm) {
        const ap2: Record<string, string> = {
          IF_ACTION: 'Apply', _InstID: rdId,
          AutoChannelEnabled: ch === 0 ? '1' : '0',
          Channel: ch === 0 ? 'NULL' : String(ch),
          BandWidth: nextWidthClean.toLowerCase() === 'auto' ? 'Auto' : `${nextWidthClean}MHz`,
          TxPower: `${nextTx}%`,
          QosType: nextWmm ? 'WMM' : 'Disabled',
        };
        const r2 = await zteNativePost(sess, 'wlanBasic', 'wlan_wlanbasicadconf_lua.lua', ap2);
        ok2 = r2.ok;
        if (!r2.ok) errMsg = errMsg || r2.error;
      }
      const zs = await zteNativeSync(sess, store.router.lan_ip, node.name).catch(() => null);
      if (zs) node.wifi_radios = zs.radios;
      saveStore();
      return { hardwareApplied: ok1 && ok2, hardwareMessage: ok1 && ok2 ? `Verified LIVE on ${node.name} (${node.host})!` : `ZTE F670L error: ${errMsg || 'Failed to apply settings'}`, nodes: ensureAndListNativeNodes() } as T;
    }
    if (session.host !== node.host || !session.connected) {
      const c = await connectRouterNative(node.host, node.username || 'admin', node.password || '', node.driver || 'auto', true);
      if (!c.ok) return { hardwareApplied: false, hardwareMessage: `${node.name}: ${c.error}`, nodes: ensureAndListNativeNodes() } as T;
    }
    const res = await handleNativeApi<{ hardwareApplied: boolean; hardwareMessage: string }>(`/wifi/${inst}`, { method: 'PATCH', body: JSON.stringify(body) });
    node.wifi_radios = [...store.wifiNetworks];
    saveStore();
    return { ...res, nodes: ensureAndListNativeNodes() } as T;
  }

  const nodeRebootMatch = pathStr.match(/^\/nodes\/(\d+)\/reboot$/);
  if (nodeRebootMatch && method === 'POST') {
    const node = store.nodes.find((n) => n.id === Number(nodeRebootMatch[1]));
    if (!node) throw new Error('Node not found');
    if (node.host === store.router.lan_ip) return handleNativeApi('/router/reboot', { method: 'POST' });
    if (node.driver === 'zte') {
      const zc = await zteNativeConnect(node.host, node.username || 'admin', node.password || '');
      if (!zc.ok || !zc.sess) return { ok: false, hardwareApplied: false, message: zc.error || 'Connect failed' } as T;
      const r = await zteNativePost(zc.sess, 'rebootAndReset', 'devmgr_restartmgr_lua.lua', { IF_ACTION: 'Restart', _InstID: 'IGD' });
      return { ok: r.ok, hardwareApplied: r.ok, message: r.ok ? `Reboot sent to ${node.name} (${node.host})!` : r.error } as T;
    }
    return { ok: false, hardwareApplied: false, message: `Open http://${node.host} to reboot ${node.name}.` } as T;
  }

  if (pathStr === '/nodes/sync-wifi' && method === 'POST') {
    const result = await syncWifi(store.nodes, body, (id: number, radio: Partial<WifiRadio>) =>
      handleNativeApi('/nodes/' + id + '/wifi', { method: 'PATCH', body: JSON.stringify(radio) })
    );
    return { ...result, nodes: ensureAndListNativeNodes() } as T;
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
    const release = releaseHuaweiSession(session, nativeHttp);
    session.connected = false;
    session.cookies = {};
    session.token = '';
    saveVault(null);
    store.devices = [];
    store.wifiNetworks = [];
    store.portForwards = [];
    store.nodes = [];
    saveStore();
    await tickNativeTelemetry();
    const released = await release;
    const warning = released === false ? logoutWarning : undefined;
    addLog('modem', 'Disconnected Router', session.host, warning || 'Cleared cached data', warning ? 'warning' : 'info');
    return { ok: true, released, warning } as T;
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
      const r = await nativeHttp({ url: `http://${session.host}/goform/sysReboot`, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(session.cookies) }, body: 'module1=sysOperate&action=reboot', timeoutMs: 5000 });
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
    const pauseChanged = body.pause_minutes !== undefined;
    if (pauseChanged) {
      nextPause = pauseExpiry(body.pause_minutes);
      nextBlocked = nextPause ? 1 : 0;
    }

    if (!nextBlocked) nextPause = null;
    const name = body.name !== undefined ? String(body.name).trim() || dev.name : dev.name;
    let hw = { hardwareApplied: true, hardwareMessage: 'Saved changes for ' + name + '.' };
    if (nextBlocked !== prevBlocked || pauseChanged || nextPause !== dev.pause_until) {
      const ownerNode = dev.node_host ? store.nodes.find((n) => n.host === dev.node_host) : null;
      hw = await writeAccess(dev.mac_address, () => blockNativeNodeMac(ownerNode?.id, dev.mac_address, nextBlocked === 1, name));
      if (!hw.hardwareApplied) {
        addLog('users', 'Access update failed', dev.name, hw.hardwareMessage, 'warning');
        throw new Error(hw.hardwareMessage);
      }
      if (pauseChanged && Number(body.pause_minutes) > 0 && hw.hardwareApplied) {
        hw.hardwareMessage = `Paused ${dev.name} for ${body.pause_minutes} min LIVE on router!`;
      } else if (pauseChanged && Number(body.pause_minutes) === 0 && hw.hardwareApplied) {
        hw.hardwareMessage = `Resumed ${dev.name} LIVE on router!`;
      }
    }
    const current = store.devices.find(d => d.id === id && d.mac_address === dev.mac_address);
    if (!current) throw new Error('Device changed. Refresh and retry.');
    Object.assign(current, { name, is_blocked: nextBlocked, pause_until: nextPause });
    saveStore();
    addLog('users', nextBlocked !== prevBlocked ? (nextBlocked ? 'Blocked User' : 'Unblocked User') : 'Updated User', dev.name, hw.hardwareMessage, nextBlocked ? 'warning' : 'info');
    return { ...current, ...hw } as T;
  }

  if (devMatch && method === 'DELETE') {
    const id = Number(devMatch[1]);
    const idx = store.devices.findIndex((d) => d.id === id);
    if (idx === -1) throw new Error('User not found');
    const dev = store.devices[idx];
    let msg = `Removed ${dev.name}`;
    if (dev.mac_address) {
      if (!store.dismissedMacs) store.dismissedMacs = [];
      const macUp = dev.mac_address.toUpperCase();
      if (!store.dismissedMacs.includes(macUp)) store.dismissedMacs.push(macUp);
      const ownerNode = dev.node_host ? store.nodes.find((n) => n.host === dev.node_host) : null;
      await blockNativeNodeMac(ownerNode?.id, dev.mac_address, true, dev.name).catch(() => {});
    }
    if (session.driver === 'huawei') {
      if (dev.huawei_domain) {
        const r = await huaweiPostCgi('/del.cgi?x=InternetGatewayDevice.LANDevice.1.X_HW_UserDev&RequestFile=html/bbsp/userdevinfo/userdevinfosmart.asp', { [dev.huawei_domain]: '' }, '/html/bbsp/userdevinfo/userdevinfosmart.asp');
        msg = r.ok ? 'Removed & blocked user LIVE from Huawei Modem!' : `Removed from OneWiFi`;
      }
    }
    store.devices.splice(idx, 1);
    saveStore();
    addLog('users', 'Removed User', dev.name, msg, 'info');
    return { ok: true, hardwareApplied: true, hardwareMessage: msg } as T;
  }

  const wifiMatch = pathStr.match(/^\/wifi\/(\d+)$/);
  if (wifiMatch && method === 'PATCH') {
    const inst = Number(wifiMatch[1]);
    if (session.driver === 'openwrt') {
      const radio = store.wifiNetworks.find((w) => w.wlan_instance === inst || w.id === inst);
      if (!radio?.driver_domain) return { hardwareApplied: false, hardwareMessage: 'OpenWrt radio not found.' } as T;
      try {
        if (body.ssid !== undefined) await luciRpcNative(session.host, 'uci', session.token, 'set', ['wireless', radio.driver_domain, 'ssid', String(body.ssid).trim()]);
        if (body.openNoPassword) {
          await luciRpcNative(session.host, 'uci', session.token, 'set', ['wireless', radio.driver_domain, 'encryption', 'none']);
          await luciRpcNative(session.host, 'uci', session.token, 'delete', ['wireless', radio.driver_domain, 'key']).catch(() => {});
        } else if (body.password && String(body.password).length >= 8) {
          await luciRpcNative(session.host, 'uci', session.token, 'set', ['wireless', radio.driver_domain, 'encryption', 'psk2']);
          await luciRpcNative(session.host, 'uci', session.token, 'set', ['wireless', radio.driver_domain, 'key', String(body.password)]);
        }
        if (body.enabled !== undefined) await luciRpcNative(session.host, 'uci', session.token, 'set', ['wireless', radio.driver_domain, 'disabled', body.enabled ? '0' : '1']);
        if (body.hidden !== undefined) await luciRpcNative(session.host, 'uci', session.token, 'set', ['wireless', radio.driver_domain, 'hidden', body.hidden ? '1' : '0']);
        await luciRpcNative(session.host, 'uci', session.token, 'commit', ['wireless']);
        await luciRpcNative(session.host, 'sys', session.token, 'call', ['wifi reload']).catch(() => {});
        await syncAllNative(false).catch(() => {});
        return {
          hardwareApplied: true,
          hardwareMessage: body.openNoPassword
            ? 'Set OpenWrt Wi-Fi to Open (No-Password Code-Only Mode)!'
            : 'Applied Wi-Fi changes LIVE on OpenWrt!',
        } as T;
      } catch (e) {
        return { hardwareApplied: false, hardwareMessage: (e as Error).message } as T;
      }
    }
    if (session.driver === 'tenda') {
      if (session.token === 'tenda_11n') {
        const hdrs = { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(session.cookies), Referer: `http://${session.host}/wireless_basic.asp` };
        const curB = await nativeHttp({ url: `http://${session.host}/goform/wirelessInitBasic`, method: 'POST', headers: hdrs, body: 'something', timeoutMs: 4000 }).catch(() => ({ ok: false, body: '' }));
        const curS = await nativeHttp({ url: `http://${session.host}/goform/wirelessGetSecurity`, method: 'POST', headers: hdrs, body: 'something', timeoutMs: 4000 }).catch(() => ({ ok: false, body: '' }));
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
          const r1 = await nativeHttp({ url: `http://${session.host}/goform/wirelessBasic`, method: 'POST', headers: hdrs, body: p.toString(), timeoutMs: 5000 });
          ok1 = r1.ok || r1.status === 302;
        }
        if (body.openNoPassword) {
          const s = new URLSearchParams();
          s.append('GO', 'wireless_security.asp');
          s.append('ssidIndex', '0');
          s.append('wifiEn', 'disabled');
          s.append('wpsmethod', 'pbc');
          s.append('wpsenable', 'disabled');
          s.append('security_mode', 'Disable');
          s.append('cipher', 'none');
          s.append('passphrase', '');
          s.append('keyRenewalInterval', sp[15] || '3600');
          const r2 = await nativeHttp({ url: `http://${session.host}/goform/wirelessSetSecurity`, method: 'POST', headers: hdrs, body: s.toString(), timeoutMs: 5000 });
          ok2 = r2.ok || r2.status === 302;
        } else if (body.password && String(body.password).length >= 8 && String(body.password) !== (sp[13] || '').trim()) {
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
          const r2 = await nativeHttp({ url: `http://${session.host}/goform/wirelessSetSecurity`, method: 'POST', headers: hdrs, body: s.toString(), timeoutMs: 5000 });
          ok2 = r2.ok || r2.status === 302;
        }
        await syncAllNative(false).catch(() => {});
        return {
          hardwareApplied: ok1 && ok2,
          hardwareMessage:
            ok1 && ok2
              ? body.openNoPassword
                ? `Configured "${nextSsid}" as Open (No-Password Code-Only) Guest Wi-Fi on Tenda 11N!`
                : `Verified LIVE on Tenda 11N ("${nextSsid}")!`
              : 'Tenda 11N returned an error.',
        } as T;
      }
      const suf = inst >= 5 ? '_5G' : '';
      const p = new URLSearchParams();
      if (body.ssid !== undefined) p.append(`wifiSSID${suf}`, String(body.ssid).trim());
      if (body.openNoPassword) {
        p.append(`wifiSecurityMode${suf}`, 'none');
        p.append(`wifiPwd${suf}`, '');
      } else if (body.password && String(body.password).length >= 8) {
        p.append(`wifiSecurityMode${suf}`, 'wpa2psk');
        p.append(`wifiPwd${suf}`, String(body.password));
      }
      if (body.enabled !== undefined) p.append(`wifiEn${suf}`, body.enabled ? 'true' : 'false');
      if (body.hidden !== undefined) p.append(`wifiHideSSID${suf}`, body.hidden ? 'true' : 'false');
      const r = await nativeHttp({ url: `http://${session.host}/goform/setWifi`, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(session.cookies) }, body: p.toString(), timeoutMs: 5000 });
      await syncAllNative(false).catch(() => {});
      return {
        hardwareApplied: r.ok,
        hardwareMessage: r.ok
          ? body.openNoPassword
            ? 'Set Tenda Wi-Fi to Open (No-Password Code-Only Mode)!'
            : 'Applied Wi-Fi changes LIVE on Tenda!'
          : `HTTP ${r.status}`,
      } as T;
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
    if (body.openNoPassword) {
      basicParams['y.BeaconType'] = 'Basic';
      basicParams['y.BasicEncryptionModes'] = 'None';
      basicParams['y.BasicAuthenticationMode'] = 'None';
    } else if (body.password && String(body.password).length >= 8) {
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
      const r = await nativeHttp({ url: `http://${session.host}/goform/setWifi`, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(session.cookies) }, body: `wifiPower=${enable ? 'high' : 'normal'}`, timeoutMs: 5000 });
      return { qos: store.qos, hardwareApplied: r.ok, hardwareMessage: r.ok ? `Tenda TX Power set to ${enable ? 'High (100%)' : 'Normal'}!` : 'Connect Tenda login first.' } as T;
    }
    if (session.driver !== 'huawei') {
      return { qos: store.qos, hardwareApplied: false, hardwareMessage: `Boost preference saved (${session.brandLabel} does not expose remote TX/WMM radio tuning).` } as T;
    }
    // Run 2.4 GHz and 5 GHz sequentially so Huawei's single-use X_HW_Token never races
    const resList = [];
    for (const [bInst, bandQ] of [
      [1, '2G'],
      [5, '5G'],
    ] as const) {
      resList.push(
        await huaweiPostCgi(
          `/set.cgi?y=InternetGatewayDevice.LANDevice.1.WLANConfiguration.${bInst}&RequestFile=html/amp/wlanadv/WlanAdvance.asp`,
          { 'y.TransmitPower': enable ? '100' : '80', 'y.X_TxBFEnabled': '1', 'y.X_OCCACEnables': enable ? '1' : '0', 'y.X_SCSEnables': enable ? '1' : '0', 'y.X_QHOPEnables': enable ? '1' : '0' },
          `/html/amp/wlanadv/WlanAdvance.asp?${bandQ}`
        )
      );
    }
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
    if (portNum < 1 || portNum > 4) throw new Error('Select a LAN port.');
    const enabled = body.enabled ?? target.enabled;
    const urlPairs: string[] = [];
    const params: Record<string, string> = {};
    for (let i = 1; i <= 4; i++) {
      urlPairs.push(`LAN${i}=InternetGatewayDevice.LANDevice.1.LANEthernetInterfaceConfig.${i}`);
      const p = store.lanPorts.find((x) => x.port_number === i);
      params[`LAN${i}.Enable`] = (i === portNum ? enabled : p?.enabled) ? '1' : '0';
    }
    const r = await huaweiPostCgi(`/set.cgi?${urlPairs.join('&')}&RequestFile=html/bbsp/lanport/lanport.asp`, params, '/html/bbsp/lanport/lanport.asp');
    if (r.ok) target.enabled = enabled ? 1 : 0;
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
    if (body.require_login !== undefined) consoleUnlocked = false;
    store.router = { ...store.router, ...body };
    saveStore();
    return store.router as T;
  }

  if (pathStr === '/auth/change-password' && method === 'POST') {
    if (!body.newPassword || String(body.newPassword).length < 6) throw new Error('Password must be at least 6 characters');
    store.consolePassword = String(body.newPassword);
    consoleUnlocked = false;
    saveStore();
    return { ok: true } as T;
  }

  if (pathStr === '/audit-logs' && method === 'DELETE') {
    store.auditLogs = [];
    saveStore();
    return { ok: true } as T;
  }

  if (pathStr === '/system/factory-reset' && method === 'POST') {
    const { consolePassword, router } = store;
    store = defaultStore();
    store.consolePassword = consolePassword;
    store.router.require_login = router.require_login;
    saveStore();
    await syncAllNative(true).catch(() => {});
    return { ok: true } as T;
  }

  if (pathStr === '/port-forwards' && method === 'POST') {
    const host = session.host || store.router.lan_ip || '192.168.100.1';
    const { protocol: proto, extPort, intIp, intPort, name } = portForward(body);
    const appliedProtocols: string[] = [];
    if ((await discoverUpnpNative(host)) && session.upnpConnPath) {
      const protos = proto === 'TCP/UDP' ? ['TCP', 'UDP'] : [proto];
      for (const p of protos) {
        const resp = await soapUpnp(
          session.upnpConnPath,
          UPNP_WANIP_SVC,
          'AddPortMapping',
          `<NewRemoteHost></NewRemoteHost><NewExternalPort>${extPort}</NewExternalPort><NewProtocol>${p}</NewProtocol><NewInternalPort>${intPort}</NewInternalPort><NewInternalClient>${intIp}</NewInternalClient><NewEnabled>1</NewEnabled><NewPortMappingDescription>${name.replace(/[<>&]/g, '')}</NewPortMappingDescription><NewLeaseDuration>0</NewLeaseDuration>`
        );
        if (resp !== null) appliedProtocols.push(p);
      }
    }
    const appliedToModem = appliedProtocols.length === (proto === 'TCP/UDP' ? 2 : 1);
    const pf: PortForward = {
      id: store.nextId++,
      name,
      protocol: appliedProtocols.join('/') || proto,
      ext_port: extPort,
      int_ip: intIp,
      int_port: intPort,
      enabled: 1,
      category: appliedProtocols.length ? 'UPnP (Live Modem)' : 'Local Rule',
    };
    store.portForwards.unshift(pf);
    saveStore();
    return { ...pf, appliedToModem } as T;
  }

  const pfDel = pathStr.match(/^\/port-forwards\/(\d+)$/);
  if (pfDel && method === 'DELETE') {
    const existing = store.portForwards.find((p) => p.id === Number(pfDel[1]));
    if (!existing) throw new Error('Port forward not found.');
    const localOnly = existing.category === 'Local Rule';
    if (!localOnly) {
      const host = session.host || store.router.lan_ip || '192.168.100.1';
      if (!(await discoverUpnpNative(host)) || !session.upnpConnPath) throw new Error('Router unavailable. Try again when connected.');
      const protos = existing.protocol === 'TCP/UDP' ? ['TCP', 'UDP'] : [existing.protocol];
      for (const p of protos) {
        const response = await soapUpnp(session.upnpConnPath, UPNP_WANIP_SVC, 'DeletePortMapping', `<NewRemoteHost></NewRemoteHost><NewExternalPort>${existing.ext_port}</NewExternalPort><NewProtocol>${p}</NewProtocol>`);
        if (response === null) throw new Error('The router did not confirm removal. Check the rule before retrying.');
      }
    }
    store.portForwards = store.portForwards.filter((p) => p.id !== Number(pfDel[1]));
    saveStore();
    return { ok: true, localOnly } as T;
  }

  throw new Error('This action is unavailable on Android.');
}


// This runs in the foreground service's isolated JS context, never in the dashboard.
export function agentDrivers(httpRequest: OneWifiNativePlugin['httpRequest'], routers: Record<string, StoredNode>) {
  agentTransport = httpRequest;
  const h = routers.huawei;
  const z = routers.zte;
  let zte: ZteNativeSess | undefined;
  const nextLogin = { huawei: 0, zte: 0 };
  async function zget(tag: string, view = false) {
    if (!zte) throw Error('Offline');
    const base = 'http://' + z.host;
    const url = base + (view ? '/?_type=menuView&_tag=' + tag + '&Menu3Location=0' :
      '/?_type=menuData&_tag=' + tag + '&_=' + Date.now());
    const r = await httpRequest({url, headers:{ Cookie:cookieHeader(zte.cookies), Referer:base+'/' }});
    mergeSetCookies(r.setCookies,zte.cookies);
    if (!r.ok) throw Error('Offline');
    return r.body;
  }
  async function scan(driver: 'huawei'|'zte') {
    if (driver === 'huawei') {
      if (!session.connected) {
        if (Date.now()<nextLogin.huawei) throw Error('Waiting');
        nextLogin.huawei=Date.now()+120000;
        if (!(await connectRouterNative(h.host,h.username || 'admin',h.password || '','huawei',true)).ok) throw Error('Login');
      }
      const page=await huaweiGetRaw('http://'+h.host,'/html/bbsp/common/GetLanUserDevInfo.asp',session.cookies);
      if (!page || !/USERDevice/i.test(page)) { session.connected=false; throw Error('Offline'); }
      return parseHuaweiJsObjects(page,'USERDevice').filter(o=>/^online$/i.test(getField(o,['DevStatus'],6)))
        .map(o=>({ mac:getField(o,['MacAddr'],2),ip:getField(o,['IpAddr'],1) }));
    }
    if (!zte) {
      if (Date.now()<nextLogin.zte) throw Error('Waiting');
      nextLogin.zte=Date.now()+120000;
      zte=(await zteNativeConnect(z.host,z.username || 'admin',z.password || '')).sess;
    }
    try {
      await zget('localNetStatus',true);
      const lan=await zget('accessdev_landevs_lua.lua');
      const sta=await zget('wlan_client_stat_lua.lua');
      if (!/OBJ_WLAN_AD_ID/.test(sta) && !/OBJ_ACCESSDEV_ID/.test(lan)) throw Error('Offline');
      const hosts=parseZteXmlNative(lan,'OBJ_ACCESSDEV_ID');
      return parseZteXmlNative(sta,'OBJ_WLAN_AD_ID').map(o=>{
        const mac=(o.MACAddress || o.MacAddress || '').toUpperCase();
        return {mac,ip:hosts.find(d=>d.MACAddress?.toUpperCase()===mac)?.IPAddress || o.IPAddress || ''};
      });
    } catch (error) { zte=undefined; throw error; }
  }
  async function zRules(mac: string) {
    await zget('wlanAdvanced',true);
    const xml=await zget('wlan_macfilterrule_lua.lua');
    if (!xml.includes('OBJ_ACLCFG_ID')) throw Error('Cannot verify filters');
    return parseZteXmlNative(xml,'OBJ_ACLCFG_ID').filter(r=>r.MACAddress?.toUpperCase()===mac);
  }
  async function hRules(mac: string) {
    const get=(p:string)=>huaweiGetRaw('http://'+h.host,'/html/bbsp/'+p+'/'+p+'.asp',session.cookies);
    const lan=await get('macfilter');
    const wifi=await get('wlanmacfilter');
    if (!lan || !wifi || !/stMacFilter/i.test(lan) || !/st(?:Wlan)?MacFilter/i.test(wifi)) throw Error('Cannot verify filters');
    const entries=(html:string)=>parseHuaweiJsObjects(html,['stMacFilter','stWlanMacFilter'])
      .filter(o=>o._args.some(v=>v.toUpperCase()===mac)).map(o=>o._args);
    return {lan:entries(lan),wifi:entries(wifi)};
  }
  async function apply(driver: string,mac: string,deny: boolean) {
    if (driver==='zte') {
      if (!zte) return false;
      const rules=await zRules(mac);
      const aps=['DEV.WIFI.AP1','DEV.WIFI.AP5'];
      const post=(params:Record<string,string>,tag='wlan_macfilterrule_lua.lua')=>zteNativePost(zte!,'wlanAdvanced',tag,params);
      if (deny) {
        for (const ap of aps) {
          if (!(await post({IF_ACTION:'Apply',_InstID:ap,ACLPolicy:'Ban'},'wlan_macfilteraclpolicy_lua.lua')).ok) return false;
          if (!rules.some(r=>r.Interface===ap)) await post({IF_ACTION:'Apply',_InstID:'-1',Name:'OneWiFi',Interface:ap,MACAddress:mac.toLowerCase()});
        }
      } else {
        for (const r of rules) await post({IF_ACTION:'Delete',_InstID:r._InstID});
      }
      const check=await zRules(mac);
      return deny ? aps.every(ap=>check.some(r=>r.Interface===ap)) : !check.length;
    }
    if (driver!=='huawei' || !session.connected) return false;
    const page='/html/bbsp/userdevinfo/userdevinfosmart.asp';
    const post=(action:string,table:string,fields:Record<string,string>)=>huaweiPostCgi(
      '/'+action+'ajax.cgi?x=InternetGatewayDevice.X_HW_Security'+table+'&RequestFile='+page,fields,page);
    const before=await hRules(mac);
    const bands=['SSID-1','SSID-5'];
    if (deny) {
      if (!(await post('set','',{'x.MacFilterRight':'1','x.MacFilterPolicy':'0','x.WlanMacFilterRight':'1','x.WlanMacFilterPolicy':'0'})).ok) return false;
      if (!before.lan.length) await post('add','.MacFilter',{'x.SourceMACAddress':mac});
      for (const band of bands) {
        if (!before.wifi.some(row=>row.includes(band))) await post('add','.WLANMacFilter',{'x.SSIDName':band,'x.SourceMACAddress':mac,'x.Enable':'1'});
      }
    } else {
      for (const [domain] of before.lan) await post('del','.MacFilter',{[domain]:''});
      for (const [domain] of before.wifi) await post('del','.WLANMacFilter',{[domain]:''});
    }
    const after=await hRules(mac);
    return deny ? after.lan.length>0 && bands.every(b=>after.wifi.some(row=>row.includes(b))) : !after.lan.length && !after.wifi.length;
  }
  return {scan,apply};
}
