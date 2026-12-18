export interface SpeedTestResult {
  measuredDownMbps: number;
  measuredUpMbps: number;
  idlePingMs: number;
  loadedPingMs: number;
  bufferbloatAddedMs: number;
  bufferbloatGrade: string;
  jitterMs: number;
  testedAt: string;
}

export interface RouterSettings {
  name: string;
  model: string;
  firmware: string;
  serial: string;
  wan_ip: string;
  public_ip: string;
  isp: string;
  isp_location: string;
  lan_ip: string;
  subnet_mask: string;
  gateway_mac: string;
  local_pc_name: string;
  local_pc_ip: string;
  local_pc_mac: string;
  local_adapter: string;
  wan_down_mbps: number;
  wan_up_mbps: number;
  upnp_enabled: boolean;
  require_login: boolean;
  uptime_sec: number;
  last_speed_test: SpeedTestResult | null;
}

export interface QosSettings {
  gaming_boost_enabled: boolean;
  wmm_gaming_burst: boolean;
  tx_power_24: number;
  tx_power_5: number;
  channel_24: number;
  channel_5: number;
  width_24: string;
  width_5: string;
}

export interface WifiFieldCapabilities {
  channel: boolean;
  width: boolean;
  txPower: boolean;
  hideSsid: boolean;
  wmm: boolean;
}

export interface ModemCapabilities {
  wifiEdit: boolean;
  wifiBoost: boolean;
  macBlock: boolean;
  userDelete: boolean;
  lanPortControl: boolean;
  upnpPortForward: boolean;
  reboot?: boolean;
  perIpSpeedCap: boolean;
  wifiFields?: WifiFieldCapabilities;
}

export interface ModemRuntimeStatus {
  upnpConnected: boolean;
  driver?: string;
  brandLabel?: string;
  capabilities?: ModemCapabilities;
  huaweiIdentity: {
    reachable: boolean;
    httpUrl: string;
    isHuaweiEchoLife: boolean;
    productName: string;
    cfgMode: string;
    driver?: string;
    brand?: string;
    model?: string;
  } | null;
  publicWan: {
    publicIp: string;
    isp: string;
    city: string;
    region: string;
    country: string;
  } | null;
  huaweiAdminSession: {
    connected: boolean;
    driver?: string;
    brandLabel?: string;
    host: string | null;
    username: string | null;
    lastSyncAt: string | null;
    lastError: string | null;
    deviceInfo: { firmware: string; cpuPct: number | null; ramPct: number | null } | null;
    opticInfo: { txPowerDbm: string; rxPowerDbm: string; tempC: string; biasMa?: string } | null;
    clientCount: number;
    onlineClientCount?: number;
    macFilterCount?: number;
    rawDebug?: Record<string, unknown>;
  };
}

export interface Device {
  id: number;
  name: string;
  hostname: string;
  device_type: string;
  mac_address: string;
  ip_address: string;
  vendor: string;
  lan_port_number: number | null;
  connection_type: 'wifi' | 'lan';
  wifi_band: string;
  rssi_dbm?: number;
  rx_rate_mbps?: number;
  tx_rate_mbps?: number;
  wifi_mode?: string;
  node_label?: string;
  node_host?: string;
  is_online: number;
  is_blocked: number;
  pause_until: string | null;
  max_down_mbps: number;
  max_up_mbps: number;
  priority_tier: number;
  notes: string;
  last_seen: string;
}

export interface WifiRadio {
  id: number;
  wlan_instance: number;
  name: string;
  ssid: string;
  password: string;
  band: string;
  security: string;
  hidden: number;
  enabled: number;
  channel: number;
  width_mhz: string;
  tx_power_pct: number;
  wmm_enabled: number;
  supported_fields?: WifiFieldCapabilities;
}

export interface LanPort {
  id: number;
  port_number: number;
  label: string;
  port_type: 'WAN' | 'LAN';
  enabled: number;
  link_status: string;
  link_speed_mbps: number;
  duplex: string;
  connected_label: string;
}

export interface PortForward {
  id: number;
  name: string;
  protocol: string;
  ext_port: string;
  int_ip: string;
  int_port: string;
  enabled: number;
  category: string;
}

export interface AuditLog {
  id: number;
  created_at: string;
  category: string;
  severity: 'info' | 'success' | 'warning' | 'error';
  actor: string;
  action: string;
  target: string;
  details: string;
}

export interface TelemetryPoint {
  ts: number;
  label: string;
  downMbps: number;
  upMbps: number;
  pingMs: number;
  jitterMs: number;
  packetLossPct: number;
}

export interface TelemetrySnapshot {
  approvalAlerts?: ApprovalAlerts;
  timestamp: number;
  source?: string;
  wan: {
    downMbps: number;
    upMbps: number;
    localPcDownMbps: number;
    localPcUpMbps: number;
    totalBytesReceived: number;
    totalBytesSent: number;
    pingMs: number;
    googlePingMs: number;
    gatewayPingMs: number;
    jitterMs: number;
    packetLossPct: number;
    stabilityGrade: string;
    connectionStatus: string;
    gamingBoostActive: boolean;
  };
  system: {
    cpuPct: number | null;
    ramPct: number | null;
    tempC: number | null;
    opticRxDbm: string | null;
    opticTxDbm: string | null;
    opticBiasMa?: string | null;
    uptimeSec: number;
    onlineDevices: number;
    totalDevices: number;
    blockedDevices: number;
    limitedDevices: number;
    activeWifiCount: number;
  };
  modemStatus?: ModemRuntimeStatus;
  devices: Record<
    number,
    {
      liveDownMbps: number;
      liveUpMbps: number;
      effectiveStatus: 'online' | 'limited' | 'blocked' | 'paused' | 'offline';
      livePingMs: number | null;
    }
  >;
  history: TelemetryPoint[];
}

export interface ManagedNode {
  id: number;
  name: string;
  role: 'main_modem' | 'router' | 'extender';
  host: string;
  driver: string;
  brand_label: string;
  model: string;
  username: string;
  has_credentials?: boolean;
  connected: boolean;
  reachable: boolean;
  wifi_radios: WifiRadio[];
  client_count: number;
  last_sync_at: string | null;
  last_error: string | null;
}

export interface DiscoveredRouterNode {
  host: string;
  driver: string;
  brand_label: string;
  model: string;
  already_added: boolean;
  suggested_role: 'main_modem' | 'router' | 'extender';
}

export interface GuestPass {
  id: number;
  code: string;
  label: string;
  node_id?: number | null;
  node_name?: string;
  ssid: string;
  wifi_password: string;
  wifi_security: string;
  qr_wifi_payload?: string;
  code_only?: boolean;
  auto_blocked?: boolean;
  duration_minutes: number;
  status: 'ready' | 'active' | 'expired';
  device_id: number | null;
  device_mac: string;
  device_name: string;
  activated_at: string | null;
  expires_at: string | null;
  created_at: string;
  remaining_seconds: number | null;
}

export interface ApprovalAlerts {
  count: number;
  latest: number;
}

export interface AccessRule {
  group?: 'waiting' | 'approved' | 'blocked' | null;
  revision?: string;
  changedAt?: number;
  attempts?: number;
  mode: 'protected' | 'pending' | 'trusted' | 'temporary' | 'blocked' | 'release';
  pending?: boolean;
  failed?: string[];
  until?: string;
  manual?: boolean;
  managed?: boolean;
}

export interface BootstrapPayload {
  approval?: {
    alerts?: ApprovalAlerts;
    savedIds?: number[];
    history?: AuditLog[];
    serverTime?: number;
    clockOffset?: number;
    enabled: boolean;
    local: boolean;
    rules: Record<number, AccessRule>;
    portal?: boolean;
    portalAvailable?: boolean;
    portalOrigin?: string;
  };
  router: RouterSettings;
  qos: QosSettings;
  dns: { primary_dns: string; secondary_dns: string };
  modemStatus?: ModemRuntimeStatus;
  nodes?: ManagedNode[];
  devices: Device[];
  lanPorts: LanPort[];
  wifiNetworks: WifiRadio[];
  portForwards: PortForward[];
  guestPasses?: GuestPass[];
  auditLogs: AuditLog[];
  telemetry: TelemetrySnapshot;
}
