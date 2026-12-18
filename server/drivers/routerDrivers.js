import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { db, getSetting, readWifi } from '../db.js';
import { probePort } from '../networkTools.js';

const execFileAsync = promisify(execFile);

function getSnapshot() {
  return {
    router: getSetting('router', {}),
    qos: getSetting('qos', {}),
    dns: getSetting('dns', {}),
    users: db.prepare('SELECT * FROM user_profiles').all(),
    devices: db.prepare('SELECT * FROM devices').all(),
    lanPorts: db.prepare('SELECT * FROM lan_ports ORDER BY port_number').all(),
    extenders: db.prepare('SELECT * FROM extenders').all(),
    wifi: db.prepare('SELECT * FROM wifi_networks').all().map(readWifi),
    portForwards: db.prepare('SELECT * FROM port_forwards').all(),
  };
}

export function generateOpenWrtScript(snap = getSnapshot()) {
  const { router, qos, dns, devices, lanPorts, extenders, portForwards } = snap;
  const downKbps = Math.round((router.wan_down_mbps || 300) * ((qos.down_ceiling_pct || 90) / 100) * 1000);
  const upKbps = Math.round((router.wan_up_mbps || 150) * ((qos.up_ceiling_pct || 88) / 100) * 1000);

  const lines = [
    '#!/bin/sh',
    '# OneWiFi Centralized Modem-Router Policy Script (OpenWrt / Linux)',
    `# Target Gateway: ${router.driver_host || router.lan_ip || '192.168.1.1'}`,
    '',
    '# 1. Gaming Low-Ping SQM / Anti-Bufferbloat (CAKE / FQ-CoDel)',
    `uci set sqm.eth1.enabled='${qos.sqm_enabled ? 1 : 0}'`,
    `uci set sqm.eth1.qdisc='${qos.sqm_algorithm === 'fq_codel' ? 'fq_codel' : 'cake'}'`,
    `uci set sqm.eth1.download='${downKbps}'`,
    `uci set sqm.eth1.upload='${upKbps}'`,
    `uci set sqm.eth1.script='${qos.gaming_boost_enabled ? 'piece_of_cake.qos' : 'simple.qos'}'`,
    `uci set sqm.eth1.iqdisc_opts='${qos.low_latency_dscp ? 'diffserv4 dual-dsthost nat wash' : 'besteffort'}'`,
    `uci set sqm.eth1.eqdisc_opts='${qos.low_latency_dscp ? 'diffserv4 dual-srchost nat ack-filter' : 'besteffort'}'`,
    'uci commit sqm && /etc/init.d/sqm restart',
    '',
    '# 2. Wi-Fi Radio Boost, Channel & Fast Roaming (802.11r)',
    `uci set wireless.radio0.channel='${qos.channel_24 || 6}'`,
    `uci set wireless.radio1.channel='${qos.channel_5 || 36}'`,
    `uci set wireless.radio1.htmode='HE${qos.width_5 || 80}'`,
    `uci set wireless.default_radio1.ieee80211r='${qos.fast_roaming_80211r ? 1 : 0}'`,
    `uci set wireless.default_radio1.txpower='${qos.tx_power_5 === 'max' ? 23 : qos.tx_power_5 === 'high' ? 20 : 16}'`,
    'uci commit wireless && wifi reload',
    '',
    '# 3. DNS & Ad/Malware Filtering',
    `uci set dhcp.@dnsmasq[0].noresolv='1'`,
    `uci delete dhcp.@dnsmasq[0].server 2>/dev/null || true`,
    `uci add_list dhcp.@dnsmasq[0].server='${dns.primary_dns || '1.1.1.2'}'`,
    `uci add_list dhcp.@dnsmasq[0].server='${dns.secondary_dns || '1.0.0.2'}'`,
    'uci commit dhcp && /etc/init.d/dnsmasq restart',
    '',
    '# 4. Main Router LAN Ports & Extender Backhaul Controls',
  ];

  for (const p of lanPorts.filter((x) => x.port_type === 'LAN')) {
    lines.push(`ip link set dev lan${p.port_number} ${p.enabled ? 'up' : 'down'} # ${p.label} -> ${p.connected_label}`);
    if (p.enabled && p.max_speed_mbps > 0) {
      lines.push(`tc qdisc replace dev lan${p.port_number} root tbf rate ${p.max_speed_mbps}mbit burst 64kbit latency 25ms`);
    }
  }

  lines.push('', '# 5. Blocked Devices (MAC-level nftables drop)');
  const blocked = devices.filter((d) => d.is_blocked);
  if (blocked.length === 0) {
    lines.push('# (No devices currently blocked)');
  } else {
    for (const d of blocked) {
      lines.push(`nft add rule inet fw4 forward ether saddr ${d.mac_address.toLowerCase()} drop # ${d.name}`);
    }
  }

  lines.push('', '# 6. Per-Device Internet Speed Limits (TC HTB)');
  const limited = devices.filter((d) => !d.is_blocked && (d.max_down_mbps > 0 || d.max_up_mbps > 0));
  if (limited.length === 0) {
    lines.push('# (No explicit per-device speed limits set)');
  } else {
    for (const d of limited) {
      lines.push(`# ${d.name} (${d.ip_address}): Down ${d.max_down_mbps || 'Unlimited'} Mbps / Up ${d.max_up_mbps || 'Unlimited'} Mbps`);
      if (d.max_down_mbps > 0) {
        lines.push(`tc filter add dev br-lan protocol ip parent 1:0 prio 1 u32 match ip dst ${d.ip_address}/32 police rate ${d.max_down_mbps}mbit burst 128k drop`);
      }
    }
  }

  lines.push('', '# 7. Extender Fleet Sync Targets');
  for (const ext of extenders) {
    lines.push(`# Extender "${ext.name}" @ ${ext.ip_address} (LAN ${ext.lan_port_number || '-'}, Mode: ${ext.mode}, Cap: ${ext.max_down_mbps || 'Unlimited'}M)`);
  }

  if (portForwards.some((pf) => pf.enabled)) {
    lines.push('', '# 8. Active Port Forwarding Rules');
    for (const pf of portForwards.filter((x) => x.enabled)) {
      lines.push(`# ${pf.name}: WAN ${pf.protocol} ${pf.ext_port} -> ${pf.int_ip}:${pf.int_port}`);
    }
  }

  return lines.join('\n');
}

export function generateMikroTikScript(snap = getSnapshot()) {
  const { router, qos, dns, devices, lanPorts, portForwards } = snap;
  const downM = Math.round((router.wan_down_mbps || 300) * ((qos.down_ceiling_pct || 90) / 100));
  const upM = Math.round((router.wan_up_mbps || 150) * ((qos.up_ceiling_pct || 88) / 100));

  const lines = [
    '# OneWiFi Centralized Policy Script (MikroTik RouterOS v7)',
    '',
    '# 1. Anti-Bufferbloat CAKE Queue (Low Ping Boost)',
    `/queue type add name=onewifi-cake-down kind=cake cake-diffserv=diffserv4 cake-nat=yes`,
    `/queue type add name=onewifi-cake-up kind=cake cake-diffserv=diffserv4 cake-nat=yes cake-ack-filter=filter`,
    `/queue simple add name="OneWiFi-SQM-Master" target=192.168.1.0/24 max-limit=${upM}M/${downM}M queue=onewifi-cake-up/onewifi-cake-down disabled=${qos.sqm_enabled ? 'no' : 'yes'}`,
    '',
    '# 2. DNS Configuration',
    `/ip dns set servers=${dns.primary_dns || '1.1.1.2'},${dns.secondary_dns || '1.0.0.2'} allow-remote-requests=yes`,
    '',
    '# 3. LAN Ports & Extender Speed Caps',
  ];

  for (const p of lanPorts.filter((x) => x.port_type === 'LAN')) {
    lines.push(`/interface ethernet set ether${p.port_number + 1} disabled=${p.enabled ? 'no' : 'yes'} comment="${p.connected_label}"`);
    if (p.max_speed_mbps > 0) {
      lines.push(`/interface ethernet set ether${p.port_number + 1} bandwidth=${p.max_speed_mbps}M/${p.max_speed_mbps}M`);
    }
  }

  lines.push('', '# 4. Per-Device Bandwidth Limits');
  for (const d of devices.filter((x) => x.max_down_mbps > 0 || x.max_up_mbps > 0)) {
    const up = d.max_up_mbps > 0 ? `${d.max_up_mbps}M` : `${router.wan_up_mbps || 150}M`;
    const down = d.max_down_mbps > 0 ? `${d.max_down_mbps}M` : `${router.wan_down_mbps || 300}M`;
    lines.push(`/queue simple add name="Limit-${d.name.replace(/"/g, '')}" target=${d.ip_address}/32 max-limit=${up}/${down} priority=${d.priority_tier}/${d.priority_tier}`);
  }

  lines.push('', '# 5. Blocked Devices');
  for (const d of devices.filter((x) => x.is_blocked)) {
    lines.push(`/ip firewall filter add chain=forward src-mac-address=${d.mac_address} action=drop comment="OneWiFi Block: ${d.name}"`);
  }

  lines.push('', '# 6. Port Forwarding');
  for (const pf of portForwards.filter((x) => x.enabled)) {
    lines.push(`/ip firewall nat add chain=dstnat protocol=${pf.protocol.toLowerCase().split('/')[0]} dst-port=${pf.ext_port} action=dst-nat to-addresses=${pf.int_ip} to-ports=${pf.int_port} comment="${pf.name}"`);
  }

  return lines.join('\n');
}

export function generateConsumerRouterGuide(snap = getSnapshot()) {
  const { router, qos, extenders, devices } = snap;
  return [
    `# OneWiFi Consumer / ISP Router Sync Summary`,
    `# Target Main Router: http://${router.driver_host || router.lan_ip || '192.168.1.1'} (${router.vendor_preset || 'Generic ISP Router'})`,
    '',
    '## Recommended Main Router Settings:',
    `- QoS / Smart Queue: ${qos.gaming_boost_enabled ? 'ENABLED (Gaming / Low Latency Priority)' : 'Standard'}`,
    `- WAN Bandwidth Ceiling: Down ${Math.round((router.wan_down_mbps || 300) * ((qos.down_ceiling_pct || 90) / 100))} Mbps / Up ${Math.round((router.wan_up_mbps || 150) * ((qos.up_ceiling_pct || 88) / 100))} Mbps`,
    `- Wi-Fi Channels: 2.4 GHz Ch ${qos.channel_24} (${qos.width_24} MHz) | 5 GHz Ch ${qos.channel_5} (${qos.width_5} MHz)`,
    '',
    '## Extender Routers Connected to LAN Ports:',
    ...extenders.map(
      (e) => `- LAN ${e.lan_port_number || '?'}: ${e.name} (${e.ip_address}) -> Mode: ${e.mode === 'ap_bridge' ? 'Access Point (DHCP OFF, cable into LAN port)' : 'Sub-Router (DHCP ON, cable into WAN port)'}, Cap: ${e.max_down_mbps || 'Unlimited'} Mbps`
    ),
    '',
    `## Active Access Policies: ${devices.filter((d) => d.is_blocked).length} Blocked Devices, ${devices.filter((d) => d.max_down_mbps > 0).length} Speed-Limited Devices.`,
  ].join('\n');
}

export async function testRouterConnection(config) {
  const host = String(config.driver_host || config.lan_ip || '192.168.100.1').trim();
  const driver = config.driver || 'huawei_echolife';

  if (driver === 'simulator') {
    return {
      ok: true,
      driver: 'simulator',
      host,
      message: 'Local rule store active.',
      ports: { http: true },
    };
  }

  const [http80, https443, ssh22, mt8728] = await Promise.all([
    probePort(host, 80, 900),
    probePort(host, 443, 900),
    probePort(host, Number(config.driver_port) || 22, 900),
    probePort(host, 8728, 900),
  ]);

  const reachable = http80 || https443 || ssh22 || mt8728;
  return {
    ok: reachable,
    driver,
    host,
    ports: { http80, https443, ssh22, mikrotikApi: mt8728 },
    message: reachable
      ? `Router ${host} is reachable! Open management ports: ${[http80 && 'HTTP(80)', https443 && 'HTTPS(443)', ssh22 && `SSH(${config.driver_port || 22})`, mt8728 && 'MikroTik(8728)'].filter(Boolean).join(', ')}.`
      : `Could not reach ${host} on ports 80/443/22/8728. Verify the router IP or run Local Network Scan to find your real gateway.`,
  };
}

export async function pushPolicyToDriver(driverOverride) {
  const snap = getSnapshot();
  const driver = driverOverride || snap.router.driver || 'simulator';

  if (driver === 'simulator') {
    return {
      ok: true,
      mode: 'simulator',
      message: 'All QoS, user speed limits, blocks, and LAN extender policies synced to OneWiFi live engine.',
      script: generateOpenWrtScript(snap),
    };
  }

  if (driver === 'openwrt') {
    const script = generateOpenWrtScript(snap);
    const host = snap.router.driver_host || snap.router.lan_ip;
    const user = snap.router.driver_user || 'root';
    const port = String(snap.router.driver_port || 22);
    // Attempt non-interactive SSH only if key auth is configured; never hang on password prompt
    try {
      const { stdout } = await execFileAsync(
        'ssh',
        ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=4', '-p', port, `${user}@${host}`, 'uname -a'],
        { timeout: 6000 }
      );
      return {
        ok: true,
        mode: 'openwrt',
        message: `Connected to OpenWrt host ${host} (${stdout.trim()}). Policy script ready for execution.`,
        script,
      };
    } catch {
      return {
        ok: false,
        mode: 'openwrt',
        message: `SSH key-based push to ${user}@${host}:${port} unavailable. Generated exact OpenWrt script below — copy & run on your router or configure SSH key auth.`,
        script,
      };
    }
  }

  if (driver === 'mikrotik') {
    return {
      ok: true,
      mode: 'mikrotik',
      message: `Generated MikroTik RouterOS v7 command batch for ${snap.router.driver_host || snap.router.lan_ip}.`,
      script: generateMikroTikScript(snap),
    };
  }

  return {
    ok: true,
    mode: 'generic_isp',
    message: `Generated ISP/Consumer Router configuration checklist for ${snap.router.driver_host || snap.router.lan_ip}.`,
    script: generateConsumerRouterGuide(snap),
  };
}
