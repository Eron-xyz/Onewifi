import React, { useEffect, useState } from 'react';
import {
  Activity,
  ExternalLink,
  Eye,
  EyeOff,
  Gauge,
  Globe,
  Network,
  Plus,
  Radio,
  RefreshCw,
  Save,
  Search,
  Send,
  Sliders,
  Trash2,
  Wifi,
  X,
  Zap,
} from 'lucide-react';
import { api } from '../api';
import type {
  BootstrapPayload,
  DiscoveredRouterNode,
  ManagedNode,
  SpeedTestResult,
  TelemetrySnapshot,
  WifiFieldCapabilities,
  WifiRadio,
} from '../types';
import { PingChart } from '../components/Charts';

interface Props {
  data: BootstrapPayload;
  telemetry: TelemetrySnapshot;
  onRefresh: () => Promise<void>;
  notify: (msg: string, type?: 'success' | 'error' | 'info') => void;
}

type WifiSubTab = 'settings' | 'fleet' | 'diagnostics';

const CHANNELS_24 = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const CHANNELS_5 = [0, 36, 40, 44, 48, 149, 153, 157, 161];

const NODE_DRIVERS = [
  { value: 'auto', label: 'Auto-Detect' },
  { value: 'huawei', label: 'Huawei EchoLife ONT' },
  { value: 'tenda', label: 'Tenda Router (11N / AC / AX)' },
  { value: 'openwrt', label: 'OpenWrt / LuCI' },
  { value: 'zte', label: 'ZTE Fiber ONT' },
  { value: 'tplink', label: 'TP-Link / Mercusys' },
  { value: 'fiberhome', label: 'FiberHome ONT' },
  { value: 'asus', label: 'ASUS Router' },
  { value: 'universal', label: 'Universal / UPnP Mode' },
];

function cleanRouterTitle(raw: string): string {
  return String(raw || '')
    .replace(/\s*[-|–—]?\s*(login\s*(screen|page)?|home)$/i, '')
    .trim();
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
  if (drv === 'huawei') {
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

export const WifiBoostView: React.FC<Props> = ({ data, telemetry, onRefresh, notify }) => {
  const nodes = data.nodes || [];
  const [subTab, setSubTab] = useState<WifiSubTab>('settings');
  const [selectedNodeId, setSelectedNodeId] = useState<number | 'primary'>(() => nodes[0]?.id ?? 'primary');
  const [radios, setRadios] = useState<WifiRadio[]>(data.wifiNetworks);
  const [showPass, setShowPass] = useState<Record<number, boolean>>({});
  const [savingInst, setSavingInst] = useState<number | null>(null);
  const [syncingRadios, setSyncingRadios] = useState(false);
  const [boosting, setBoosting] = useState(false);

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

  const activeNode = nodes.find((n) => n.id === selectedNodeId) || nodes[0] || null;
  const isPrimaryGateway = !activeNode || activeNode.host === data.router.lan_ip;

  const modemStatus = telemetry.modemStatus || data.modemStatus;
  const caps = modemStatus?.capabilities;
  const primaryConnected = Boolean(modemStatus?.huaweiAdminSession?.connected);
  const activeConnected = Boolean(activeNode?.connected || (isPrimaryGateway && primaryConnected));
  const driverLabel = activeNode?.brand_label || modemStatus?.brandLabel || 'Router';
  const activeTitle = cleanRouterTitle(activeNode?.name || data.router.model || 'Wi-Fi Router');
  const activeHost = activeNode?.host || data.router.lan_ip;

  useEffect(() => {
    if (isPrimaryGateway && data.wifiNetworks.length > 0) {
      setRadios(data.wifiNetworks);
    } else if (activeNode && activeNode.wifi_radios?.length) {
      setRadios(activeNode.wifi_radios);
    } else if (isPrimaryGateway) {
      setRadios(data.wifiNetworks);
    } else {
      setRadios([]);
    }
  }, [activeNode?.id, activeNode?.wifi_radios, data.wifiNetworks, isPrimaryGateway]);

  useEffect(() => {
    if (nodes.length > 0 && selectedSyncIds.length === 0) {
      setSelectedSyncIds(nodes.map((n) => n.id));
    }
  }, [nodes.length]);

  const updateLocalRadio = (id: number, patch: Partial<WifiRadio>) => {
    setRadios((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };

  const refreshActiveRadios = async () => {
    setSyncingRadios(true);
    try {
      if (activeNode && !isPrimaryGateway) {
        await api(`/nodes/${activeNode.id}/sync`, { method: 'POST' });
      } else {
        await api('/modem/sync', { method: 'POST', body: JSON.stringify({ fullSweep: false }) });
      }
      await onRefresh();
      notify(`Refreshed live Wi-Fi settings from ${activeTitle}.`, 'success');
    } catch (e) {
      notify((e as Error).message, 'error');
    } finally {
      setSyncingRadios(false);
    }
  };

  const applyRadioToNode = async (radio: WifiRadio) => {
    const inst = radio.wlan_instance || radio.id;
    setSavingInst(inst);
    try {
      const endpoint = activeNode && !isPrimaryGateway ? `/nodes/${activeNode.id}/wifi` : `/wifi/${inst}`;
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
      await onRefresh();
      notify(res.hardwareMessage, res.hardwareApplied ? 'success' : 'info');
    } catch (e) {
      notify((e as Error).message, 'error');
    } finally {
      setSavingInst(null);
    }
  };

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
      if (res.node?.id) setSelectedNodeId(res.node.id);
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
    if (!window.confirm(`Remove "${cleanRouterTitle(node.name)}" (${node.host}) from your managed fleet?`)) return;
    try {
      await api(`/nodes/${node.id}`, { method: 'DELETE' });
      await onRefresh();
      notify(`Removed ${cleanRouterTitle(node.name)}.`, 'info');
    } catch (e) {
      notify((e as Error).message, 'error');
    }
  };

  const pushFleetWifi = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fleetSsid.trim() && fleetPass.length < 8) {
      notify('Enter a new Wi-Fi Name (SSID) and/or a Password (8+ characters).', 'error');
      return;
    }
    if (fleetPass && fleetPass.length < 8) {
      notify('Wi-Fi password must be at least 8 characters.', 'error');
      return;
    }
    setSyncingFleet(true);
    try {
      const res = await api<{ updatedCount: number; totalCount: number; results: { name: string; ok: boolean; message: string }[] }>(
        '/nodes/sync-wifi',
        {
          method: 'POST',
          body: JSON.stringify({
            nodeIds: selectedSyncIds,
            ssid: fleetSsid.trim(),
            password: fleetPass,
            appendExtenderSuffix: extSuffix,
          }),
        }
      );
      await onRefresh();
      const summary = res.results.map((r) => `${r.ok ? '✓' : '✗'} ${cleanRouterTitle(r.name)}`).join(' • ');
      notify(`Wi-Fi Synced (${res.updatedCount}/${res.totalCount}): ${summary}`, res.updatedCount > 0 ? 'success' : 'error');
    } catch (err) {
      notify((err as Error).message, 'error');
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

  return (
    <div className="space-y-6">
      {/* Clean Segmented Category Switcher */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="bg-[#09090d] border border-[#1d1d25] p-1 rounded-2xl grid grid-cols-3 sm:inline-flex gap-1 w-full sm:w-auto">
          <button
            type="button"
            onClick={() => setSubTab('settings')}
            className={`inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-medium transition whitespace-nowrap ${
              subTab === 'settings' ? 'bg-white text-zinc-950 font-semibold' : 'text-zinc-400 hover:text-zinc-100 hover:bg-[#121218]'
            }`}
          >
            <Sliders className="w-4 h-4 shrink-0" />
            <span>Wi-Fi Settings</span>
          </button>
          <button
            type="button"
            onClick={() => setSubTab('fleet')}
            className={`inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-medium transition whitespace-nowrap ${
              subTab === 'fleet' ? 'bg-white text-zinc-950 font-semibold' : 'text-zinc-400 hover:text-zinc-100 hover:bg-[#121218]'
            }`}
          >
            <Network className="w-4 h-4 shrink-0" />
            <span>Routers &amp; Sync</span>
            {nodes.length > 1 && (
              <span
                className={`text-xs font-mono px-1.5 py-0.5 rounded-md ${
                  subTab === 'fleet' ? 'bg-zinc-900 text-white' : 'bg-[#16161f] text-zinc-300'
                }`}
              >
                {nodes.length}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => setSubTab('diagnostics')}
            className={`inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-medium transition whitespace-nowrap ${
              subTab === 'diagnostics' ? 'bg-white text-zinc-950 font-semibold' : 'text-zinc-400 hover:text-zinc-100 hover:bg-[#121218]'
            }`}
          >
            <Activity className="w-4 h-4 shrink-0" />
            <span>Speed &amp; Ping</span>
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

      {/* CATEGORY 1: WI-FI SETTINGS (ONLY SHOWS SUPPORTED CONTROLS FOR THIS MODEM) */}
      {subTab === 'settings' && (
        <div className="space-y-5">
          {/* Multi-Node Quick Switcher (only appears when 2+ routers/extenders are added) */}
          {nodes.length > 1 && (
            <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-1">
              {nodes.map((n) => {
                const selected = activeNode?.id === n.id;
                return (
                  <button
                    key={n.id}
                    type="button"
                    onClick={() => setSelectedNodeId(n.id)}
                    className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-sm border whitespace-nowrap shrink-0 transition ${
                      selected
                        ? 'bg-[#15151d] border-white/60 text-white font-semibold'
                        : 'bg-[#0b0b0e] border-[#22222c] text-zinc-400 hover:text-zinc-100'
                    }`}
                  >
                    <span className={`w-2 h-2 rounded-full ${n.connected ? 'bg-emerald-500' : 'bg-amber-500'}`} />
                    <span>{cleanRouterTitle(n.name)}</span>
                    <span className="text-xs font-mono text-zinc-500">{n.host}</span>
                  </button>
                );
              })}
            </div>
          )}

          {/* Clean Active Modem Header */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="text-lg sm:text-xl font-bold text-white truncate">{activeTitle}</h2>
              <p className="text-sm text-zinc-400 mt-0.5">
                Live Wi-Fi controls on <span className="font-mono text-zinc-200">{activeHost}</span> ({driverLabel})
              </p>
            </div>
            {activeHost && (
              <a href={`http://${activeHost}`} target="_blank" rel="noreferrer" className="text-xs font-mono text-zinc-400 hover:text-zinc-100 inline-flex items-center gap-1.5 shrink-0">
                http://{activeHost} <ExternalLink className="w-3.5 h-3.5" />
              </a>
            )}
          </div>

          {radios.length > 0 ? (
            <div className={radios.length === 1 ? 'max-w-2xl' : 'grid grid-cols-1 lg:grid-cols-2 gap-4'}>
              {radios.map((radio) => {
                const is5g = radio.band.includes('5');
                const channels = is5g ? CHANNELS_5 : CHANNELS_24;
                const isSaving = savingInst === (radio.wlan_instance || radio.id);
                const revealed = Boolean(showPass[radio.id]);
                const fields = getRadioFieldSupport(radio, activeNode, isPrimaryGateway, caps?.wifiFields);
                const selectCount = (fields.channel ? 1 : 0) + (fields.width ? 1 : 0) + (fields.txPower ? 1 : 0);
                const selectGridCls =
                  selectCount === 1
                    ? 'grid-cols-1'
                    : selectCount === 2
                    ? 'grid-cols-1 sm:grid-cols-2'
                    : 'grid-cols-1 sm:grid-cols-3';

                return (
                  <div key={radio.id} className="onyx-card p-5 sm:p-6 space-y-5">
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-11 h-11 rounded-xl bg-[#121218] border border-[#262632] flex items-center justify-center shrink-0">
                          <Wifi className={`w-5 h-5 ${radio.enabled ? 'text-white' : 'text-zinc-600'}`} />
                        </div>
                        <div className="min-w-0">
                          <div className="text-base font-bold text-white truncate">{radio.band} Wi-Fi</div>
                          <div className="text-xs font-mono text-zinc-400 truncate">{radio.ssid || `Radio #${radio.wlan_instance}`}</div>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => updateLocalRadio(radio.id, { enabled: radio.enabled ? 0 : 1 })}
                        className={`px-3.5 py-1.5 rounded-xl text-xs font-mono font-semibold border shrink-0 transition ${
                          radio.enabled
                            ? 'bg-emerald-950/35 border-emerald-800 text-emerald-400'
                            : 'bg-[#111116] border-[#25252e] text-zinc-400'
                        }`}
                      >
                        {radio.enabled ? 'WI-FI ON' : 'WI-FI OFF'}
                      </button>
                    </div>

                    {/* Core SSID & Password — Always Editable */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                      <div>
                        <label className="text-xs text-zinc-400 block mb-1.5">Wi-Fi Name (SSID)</label>
                        <input
                          className="onyx-input"
                          value={radio.ssid}
                          onChange={(e) => updateLocalRadio(radio.id, { ssid: e.target.value })}
                        />
                      </div>
                      <div>
                        <label className="text-xs text-zinc-400 block mb-1.5">Wi-Fi Password (8+ chars)</label>
                        <div className="relative">
                          <input
                            type={revealed ? 'text' : 'password'}
                            className="onyx-input pr-11 font-mono"
                            placeholder={radio.password ? '' : 'Enter new password'}
                            value={radio.password}
                            onChange={(e) => updateLocalRadio(radio.id, { password: e.target.value })}
                          />
                          <button
                            type="button"
                            onClick={() => setShowPass((p) => ({ ...p, [radio.id]: !revealed }))}
                            className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-100 p-1"
                            aria-label={revealed ? 'Hide password' : 'Show password'}
                          >
                            {revealed ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* Dynamic Radio Controls — Only shown if supported on this specific modem! */}
                    {selectCount > 0 && (
                      <div className={`grid ${selectGridCls} gap-3.5`}>
                        {fields.channel && (
                          <div>
                            <label className="text-xs text-zinc-400 block mb-1.5">Channel</label>
                            <select
                              className="onyx-input font-mono"
                              value={radio.channel}
                              onChange={(e) => updateLocalRadio(radio.id, { channel: Number(e.target.value) })}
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
                            <label className="text-xs text-zinc-400 block mb-1.5">Channel Width</label>
                            <select
                              className="onyx-input font-mono"
                              value={radio.width_mhz}
                              onChange={(e) => updateLocalRadio(radio.id, { width_mhz: e.target.value })}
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
                            <label className="text-xs text-zinc-400 block mb-1.5">TX Power</label>
                            <select
                              className="onyx-input font-mono"
                              value={radio.tx_power_pct}
                              onChange={(e) => updateLocalRadio(radio.id, { tx_power_pct: Number(e.target.value) })}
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

                    {/* Dynamic Checkboxes + Apply Action */}
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-3 border-t border-[#18181f]">
                      <div className="flex flex-wrap items-center gap-5 text-sm text-zinc-300">
                        {fields.hideSsid && (
                          <label className="inline-flex items-center gap-2 cursor-pointer">
                            <input
                              type="checkbox"
                              className="w-4 h-4"
                              checked={radio.hidden === 1}
                              onChange={(e) => updateLocalRadio(radio.id, { hidden: e.target.checked ? 1 : 0 })}
                            />
                            Hide SSID
                          </label>
                        )}
                        {fields.wmm && (
                          <label className="inline-flex items-center gap-2 cursor-pointer">
                            <input
                              type="checkbox"
                              className="w-4 h-4"
                              checked={radio.wmm_enabled === 1}
                              onChange={(e) => updateLocalRadio(radio.id, { wmm_enabled: e.target.checked ? 1 : 0 })}
                            />
                            WMM Low-Ping
                          </label>
                        )}
                      </div>

                      <button
                        type="button"
                        disabled={isSaving}
                        onClick={() => applyRadioToNode(radio)}
                        className="btn-onyx-primary w-full sm:w-auto"
                      >
                        <Save className="w-4 h-4" />
                        {isSaving ? 'Applying...' : 'Apply Changes'}
                      </button>
                    </div>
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
                  ? `Connected to ${activeTitle} (${activeHost}). Tap below to pull its live Wi-Fi SSID & password.`
                  : `Sign in with your router's admin password to edit the Wi-Fi SSID & password directly here.`}
              </p>
              <div className="flex flex-wrap justify-center gap-2.5">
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

      {/* CATEGORY 2: ROUTERS, EXTENDERS & MULTI-ROUTER WI-FI SYNC */}
      {subTab === 'fleet' && (
        <div className="space-y-6">
          <div className="onyx-card p-5 sm:p-6 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-lg font-bold text-white flex items-center gap-2.5">
                  <Network className="w-5 h-5 text-zinc-300 shrink-0" />
                  Modem, Routers &amp; LAN Extenders
                </h2>
                <p className="text-sm text-zinc-400 mt-0.5">
                  Link your Main Modem, LAN-connected routers, or standalone Extender Routers together.
                </p>
              </div>
              <div className="grid grid-cols-2 sm:flex gap-2">
                <button onClick={discoverNodes} disabled={discovering} className="btn-onyx-secondary">
                  <Search className={`w-4 h-4 ${discovering ? 'animate-spin' : ''}`} />
                  {discovering ? 'Scanning...' : 'Scan Routers'}
                </button>
                <button onClick={() => openAddNodeModal()} className="btn-onyx-primary">
                  <Plus className="w-4 h-4" /> Add Router / Ext
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
              {nodes.map((n) => {
                const isSelected = activeNode?.id === n.id;
                const roleLabel = n.role === 'main_modem' ? 'MAIN MODEM' : n.role === 'router' ? 'ROUTER' : 'EXTENDER';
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

                    <div className="flex items-center justify-between gap-2 pt-2.5 border-t border-[#191922]">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedNodeId(n.id);
                            setSubTab('settings');
                          }}
                          className="btn-onyx-primary px-3 py-1.5 text-xs min-h-[34px]"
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
                          className="btn-onyx-secondary px-3 py-1.5 text-xs min-h-[34px]"
                        >
                          {n.connected ? 'Login' : 'Sign In'}
                        </button>
                        <button
                          type="button"
                          onClick={() => syncSingleNode(n)}
                          className="btn-onyx-secondary px-2.5 py-1.5 text-xs min-h-[34px]"
                          title="Sync Node"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      {n.host !== data.router.lan_ip && (
                        <button
                          type="button"
                          onClick={() => removeNode(n)}
                          className="p-2 text-zinc-500 hover:text-red-400"
                          title="Remove Node"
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
                <div className="text-xs font-semibold uppercase tracking-wider text-emerald-400">
                  Discovered Routers Ready to Add
                </div>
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
                          className="btn-onyx-primary px-3 py-1.5 text-xs min-h-[36px] shrink-0"
                        >
                          <Plus className="w-3.5 h-3.5" /> Add
                        </button>
                      </div>
                    ))}
                </div>
              </div>
            )}
          </div>

          {/* Sync SSID & Password Across Modem & LAN Routers */}
          <form onSubmit={pushFleetWifi} className="onyx-card p-5 sm:p-6 space-y-4">
            <div>
              <h3 className="text-base sm:text-lg font-bold text-white flex items-center gap-2">
                <Radio className="w-5 h-5 text-zinc-300 shrink-0" />
                Sync Wi-Fi Across Main Modem &amp; Routers
              </h3>
              <p className="text-sm text-zinc-400 mt-0.5">
                Update Wi-Fi name or password once and push to all selected routers and LAN extenders.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div>
                <label className="text-xs text-zinc-400 block mb-1.5">New Wi-Fi Name / SSID (optional)</label>
                <input
                  className="onyx-input"
                  placeholder="Leave blank to keep each router's SSID"
                  value={fleetSsid}
                  onChange={(e) => setFleetSsid(e.target.value)}
                />
              </div>
              <div>
                <label className="text-xs text-zinc-400 block mb-1.5">New Wi-Fi Password (8+ chars)</label>
                <div className="relative">
                  <input
                    type={showFleetPass ? 'text' : 'password'}
                    className="onyx-input pr-11 font-mono"
                    placeholder="Enter shared password to push"
                    value={fleetPass}
                    onChange={(e) => setFleetPass(e.target.value)}
                  />
                  <button
                    type="button"
                    onClick={() => setShowFleetPass((v) => !v)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-white p-1"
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
                      className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-mono border cursor-pointer transition ${
                        checked ? 'bg-[#14141c] border-white/50 text-white' : 'bg-[#070709] border-[#22222c] text-zinc-400'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) =>
                          setSelectedSyncIds((prev) =>
                            e.target.checked ? [...new Set([...prev, n.id])] : prev.filter((id) => id !== n.id)
                          )
                        }
                      />
                      <span>{cleanRouterTitle(n.name)}</span>
                      <span className="text-zinc-500">({n.host})</span>
                    </label>
                  );
                })}
              </div>
            )}

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-[#18181f]">
              <label className="inline-flex items-center gap-2 text-sm text-zinc-300 cursor-pointer">
                <input type="checkbox" checked={extSuffix} onChange={(e) => setExtSuffix(e.target.checked)} />
                Append <span className="font-mono text-zinc-100">_EXT</span> to Extender SSIDs
              </label>
              <button type="submit" disabled={syncingFleet} className="btn-onyx-primary w-full sm:w-auto">
                <Send className="w-4 h-4" />
                {syncingFleet ? 'Pushing...' : `Push to ${selectedSyncIds.length || nodes.length} Router(s)`}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* CATEGORY 3: SPEED, PING & (WHEN SUPPORTED) HARDWARE BOOST */}
      {subTab === 'diagnostics' && (
        <div className="space-y-5">
          {/* Dynamically hidden on modems without hardware TX/Boost (e.g. Tenda 11N); auto-unhidden on Huawei / Modern Tenda! */}
          {caps?.wifiBoost && (
            <div className="onyx-card p-5 sm:p-6 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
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
                  Enables 100% TX Power, WMM gaming airtime priority, and anti-interference directly on your {driverLabel}.
                </p>
              </div>
              <button
                onClick={toggleBoost}
                disabled={boosting}
                className={data.qos.gaming_boost_enabled ? 'btn-onyx-primary' : 'btn-onyx-secondary'}
              >
                <Zap className="w-4 h-4" />
                {boosting ? 'Applying...' : data.qos.gaming_boost_enabled ? 'Low-Ping Boost: ON' : 'Activate Boost'}
              </button>
            </div>
          )}

          <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
            <div className="onyx-card p-5 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-base font-semibold text-white">Live Latency Monitor</span>
                <span className="text-xs font-mono text-zinc-400">
                  Loss {telemetry.wan.packetLossPct}% • Jit {telemetry.wan.jitterMs}ms
                </span>
              </div>
              <div className="grid grid-cols-3 gap-2.5 font-mono text-center tabular-nums">
                <div className="onyx-inset py-3 px-2">
                  <div className="text-xs text-zinc-400">ROUTER</div>
                  <div className="text-base font-bold text-white mt-1">{telemetry.wan.gatewayPingMs || '--'} ms</div>
                </div>
                <div className="onyx-inset py-3 px-2">
                  <div className="text-xs text-zinc-400">1.1.1.1</div>
                  <div className="text-base font-bold text-emerald-400 mt-1">{telemetry.wan.pingMs || '--'} ms</div>
                </div>
                <div className="onyx-inset py-3 px-2">
                  <div className="text-xs text-zinc-400">8.8.8.8</div>
                  <div className="text-base font-bold text-zinc-100 mt-1">{telemetry.wan.googlePingMs || '--'} ms</div>
                </div>
              </div>
              <PingChart history={telemetry.history} />
            </div>

            <div className="onyx-card p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-base font-semibold text-white flex items-center gap-2">
                  <Activity className="w-4 h-4 text-zinc-300" />
                  Speed, Ping &amp; DNS Tools
                </div>
                <div className="flex items-center gap-2">
                  <button onClick={runDnsTest} disabled={dnsTesting} className="btn-onyx-secondary min-h-[36px] py-1.5 px-3 text-xs">
                    <Globe className="w-3.5 h-3.5" /> {dnsTesting ? 'Testing...' : 'DNS'}
                  </button>
                  <button onClick={runSpeedTest} disabled={testingSpeed} className="btn-onyx-primary min-h-[36px] py-1.5 px-3 text-xs">
                    <Gauge className={`w-3.5 h-3.5 ${testingSpeed ? 'animate-spin' : ''}`} />
                    {testingSpeed ? 'Testing...' : 'Speed Test'}
                  </button>
                </div>
              </div>

              <form onSubmit={runPing} className="flex gap-2.5">
                <input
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
                  <div className="text-xs uppercase tracking-wider text-zinc-400">Real Speed &amp; Bufferbloat</div>
                  <div className="grid grid-cols-3 gap-2 font-mono tabular-nums">
                    <div className="min-w-0">
                      <div className="text-zinc-400 text-xs">DOWN</div>
                      <div className="text-base font-bold text-white truncate">{speedRes.measuredDownMbps}M</div>
                    </div>
                    <div className="min-w-0">
                      <div className="text-zinc-400 text-xs">UP</div>
                      <div className="text-base font-bold text-zinc-100 truncate">{speedRes.measuredUpMbps}M</div>
                    </div>
                    <div className="min-w-0">
                      <div className="text-zinc-400 text-xs">BLOAT</div>
                      <div className="text-base font-bold text-emerald-400 truncate">
                        {speedRes.bufferbloatGrade} (+{speedRes.bufferbloatAddedMs})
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
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4">
          <form onSubmit={submitNode} className="onyx-card w-full max-w-md max-h-[90dvh] overflow-y-auto p-6 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-base font-bold text-white">
                {nodeForm.id ? 'Connect / Update Router Node' : 'Add Modem or LAN Extender'}
              </h3>
              <button type="button" onClick={() => setShowAddNode(false)} className="text-zinc-400 hover:text-white p-1">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-3.5">
              <div>
                <label className="text-xs text-zinc-400 block mb-1.5">Display Name</label>
                <input
                  className="onyx-input"
                  placeholder="e.g. Main Fiber Modem or Upstairs Tenda"
                  value={nodeForm.name}
                  onChange={(e) => setNodeForm({ ...nodeForm, name: e.target.value })}
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-xs text-zinc-400 block mb-1.5">Role</label>
                  <select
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
                  <label className="text-xs text-zinc-400 block mb-1.5">Router IP Address</label>
                  <input
                    required
                    className="onyx-input font-mono"
                    placeholder="192.168.0.1"
                    value={nodeForm.host}
                    onChange={(e) => setNodeForm({ ...nodeForm, host: e.target.value })}
                  />
                </div>
              </div>
              <div>
                <label className="text-xs text-zinc-400 block mb-1.5">Router Driver</label>
                <select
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
              {nodeForm.driver !== 'universal' && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="text-xs text-zinc-400 block mb-1.5">Admin Username</label>
                    <input
                      className="onyx-input"
                      placeholder="admin or root"
                      value={nodeForm.username}
                      onChange={(e) => setNodeForm({ ...nodeForm, username: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className="text-xs text-zinc-400 block mb-1.5">Admin Password</label>
                    <input
                      type="password"
                      className="onyx-input"
                      placeholder="Router password"
                      value={nodeForm.password}
                      onChange={(e) => setNodeForm({ ...nodeForm, password: e.target.value })}
                    />
                  </div>
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-[#18181f]">
              <button type="button" onClick={() => setShowAddNode(false)} className="btn-onyx-secondary">
                Cancel
              </button>
              <button type="submit" disabled={addingNode} className="btn-onyx-primary">
                {addingNode ? 'Connecting...' : 'Connect & Sync'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
