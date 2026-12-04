import os from 'node:os';
import net from 'node:net';
import dns from 'node:dns/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';

const execFileAsync = promisify(execFile);

const SAFE_HOST_RE = /^[a-zA-Z0-9.-]{1,120}$/;

const OUI_VENDORS = {
  '58:73:D1': 'Huawei Technologies',
  'E8:9F:80': 'Huawei Technologies',
  '00:E0:FC': 'Huawei Technologies',
  '24:DF:6A': 'Huawei Technologies',
  '48:46:FB': 'Huawei Technologies',
  'BC:C7:46': 'Huawei / Honor',
  'C8:3A:35': 'Tenda Technology',
  '50:2B:73': 'Tenda Technology',
  'D8:32:14': 'Tenda Technology',
  '04:95:E6': 'Tenda Technology',
  'E8:65:D4': 'Tenda Technology',
  '74:D4:DD': 'Realtek / PC Ethernet',
  'E4:C7:67': 'Intel Wi-Fi',
  '00:1A:2B': 'Ayecom / Dell',
  '04:D9:F5': 'ASUSTek',
  '14:CC:20': 'TP-Link',
  '18:D6:C7': 'TP-Link',
  '30:B5:C2': 'TP-Link',
  'AC:15:A2': 'TP-Link',
  '70:4F:57': 'TP-Link',
  '94:D9:B3': 'TP-Link',
  '28:6C:07': 'Xiaomi',
  'F0:B4:29': 'Xiaomi',
  '34:23:BA': 'Samsung',
  '3C:7C:3F': 'ASUSTek',
  '48:5B:39': 'ASUSTek',
  '50:85:69': 'Samsung',
  '50:C7:BF': 'TP-Link',
  '64:CC:2E': 'Xiaomi',
  '70:85:C2': 'ASRock',
  '74:DA:88': 'TP-Link',
  '8C:85:90': 'Apple',
  '98:DA:C4': 'TP-Link',
  'A4:2B:B0': 'TP-Link',
  'AC:84:C6': 'TP-Link',
  'AC:DE:48': 'Apple',
  'B0:95:75': 'TP-Link',
  'C0:25:E9': 'TP-Link',
  'CC:2D:E0': 'MikroTik',
  'D4:CA:6D': 'MikroTik',
  'D8:47:32': 'TP-Link',
  'DC:A9:04': 'Apple',
  'E4:8D:8C': 'MikroTik',
  'F4:EC:38': 'TP-Link',
  'F8:46:1C': 'Sony Interactive',
  'FC:EC:DA': 'Ubiquiti',
  '00:E0:4C': 'Realtek',
  'B4:2E:99': 'Giga-Byte',
  'E0:D5:5E': 'Giga-Byte',
  'C4:AA:C4': 'Network Device',
  '30:DD:AA': 'Network Device',
  '88:49:2D': 'Network Device',
  'C0:43:27': 'Mobile / Smart Device',
};

export function lookupVendor(mac) {
  if (!mac) return 'Unknown Vendor';
  const normalized = mac.replace(/-/g, ':').toUpperCase();
  const prefix = normalized.slice(0, 8);
  if (OUI_VENDORS[prefix]) return OUI_VENDORS[prefix];
  const firstOctet = parseInt(normalized.slice(0, 2), 16);
  if (!Number.isNaN(firstOctet) && (firstOctet & 0x02) !== 0) {
    return 'Phone / Randomized MAC';
  }
  return 'LAN Device';
}

export function getLocalInterfaces() {
  const ifaces = os.networkInterfaces();
  const results = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const item of list || []) {
      if (item.family === 'IPv4' && !item.internal) {
        results.push({
          name,
          address: item.address,
          netmask: item.netmask,
          mac: (item.mac || '').toUpperCase(),
          cidr: item.cidr,
        });
      }
    }
  }
  return results;
}

export async function getSystemIpConfig() {
  const hostname = os.hostname();
  const interfaces = getLocalInterfaces();
  const primary = interfaces[0] || null;
  let gatewayIp = '';
  let dhcpServer = '';
  let dnsServers = [];
  let adapterDesc = primary?.name || '';

  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync('ipconfig', ['/all'], { timeout: 4000 });
      const blocks = stdout.split(/\r?\n\r?\n/);
      for (const blk of blocks) {
        if (primary && blk.includes(primary.address)) {
          const gw = blk.match(/Default Gateway[.\s]*:\s*(\d+\.\d+\.\d+\.\d+)/i);
          const dhcp = blk.match(/DHCP Server[.\s]*:\s*(\d+\.\d+\.\d+\.\d+)/i);
          const desc = blk.match(/Description[.\s]*:\s*(.+)/i);
          const dnsBlock = blk.match(/DNS Servers[.\s]*:\s*([\s\S]*?)(?:\r?\n\s{0,3}[A-Z]|\r?\n\r?\n|$)/i);
          if (gw) gatewayIp = gw[1].trim();
          if (dhcp) dhcpServer = dhcp[1].trim();
          if (desc) adapterDesc = desc[1].trim();
          if (dnsBlock) {
            const foundIps = dnsBlock[1].match(/\d+\.\d+\.\d+\.\d+/g) || [];
            dnsServers = foundIps;
          }
          break;
        }
      }
    } catch {
      // fallback below
    }
  }

  if (!gatewayIp) {
    const gw = await detectDefaultGateway();
    gatewayIp = gw.gatewayIp;
  }

  return {
    hostname,
    interfaces,
    localIp: primary?.address || '',
    localMac: primary?.mac || '',
    netmask: primary?.netmask || '255.255.255.0',
    adapterName: primary?.name || '',
    adapterDesc,
    gatewayIp,
    dhcpServer: dhcpServer || gatewayIp,
    dnsServers,
  };
}

export async function detectDefaultGateway() {
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync('route', ['print', '0.0.0.0'], { timeout: 4000 });
      const lines = stdout.split(/\r?\n/);
      for (const line of lines) {
        const m = line.trim().match(/^0\.0\.0\.0\s+0\.0\.0\.0\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+\.\d+\.\d+\.\d+)/);
        if (m) return { gatewayIp: m[1], localIp: m[2] };
      }
    } else {
      const { stdout } = await execFileAsync('ip', ['route', 'show', 'default'], { timeout: 4000 });
      const m = stdout.match(/default via (\d+\.\d+\.\d+\.\d+)/);
      if (m) return { gatewayIp: m[1], localIp: '' };
    }
  } catch {
    // Fallback
  }
  const ifaces = getLocalInterfaces();
  if (ifaces.length > 0) {
    const parts = ifaces[0].address.split('.');
    parts[3] = '1';
    return { gatewayIp: parts.join('.'), localIp: ifaces[0].address };
  }
  return { gatewayIp: '', localIp: '' };
}

export async function probePort(host, port, timeoutMs = 500) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    const finish = (open) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}

async function resolveHostname(ip) {
  try {
    const names = await dns.reverse(ip);
    if (names && names.length > 0) return names[0];
  } catch {
    // no PTR
  }
  return '';
}

export async function scanLocalLan({ fullSweep = false } = {}) {
  const sys = await getSystemIpConfig();
  const gateway = { gatewayIp: sys.gatewayIp, localIp: sys.localIp };
  const discovered = [];

  // Fast parallel ping sweep across local /24 subnet to wake all live Wi-Fi & LAN devices into OS ARP table
  if (fullSweep && sys.localIp && sys.localIp.split('.').length === 4) {
    const prefix = sys.localIp.split('.').slice(0, 3).join('.');
    const batchSize = 64;
    for (let start = 1; start <= 254; start += batchSize) {
      const ips = [];
      for (let i = start; i < Math.min(255, start + batchSize); i++) {
        ips.push(`${prefix}.${i}`);
      }
      await Promise.all(
        ips.map((ip) =>
          execFileAsync('ping', process.platform === 'win32' ? ['-n', '1', '-w', '110', ip] : ['-c', '1', '-W', '1', ip], {
            timeout: 650,
          }).catch(() => {})
        )
      );
    }
  }

  // Always include this PC itself
  if (sys.localIp && sys.localMac) {
    discovered.push({
      ip: sys.localIp,
      mac: sys.localMac,
      hostname: sys.hostname,
      vendor: sys.adapterDesc || lookupVendor(sys.localMac),
      entryType: 'local_pc',
      isLocalPc: true,
      isGateway: false,
      likelyRouter: false,
      openPorts: [],
    });
  }

  try {
    const { stdout } = await execFileAsync('arp', ['-a'], { timeout: 5000 });
    const lines = stdout.split(/\r?\n/);
    const seen = new Set(discovered.map((d) => d.ip));
    const subnetPrefix = sys.localIp ? sys.localIp.split('.').slice(0, 3).join('.') + '.' : '';

    for (const line of lines) {
      const winMatch = line.trim().match(/^(\d+\.\d+\.\d+\.\d+)\s+([0-9a-fA-F]{2}(?:-[0-9a-fA-F]{2}){5})\s+(\w+)/);
      const unixMatch = line.match(/\((\d+\.\d+\.\d+\.\d+)\)\s+at\s+([0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5})/);
      const ip = winMatch?.[1] || unixMatch?.[1];
      const rawMac = winMatch?.[2] || unixMatch?.[2];
      const entryType = winMatch?.[3] || 'dynamic';

      if (!ip || !rawMac) continue;
      if (subnetPrefix && !ip.startsWith(subnetPrefix)) continue;
      if (ip.endsWith('.255') || ip.startsWith('224.') || ip.startsWith('239.') || ip.startsWith('169.254.')) continue;
      const mac = rawMac.replace(/-/g, ':').toUpperCase();
      if (mac === 'FF:FF:FF:FF:FF:FF' || seen.has(ip)) continue;
      seen.add(ip);

      discovered.push({
        ip,
        mac,
        hostname: '',
        vendor: lookupVendor(mac),
        entryType,
        isLocalPc: false,
        isGateway: ip === gateway.gatewayIp,
        openPorts: [],
        likelyRouter: ip === gateway.gatewayIp || ip.endsWith('.1') || ip.endsWith('.2') || ip.endsWith('.254'),
      });
    }
  } catch (err) {
    return {
      ok: false,
      error: `OS ARP scan unavailable: ${err.message}`,
      interfaces: sys.interfaces,
      gateway,
      discovered,
      scannedAt: new Date().toISOString(),
    };
  }

  // Probe router admin ports + reverse DNS hostnames in parallel
  await Promise.all(
    discovered.slice(0, 24).map(async (host) => {
      if (!host.hostname && !host.isLocalPc) {
        host.hostname = await resolveHostname(host.ip);
      }
      if (!host.isLocalPc) {
        const portsToCheck = [80, 443, 22, 8080, 8291];
        const results = await Promise.all(
          portsToCheck.map(async (p) => ((await probePort(host.ip, p, 350)) ? p : null))
        );
        host.openPorts = results.filter(Boolean);
        if (host.openPorts.includes(80) || host.openPorts.includes(443) || host.openPorts.includes(8291)) {
          host.likelyRouter = true;
        }
      }
    })
  );

  discovered.sort(
    (a, b) =>
      Number(b.isGateway) - Number(a.isGateway) ||
      Number(b.likelyRouter) - Number(a.likelyRouter) ||
      Number(b.isLocalPc) - Number(a.isLocalPc)
  );

  return {
    ok: true,
    interfaces: sys.interfaces,
    gateway,
    discovered,
    scannedAt: new Date().toISOString(),
  };
}

export async function runRealPing(host, count = 4) {
  const cleanHost = String(host || '').trim();
  if (!SAFE_HOST_RE.test(cleanHost)) {
    throw new Error('Invalid host or IP address');
  }
  const safeCount = Math.min(Math.max(parseInt(count, 10) || 4, 1), 8);
  const args = process.platform === 'win32'
    ? ['-n', String(safeCount), '-w', '1500', cleanHost]
    : ['-c', String(safeCount), '-W', '2', cleanHost];

  const start = performance.now();
  try {
    const { stdout } = await execFileAsync('ping', args, { timeout: 12000 });
    const elapsedMs = Math.round(performance.now() - start);
    const times = [];
    const re = /time[=<]\s*([\d.]+)\s*ms/gi;
    let m;
    while ((m = re.exec(stdout)) !== null) {
      times.push(parseFloat(m[1]));
    }
    const avg = times.length ? +(times.reduce((a, b) => a + b, 0) / times.length).toFixed(2) : null;
    const min = times.length ? +Math.min(...times).toFixed(2) : null;
    const max = times.length ? +Math.max(...times).toFixed(2) : null;
    let jitter = 0;
    if (times.length > 1) {
      let diffSum = 0;
      for (let i = 1; i < times.length; i++) diffSum += Math.abs(times[i] - times[i - 1]);
      jitter = +(diffSum / (times.length - 1)).toFixed(2);
    }
    const lossPct = +(((safeCount - times.length) / safeCount) * 100).toFixed(1);

    return {
      ok: times.length > 0,
      host: cleanHost,
      sent: safeCount,
      received: times.length,
      lossPct,
      minMs: min,
      avgMs: avg,
      maxMs: max,
      jitterMs: jitter,
      samples: times,
      elapsedMs,
      raw: stdout.trim(),
    };
  } catch (err) {
    return {
      ok: false,
      host: cleanHost,
      sent: safeCount,
      received: 0,
      lossPct: 100,
      minMs: null,
      avgMs: null,
      maxMs: null,
      jitterMs: null,
      samples: [],
      raw: (err.stdout || err.message || 'Ping unreachable').trim(),
    };
  }
}

export async function runRealSpeedAndBufferbloatTest() {
  // 1. Measure REAL idle ping to 1.1.1.1
  const idlePingRes = await runRealPing('1.1.1.1', 3);
  const idlePingMs = idlePingRes.avgMs ?? 0;

  // 2. Measure REAL download speed (Cloudflare 10MB test payload) WHILE simultaneously pinging 1.1.1.1 for real loaded bufferbloat!
  let measuredDownMbps = 0;
  let loadedPingMs = idlePingMs;
  let jitterMs = idlePingRes.jitterMs ?? 0;

  try {
    const t0 = performance.now();
    const pingDuringDownload = runRealPing('1.1.1.1', 4);
    const dlRes = await fetch('https://speed.cloudflare.com/__down?bytes=10000000', {
      signal: AbortSignal.timeout(15000),
    });
    const buf = await dlRes.arrayBuffer();
    const dlSec = Math.max(0.05, (performance.now() - t0) / 1000);
    measuredDownMbps = +((buf.byteLength * 8) / (dlSec * 1_000_000)).toFixed(2);

    const loadedRes = await pingDuringDownload;
    if (loadedRes.avgMs != null) loadedPingMs = loadedRes.avgMs;
    if (loadedRes.jitterMs != null) jitterMs = loadedRes.jitterMs;
  } catch (err) {
    throw new Error(`Real download speed test failed: ${err.message}`);
  }

  // 3. Measure REAL upload speed (Cloudflare 2MB upload payload)
  let measuredUpMbps = 0;
  try {
    const payload = new Uint8Array(2_000_000);
    const t0 = performance.now();
    await fetch('https://speed.cloudflare.com/__up', {
      method: 'POST',
      body: payload,
      signal: AbortSignal.timeout(15000),
    });
    const ulSec = Math.max(0.05, (performance.now() - t0) / 1000);
    measuredUpMbps = +((payload.byteLength * 8) / (ulSec * 1_000_000)).toFixed(2);
  } catch {
    measuredUpMbps = 0;
  }

  const bloat = +Math.max(0, loadedPingMs - idlePingMs).toFixed(1);
  const grade = bloat <= 6 ? 'A+' : bloat <= 15 ? 'A' : bloat <= 30 ? 'B' : bloat <= 60 ? 'C' : bloat <= 120 ? 'D' : 'F';

  return {
    measuredDownMbps,
    measuredUpMbps,
    idlePingMs,
    loadedPingMs,
    bufferbloatAddedMs: bloat,
    bufferbloatGrade: grade,
    jitterMs,
    testedAt: new Date().toISOString(),
  };
}

export async function runDnsBenchmark(domain = 'cloudflare.com') {
  const cleanDomain = String(domain || 'cloudflare.com').trim();
  if (!SAFE_HOST_RE.test(cleanDomain)) {
    throw new Error('Invalid domain name');
  }
  const t0 = performance.now();
  try {
    const records = await dns.resolve4(cleanDomain);
    const latencyMs = +(performance.now() - t0).toFixed(2);
    return { ok: true, domain: cleanDomain, records, latencyMs };
  } catch (err) {
    return { ok: false, domain: cleanDomain, records: [], latencyMs: +(performance.now() - t0).toFixed(2), error: err.message };
  }
}

export async function scanRealWifiChannels() {
  const empty = {
    available: false,
    reason: 'Local Wi-Fi radio is off or disconnected (using Ethernet). Turn on Wi-Fi on this PC or connect Huawei modem login to scan nearby channels.',
    band24: [],
    band5: [],
    networks: [],
    scannedAt: new Date().toISOString(),
  };

  if (process.platform !== 'win32') return empty;
  try {
    const { stdout } = await execFileAsync('netsh', ['wlan', 'show', 'networks', 'mode=bssid'], { timeout: 5000 });
    if (!stdout || stdout.includes('powered down') || stdout.includes('no wireless interface')) {
      return empty;
    }

    const networks = [];
    const chCounts24 = new Map();
    const chCounts5 = new Map();
    const blocks = stdout.split(/\r?\nSSID \d+\s*:\s*/i).slice(1);

    for (const blk of blocks) {
      const ssid = blk.split(/\r?\n/)[0]?.trim() || '(Hidden)';
      const bssidMatches = [...blk.matchAll(/BSSID \d+\s*:\s*([0-9a-f:]+)[\s\S]*?Signal\s*:\s*(\d+)%[\s\S]*?Channel\s*:\s*(\d+)/gi)];
      for (const m of bssidMatches) {
        const bssid = m[1].toUpperCase();
        const signalPct = Number(m[2]);
        const channel = Number(m[3]);
        networks.push({ ssid, bssid, signalPct, channel, band: channel <= 14 ? '2.4GHz' : '5GHz' });
        if (channel <= 14) {
          chCounts24.set(channel, (chCounts24.get(channel) || 0) + 1);
        } else {
          chCounts5.set(channel, (chCounts5.get(channel) || 0) + 1);
        }
      }
    }

    if (networks.length === 0) return empty;

    const band24 = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map((ch) => {
      const n = chCounts24.get(ch) || 0;
      return { channel: ch, neighbors: n, congestionPct: Math.min(100, n * 18), isCurrent: false, recommended: n === 0 };
    });
    const band5 = [36, 40, 44, 48, 149, 153, 157, 161, 165].map((ch) => {
      const n = chCounts5.get(ch) || 0;
      return { channel: ch, neighbors: n, congestionPct: Math.min(100, n * 22), isCurrent: false, recommended: n === 0 };
    });

    return {
      available: true,
      reason: '',
      band24,
      band5,
      networks,
      scannedAt: new Date().toISOString(),
    };
  } catch {
    return empty;
  }
}
