import { Sheet } from '../components/Sheet';
import { formatCountdown, useGuestClock } from '../accessTime';
import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  Ban,
  Clock,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Gauge,
  Globe,
  Network,
  Play,
  Plus,
  QrCode,
  Radio,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Send,
  Sliders,
  Ticket,
  Trash2,
  Wifi,
  X,
  Zap,
} from 'lucide-react';
import { api } from '../api';
import type {
  BootstrapPayload,
  DiscoveredRouterNode,
  GuestPass,
  ManagedNode,
  SpeedTestResult,
  TelemetrySnapshot,
  WifiFieldCapabilities,
  WifiRadio,
} from '../types';
import { PingChart } from '../components/Charts';
import { QrCodeSvg } from '../components/QrCodeSvg';

export interface SyncResult {
  nodeId: number;
  name: string;
  host: string;
  ok: boolean;
  message: string;
}

interface Props {
  initialNode?: number;
  results: SyncResult[];
  setResults: (next: SyncResult[]) => void;
  data: BootstrapPayload;
  telemetry: TelemetrySnapshot;
  onRefresh: () => Promise<void>;
  notify: (msg: string, type?: 'success' | 'error' | 'info') => void;
}

type WifiSubTab = 'settings' | 'guests' | 'fleet' | 'diagnostics';

const CHANNELS_24 = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const CHANNELS_5 = [0, 36, 40, 44, 48, 149, 153, 157, 161];

const TIME_PRESETS = [
  { label: '15m', mins: 15 },
  { label: '30m', mins: 30 },
  { label: '1 hr', mins: 60 },
  { label: '2 hr', mins: 120 },
  { label: '6 hr', mins: 360 },
  { label: '24 hr', mins: 1440 },
];

const NODE_DRIVERS = [
  { value: 'auto', label: 'Auto-Detect' },
  { value: 'huawei', label: 'Huawei EchoLife ONT' },
  { value: 'tenda', label: 'Tenda Router (11N / AC / AX)' },
  { value: 'openwrt', label: 'OpenWrt / LuCI' },
  { value: 'zte', label: 'ZTE Fiber ONT' },
  { value: 'tplink', label: 'TP-Link / Mercusys' },
  { value: 'fiberhome', label: 'FiberHome ONT' },
  { value: 'asus', label: 'ASUS Router' },
  { value: 'universal', label: 'Standard Router (HTTP Login)' },
];

function cleanRouterTitle(raw: string): string {
  return String(raw || '')
    .replace(/\s*[-|–—]?\s*(login\s*(screen|page)?|home)$/i, '')
    .trim();
}

function formatDurationLabel(mins: number): string {
  if (mins < 60) return `${mins} min`;
  if (mins >= 1440) {
    const d = Math.floor(mins / 1440);
    const remH = Math.floor((mins % 1440) / 60);
    return remH > 0 ? `${d}d ${remH}h` : `${d} day${d === 1 ? '' : 's'}`;
  }
  if (mins % 60 === 0) return `${mins / 60} hr${mins === 60 ? '' : 's'}`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${h}h ${m}m`;
}

function escapeWifiQr(val: string): string {
  return String(val || '').replace(/([\\;,:"])/g, '\\$1');
}


function getRadioFieldSupport(
  radio: WifiRadio,
  activeNode: ManagedNode | null,
  isPrimaryGateway: boolean,
  primaryWifiFields?: WifiFieldCapabilities
): WifiFieldCapabilities {
  if (radio.supported_fields) return radio.supported_fields;
  if (isPrimaryGateway && primaryWifiFields) return primaryWifiFields;
  const drv = (activeNode?.driver || '').toLowerCase();
  if (drv === 'huawei' || drv === 'zte') {
    return { channel: true, width: true, txPower: true, hideSsid: true, wmm: true };
  }
  if (drv === 'tenda') {
    return { channel: true, width: true, txPower: false, hideSsid: true, wmm: true };
  }
  if (drv === 'openwrt') {
    return { channel: false, width: false, txPower: false, hideSsid: true, wmm: false };
  }
  return { channel: false, width: false, txPower: false, hideSsid: false, wmm: false };
}

interface ManagedRadioItem {
  key: string;
  node: ManagedNode | null;
  nodeHost: string;
  nodeTitle: string;
  isPrimary: boolean;
  radio: WifiRadio;
}

const emptyNodes: ManagedNode[] = [];

export const WifiBoostView: React.FC<Props> = ({ initialNode, results, setResults, data, telemetry, onRefresh, notify }) => {
  const nodes = data.nodes ?? emptyNodes;
  const guestPasses: GuestPass[] = data.guestPasses || [];
  const [subTab, setSubTab] = useState<WifiSubTab>('settings');
  const [selectedNodeId, setSelectedNodeId] = useState<number | 'all'>(initialNode ?? 'all');
  const [radioItems, setRadioItems] = useState<ManagedRadioItem[]>([]);
  const dirtyRadioKeysRef = useRef<Set<string>>(new Set());
  const [showPass, setShowPass] = useState<Record<string, boolean>>({});
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [syncingRadios, setSyncingRadios] = useState(false);
  const [boosting, setBoosting] = useState(false);

  // Build unified SSID choices across Main Modem + ALL linked Routers & Extenders
  const gwNode = nodes.find(n => n.host === data.router.lan_ip) ?? null;
  const ssidOptions = React.useMemo(() => {
    const options: {
      key: string;
      nodeId: number | null;
      nodeName: string;
      host: string;
      ssid: string;
      band: string;
      hasPassword: boolean;
      security: string;
    }[] = [];
    const seen = new Set<string>();
    const addNetworks = (node: ManagedNode | null, radios: WifiRadio[]) => {
      for (const radio of radios) {
        const key = (node?.id ?? 0) + '::' + radio.ssid;
        if (!radio.ssid || seen.has(key)) continue;
        seen.add(key);
        const hasPassword = Boolean(radio.password) && !/^(none|open|disable)$/i.test(radio.security || '');
        options.push({
          key,
          nodeId: node?.id ?? null,
          nodeName: cleanRouterTitle(node?.name || data.router.model || 'Main Modem'),
          host: node?.host || data.router.lan_ip,
          ssid: radio.ssid,
          band: radio.band || 'Wi-Fi',
          hasPassword,
          security: hasPassword ? 'QR Auto-Connect' : 'Open',
        });
      }
    };
    for (const node of nodes) {
      addNetworks(node, node === gwNode && data.wifiNetworks.length ? data.wifiNetworks : node.wifi_radios || []);
    }
    if (!gwNode) addNetworks(null, data.wifiNetworks);
    return options;
  }, [nodes, gwNode, data.wifiNetworks, data.router.lan_ip, data.router.model]);
  const nodesWithoutSsids = nodes.filter(
    (n) => (n.host === data.router.lan_ip ? data.wifiNetworks.length : (n.wifi_radios || []).length) === 0
  );

  // Guest Wi-Fi Code Generator state
  const [guestLabel, setGuestLabel] = useState('');
  const [selectedSsidKey, setSelectedSsidKey] = useState<string>(() => ssidOptions[0]?.key || '__custom__');
  const [customGuestSsid, setCustomGuestSsid] = useState('');
  const [guestMins, setGuestMins] = useState(60);
  const [guestCustomVal, setGuestCustomVal] = useState('45');
  const [guestCustomUnit, setGuestCustomUnit] = useState<'min' | 'hr' | 'day'>('min');
  const [guestUseCustom, setGuestUseCustom] = useState(false);
  const [guestCount, setGuestCount] = useState(1);
  const [guestDeviceId, setGuestDeviceId] = useState<number>(0);
  const [guestStartNow, setGuestStartNow] = useState(false);
  const [creatingGuest, setCreatingGuest] = useState(false);
  const [bindTargetByPass, setBindTargetByPass] = useState<Record<number, number>>({});
  const [qrPass, setQrPass] = useState<GuestPass | null>(null);
  const [qrMode, setQrMode] = useState<'wifi' | 'portal'>('wifi');
  const nowTs = useGuestClock(subTab === 'guests', data.approval?.clockOffset);

  // Fleet Discovery & Add Node
  const [discovering, setDiscovering] = useState(false);
  const [discovered, setDiscovered] = useState<DiscoveredRouterNode[]>([]);
  const [showAddNode, setShowAddNode] = useState(false);
  const [addingNode, setAddingNode] = useState(false);
  const [nodeForm, setNodeForm] = useState({
    id: 0,
    name: '',
    role: 'extender' as ManagedNode['role'],
    host: '',
    driver: 'auto',
    username: 'admin',
    password: '',
  });

  // One-Click Sync Wi-Fi Across Main Modem + Extender Routers
  const [fleetSsid, setFleetSsid] = useState('');
  const [fleetPass, setFleetPass] = useState('');
  const [showFleetPass, setShowFleetPass] = useState(false);
  const [extSuffix, setExtSuffix] = useState(false);
  const [selectedSyncIds, setSelectedSyncIds] = useState<number[]>([]);
  const [syncingFleet, setSyncingFleet] = useState(false);

  // Diagnostics
  const [pingHost, setPingHost] = useState('1.1.1.1');
  const [pinging, setPinging] = useState(false);
  const [pingOut, setPingOut] = useState<{
    ok: boolean;
    avgMs: number | null;
    minMs: number | null;
    maxMs: number | null;
    jitterMs: number | null;
    lossPct: number;
  } | null>(null);
  const [dnsTesting, setDnsTesting] = useState(false);
  const [dnsOut, setDnsOut] = useState<{ ok: boolean; domain: string; latencyMs: number; records: string[] } | null>(null);
  const [testingSpeed, setTestingSpeed] = useState(false);
  const [speedRes, setSpeedRes] = useState<SpeedTestResult | null>(data.router.last_speed_test);

  const isAllNodes = selectedNodeId === 'all';
  const activeNode = isAllNodes ? null : nodes.find((n) => n.id === selectedNodeId);
  const isPrimaryGateway = isAllNodes || activeNode?.host === data.router.lan_ip;

  const modemStatus = telemetry.modemStatus || data.modemStatus;
  const caps = modemStatus?.capabilities;
  const primaryConnected = Boolean(modemStatus?.huaweiAdminSession?.connected);
  const activeConnected = Boolean(isAllNodes ? primaryConnected : activeNode?.connected || (isPrimaryGateway && primaryConnected));
  const driverLabel = activeNode?.brand_label || modemStatus?.brandLabel || 'Router';
  const activeTitle = isAllNodes
    ? 'All Managed Wi-Fi Networks'
    : cleanRouterTitle(activeNode?.name || data.router.model || 'Wi-Fi Router');
  const activeHost = activeNode?.host || '';

  useEffect(() => {
    const built: ManagedRadioItem[] = [];
    const seen = new Set<string>();
    const targetNodes = [...(isAllNodes ? nodes : activeNode ? [activeNode] : [])].sort((a, b) => {
      const rank = (x: ManagedNode) => (x.host === data.router.lan_ip ? 0 : x.connected ? 1 : 2);
      return rank(a) - rank(b);
    });

    for (const n of targetNodes) {
      const nIsPrimary = n.host === data.router.lan_ip;
      const list = nIsPrimary && data.wifiNetworks.length > 0 ? data.wifiNetworks : n.wifi_radios || [];
      for (const r of list) {
        const inst = r.wlan_instance || r.id;
        const key = `${n.id}::${inst}`;
        if (seen.has(key)) continue;
        seen.add(key);
        built.push({
          key,
          node: n,
          nodeHost: n.host,
          nodeTitle: cleanRouterTitle(n.name),
          isPrimary: nIsPrimary,
          radio: r,
        });
      }
    }

    if (built.length === 0 && (isAllNodes || isPrimaryGateway) && data.wifiNetworks.length > 0) {
      for (const r of data.wifiNetworks) {
        const inst = r.wlan_instance || r.id;
        built.push({
          key: `primary::${inst}`,
          node: gwNode,
          nodeHost: data.router.lan_ip,
          nodeTitle: cleanRouterTitle(data.router.model || 'Main Modem'),
          isPrimary: true,
          radio: r,
        });
      }
    }
    setRadioItems((prev) => {
      const prevByKey = new Map(prev.map((item) => [item.key, item]));
      return built.map((item) => {
        if (dirtyRadioKeysRef.current.has(item.key)) {
          const existingItem = prevByKey.get(item.key);
          if (existingItem) return { ...item, radio: existingItem.radio };
        }
        return item;
      });
    });
  }, [isAllNodes, activeNode?.id, nodes, data.wifiNetworks, data.router.lan_ip, data.router.model, isPrimaryGateway]);

  useEffect(() => {
    if (selectedSsidKey !== '__custom__' && !ssidOptions.some(o => o.key === selectedSsidKey)) {
      setSelectedSsidKey(ssidOptions[0]?.key ?? '__custom__');
    }
  }, [ssidOptions, selectedSsidKey]);

  useEffect(() => {
    if (selectedNodeId !== 'all' && !activeNode) setSelectedNodeId('all');
    setSelectedSyncIds(prev => prev.some(id => !nodes.some(n => n.id === id))
      ? prev.filter(id => nodes.some(n => n.id === id))
      : prev);
  }, [nodes, selectedNodeId, activeNode]);

  const targets = nodes.filter((node) => selectedSyncIds.includes(node.id));
  const failures = results.filter((r) => !r.ok);
  const [syncError, setSyncError] = useState('');
  const outcome = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (results.length || syncError) outcome.current?.scrollIntoView({ block: 'center' });
  }, [results, syncError]);
  const [canRetry, setCanRetry] = useState(false);


  const updateLocalRadio = (key: string, patch: Partial<WifiRadio>) => {
    dirtyRadioKeysRef.current.add(key);
    setRadioItems((prev) => prev.map((item) => (item.key === key ? { ...item, radio: { ...item.radio, ...patch } } : item)));
  };

  const refreshActiveRadios = async () => {
    setSyncingRadios(true);
    try {
      dirtyRadioKeysRef.current.clear();
      if (!isAllNodes && activeNode && !isPrimaryGateway) {
        await api(`/nodes/${activeNode.id}/sync`, { method: 'POST' });
      } else {
        await api('/modem/sync', { method: 'POST', body: JSON.stringify({ fullSweep: false }) });
      }
      await onRefresh();
      notify(isAllNodes ? 'Refreshed live Wi-Fi settings from all routers & extenders.' : `Refreshed live Wi-Fi settings from ${activeTitle}.`, 'success');
    } catch (e) {
      notify((e as Error).message, 'error');
    } finally {
      setSyncingRadios(false);
    }
  };

  const applyRadioToNode = async (item: ManagedRadioItem) => {
    const { radio, node, isPrimary, key } = item;
    const inst = radio.wlan_instance || radio.id;
    if (!window.confirm('Apply Wi-Fi changes to ' + item.nodeTitle + ' (' + item.nodeHost + ')? Devices may need to reconnect.')) return;
    setSavingKey(key);
    try {
      const endpoint = node && !isPrimary ? `/nodes/${node.id}/wifi` : `/wifi/${inst}`;
      const res = await api<{ hardwareApplied: boolean; hardwareMessage: string }>(endpoint, {
        method: 'PATCH',
        body: JSON.stringify({
          wlan_instance: inst,
          ssid: radio.ssid,
          password: radio.password,
          enabled: radio.enabled === 1,
          hidden: radio.hidden === 1,
          channel: radio.channel,
          width_mhz: radio.width_mhz,
          tx_power_pct: radio.tx_power_pct,
          wmm_enabled: radio.wmm_enabled === 1,
        }),
      });
      if (res.hardwareApplied) dirtyRadioKeysRef.current.delete(key);
      await onRefresh();
      notify(res.hardwareMessage, res.hardwareApplied ? 'success' : 'info');
    } catch (e) {
      notify((e as Error).message, 'error');
    } finally {
      setSavingKey(null);
    }
  };

  const rebootNode = async (node: ManagedNode) => {
    const cleanName = cleanRouterTitle(node.name);
    if (!window.confirm(`Reboot "${cleanName}" (${node.host}) now? Connected devices will briefly reconnect.`)) return;
    try {
      const res = await api<{ message: string; hardwareApplied: boolean }>(`/nodes/${node.id}/reboot`, { method: 'POST' });
      notify(res.message, res.hardwareApplied ? 'success' : 'info');
    } catch (e) {
      notify((e as Error).message, 'error');
    }
  };

  // ---- Guest Wi-Fi Code Handlers ----
  const activeSsidOption = ssidOptions.find((o) => o.key === selectedSsidKey) || null;

  const createGuestCode = async (e: React.FormEvent) => {
    e.preventDefault();
    const unitMult = guestCustomUnit === 'day' ? 1440 : guestCustomUnit === 'hr' ? 60 : 1;
    const effectiveMins = guestUseCustom
      ? Math.max(1, Math.min(43200, Math.round(Number(guestCustomVal || 30) * unitMult)))
      : guestMins;

    const targetSsid =
      selectedSsidKey === '__custom__'
        ? customGuestSsid.trim()
        : activeSsidOption?.ssid || '';
    if (!targetSsid) {
      notify('Choose a Wi-Fi network or enter a custom Wi-Fi name.', 'error');
      return;
    }
    const targetNodeId = selectedSsidKey === '__custom__' ? null : activeSsidOption?.nodeId ?? null;

    setCreatingGuest(true);
    try {
      const res = await api<{ created: GuestPass[] }>('/guest-passes', {
        method: 'POST',
        body: JSON.stringify({
          label: guestLabel.trim() || 'Guest',
          node_id: targetNodeId,
          ssid: targetSsid,
          code_only: true,
          count: guestDeviceId > 0 ? 1 : guestCount,
          duration_minutes: effectiveMins,
          device_id: guestDeviceId || null,
          start_now: guestStartNow || guestDeviceId > 0,
        }),
      });
      setGuestLabel('');
      setGuestDeviceId(0);
      setGuestCount(1);
      await onRefresh();
      const first = res.created?.[0];
      if (first && res.created.length === 1) {
        setQrMode(data.approval?.enabled ? 'portal' : 'wifi');
        setQrPass(first);
      }
      notify(
        res.created && res.created.length > 1
          ? `Generated ${res.created.length} Guest Passes for ${targetSsid} (${formatDurationLabel(effectiveMins)})`
          : first
          ? `Created Guest Pass ${first.code} for ${first.ssid} (${formatDurationLabel(first.duration_minutes)})`
          : 'Guest access code created!',
        'success'
      );
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setCreatingGuest(false);
    }
  };

  const activateGuestPass = async (p: GuestPass) => {
    const devId = bindTargetByPass[p.id] || p.device_id || null;
    try {
      await api(`/guest-passes/${p.id}/activate`, {
        method: 'POST',
        body: JSON.stringify({ device_id: devId }),
      });
      await onRefresh();
      notify(`Activated timer for ${p.code} (${formatDurationLabel(p.duration_minutes)}).`, 'success');
    } catch (err) {
      notify((err as Error).message, 'error');
    }
  };

  const extendPassTime = async (p: GuestPass, minutes: number) => {
    try {
      await api(`/guest-passes/${p.id}/extend`, {
        method: 'POST',
        body: JSON.stringify({ minutes }),
      });
      await onRefresh();
      notify(`Added +${formatDurationLabel(minutes)} to ${p.code}.`, 'success');
    } catch (err) {
      notify((err as Error).message, 'error');
    }
  };

  const revokePassNow = async (p: GuestPass) => {
    try {
      const res = await api<{ hardwareMessage?: string }>(`/guest-passes/${p.id}/revoke`, { method: 'POST' });
      await onRefresh();
      notify(res.hardwareMessage || `Ended guest code ${p.code}.`, 'info');
    } catch (err) {
      notify((err as Error).message, 'error');
    }
  };

  const removeGuestPass = async (p: GuestPass) => {
    try {
      await api(`/guest-passes/${p.id}`, { method: 'DELETE' });
      await onRefresh();
      notify(`Removed guest code ${p.code}.`, 'info');
    } catch (err) {
      notify((err as Error).message, 'error');
    }
  };

  const getPortalUrl = (code?: string) => {
    if (typeof window !== 'undefined' && window.location.protocol.startsWith('http') && data.router.local_pc_ip) {
      const base = (data.approval?.portal && data.approval.portalOrigin) || 'http://' + data.router.local_pc_ip + ':4000';
      return base + '/guest' + (code ? '#code=' + encodeURIComponent(code) : '');
    }
    return '';
  };

  const openQrPassModal = (p: GuestPass) => {
    setQrMode(data.approval?.enabled ? 'portal' : 'wifi');
    setQrPass(p);
  };

  const copyGuestShare = async (p: GuestPass) => {
    const basePortal = getPortalUrl(p.code);
    const lines = [
      `OneWiFi Guest Pass (${formatDurationLabel(p.duration_minutes)})`,
      `Access Code: ${p.code}`,
      `Wi-Fi Network: ${p.ssid}${p.node_name ? ` (${cleanRouterTitle(p.node_name)})` : ''}`,
      basePortal ? `Unlock Timer Link: ${basePortal}` : 'Scan the QR code to connect directly to this Wi-Fi.',
    ].filter(Boolean);
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      notify(`Copied Guest Pass ${p.code} for ${p.ssid}!`, 'success');
    } catch {
      notify(`Code: ${p.code} • Wi-Fi: ${p.ssid}`, 'info');
    }
  };

  // ---- Fleet & Diagnostics Handlers ----
  const discoverNodes = async () => {
    setDiscovering(true);
    try {
      const r = await api<{ discovered: DiscoveredRouterNode[] }>('/nodes/discover', { method: 'POST' });
      setDiscovered(r.discovered || []);
      await onRefresh();
      notify(
        r.discovered?.length
          ? `Found ${r.discovered.length} additional router/modem(s) on your network!`
          : 'Scan complete — no extra routers found on standard IPs (you can add any extender IP manually).',
        r.discovered?.length ? 'success' : 'info'
      );
    } catch (e) {
      notify((e as Error).message, 'error');
    } finally {
      setDiscovering(false);
    }
  };

  const openAddNodeModal = (prefill?: Partial<typeof nodeForm>) => {
    setNodeForm({
      id: prefill?.id || 0,
      name: prefill?.name ? cleanRouterTitle(prefill.name) : '',
      role: prefill?.role || 'extender',
      host: prefill?.host || '',
      driver: prefill?.driver || 'auto',
      username: prefill?.username || 'admin',
      password: '',
    });
    setShowAddNode(true);
  };

  useEffect(() => {
    const node = nodes.find((n) => n.id === initialNode);
    if (node && !node.connected) openAddNodeModal(node);
  }, [initialNode]);

  const submitNode = async (e: React.FormEvent) => {
    e.preventDefault();
    setAddingNode(true);
    try {
      const res = await api<{ ok: boolean; node: ManagedNode; message: string }>('/nodes', {
        method: 'POST',
        body: JSON.stringify(nodeForm),
      });
      setShowAddNode(false);
      await onRefresh();
      if (res.node?.id) { setSelectedNodeId(res.node.id); setSubTab('settings'); }
      notify(res.message || `Linked ${nodeForm.name || nodeForm.host}`, 'success');
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setAddingNode(false);
    }
  };

  const syncSingleNode = async (node: ManagedNode) => {
    try {
      const r = await api<{ ok: boolean; message: string }>(`/nodes/${node.id}/sync`, { method: 'POST' });
      await onRefresh();
      notify(r.message || `Synced ${cleanRouterTitle(node.name)}`, r.ok ? 'success' : 'info');
    } catch (e) {
      notify((e as Error).message, 'error');
    }
  };

  const removeNode = async (node: ManagedNode) => {
    if (!window.confirm(`Remove "${cleanRouterTitle(node.name)}" (${node.host}) from your routers?`)) return;
    try {
      await api(`/nodes/${node.id}`, { method: 'DELETE' });
      await onRefresh();
      notify(`Removed ${cleanRouterTitle(node.name)}.`, 'info');
    } catch (e) {
      notify((e as Error).message, 'error');
    }
  };

  const pushFleetWifi = async (retry = false) => {
    if (syncingFleet) return;
    const chosen = retry ? nodes.filter(n => failures.some(r => r.nodeId === n.id && r.host === n.host)) : targets;
    if (!chosen.length || (!retry && chosen.length !== selectedSyncIds.length) || (retry && chosen.length !== failures.length)) {
      setSyncError('Review the selected routers before updating.');
      return;
    }
    if (!fleetSsid.trim() && !fleetPass) return setSyncError('Enter a new Wi-Fi name or password.');
    if (fleetPass && fleetPass.length < 8) return setSyncError('Use at least 8 characters for the Wi-Fi password.');
    const names = chosen.map(n => cleanRouterTitle(n.name) + ' (' + n.host + ')').join('\n');
    if (!window.confirm('Apply Wi-Fi settings to these routers?\n\n' + names + '\n\nConnected devices may need to reconnect.')) return;
    setSyncingFleet(true);
    setSyncError('');
    try {
      const res = await api<{ results: SyncResult[] }>(
        '/nodes/sync-wifi',
        {
          method: 'POST',
          body: JSON.stringify({
            nodeIds: chosen.map(n => n.id),
            ssid: fleetSsid.trim(),
            password: fleetPass,
            appendExtenderSuffix: extSuffix,
          }),
        }
      );
      if (res.results.length !== chosen.length || !chosen.every(n => res.results.some(r => r.nodeId === n.id && r.host === n.host))) {
        throw new Error('The returned router list did not match the selection.');
      }
      const next = retry ? results.map(old => res.results.find(r => r.nodeId === old.nodeId) ?? old) : res.results;
      setResults(next);
      setCanRetry(next.some(r => !r.ok));
      if (next.every(r => r.ok)) {
        setFleetSsid('');
        setFleetPass('');
        setShowFleetPass(false);
      }
      await onRefresh();
    } catch (err) {
      setSyncError('Update could not be confirmed. Check your routers. ' + (err as Error).message);
    } finally {
      setSyncingFleet(false);
    }
  };

  const toggleBoost = async () => {
    setBoosting(true);
    try {
      const res = await api<{ hardwareApplied: boolean; hardwareMessage: string }>('/boost/toggle', {
        method: 'POST',
        body: JSON.stringify({ enabled: !data.qos.gaming_boost_enabled }),
      });
      await onRefresh();
      notify(res.hardwareMessage, res.hardwareApplied ? 'success' : 'info');
    } catch (e) {
      notify((e as Error).message, 'error');
    } finally {
      setBoosting(false);
    }
  };

  const runPing = async (e: React.FormEvent) => {
    e.preventDefault();
    setPinging(true);
    try {
      const r = await api<typeof pingOut>('/tools/ping', { method: 'POST', body: JSON.stringify({ host: pingHost, count: 4 }) });
      setPingOut(r);
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setPinging(false);
    }
  };

  const runDnsTest = async () => {
    setDnsTesting(true);
    try {
      const r = await api<typeof dnsOut>('/tools/dns-test', { method: 'POST', body: JSON.stringify({ domain: 'cloudflare.com' }) });
      setDnsOut(r);
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setDnsTesting(false);
    }
  };

  const runSpeedTest = async () => {
    setTestingSpeed(true);
    try {
      const res = await api<SpeedTestResult>('/tools/speed-test', { method: 'POST' });
      setSpeedRes(res);
      await onRefresh();
      notify(`Real Speed: ↓${res.measuredDownMbps} / ↑${res.measuredUpMbps} Mbps`, 'success');
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setTestingSpeed(false);
    }
  };

  const activePassCount = guestPasses.filter((g) => g.status === 'active').length;

  return (
    <div className="space-y-5 sm:space-y-6">
      {/* 360px-safe Segmented Category Switcher with Guest Codes Tab */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="bg-[#09090d] border border-[#1d1d25] p-1 rounded-2xl grid grid-cols-4 sm:inline-flex gap-1 w-full sm:w-auto">
          <button
            type="button"
            aria-pressed={subTab === 'settings'}
            onClick={() => setSubTab('settings')}
            className={`min-h-[44px] inline-flex items-center justify-center gap-1.5 sm:gap-2 px-1 sm:px-4 py-2 rounded-xl text-xs sm:text-sm font-medium transition min-w-0 ${
              subTab === 'settings' ? 'bg-[var(--signal-surface)] text-[var(--signal)] font-semibold' : 'text-zinc-400 hover:text-zinc-100 hover:bg-[#121218]'
            }`}
          >
            <Sliders className="w-4 h-4 hidden sm:inline shrink-0" />
            <span className="truncate">Wi-Fi</span>
          </button>
          <button
            type="button"
            aria-pressed={subTab === 'guests'}
            onClick={() => setSubTab('guests')}
            className={`min-h-[44px] inline-flex items-center justify-center gap-1 sm:gap-2 px-1 sm:px-4 py-2 rounded-xl text-xs sm:text-sm font-medium transition min-w-0 ${
              subTab === 'guests' ? 'bg-[var(--signal-surface)] text-[var(--signal)] font-semibold' : 'text-zinc-400 hover:text-zinc-100 hover:bg-[#121218]'
            }`}
          >
            <Ticket className="w-4 h-4 hidden sm:inline shrink-0" />
            <span className="sm:hidden truncate">Guests</span>
            <span className="hidden sm:inline">Guest Codes</span>
            {activePassCount > 0 && (
              <span
                className={`text-[10px] sm:text-[11px] font-mono px-1 sm:px-1.5 py-0.5 rounded-md shrink-0 tabular-nums ${
                  subTab === 'guests' ? 'bg-zinc-900 text-white' : 'bg-[#16161f] text-zinc-300'
                }`}
              >
                {activePassCount}
              </span>
            )}
          </button>
          <button
            type="button"
            aria-pressed={subTab === 'fleet'}
            onClick={() => setSubTab('fleet')}
            className={`min-h-[44px] inline-flex items-center justify-center gap-1.5 sm:gap-2 px-1 sm:px-4 py-2 rounded-xl text-xs sm:text-sm font-medium transition min-w-0 ${
              subTab === 'fleet' ? 'bg-[var(--signal-surface)] text-[var(--signal)] font-semibold' : 'text-zinc-400 hover:text-zinc-100 hover:bg-[#121218]'
            }`}
          >
            <Network className="w-4 h-4 hidden sm:inline shrink-0" />
            <span className="truncate">Routers</span>
            {nodes.length > 1 && (
              <span
                className={`text-[11px] font-mono px-1.5 py-0.5 rounded-md shrink-0 tabular-nums hidden sm:inline ${
                  subTab === 'fleet' ? 'bg-zinc-900 text-white' : 'bg-[#16161f] text-zinc-300'
                }`}
              >
                {nodes.length}
              </span>
            )}
          </button>
          <button
            type="button"
            aria-pressed={subTab === 'diagnostics'}
            onClick={() => setSubTab('diagnostics')}
            className={`min-h-[44px] inline-flex items-center justify-center gap-1.5 sm:gap-2 px-1 sm:px-4 py-2 rounded-xl text-xs sm:text-sm font-medium transition min-w-0 ${
              subTab === 'diagnostics' ? 'bg-[var(--signal-surface)] text-[var(--signal)] font-semibold' : 'text-zinc-400 hover:text-zinc-100 hover:bg-[#121218]'
            }`}
          >
            <Activity className="w-4 h-4 hidden sm:inline shrink-0" />
            <span className="truncate">Speed</span>
          </button>
        </div>

        {subTab === 'settings' && (
          <div className="flex items-center gap-2">
            <button onClick={refreshActiveRadios} disabled={syncingRadios} className="btn-onyx-secondary flex-1 sm:flex-none">
              <RefreshCw className={`w-4 h-4 ${syncingRadios ? 'animate-spin' : ''}`} />
              {syncingRadios ? 'Syncing...' : 'Refresh'}
            </button>
            {activeNode && !activeConnected && (
              <button
                onClick={() =>
                  openAddNodeModal({
                    id: activeNode.id,
                    name: activeNode.name,
                    role: activeNode.role,
                    host: activeNode.host,
                    driver: activeNode.driver,
                    username: activeNode.username || 'admin',
                  })
                }
                className="btn-onyx-primary flex-1 sm:flex-none"
              >
                Sign In
              </button>
            )}
          </div>
        )}
      </div>

      {/* CATEGORY 1: WI-FI SETTINGS */}
      {subTab === 'settings' && (
        <div className="space-y-4 sm:space-y-5">
          {nodes.length > 1 && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                aria-pressed={isAllNodes}
                onClick={() => setSelectedNodeId('all')}
                className={`min-h-[44px] inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-sm border whitespace-nowrap shrink-0 transition active:scale-[0.98] ${
                  isAllNodes
                    ? 'bg-[var(--signal-surface)] border-teal-800 text-[var(--signal)] font-semibold'
                    : 'bg-[#0b0b0e] border-[#22222c] text-zinc-300 hover:text-white'
                }`}
              >
                <span>All Routers</span>
                <span
                  className={`text-xs font-mono px-1.5 py-0.5 rounded-md ${
                    isAllNodes ? 'bg-zinc-900 text-white' : 'bg-[#16161f] text-zinc-300'
                  }`}
                >
                  {nodes.length}
                </span>
              </button>
              {nodes.map((n) => {
                const selected = !isAllNodes && activeNode?.id === n.id;
                return (
                  <button
                    key={n.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setSelectedNodeId(n.id)}
                    className={`min-h-[44px] inline-flex w-full sm:w-auto min-w-0 max-w-full items-center gap-2 px-3.5 py-2 rounded-xl text-sm border transition active:scale-[0.98] ${
                      selected
                        ? 'bg-[var(--signal-surface)] border-teal-800 text-[var(--signal)] font-semibold'
                        : 'bg-[#0b0b0e] border-[#22222c] text-zinc-400 hover:text-zinc-100'
                    }`}
                  >
                    <span className={`w-2 h-2 rounded-full ${n.connected ? 'bg-emerald-500' : 'bg-amber-500'}`} />
                    <span className="truncate">{cleanRouterTitle(n.name)}</span>
                    <span className="ml-auto shrink-0 text-xs font-mono text-zinc-300">{n.host}</span>
                  </button>
                );
              })}
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5">
            <div className="min-w-0">
              <h2 className="text-lg sm:text-xl font-bold text-white break-words leading-snug">{activeTitle}</h2>
              <p className="text-xs sm:text-sm text-zinc-400 mt-0.5">
                {isAllNodes ? (
                  <>
                    Unified live Wi-Fi controls across{' '}
                    <span className="font-mono text-zinc-200">{nodes.map((n) => n.host).join(' & ')}</span>
                  </>
                ) : (
                  <>
                    {activeConnected ? 'Wi-Fi settings for' : 'Sign in to manage'} <span className="font-mono text-zinc-200">{activeHost}</span> ({driverLabel})
                  </>
                )}
              </p>
            </div>
            {activeHost && (
              <a
                href={`http://${activeHost}`}
                target="_blank"
                rel="noreferrer"
                className="min-h-[38px] text-xs font-mono text-zinc-400 hover:text-zinc-100 inline-flex items-center gap-1.5 shrink-0 w-fit"
              >
                http://{activeHost} <ExternalLink className="w-3.5 h-3.5" />
              </a>
            )}
          </div>

          {radioItems.length > 0 ? (
            <div className={radioItems.length === 1 ? 'max-w-2xl' : 'grid grid-cols-1 lg:grid-cols-2 gap-4'}>
              {radioItems.map((item) => {
                const { radio, node, nodeHost, nodeTitle, isPrimary, key } = item;
                const is5g = radio.band.includes('5');
                const channels = is5g ? CHANNELS_5 : CHANNELS_24;
                const isSaving = savingKey === key;
                const revealed = Boolean(showPass[key]);
                const fields = getRadioFieldSupport(radio, node, isPrimary, caps?.wifiFields);
                const selectCount = (fields.channel ? 1 : 0) + (fields.width ? 1 : 0) + (fields.txPower ? 1 : 0);
                const selectGridCls =
                  selectCount === 1
                    ? 'grid-cols-1'
                    : selectCount === 2
                    ? 'grid-cols-2'
                    : 'grid-cols-1 sm:grid-cols-3';

                return (
                  <div key={key} className="onyx-card p-4 sm:p-6 space-y-4 sm:space-y-5">
                    <div className="flex items-center justify-between gap-2.5">
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-11 h-11 rounded-xl bg-[#121218] border border-[#262632] flex items-center justify-center shrink-0">
                          <Wifi className={`w-5 h-5 ${radio.enabled ? 'text-white' : 'text-zinc-600'}`} />
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-base font-bold text-white truncate">{radio.band} Wi-Fi</span>
                            {nodes.length > 1 && (
                              <span
                                className={`text-[10px] font-mono px-2 py-0.5 rounded-md border shrink-0 ${
                                  isPrimary
                                    ? 'bg-[#14141c] border-[#2a2a36] text-zinc-200'
                                    : node?.connected
                                    ? 'bg-white text-zinc-950 border-white font-semibold'
                                    : 'bg-[#1a1308] border-amber-900/70 text-amber-300'
                                }`}
                              >
                                {isPrimary ? `MAIN • ${nodeHost}` : node?.connected ? `EXT • ${nodeHost}` : `OFFLINE • ${nodeHost}`}
                              </span>
                            )}
                          </div>
                          <div className="text-xs font-mono text-zinc-400 truncate mt-0.5">
                            {radio.ssid || `Radio #${radio.wlan_instance}`}
                            {nodes.length > 1 ? ` • ${nodeTitle}` : ''}
                          </div>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => updateLocalRadio(key, { enabled: radio.enabled ? 0 : 1 })}
                        className={`min-h-[44px] px-3.5 py-2 rounded-xl text-xs font-mono font-semibold border shrink-0 transition active:scale-[0.98] ${
                          radio.enabled
                            ? 'bg-emerald-950/35 border-emerald-800 text-emerald-400'
                            : 'bg-[#111116] border-[#25252e] text-zinc-400'
                        }`}
                      >
                        {radio.enabled ? 'WI-FI ON' : 'WI-FI OFF'}
                      </button>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                      <div>
                        <label htmlFor={"wi-fi-name-ssid-" + key} className="text-xs text-zinc-400 block mb-1.5">Wi-Fi name</label>
                        <input id={"wi-fi-name-ssid-" + key}
                          className="onyx-input"
                          value={radio.ssid}
                          onChange={(e) => updateLocalRadio(key, { ssid: e.target.value })}
                        />
                      </div>
                      <div>
                        <label htmlFor={"wi-fi-password-8-chars-" + key} className="text-xs text-zinc-400 block mb-1.5">Wi-Fi Password (8+ chars)</label>
                        <div className="relative">
                          <input id={"wi-fi-password-8-chars-" + key}
                            type={revealed ? 'text' : 'password'}
                            className="onyx-input pr-12 font-mono"
                            placeholder={radio.password ? '' : 'Enter new password'}
                            value={radio.password}
                            onChange={(e) => updateLocalRadio(key, { password: e.target.value })}
                          />
                          <button
                            type="button"
                            onClick={() => setShowPass((p) => ({ ...p, [key]: !revealed }))}
                            className="absolute right-1 top-1/2 -translate-y-1/2 w-11 h-11 inline-flex items-center justify-center rounded-lg text-zinc-400 hover:text-zinc-100"
                            aria-label={revealed ? 'Hide password' : 'Show password'}
                          >
                            {revealed ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                          </button>
                        </div>
                      </div>
                    </div>

                    {selectCount > 0 && (
                      <div className={`grid ${selectGridCls} gap-3`}>
                        {fields.channel && (
                          <div>
                            <label htmlFor={"channel-" + key} className="text-xs text-zinc-400 block mb-1.5">Channel</label>
                            <select id={"channel-" + key}
                              className="onyx-input font-mono"
                              value={radio.channel}
                              onChange={(e) => updateLocalRadio(key, { channel: Number(e.target.value) })}
                            >
                              {channels.map((c) => (
                                <option key={c} value={c}>
                                  {c === 0 ? 'Auto' : `Ch ${c}`}
                                </option>
                              ))}
                            </select>
                          </div>
                        )}
                        {fields.width && (
                          <div>
                            <label htmlFor={"channel-width-" + key} className="text-xs text-zinc-400 block mb-1.5">Channel Width</label>
                            <select id={"channel-width-" + key}
                              className="onyx-input font-mono"
                              value={radio.width_mhz}
                              onChange={(e) => updateLocalRadio(key, { width_mhz: e.target.value })}
                            >
                              <option value="Auto">Auto</option>
                              <option value="20">20 MHz</option>
                              <option value="40">40 MHz</option>
                              {is5g && <option value="80">80 MHz</option>}
                              {is5g && <option value="160">160 MHz</option>}
                            </select>
                          </div>
                        )}
                        {fields.txPower && (
                          <div>
                            <label htmlFor={"tx-power-" + key} className="text-xs text-zinc-400 block mb-1.5">Wi-Fi signal power</label>
                            <select id={"tx-power-" + key}
                              className="onyx-input font-mono"
                              value={radio.tx_power_pct}
                              onChange={(e) => updateLocalRadio(key, { tx_power_pct: Number(e.target.value) })}
                            >
                              <option value={100}>100% (Max)</option>
                              <option value={80}>80%</option>
                              <option value={60}>60%</option>
                              <option value={40}>40%</option>
                              <option value={20}>20%</option>
                            </select>
                          </div>
                        )}
                      </div>
                    )}

                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-3 border-t border-[#18181f]">
                      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm text-zinc-300">
                        {fields.hideSsid && (
                          <label className="min-h-[44px] inline-flex items-center gap-2.5 cursor-pointer">
                            <input
                              type="checkbox"
                              className="w-5 h-5"
                              checked={radio.hidden === 1}
                              onChange={(e) => updateLocalRadio(key, { hidden: e.target.checked ? 1 : 0 })}
                            />
                            Hide network name
                          </label>
                        )}
                        {fields.wmm && (
                          <label className="min-h-[44px] inline-flex items-center gap-2.5 cursor-pointer">
                            <input
                              type="checkbox"
                              className="w-5 h-5"
                              checked={radio.wmm_enabled === 1}
                              onChange={(e) => updateLocalRadio(key, { wmm_enabled: e.target.checked ? 1 : 0 })}
                            />
                            WMM Low-Ping
                          </label>
                        )}
                      </div>

                      <button
                        type="button"
                        disabled={isSaving}
                        onClick={() => applyRadioToNode(item)}
                        className="btn-onyx-primary w-full sm:w-auto"
                      >
                        <Save className="w-4 h-4" />
                        {isSaving ? 'Applying...' : 'Apply Changes'}
                      </button>
                    </div>

                    {!isPrimary && node && !node.connected && (
                      <div className="onyx-inset px-3 py-2 text-xs text-amber-300/90 flex items-center justify-between gap-2">
                        <span className="truncate">
                          {nodeHost} is unreachable on the current Wi-Fi — switch to its network or tap Refresh.
                        </span>
                        <button
                          type="button"
                          onClick={() => syncSingleNode(node)}
                          className="text-xs font-mono text-white hover:underline shrink-0"
                        >
                          Retry
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="onyx-card p-6 sm:p-8 text-center space-y-4 max-w-2xl">
              <div className="text-base font-bold text-zinc-100">
                {activeConnected ? 'Load Live Wi-Fi Settings' : 'Sign In to Manage Wi-Fi'}
              </div>
              <p className="text-sm text-zinc-400 max-w-md mx-auto leading-relaxed">
                {activeConnected
                  ? `Connected to ${activeTitle} (${activeHost}). Tap below to pull its live Wi-Fi name and password.`
                  : `Sign in with your router's admin password to edit the Wi-Fi network & password directly here.`}
              </p>
              <div className="flex flex-col sm:flex-row justify-center gap-2.5">
                {activeConnected ? (
                  <button onClick={refreshActiveRadios} disabled={syncingRadios} className="btn-onyx-primary">
                    <RefreshCw className={`w-4 h-4 ${syncingRadios ? 'animate-spin' : ''}`} />
                    {syncingRadios ? 'Loading...' : 'Load Wi-Fi Radios'}
                  </button>
                ) : activeNode ? (
                  <button
                    onClick={() =>
                      openAddNodeModal({
                        id: activeNode.id,
                        name: activeNode.name,
                        role: activeNode.role,
                        host: activeNode.host,
                        driver: activeNode.driver,
                        username: activeNode.username || 'admin',
                      })
                    }
                    className="btn-onyx-primary"
                  >
                    Sign In to {activeNode.host}
                  </button>
                ) : null}
                {activeHost && (
                  <a href={`http://${activeHost}`} target="_blank" rel="noreferrer" className="btn-onyx-secondary">
                    Open http://{activeHost} <ExternalLink className="w-4 h-4" />
                  </a>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* CATEGORY 2: GUEST WI-FI ACCESS CODES & MULTI-SSID QR PASSES */}
      {subTab === 'guests' && (
        <div className="space-y-5">
          {/* Generate Guest Access Code Card */}
          <form onSubmit={createGuestCode} className="onyx-card p-4 sm:p-6 space-y-4">
            <div className="flex items-start justify-between gap-2 flex-wrap">
              <div>
                <h2 className="text-lg font-bold text-white flex items-center gap-2.5">
                  <Ticket className="w-5 h-5 text-zinc-300 shrink-0" />
                  Generate Guest Access Code
                </h2>
                <p className="text-sm text-zinc-400 mt-0.5">
                  Choose which Wi-Fi network guests can connect to and set their custom time limit. The Wi-Fi QR contains your network credentials. The guest code controls the access timer.
                </p>
              </div>
              <span className="text-[11px] font-mono px-2.5 py-1 rounded-full border border-[#282834] bg-[#121218] text-zinc-200 shrink-0">
                QR &amp; CODE ACCESS
              </span>
            </div>

            {/* Choose Wi-Fi network Across All Linked Modems & Routers */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-zinc-400">Choose Wi-Fi network to Connect</span>
                <button
                  type="button"
                  onClick={() => openAddNodeModal({ role: 'router' })}
                  className="text-xs font-medium text-zinc-300 hover:text-white inline-flex items-center gap-1"
                >
                  <Plus className="w-3.5 h-3.5" /> Add Router
                </button>
              </div>

              {ssidOptions.length > 0 && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {ssidOptions.map((opt) => {
                    const selected = selectedSsidKey === opt.key;
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        onClick={() => setSelectedSsidKey(opt.key)}
                        className={`min-h-[54px] text-left rounded-xl px-3.5 py-2.5 border transition flex items-center justify-between gap-2.5 active:scale-[0.99] ${
                          selected
                            ? 'bg-white text-zinc-950 border-white'
                            : 'bg-[#070709] border-[#262632] text-zinc-200 hover:border-zinc-500'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <Wifi className={`w-4 h-4 shrink-0 ${selected ? 'text-zinc-950' : 'text-zinc-400'}`} />
                          <div className="min-w-0">
                            <div className={`text-sm font-mono font-bold truncate ${selected ? 'text-zinc-950' : 'text-white'}`}>
                              {opt.ssid}
                            </div>
                            <div className={`text-[11px] font-mono truncate ${selected ? 'text-zinc-700' : 'text-zinc-400'}`}>
                              {opt.band} • {opt.nodeName} ({opt.host})
                            </div>
                          </div>
                        </div>
                        <span
                          className={`text-[10px] font-mono px-2 py-0.5 rounded-md shrink-0 ${
                            selected
                              ? 'bg-zinc-900 text-white'
                              : opt.hasPassword
                              ? 'bg-[#14141d] text-zinc-300 border border-[#282836]'
                              : 'bg-emerald-950/40 text-emerald-400 border border-emerald-900/60'
                          }`}
                        >
                          {opt.security}
                        </span>
                      </button>
                    );
                  })}

                  <button
                    type="button"
                    onClick={() => setSelectedSsidKey('__custom__')}
                    className={`min-h-[54px] text-left rounded-xl px-3.5 py-2.5 border transition flex items-center gap-2.5 ${
                      selectedSsidKey === '__custom__'
                        ? 'bg-white text-zinc-950 border-white'
                        : 'bg-[#070709] border-dashed border-[#2c2c38] text-zinc-300 hover:border-zinc-500'
                    }`}
                  >
                    <Plus className="w-4 h-4 shrink-0" />
                    <div className="min-w-0">
                      <div className="text-sm font-semibold">Custom Wi-Fi network</div>
                      <div className={`text-[11px] ${selectedSsidKey === '__custom__' ? 'text-zinc-700' : 'text-zinc-400'}`}>
                        Type any Wi-Fi network name manually
                      </div>
                    </div>
                  </button>
                </div>
              )}

              {(selectedSsidKey === '__custom__' || ssidOptions.length === 0) && (
                <input aria-label="Guest Wi-Fi name"
                  required
                  className="onyx-input font-mono"
                  placeholder="Enter target Wi-Fi network (e.g. Guest_WiFi)"
                  value={customGuestSsid}
                  onChange={(e) => setCustomGuestSsid(e.target.value)}
                />
              )}

              {nodesWithoutSsids.length > 0 && (
                <div className="onyx-inset px-3.5 py-2.5 text-xs text-zinc-300 flex flex-wrap items-center justify-between gap-2">
                  <span>
                    More routers available ({nodesWithoutSsids.map((n) => `${cleanRouterTitle(n.name)} • ${n.host}`).join(', ')}) — sign in to show their networks here.
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      const n = nodesWithoutSsids[0];
                      openAddNodeModal({
                        id: n.id,
                        name: cleanRouterTitle(n.name),
                        role: n.role,
                        host: n.host,
                        driver: n.driver,
                        username: n.username || 'admin',
                      });
                    }}
                    className="btn-onyx-secondary px-3 text-xs shrink-0"
                  >
                    Sign In to {nodesWithoutSsids[0].host}
                  </button>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div>
                <label htmlFor="guest-name-label" className="text-xs text-zinc-400 block mb-1.5">Guest Name / Label</label>
                <input id="guest-name-label"
                  className="onyx-input"
                  placeholder="e.g. Visitor Phone, Table 2, Tenant"
                  value={guestLabel}
                  onChange={(e) => setGuestLabel(e.target.value)}
                />
              </div>
              <div>
                <label htmlFor="codes-to-generate" className="text-xs text-zinc-400 block mb-1.5">Codes to Generate</label>
                <select id="codes-to-generate"
                  className="onyx-input font-mono"
                  value={guestDeviceId > 0 ? 1 : guestCount}
                  disabled={guestDeviceId > 0}
                  onChange={(e) => setGuestCount(Number(e.target.value))}
                >
                  {[1, 2, 3, 5].map((n) => (
                    <option key={n} value={n}>
                      {n} {n === 1 ? 'Code + QR Pass' : 'Codes + QR Passes'}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="space-y-2.5">
              <span className="text-xs text-zinc-400 block">Custom Usage Time Limit</span>
              <div className="grid grid-cols-3 sm:grid-cols-7 gap-2">
                {TIME_PRESETS.map((p) => {
                  const selected = !guestUseCustom && guestMins === p.mins;
                  return (
                    <button
                      key={p.mins}
                      type="button"
                      onClick={() => {
                        setGuestUseCustom(false);
                        setGuestMins(p.mins);
                      }}
                      className={`min-h-[44px] rounded-xl text-xs sm:text-sm font-mono border transition ${
                        selected
                          ? 'bg-white text-zinc-950 border-white font-semibold'
                          : 'bg-[#070709] border-[#262632] text-zinc-300 hover:border-zinc-500'
                      }`}
                    >
                      {p.label}
                    </button>
                  );
                })}
                <button
                  type="button"
                  onClick={() => setGuestUseCustom(true)}
                  className={`min-h-[44px] col-span-3 sm:col-span-1 rounded-xl text-xs sm:text-sm font-mono border transition ${
                    guestUseCustom
                      ? 'bg-white text-zinc-950 border-white font-semibold'
                      : 'bg-[#070709] border-[#262632] text-zinc-300 hover:border-zinc-500'
                  }`}
                >
                  Custom
                </button>
              </div>

              {guestUseCustom && (
                <div className="grid grid-cols-2 gap-2.5 pt-1">
                  <input aria-label="Guest access duration"
                    type="number"
                    min={1}
                    max={43200}
                    required
                    className="onyx-input font-mono"
                    value={guestCustomVal}
                    onChange={(e) => setGuestCustomVal(e.target.value)}
                    placeholder="Enter duration"
                  />
                  <select aria-label="Duration unit"
                    className="onyx-input"
                    value={guestCustomUnit}
                    onChange={(e) => setGuestCustomUnit(e.target.value as 'min' | 'hr' | 'day')}
                  >
                    <option value="min">Minutes</option>
                    <option value="hr">Hours</option>
                    <option value="day">Days</option>
                  </select>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="bind-to-connected-device-optional" className="text-xs text-zinc-400 block mb-1.5">Bind to Connected Device (Optional)</label>
                <select id="bind-to-connected-device-optional"
                  className="onyx-input"
                  value={guestDeviceId}
                  onChange={(e) => setGuestDeviceId(Number(e.target.value))}
                >
                  <option value={0}>Any guest (scan QR or enter code)</option>
                  {data.devices.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name} ({d.ip_address || d.mac_address})
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex items-end">
                <label className="min-h-[46px] w-full flex items-center justify-between gap-3 onyx-inset px-4 py-2.5 text-sm cursor-pointer">
                  <span className="text-zinc-200 text-xs sm:text-sm">Start countdown immediately</span>
                  <input
                    type="checkbox"
                    className="w-5 h-5"
                    checked={guestStartNow || guestDeviceId > 0}
                    disabled={guestDeviceId > 0}
                    onChange={(e) => setGuestStartNow(e.target.checked)}
                  />
                </label>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-[#18181f]">
              {data.router.local_pc_ip ? (
                <a
                  href={getPortalUrl()}
                  target="_blank"
                  rel="noreferrer"
                  className="text-xs font-mono text-zinc-400 hover:text-zinc-100 inline-flex items-center gap-1.5"
                >
                  Guest portal · {getPortalUrl()} <ExternalLink className="w-3.5 h-3.5" />
                </a>
              ) : (
                <span className="text-xs text-zinc-400">{data.approval?.enabled ? 'Joining Wi-Fi does not grant approval. Redeem the code in Devices if the guest cannot reach the portal.' : 'The QR code contains your Wi-Fi login. Share it only with guests you trust.'}</span>
              )}
              <button type="submit" disabled={creatingGuest} className="btn-onyx-primary w-full sm:w-auto">
                <QrCode className="w-4 h-4" />
                {creatingGuest
                  ? 'Generating...'
                  : guestCount > 1 && guestDeviceId === 0
                  ? `Generate ${guestCount} Codes & QR`
                  : 'Generate Code & QR'}
              </button>
            </div>
          </form>

          {/* Guest Codes List */}
          <div className="space-y-3">
            {guestPasses.map((p) => {
              const isActive = p.status === 'active' && (!p.expires_at || Date.parse(p.expires_at) > nowTs);
              const isExpired = p.status === 'expired' || (p.status === 'active' && p.expires_at !== null && Date.parse(p.expires_at) <= nowTs);
              const isCodeOnly = p.code_only !== false;
              return (
                <div key={p.id} className="onyx-card p-4 sm:p-5 space-y-3.5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-lg sm:text-xl font-bold font-mono tracking-wider text-white">{p.code}</span>
                        <span
                          className={`text-[11px] font-mono px-2.5 py-0.5 rounded-full border ${
                            isActive
                              ? 'border-emerald-800 bg-emerald-950/35 text-emerald-400'
                              : isExpired
                              ? 'border-red-900/70 bg-red-950/30 text-red-400'
                              : 'border-zinc-700 bg-[#14141b] text-zinc-300'
                          }`}
                        >
                          {isActive ? 'ACTIVE' : isExpired ? 'EXPIRED' : 'READY'}
                        </span>
                        {isCodeOnly && (
                          <span className="text-[10px] font-mono px-2 py-0.5 rounded-full border border-[#262632] bg-[#0e0e14] text-zinc-300">
                            CODE-ONLY
                          </span>
                        )}
                      </div>
                      <div className="text-xs sm:text-sm text-zinc-300 mt-1">
                        {p.label} • <span className="font-mono text-zinc-200">{p.ssid}</span> • {formatDurationLabel(p.duration_minutes)}
                        {p.node_name ? <span className="text-zinc-400"> • {cleanRouterTitle(p.node_name)}</span> : null}
                      </div>
                      {p.device_mac ? (
                        <div className="text-xs font-mono text-zinc-400 mt-0.5">
                          Device: {p.device_name || p.device_mac} ({p.device_mac})
                          {isActive ? ' • Auto-blocks Wi-Fi at 00:00' : ''}
                        </div>
                      ) : !isExpired ? (
                        <div className="text-xs text-zinc-400 mt-0.5">
                          {data.approval?.enabled ? 'Redeem the code or approve a device to grant access.' : 'Waiting for a device to join by QR code'}
                        </div>
                      ) : null}
                    </div>

                    <div className="text-right font-mono shrink-0 tabular-nums">
                      {isActive ? (
                        <>
                          <div className="text-[11px] text-zinc-400">Remaining</div>
                          <div className="text-base sm:text-lg font-bold text-emerald-400">
                            {formatCountdown(p.expires_at, nowTs)}
                          </div>
                        </>
                      ) : isExpired ? (
                        <div className="text-xs font-semibold text-red-400">
                          Expired
                        </div>
                      ) : (
                        <div className="text-xs text-zinc-400">{data.approval?.enabled ? 'Waiting for code' : 'Waiting for QR'}</div>
                      )}
                    </div>
                  </div>

                  {/* Bind or Activate Row for Ready Passes */}
                  {!isActive && !isExpired && (
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <select aria-label="Guest device"
                        className="onyx-input sm:col-span-2 text-xs sm:text-sm"
                        value={bindTargetByPass[p.id] ?? p.device_id ?? 0}
                        onChange={(e) =>
                          setBindTargetByPass((prev) => ({ ...prev, [p.id]: Number(e.target.value) }))
                        }
                      >
                        <option value={0}>Start timer without device bind</option>
                        {data.devices.map((d) => (
                          <option key={d.id} value={d.id}>
                            Assign to {d.name} ({d.ip_address || d.mac_address})
                          </option>
                        ))}
                      </select>
                      <button type="button" onClick={() => activateGuestPass(p)} className="btn-onyx-primary text-xs">
                        <Play className="w-3.5 h-3.5" /> Start Timer
                      </button>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2 pt-2.5 border-t border-[#18181f]">
                    <button type="button" onClick={() => openQrPassModal(p)} className="btn-onyx-secondary px-3 text-xs">
                      <QrCode className="w-3.5 h-3.5" /> Pass &amp; QR
                    </button>
                    <button type="button" onClick={() => copyGuestShare(p)} className="btn-onyx-secondary px-3 text-xs">
                      <Copy className="w-3.5 h-3.5" /> Copy Code
                    </button>
                    {!isExpired && (
                      <button type="button" onClick={() => extendPassTime(p, 30)} className="btn-onyx-secondary px-3 text-xs">
                        <Clock className="w-3.5 h-3.5" /> +30m
                      </button>
                    )}
                    {isExpired && (
                      <button type="button" onClick={() => extendPassTime(p, 60)} className="btn-onyx-secondary px-3 text-xs text-emerald-400">
                        <Play className="w-3.5 h-3.5" /> Re-Allow +1h
                      </button>
                    )}
                    {isActive && (
                      <button type="button" onClick={() => revokePassNow(p)} className="btn-onyx-danger px-3 text-xs">
                        <Ban className="w-3.5 h-3.5" /> End Now
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => removeGuestPass(p)}
                      className="btn-onyx-icon ml-auto text-zinc-400 hover:text-red-400"
                      title="Delete Guest Code"
                      aria-label={`Delete ${p.code}`}
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              );
            })}

            {guestPasses.length === 0 && (
              <div className="onyx-card py-10 px-4 text-center text-sm text-zinc-400">
                No guest access codes yet. Pick a Wi-Fi network and custom time limit above, then tap <strong className="text-white">Generate Code &amp; QR</strong>.
              </div>
            )}
          </div>
        </div>
      )}

      {/* CATEGORY 3: ROUTERS, EXTENDERS & MULTI-ROUTER WI-FI SYNC */}
      {subTab === 'fleet' && (
        <div className="space-y-5 sm:space-y-6">
          <div className="onyx-card p-4 sm:p-6 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-lg font-bold text-white flex items-center gap-2.5">
                  <Network className="w-5 h-5 text-zinc-300 shrink-0" />
                  Modem, Routers &amp; Extenders
                </h2>
                <p className="text-sm text-zinc-400 mt-0.5">
                  Link your Main Modem, LAN-connected routers, or standalone Extender Routers together.
                </p>
              </div>
              <div className="grid grid-cols-2 sm:flex gap-2">
                <button onClick={discoverNodes} disabled={discovering} className="btn-onyx-secondary px-3 sm:px-4 text-xs sm:text-sm">
                  <Search className={`w-4 h-4 shrink-0 ${discovering ? 'animate-spin' : ''}`} />
                  <span className="truncate">{discovering ? 'Scanning...' : 'Scan Routers'}</span>
                </button>
                <button onClick={() => openAddNodeModal()} className="btn-onyx-primary px-3 sm:px-4 text-xs sm:text-sm">
                  <Plus className="w-4 h-4 shrink-0" />
                  <span className="truncate">Add Router</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
              {nodes.map((n) => {
                const isSelected = activeNode?.id === n.id;
                const roleLabel =
                  n.role === 'main_modem'
                    ? 'MAIN MODEM'
                    : n.role === 'router'
                    ? 'ROUTER'
                    : 'EXTENDER';
                const cleanName = cleanRouterTitle(n.name);
                return (
                  <div
                    key={n.id}
                    className={`rounded-2xl p-4 border transition space-y-3 ${
                      isSelected ? 'bg-[#121218] border-white/50' : 'bg-[#070709] border-[#1f1f27]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${n.connected ? 'bg-emerald-500' : 'bg-amber-500'}`} />
                          <div className="text-base font-semibold text-white truncate">{cleanName}</div>
                        </div>
                        <div className="text-xs font-mono text-zinc-400 mt-1 truncate">
                          {n.host} • {n.brand_label}
                        </div>
                      </div>
                      <span className="text-[11px] font-mono px-2 py-0.5 rounded-lg bg-[#181820] border border-[#2a2a36] text-zinc-200 shrink-0">
                        {roleLabel}
                      </span>
                    </div>

                    {n.wifi_radios?.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {n.wifi_radios.map((w) => (
                          <span
                            key={`${n.id}-${w.wlan_instance}`}
                            className="text-xs font-mono px-2.5 py-1 rounded-lg bg-[#0d0d12] border border-[#22222c] text-zinc-200 truncate max-w-full"
                          >
                            {w.ssid}
                          </span>
                        ))}
                      </div>
                    )}

                    <div className="flex items-center gap-2 pt-2.5 border-t border-[#191922]">
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedNodeId(n.id);
                          setSubTab('settings');
                          window.scrollTo(0, 0);
                        }}
                        className="btn-onyx-primary flex-1 min-w-0 px-3 text-xs"
                      >
                        Edit Wi-Fi
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          openAddNodeModal({
                            id: n.id,
                            name: cleanName,
                            role: n.role,
                            host: n.host,
                            driver: n.driver,
                            username: n.username || 'admin',
                          })
                        }
                        className="btn-onyx-secondary px-3 text-xs"
                      >
                        {n.connected ? 'Login' : 'Sign In'}
                      </button>
                      <button
                        type="button"
                        onClick={() => syncSingleNode(n)}
                        className="btn-onyx-icon"
                        title="Sync Node"
                        aria-label={`Sync ${cleanName}`}
                      >
                        <RefreshCw className="w-4 h-4" />
                      </button>
                      {n.connected && (
                        <button
                          type="button"
                          onClick={() => rebootNode(n)}
                          className="btn-onyx-icon"
                          title={`Reboot ${cleanName}`}
                          aria-label={`Reboot ${cleanName}`}
                        >
                          <RotateCcw className="w-4 h-4" />
                        </button>
                      )}
                      {n.host !== data.router.lan_ip && (
                        <button
                          type="button"
                          onClick={() => removeNode(n)}
                          className="btn-onyx-icon text-zinc-400 hover:text-red-400"
                          title="Remove Node"
                          aria-label={`Remove ${cleanName}`}
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {discovered.filter((d) => !d.already_added).length > 0 && (
              <div className="onyx-inset p-4 space-y-2.5">
                <h3 className="text-sm font-semibold text-emerald-400">Discovered Routers Ready to Add</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {discovered
                    .filter((d) => !d.already_added)
                    .map((d) => (
                      <div
                        key={d.host}
                        className="flex items-center justify-between gap-3 bg-[#0c0c10] border border-[#22222c] rounded-xl px-3.5 py-3"
                      >
                        <div className="min-w-0">
                          <div className="text-sm font-semibold text-white truncate">{cleanRouterTitle(d.model)}</div>
                          <div className="text-xs font-mono text-zinc-400">
                            {d.host} • {d.brand_label}
                          </div>
                        </div>
                        <button
                          onClick={() =>
                            openAddNodeModal({
                              host: d.host,
                              name: cleanRouterTitle(d.model),
                              driver: d.driver,
                              role: d.suggested_role,
                            })
                          }
                          className="btn-onyx-primary px-3.5 text-xs shrink-0"
                        >
                          <Plus className="w-3.5 h-3.5" /> Add
                        </button>
                      </div>
                    ))}
                </div>
              </div>
            )}
          </div>

          <form onSubmit={e => { e.preventDefault(); void pushFleetWifi(); }} className="onyx-card p-4 sm:p-6 space-y-4">
            <fieldset disabled={syncingFleet} className="space-y-4 min-w-0" onChange={() => { setCanRetry(false); setSyncError(''); }}>
              <div>
                <h3 className="text-base sm:text-lg font-bold text-white flex items-center gap-2">
                  <Radio className="w-5 h-5 text-zinc-300 shrink-0" />
                  Update multiple routers
                </h3>
                <p className="text-sm text-zinc-400 mt-0.5">
                  Select the routers to update. Devices may disconnect when the Wi-Fi name or password changes.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label htmlFor="new-wi-fi-name-ssid-optional" className="text-xs text-zinc-400 block mb-1.5">New Wi-Fi name (optional)</label>
                  <input id="new-wi-fi-name-ssid-optional"
                    className="onyx-input"
                    placeholder="Leave blank to keep current names"
                    value={fleetSsid}
                    onChange={(e) => setFleetSsid(e.target.value)}
                  />
                </div>
                <div>
                  <label htmlFor="new-wi-fi-password-8-chars" className="text-xs text-zinc-400 block mb-1.5">New Wi-Fi Password (8+ chars)</label>
                  <div className="relative">
                    <input id="new-wi-fi-password-8-chars"
                      type={showFleetPass ? 'text' : 'password'}
                      className="onyx-input pr-12 font-mono"
                      placeholder="New shared password"
                      value={fleetPass}
                      onChange={(e) => setFleetPass(e.target.value)}
                    />
                    <button
                      type="button"
                      onClick={() => setShowFleetPass((v) => !v)}
                      className="absolute right-1 top-1/2 -translate-y-1/2 w-11 h-11 inline-flex items-center justify-center rounded-lg text-zinc-400 hover:text-white"
                      aria-label={showFleetPass ? 'Hide password' : 'Show password'}
                    >
                      {showFleetPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
              </div>

              {nodes.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  {nodes.map((n) => {
                    const checked = selectedSyncIds.includes(n.id);
                    return (
                      <label
                        key={n.id}
                        className={`min-h-[44px] inline-flex items-center gap-2.5 px-3.5 py-2 rounded-xl text-xs font-mono border cursor-pointer transition max-w-full ${
                          checked ? 'bg-[#14141c] border-white/50 text-white' : 'bg-[#070709] border-[#22222c] text-zinc-400'
                        }`}
                      >
                        <input
                          type="checkbox"
                          className="w-4 h-4 shrink-0"
                          checked={checked}
                          onChange={(e) =>
                            setSelectedSyncIds((prev) =>
                              e.target.checked ? [...new Set([...prev, n.id])] : prev.filter((id) => id !== n.id)
                            )
                          }
                        />
                        <span className="truncate">{cleanRouterTitle(n.name)}</span>
                        <span className="text-zinc-400 shrink-0">({n.host})</span>
                      </label>
                    );
                  })}
                </div>
              )}

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-[#18181f]">
                <label className="min-h-[44px] inline-flex items-center gap-2.5 text-sm text-zinc-300 cursor-pointer">
                  <input type="checkbox" className="w-5 h-5 shrink-0" checked={extSuffix} onChange={(e) => setExtSuffix(e.target.checked)} />
                  <span>
                    Append <span className="font-mono text-zinc-100">_EXT</span> to extender names
                  </span>
                </label>
                <button type="submit" disabled={syncingFleet || !targets.length} className="btn-onyx-primary w-full sm:w-auto">
                  <Send className="w-4 h-4" />
                  {syncingFleet ? 'Updating…' : !targets.length ? 'Select a router' : 'Update ' + targets.length + (targets.length === 1 ? ' router' : ' routers')}
                </button>
              </div>
            </fieldset>
            <div ref={outcome} className="space-y-3 empty:hidden">
              {syncError && <p role="alert" className="text-sm text-red-300 break-words">{syncError}</p>}
              {results.length > 0 && (
                <section role="status" className="border-t border-zinc-800 pt-4 space-y-3 text-sm">
                  <h4 className={failures.length === 0 ? 'text-emerald-300' : failures.length === results.length ? 'text-red-300' : 'text-amber-300'}>
                    Last update · {results.length - failures.length} of {results.length} routers fully updated
                  </h4>
                  {results.map(r => (
                    <div key={r.nodeId} className="break-words">
                      {cleanRouterTitle(r.name)} ({r.host}) · {r.ok ? 'Updated' : 'Incomplete'}
                      {!r.ok && <p className="text-amber-200 mt-1">{r.message || 'Check the router connection and try again.'}</p>}
                    </div>
                  ))}
                  <div className="flex gap-2 flex-wrap">
                    {canRetry && failures.length > 0 && <button type="button" disabled={syncingFleet} className="btn-onyx-secondary" onClick={() => void pushFleetWifi(true)}>Retry failed routers</button>}
                    <button type="button" className="btn-onyx-secondary" disabled={syncingFleet} onClick={() => setResults([])}>Dismiss</button>
                  </div>
                </section>
              )}
            </div>
          </form>
        </div>
      )}

      {/* CATEGORY 4: SPEED, PING & HARDWARE BOOST */}
      {subTab === 'diagnostics' && (
        <div className="space-y-4 sm:space-y-5">
          {caps?.wifiBoost && (
            <div className="onyx-card p-4 sm:p-6 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div className="space-y-1.5">
                <div className="flex items-center gap-2.5 flex-wrap">
                  <h3 className="text-base sm:text-lg font-bold text-white">Wi-Fi Boost &amp; Low-Ping Mode</h3>
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-xs font-mono border ${
                      data.qos.gaming_boost_enabled
                        ? 'border-emerald-800 text-emerald-400 bg-emerald-950/30'
                        : 'border-[#24242d] text-zinc-400'
                    }`}
                  >
                    {data.qos.gaming_boost_enabled ? 'BOOST ACTIVE' : 'STANDARD'}
                  </span>
                </div>
                <p className="text-sm text-zinc-400 max-w-xl">
                  Enables 100% Wi-Fi signal power, WMM gaming airtime priority, and anti-interference directly on your {driverLabel}.
                </p>
              </div>
              <button
                onClick={toggleBoost}
                disabled={boosting}
                className={`${data.qos.gaming_boost_enabled ? 'btn-onyx-primary' : 'btn-onyx-secondary'} w-full sm:w-auto`}
              >
                <Zap className="w-4 h-4" />
                {boosting ? 'Applying...' : data.qos.gaming_boost_enabled ? 'Low-Ping Boost: ON' : 'Activate Boost'}
              </button>
            </div>
          )}

          <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
            <div className="onyx-card p-4 sm:p-5 space-y-4">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <h3 className="text-base font-semibold text-white">Live Latency Monitor</h3>
                <span className="text-xs font-mono text-zinc-400 tabular-nums">
                  Loss {telemetry.wan.packetLossPct}% • Jit {telemetry.wan.jitterMs}ms
                </span>
              </div>
              <div className="grid grid-cols-3 gap-2 font-mono text-center tabular-nums">
                <div className="onyx-inset py-2.5 px-1.5">
                  <div className="text-[11px] text-zinc-400">Router</div>
                  <div className="text-sm sm:text-base font-bold text-white mt-0.5">{telemetry.wan.gatewayPingMs || '--'} ms</div>
                </div>
                <div className="onyx-inset py-2.5 px-1.5">
                  <div className="text-[11px] text-zinc-400">1.1.1.1</div>
                  <div className="text-sm sm:text-base font-bold text-emerald-400 mt-0.5">{telemetry.wan.pingMs || '--'} ms</div>
                </div>
                <div className="onyx-inset py-2.5 px-1.5">
                  <div className="text-[11px] text-zinc-400">8.8.8.8</div>
                  <div className="text-sm sm:text-base font-bold text-zinc-100 mt-0.5">{telemetry.wan.googlePingMs || '--'} ms</div>
                </div>
              </div>
              <PingChart history={telemetry.history} />
            </div>

            <div className="onyx-card p-4 sm:p-5 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <h3 className="text-base font-semibold text-white flex items-center gap-2">
                  <Activity className="w-4 h-4 text-zinc-300 shrink-0" />
                  Speed, Ping &amp; DNS Tools
                </h3>
                <div className="grid grid-cols-2 sm:flex items-center gap-2">
                  <button onClick={runDnsTest} disabled={dnsTesting} className="btn-onyx-secondary px-3 text-xs">
                    <Globe className="w-4 h-4 shrink-0" /> {dnsTesting ? 'Testing...' : 'DNS Test'}
                  </button>
                  <button onClick={runSpeedTest} disabled={testingSpeed} className="btn-onyx-primary px-3 text-xs">
                    <Gauge className={`w-4 h-4 shrink-0 ${testingSpeed ? 'animate-spin' : ''}`} />
                    {testingSpeed ? 'Testing...' : 'Speed Test'}
                  </button>
                </div>
              </div>

              <form onSubmit={runPing} className="flex gap-2">
                <input aria-label="Ping address"
                  className="onyx-input font-mono flex-1 min-w-0"
                  value={pingHost}
                  onChange={(e) => setPingHost(e.target.value)}
                  placeholder="IP or host (e.g. 1.1.1.1)"
                />
                <button type="submit" disabled={pinging} className="btn-onyx-secondary shrink-0">
                  {pinging ? '...' : 'Ping'}
                </button>
              </form>

              {pingOut && (
                <div className="onyx-inset p-3.5 font-mono text-xs sm:text-sm flex flex-wrap gap-x-4 gap-y-1.5 tabular-nums">
                  <span className={pingOut.ok ? 'text-emerald-400 font-bold' : 'text-red-400'}>
                    {pingOut.ok ? `Avg ${pingOut.avgMs} ms` : 'Unreachable'}
                  </span>
                  {pingOut.minMs != null && (
                    <span className="text-zinc-300">
                      Min {pingOut.minMs} / Max {pingOut.maxMs}
                    </span>
                  )}
                  {pingOut.jitterMs != null && <span className="text-zinc-200">Jit {pingOut.jitterMs}ms</span>}
                  <span className="text-zinc-400">Loss {pingOut.lossPct}%</span>
                </div>
              )}

              {dnsOut && (
                <div className="onyx-inset p-3.5 font-mono text-xs sm:text-sm flex flex-wrap items-center justify-between gap-2 tabular-nums">
                  <span className="text-zinc-200 truncate">DNS {dnsOut.domain}</span>
                  <span className={dnsOut.ok ? 'text-emerald-400 font-bold' : 'text-red-400'}>
                    {dnsOut.ok ? `${dnsOut.latencyMs} ms` : 'Failed'}
                  </span>
                </div>
              )}

              {speedRes && (
                <div className="onyx-inset p-4 space-y-2.5">
                  <h4 className="text-xs font-medium text-zinc-300">Real Speed &amp; Bufferbloat</h4>
                  <div className="grid grid-cols-3 gap-2 font-mono tabular-nums">
                    <div className="min-w-0">
                      <div className="text-zinc-400 text-[11px]">Down</div>
                      <div className="text-sm sm:text-base font-bold text-white truncate">{speedRes.measuredDownMbps}M</div>
                    </div>
                    <div className="min-w-0">
                      <div className="text-zinc-400 text-[11px]">Up</div>
                      <div className="text-sm sm:text-base font-bold text-zinc-100 truncate">{speedRes.measuredUpMbps}M</div>
                    </div>
                    <div className="min-w-0">
                      <div className="text-zinc-400 text-[11px]">Bloat</div>
                      <div className="text-sm sm:text-base font-bold text-emerald-400 truncate">
                        {speedRes.bufferbloatGrade} (+{Math.round(speedRes.bufferbloatAddedMs)})
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Add / Edit Router or Extender Node Modal */}
      {showAddNode && (
        <Sheet title="Router settings" onDismiss={() => setShowAddNode(false)}>
          <form onSubmit={submitNode} className="onyx-modal-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="sm:hidden w-10 h-1 rounded-full bg-zinc-700 mx-auto mb-1" />
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-base font-bold text-white">
                {nodeForm.id ? 'Connect / Update Router' : 'Add Modem or Extender'}
              </h3>
              <button type="button" onClick={() => setShowAddNode(false)} className="btn-onyx-icon" aria-label="Close">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-3.5">
              <div>
                <label htmlFor="display-name" className="text-xs text-zinc-400 block mb-1.5">Display Name</label>
                <input id="display-name"
                  className="onyx-input"
                  placeholder="e.g. Main Fiber Modem or Upstairs Tenda"
                  value={nodeForm.name}
                  onChange={(e) => setNodeForm({ ...nodeForm, name: e.target.value })}
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="role" className="text-xs text-zinc-400 block mb-1.5">Role</label>
                  <select id="role"
                    className="onyx-input"
                    value={nodeForm.role}
                    onChange={(e) => setNodeForm({ ...nodeForm, role: e.target.value as ManagedNode['role'] })}
                  >
                    <option value="main_modem">Main Modem</option>
                    <option value="router">Wi-Fi Router</option>
                    <option value="extender">LAN Extender</option>
                  </select>
                </div>
                <div>
                  <label htmlFor="router-ip-address" className="text-xs text-zinc-400 block mb-1.5">Router IP Address</label>
                  <input id="router-ip-address"
                    required
                    className="onyx-input font-mono"
                    placeholder="192.168.0.1"
                    value={nodeForm.host}
                    onChange={(e) => setNodeForm({ ...nodeForm, host: e.target.value })}
                  />
                </div>
              </div>
              <div>
                <label htmlFor="router-driver" className="text-xs text-zinc-400 block mb-1.5">Router brand</label>
                <select id="router-driver"
                  className="onyx-input"
                  value={nodeForm.driver}
                  onChange={(e) => setNodeForm({ ...nodeForm, driver: e.target.value })}
                >
                  {NODE_DRIVERS.map((d) => (
                    <option key={d.value} value={d.value}>
                      {d.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="admin-username" className="text-xs text-zinc-400 block mb-1.5">Admin Username</label>
                  <input id="admin-username"
                    className="onyx-input"
                    placeholder="admin or root"
                    value={nodeForm.username}
                    onChange={(e) => setNodeForm({ ...nodeForm, username: e.target.value })}
                  />
                </div>
                <div>
                  <label htmlFor="admin-password" className="text-xs text-zinc-400 block mb-1.5">Admin Password</label>
                  <input id="admin-password"
                    type="password"
                    className="onyx-input"
                    placeholder="Router password"
                    value={nodeForm.password}
                    onChange={(e) => setNodeForm({ ...nodeForm, password: e.target.value })}
                  />
                </div>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:flex sm:justify-end gap-2.5 pt-3 border-t border-[#18181f]">
              <button type="button" onClick={() => setShowAddNode(false)} className="btn-onyx-secondary">
                Cancel
              </button>
              <button type="submit" disabled={addingNode} className="btn-onyx-primary">
                {addingNode ? 'Connecting...' : 'Connect & Sync'}
              </button>
            </div>
          </form>
        </Sheet>
      )}

      {/* Guest Pass & Multi-Option Scannable QR Modal (Mobile Bottom Sheet) */}
      {qrPass && (() => {
        const livePass = guestPasses.find((g) => g.id === qrPass.id) || qrPass;
        const portalUrl = getPortalUrl(livePass.code);
        const wifiQrStr =
          livePass.qr_wifi_payload || `WIFI:T:nopass;S:${escapeWifiQr(livePass.ssid)};;`;
        const isSecuredQr = wifiQrStr.includes('T:WPA;');
        const showPortal = qrMode === 'portal' && Boolean(portalUrl);
        const qrValue = showPortal ? portalUrl : wifiQrStr;
        const isActive = livePass.status === 'active' && (!livePass.expires_at || Date.parse(livePass.expires_at) > nowTs);
        const isExpired =
          livePass.status === 'expired' ||
          (livePass.status === 'active' && livePass.expires_at !== null && Date.parse(livePass.expires_at) <= nowTs);

        return (
          <Sheet title="Guest Wi-Fi pass" onDismiss={() => setQrPass(null)}>
            <div className="onyx-modal-sheet" onClick={(e) => e.stopPropagation()}>
              <div className="sm:hidden w-10 h-1 rounded-full bg-zinc-700 mx-auto mb-1" />
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="text-base font-bold text-white truncate">Guest Wi-Fi Pass &amp; QR</h3>
                  <p className="text-xs text-zinc-400 truncate">
                    {livePass.ssid}
                    {livePass.node_name ? ` • ${cleanRouterTitle(livePass.node_name)}` : ''}
                  </p>
                </div>
                <button type="button" onClick={() => setQrPass(null)} className="btn-onyx-icon" aria-label="Close">
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="onyx-inset p-4 text-center space-y-2.5">
                <div className="text-[11px] font-mono uppercase tracking-widest text-zinc-400">Access Code</div>
                <div className="text-3xl font-bold font-mono tracking-widest text-white select-all">
                  {livePass.code}
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2 text-xs font-mono">
                  <span className="px-2.5 py-1 rounded-lg bg-[#121218] border border-[#242430] text-white">
                    SSID: {livePass.ssid}
                  </span>
                  <span className="px-2.5 py-1 rounded-lg bg-[#121218] border border-[#242430] text-emerald-400">
                    {isActive
                      ? `${formatCountdown(livePass.expires_at, nowTs)} left`
                      : isExpired
                      ? 'Expired'
                      : formatDurationLabel(livePass.duration_minutes)}
                  </span>
                </div>
              </div>

              {portalUrl && (
                <div className="grid grid-cols-2 gap-1.5 bg-[#070709] border border-[#1d1d25] p-1 rounded-xl">
                  <button
                    type="button"
                    onClick={() => setQrMode('wifi')}
                    className={`min-h-[42px] rounded-lg text-xs font-medium transition ${
                      !showPortal ? 'bg-white text-zinc-950 font-semibold' : 'text-zinc-400 hover:text-zinc-100'
                    }`}
                  >
                    Join Wi-Fi QR
                  </button>
                  <button
                    type="button"
                    onClick={() => setQrMode('portal')}
                    className={`min-h-[42px] rounded-lg text-xs font-medium transition ${
                      showPortal ? 'bg-white text-zinc-950 font-semibold' : 'text-zinc-400 hover:text-zinc-100'
                    }`}
                  >
                    Code Portal QR
                  </button>
                </div>
              )}

              <div className="flex flex-col items-center gap-2.5 py-1">
                <QrCodeSvg
                  value={qrValue}
                  size={208}
                  label={showPortal ? `Guest portal QR for ${livePass.code}` : `Connect to ${livePass.ssid} QR`}
                />
                <p className="text-xs text-zinc-400 text-center max-w-xs leading-relaxed">
                  {showPortal
                    ? `Guest scans to open the Code Portal pre-filled with ${livePass.code} and start their ${formatDurationLabel(livePass.duration_minutes)} timer on "${livePass.ssid}".`
                    : isSecuredQr
                    ? `Scan with any phone camera to auto-connect directly to "${livePass.ssid}". Use the guest code separately when approval is required.`
                    : `Scan with any phone camera to join "${livePass.ssid}" immediately. Automatically blocks from Wi-Fi when time ends.`}
                </p>
                <div className="text-[11px] font-mono px-3 py-1 rounded-full bg-[#111117] border border-[#242430] text-zinc-300">
                  {livePass.device_mac
                    ? isExpired
                      ? `Pass expired · ${livePass.device_name || livePass.device_mac}`
                      : `Timed access · ${livePass.device_name || livePass.device_mac}`
                    : 'Waiting for guest to scan QR & connect...'}
                </div>
                {showPortal && portalUrl && (
                  <a
                    href={portalUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="text-xs font-mono text-zinc-300 hover:text-white inline-flex items-center gap-1"
                  >
                    Open {portalUrl} <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                )}
              </div>

              {!isActive && !isExpired && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-2 border-t border-[#18181f]">
                  <select aria-label="Device for this guest pass"
                    className="onyx-input sm:col-span-2 text-xs"
                    value={bindTargetByPass[livePass.id] ?? livePass.device_id ?? 0}
                    onChange={(e) =>
                      setBindTargetByPass((prev) => ({ ...prev, [livePass.id]: Number(e.target.value) }))
                    }
                  >
                    <option value={0}>Start timer without device bind</option>
                    {data.devices.map((d) => (
                      <option key={d.id} value={d.id}>
                        Bind to {d.name} ({d.ip_address || d.mac_address})
                      </option>
                    ))}
                  </select>
                  <button type="button" onClick={() => activateGuestPass(livePass)} className="btn-onyx-primary text-xs">
                    <Play className="w-3.5 h-3.5" /> Start Timer
                  </button>
                </div>
              )}

              <div className="grid grid-cols-2 gap-2.5 pt-2 border-t border-[#18181f]">
                <button type="button" onClick={() => copyGuestShare(livePass)} className="btn-onyx-secondary">
                  <Copy className="w-4 h-4" /> Copy Pass
                </button>
                <button type="button" onClick={() => setQrPass(null)} className="btn-onyx-primary">
                  Done
                </button>
              </div>
            </div>
          </Sheet>
        );
      })()}
    </div>
  );
};
