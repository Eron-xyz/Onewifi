import React, { useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ExternalLink,
  Gauge,
  KeyRound,
  LogOut,
  Network,
  RefreshCw,
  RotateCcw,
  Users,
  Wifi,
  X,
  Zap,
} from 'lucide-react';
import { api, formatUptime } from '../api';
import type { BootstrapPayload, SpeedTestResult, TelemetrySnapshot } from '../types';
import { BandwidthChart, PingChart } from '../components/Charts';

interface Props {
  data: BootstrapPayload;
  telemetry: TelemetrySnapshot;
  onRefresh: () => Promise<void>;
  onNavigate: (tab: string) => void;
  notify: (msg: string, type?: 'success' | 'error' | 'info') => void;
}

const DRIVER_OPTIONS = [
  { value: 'auto', label: 'Auto-Detect (Recommended)' },
  { value: 'huawei', label: 'Huawei EchoLife ONT (Converge / PLDT / Globe)' },
  { value: 'tenda', label: 'Tenda Wi-Fi Router (11N / AC / AX)' },
  { value: 'openwrt', label: 'OpenWrt / LuCI / GL.iNet' },
  { value: 'zte', label: 'ZTE Fiber ONT (F670L / F660)' },
  { value: 'tplink', label: 'TP-Link / Mercusys' },
  { value: 'fiberhome', label: 'FiberHome ONT' },
  { value: 'asus', label: 'ASUS Router' },
  { value: 'universal', label: 'Universal / UPnP Only (No Password)' },
];

function formatBytes(bytes: number): string {
  if (!bytes) return '0 MB';
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatRate(mbps: number): string {
  if (mbps < 1) return `${Math.round(mbps * 1000)} Kbps`;
  return `${mbps.toFixed(2)} Mbps`;
}

export const OverviewView: React.FC<Props> = ({ data, telemetry, onRefresh, onNavigate, notify }) => {
  const [syncing, setSyncing] = useState(false);
  const [testingSpeed, setTestingSpeed] = useState(false);
  const [boosting, setBoosting] = useState(false);
  const [showModemLogin, setShowModemLogin] = useState(false);
  const [modemCreds, setModemCreds] = useState({
    host: data.router.lan_ip || '192.168.100.1',
    driver: 'auto',
    username: '',
    password: '',
    remember: true,
  });
  const [modemLoginErr, setModemLoginErr] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);
  const [speedResult, setSpeedResult] = useState<SpeedTestResult | null>(data.router.last_speed_test);

  const modemStatus = telemetry.modemStatus || data.modemStatus;
  const caps = modemStatus?.capabilities;
  const routerConnected = Boolean(modemStatus?.huaweiAdminSession?.connected);
  const activeDriverLabel = modemStatus?.brandLabel || modemStatus?.huaweiAdminSession?.brandLabel || 'Universal Mode';
  const cleanModel = (data.router.model || 'Wi-Fi Router').replace(/\s*[-|–—]?\s*(login\s*(screen|page)?|home)$/i, '').trim() || 'Wi-Fi Router';
  const managedNodes = data.nodes || [];
  const hasHardwareMetrics =
    telemetry.system.cpuPct !== null ||
    telemetry.system.ramPct !== null ||
    telemetry.system.tempC !== null ||
    Boolean(telemetry.system.opticRxDbm);

  const syncAll = async () => {
    setSyncing(true);
    try {
      await api('/modem/sync', { method: 'POST', body: JSON.stringify({ fullSweep: true }) });
      await onRefresh();
      notify('Full LAN scan & router sync complete.', 'success');
    } catch (e) {
      notify((e as Error).message, 'error');
    } finally {
      setSyncing(false);
    }
  };

  const toggleBoost = async () => {
    setBoosting(true);
    try {
      const res = await api<{ hardwareMessage?: string; hardwareApplied?: boolean }>('/boost/toggle', {
        method: 'POST',
        body: JSON.stringify({ enabled: !data.qos.gaming_boost_enabled }),
      });
      await onRefresh();
      notify(res.hardwareMessage || 'Updated Wi-Fi & Low-Ping Boost', res.hardwareApplied ? 'success' : 'info');
    } catch (e) {
      notify((e as Error).message, 'error');
    } finally {
      setBoosting(false);
    }
  };

  const runSpeedTest = async () => {
    setTestingSpeed(true);
    notify('Running real Cloudflare speed & bufferbloat test...', 'info');
    try {
      const res = await api<SpeedTestResult>('/tools/speed-test', { method: 'POST' });
      setSpeedResult(res);
      await onRefresh();
      notify(`Measured ↓${res.measuredDownMbps} / ↑${res.measuredUpMbps} Mbps (Grade ${res.bufferbloatGrade})`, 'success');
    } catch (e) {
      notify((e as Error).message, 'error');
    } finally {
      setTestingSpeed(false);
    }
  };

  const openModemLogin = () => {
    setModemLoginErr('');
    setModemCreds((prev) => ({
      ...prev,
      host: data.router.lan_ip || prev.host || '192.168.100.1',
    }));
    setShowModemLogin(true);
  };

  const connectModem = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoggingIn(true);
    setModemLoginErr('');
    try {
      const res = await api<{ message: string }>('/modem/connect', {
        method: 'POST',
        body: JSON.stringify({
          host: modemCreds.host || data.router.lan_ip || '192.168.100.1',
          driver: modemCreds.driver,
          username: modemCreds.username,
          password: modemCreds.password,
          remember: modemCreds.remember,
        }),
      });
      setShowModemLogin(false);
      setModemCreds((prev) => ({ ...prev, password: '' }));
      await onRefresh();
      notify(res.message, 'success');
    } catch (err) {
      const msg = (err as Error).message;
      setModemLoginErr(msg);
      notify(msg, 'error');
    } finally {
      setLoggingIn(false);
    }
  };

  const disconnectModem = async () => {
    try {
      await api('/modem/disconnect', { method: 'POST' });
      setShowModemLogin(false);
      await onRefresh();
      notify('Disconnected router admin session.', 'info');
    } catch (e) {
      notify((e as Error).message, 'error');
    }
  };

  const rebootModem = async () => {
    if (!window.confirm('Reboot your main Wi-Fi router now? Internet will pause for ~60 seconds.')) return;
    try {
      const res = await api<{ message: string; hardwareApplied: boolean }>('/router/reboot', { method: 'POST' });
      notify(res.message, res.hardwareApplied ? 'success' : 'info');
    } catch (e) {
      notify((e as Error).message, 'error');
    }
  };

  const onlineList = data.devices
    .filter((d) => {
      const st = telemetry.devices[d.id]?.effectiveStatus;
      return st === 'online' || st === 'limited';
    })
    .slice(0, 8);

  return (
    <div className="space-y-5 sm:space-y-6">
      {/* Main Router Command Header */}
      <div className="onyx-card p-5 sm:p-6 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-2 min-w-0">
          <div className="flex items-center gap-2.5 flex-wrap">
            <h2 className="text-lg sm:text-xl font-bold text-white tracking-tight break-words">
              {cleanModel}
            </h2>
            <span className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-mono bg-[#121218] border border-[#262632] text-zinc-200">
              <span className={`w-2 h-2 rounded-full ${routerConnected ? 'bg-emerald-500' : modemStatus?.upnpConnected ? 'bg-sky-400' : 'bg-amber-500'}`} />
              {routerConnected ? `${activeDriverLabel}` : modemStatus?.upnpConnected ? 'UPnP Live' : 'Sign In to Manage'}
            </span>
          </div>
          <div className="text-xs sm:text-sm font-mono text-zinc-400 flex flex-wrap gap-x-4 gap-y-1">
            <span>Gateway {data.router.lan_ip || '--'}</span>
            {data.router.public_ip && <span>Public {data.router.public_ip}</span>}
            {data.router.isp && <span className="truncate max-w-[260px]">{data.router.isp}</span>}
            {telemetry.system.uptimeSec > 0 && <span>Uptime {formatUptime(telemetry.system.uptimeSec)}</span>}
          </div>
        </div>

        <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2.5">
          <button
            onClick={openModemLogin}
            className={`${routerConnected ? 'btn-onyx-secondary' : 'btn-onyx-primary col-span-2 sm:col-span-1'}`}
          >
            <KeyRound className="w-4 h-4" />
            {routerConnected ? 'Router Linked' : 'Connect Router'}
          </button>
          {caps?.wifiBoost && (
            <button onClick={toggleBoost} disabled={boosting} className={data.qos.gaming_boost_enabled ? 'btn-onyx-primary' : 'btn-onyx-secondary'}>
              <Zap className="w-4 h-4" />
              {data.qos.gaming_boost_enabled ? 'Boost: ON' : 'Boost Ping'}
            </button>
          )}
          <button onClick={runSpeedTest} disabled={testingSpeed} className="btn-onyx-secondary">
            <Gauge className={`w-4 h-4 ${testingSpeed ? 'animate-spin' : ''}`} />
            {testingSpeed ? 'Testing...' : 'Speed Test'}
          </button>
          <div className="flex gap-2">
            <button onClick={syncAll} disabled={syncing} className="btn-onyx-secondary flex-1">
              <RefreshCw className={`w-4 h-4 ${syncing ? 'animate-spin' : ''}`} />
              {syncing ? 'Scanning' : 'Scan All'}
            </button>
            {caps?.reboot !== false && (
              <button onClick={rebootModem} title="Reboot Router" className="btn-onyx-secondary px-3.5">
                <RotateCcw className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Measured Real Speed Strip */}
      {speedResult && (
        <div className="onyx-card px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-sm font-mono">
          <span className="text-zinc-400">Last Real Speed Test</span>
          <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-x-5 gap-y-2 tabular-nums">
            <span className="text-white font-bold">↓ {speedResult.measuredDownMbps} Mbps</span>
            <span className="text-zinc-200">↑ {speedResult.measuredUpMbps} Mbps</span>
            <span className="text-zinc-400">Ping {speedResult.idlePingMs}→{speedResult.loadedPingMs}ms</span>
            <span className="px-2.5 py-0.5 rounded-lg bg-[#141419] border border-[#27272f] text-emerald-400 font-semibold w-fit">
              Bloat {speedResult.bufferbloatGrade}
            </span>
          </div>
        </div>
      )}

      {/* 4 Upscaled Metric Cards (2x2 on phones, 4-col on desktop) */}
      <div className="grid grid-cols-2 xl:grid-cols-4 gap-3.5 sm:gap-4">
        <div className="onyx-card p-4 sm:p-5 space-y-3">
          <div className="flex items-center justify-between gap-1">
            <span className="text-xs uppercase tracking-wider text-zinc-400 font-medium truncate">Live Traffic</span>
            {data.router.wan_down_mbps > 0 && (
              <span className="text-xs font-mono text-zinc-400 shrink-0">↓{data.router.wan_down_mbps}M</span>
            )}
          </div>
          <div className="font-mono tabular-nums">
            <span className="text-xl sm:text-3xl font-bold text-white flex items-center gap-1.5 truncate">
              <ArrowDown className="w-4 h-4 sm:w-5 sm:h-5 text-zinc-400 shrink-0" />
              <span className="truncate">{formatRate(telemetry.wan.downMbps)}</span>
            </span>
          </div>
          <div className="text-xs font-mono text-zinc-400 flex items-center justify-between gap-1 pt-2.5 border-t border-[#18181f] tabular-nums">
            <span className="flex items-center gap-1 truncate"><ArrowUp className="w-3.5 h-3.5 shrink-0" />{formatRate(telemetry.wan.upMbps)}</span>
            <span className="truncate">{formatBytes(telemetry.wan.totalBytesReceived)}</span>
          </div>
        </div>

        <div className="onyx-card p-4 sm:p-5 space-y-3">
          <div className="text-xs uppercase tracking-wider text-zinc-400 font-medium truncate">Internet Ping</div>
          <div className="flex items-baseline justify-between gap-1 font-mono tabular-nums">
            <span className="text-xl sm:text-3xl font-bold text-white truncate">
              {telemetry.wan.pingMs > 0 ? telemetry.wan.pingMs.toFixed(0) : '--'}
              <span className="text-xs sm:text-sm text-zinc-400 ml-1">ms</span>
            </span>
            <span className="text-xs px-2 py-0.5 rounded-lg bg-[#141419] border border-[#25252e] text-emerald-400 font-semibold shrink-0">
              {telemetry.wan.stabilityGrade}
            </span>
          </div>
          <div className="text-xs font-mono text-zinc-400 flex items-center justify-between gap-1 pt-2.5 border-t border-[#18181f] tabular-nums">
            <span className="truncate">GW {telemetry.wan.gatewayPingMs || '--'}ms</span>
            <span className="truncate">Jit {telemetry.wan.jitterMs}ms</span>
          </div>
        </div>

        <div onClick={() => onNavigate('users')} className="onyx-card p-4 sm:p-5 space-y-3 cursor-pointer hover:border-[#323240] transition">
          <div className="flex items-center justify-between gap-1">
            <span className="text-xs uppercase tracking-wider text-zinc-400 font-medium truncate">Connected</span>
            <Users className="w-4 h-4 text-zinc-400 shrink-0" />
          </div>
          <div className="flex items-baseline gap-2 font-mono tabular-nums">
            <span className="text-xl sm:text-3xl font-bold text-white">{telemetry.system.onlineDevices}</span>
            <span className="text-xs sm:text-sm text-zinc-400">/ {telemetry.system.totalDevices}</span>
          </div>
          <div className="text-xs font-mono text-zinc-400 flex items-center justify-between gap-1 pt-2.5 border-t border-[#18181f]">
            {caps?.macBlock ? (
              <span className={`truncate ${telemetry.system.blockedDevices > 0 ? 'text-red-400' : ''}`}>
                {telemetry.system.blockedDevices} blocked
              </span>
            ) : (
              <span className="truncate text-emerald-400/90">Live LAN</span>
            )}
            <span className="truncate text-zinc-300">View →</span>
          </div>
        </div>

        <div onClick={() => onNavigate('wifi')} className="onyx-card p-4 sm:p-5 space-y-3 cursor-pointer hover:border-[#323240] transition">
          <div className="flex items-center justify-between gap-1">
            <span className="text-xs uppercase tracking-wider text-zinc-400 font-medium truncate">
              {hasHardwareMetrics ? 'Health' : 'Wi-Fi Fleet'}
            </span>
            <Network className="w-4 h-4 text-zinc-400 shrink-0" />
          </div>
          {hasHardwareMetrics ? (
            <>
              <div className="grid grid-cols-3 gap-1.5 font-mono text-center tabular-nums">
                <div className="onyx-inset py-1.5">
                  <div className="text-sm font-bold text-white">{telemetry.system.cpuPct ?? '--'}%</div>
                  <div className="text-[10px] text-zinc-500">CPU</div>
                </div>
                <div className="onyx-inset py-1.5">
                  <div className="text-sm font-bold text-white">{telemetry.system.ramPct ?? '--'}%</div>
                  <div className="text-[10px] text-zinc-500">RAM</div>
                </div>
                <div className="onyx-inset py-1.5">
                  <div className="text-sm font-bold text-white">{telemetry.system.tempC ?? '--'}°</div>
                  <div className="text-[10px] text-zinc-500">TEMP</div>
                </div>
              </div>
              <div className="text-xs font-mono text-zinc-400 flex justify-between gap-1 truncate">
                <span className="truncate">RX {telemetry.system.opticRxDbm || '--'}</span>
                <span className="truncate">{managedNodes.length} Nodes</span>
              </div>
            </>
          ) : (
            <>
              <div className="flex items-baseline gap-2 font-mono tabular-nums">
                <span className="text-xl sm:text-3xl font-bold text-white">{managedNodes.length || 1}</span>
                <span className="text-xs sm:text-sm text-zinc-400">{managedNodes.length === 1 ? 'router' : 'routers'}</span>
              </div>
              <div className="text-xs font-mono text-zinc-400 flex items-center justify-between pt-2.5 border-t border-[#18181f]">
                <span className="truncate">{activeDriverLabel}</span>
                <span className="text-zinc-300 shrink-0">Manage →</span>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Live Telemetry Charts */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <div className="onyx-card p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold text-zinc-100">WAN Bandwidth</span>
            <div className="flex items-center gap-3 text-xs font-mono text-zinc-400">
              <span className="text-zinc-100">— Down</span>
              <span>- - Up</span>
            </div>
          </div>
          <BandwidthChart history={telemetry.history} />
        </div>

        <div className="onyx-card p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold text-zinc-100">Latency &amp; Jitter (1.1.1.1)</span>
            <div className="flex items-center gap-3 text-xs font-mono text-zinc-400">
              <span className="text-emerald-400">— Ping</span>
              <span>- - Jitter</span>
            </div>
          </div>
          <PingChart history={telemetry.history} />
        </div>
      </div>

      {/* Online Users + Centralized Router & Extender Fleet */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <div className="onyx-card p-5 space-y-3.5">
          <div className="flex items-center justify-between">
            <span className="text-base font-semibold text-white">Online Devices</span>
            <button onClick={() => onNavigate('users')} className="text-sm text-zinc-300 hover:text-white transition">
              Manage all →
            </button>
          </div>
          <div className="divide-y divide-[#18181f]">
            {onlineList.map((d) => {
              const live = telemetry.devices[d.id];
              return (
                <div key={d.id} className="py-3 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-zinc-100 truncate flex items-center gap-2.5">
                      <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
                      <span className="truncate">{d.name}</span>
                    </div>
                    <div className="text-xs font-mono text-zinc-400 truncate mt-0.5">
                      {d.ip_address} • {d.node_label || d.wifi_band}
                    </div>
                  </div>
                  <div className="text-right font-mono text-xs sm:text-sm tabular-nums shrink-0 text-zinc-200">
                    {live?.livePingMs != null ? `${live.livePingMs} ms` : 'Online'}
                  </div>
                </div>
              );
            })}
            {onlineList.length === 0 && (
              <div className="py-8 text-center text-sm text-zinc-400">Tap <strong className="text-white">Scan All</strong> above to discover all devices on your Wi-Fi.</div>
            )}
          </div>
        </div>

        <div className="onyx-card p-5 space-y-3.5">
          <div className="flex items-center justify-between">
            <span className="text-base font-semibold text-white">Managed Modems &amp; Extenders</span>
            <button onClick={() => onNavigate('wifi')} className="text-sm text-zinc-300 hover:text-white transition">
              Wi-Fi &amp; Sync →
            </button>
          </div>
          <div className="space-y-2.5">
            {managedNodes.map((n) => (
              <div key={n.id} onClick={() => onNavigate('wifi')} className="onyx-inset px-4 py-3.5 flex items-center justify-between gap-3 cursor-pointer hover:border-[#2e2e3a] transition">
                <div className="flex items-center gap-3 min-w-0">
                  <Wifi className={`w-5 h-5 shrink-0 ${n.connected ? 'text-white' : 'text-zinc-500'}`} />
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-white truncate">
                      {n.name.replace(/\s*[-|–—]?\s*(login\s*(screen|page)?|home)$/i, '').trim() || n.name}
                    </div>
                    <div className="text-xs font-mono text-zinc-400 truncate mt-0.5">
                      {n.host} • {n.role === 'main_modem' ? 'Main Modem' : n.role === 'router' ? 'Router' : 'LAN Extender'}
                      {n.wifi_radios?.length ? ` • ${n.wifi_radios.map((w) => w.ssid).join(', ')}` : ''}
                    </div>
                  </div>
                </div>
                <span className={`text-xs font-mono px-2.5 py-1 rounded-lg border shrink-0 ${n.connected ? 'border-emerald-900 text-emerald-400 bg-emerald-950/30' : 'border-zinc-800 text-zinc-400'}`}>
                  {n.connected ? 'LINKED' : 'ADD LOGIN'}
                </span>
              </div>
            ))}
            {managedNodes.length === 0 && (
              <div className="onyx-inset p-4 text-sm text-zinc-400 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <span>Connect your Main Modem or Extender Router to manage Wi-Fi SSIDs &amp; passwords centrally.</span>
                <button onClick={openModemLogin} className="btn-onyx-secondary w-full sm:w-auto">Connect</button>
              </div>
            )}
          </div>
          {data.router.lan_ip && (
            <div className="pt-1 flex justify-end">
              <a href={`http://${data.router.lan_ip}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-xs text-zinc-400 hover:text-zinc-100">
                Open Raw Admin Page (http://{data.router.lan_ip}) <ExternalLink className="w-3.5 h-3.5" />
              </a>
            </div>
          )}
        </div>
      </div>

      {/* Universal Router Login Modal */}
      {showModemLogin && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4">
          <form onSubmit={connectModem} className="onyx-card w-full max-w-md max-h-[90dvh] overflow-y-auto p-6 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-base font-bold text-white">Connect Modem / Extender Router</h3>
                <p className="text-xs font-mono text-zinc-400 truncate mt-0.5">Detected: {data.router.model}</p>
              </div>
              <button type="button" onClick={() => setShowModemLogin(false)} className="text-zinc-400 hover:text-white p-1">
                <X className="w-5 h-5" />
              </button>
            </div>
            <p className="text-sm text-zinc-400 leading-relaxed">
              Works on Main Fiber Modems, standalone Routers, and Extender-Only Routers (Huawei, Tenda 11N/AC, OpenWrt, ZTE, TP-Link, FiberHome, ASUS, or Universal UPnP).
            </p>
            {modemLoginErr && (
              <div className="rounded-xl bg-[#1c0d10] border border-[#451a22] px-4 py-3 text-sm text-red-400">
                {modemLoginErr}
              </div>
            )}
            <div className="space-y-3.5">
              <div>
                <label className="text-xs text-zinc-400 block mb-1.5">Router Brand / Driver</label>
                <select
                  className="onyx-input"
                  value={modemCreds.driver}
                  onChange={(e) => setModemCreds({ ...modemCreds, driver: e.target.value })}
                >
                  {DRIVER_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="text-xs text-zinc-400 block mb-1.5">Router Gateway IP</label>
                <input
                  required
                  className="onyx-input font-mono"
                  placeholder="192.168.100.1 or 192.168.0.1"
                  value={modemCreds.host}
                  onChange={(e) => setModemCreds({ ...modemCreds, host: e.target.value })}
                />
              </div>
              {modemCreds.driver !== 'universal' && (
                <>
                  <div>
                    <label className="text-xs text-zinc-400 block mb-1.5">Admin Username</label>
                    <input
                      required
                      className="onyx-input"
                      placeholder="admin or root"
                      value={modemCreds.username}
                      onChange={(e) => setModemCreds({ ...modemCreds, username: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className="text-xs text-zinc-400 block mb-1.5">Admin Password</label>
                    <input
                      required
                      type="password"
                      className="onyx-input"
                      placeholder="Printed under your router"
                      value={modemCreds.password}
                      onChange={(e) => setModemCreds({ ...modemCreds, password: e.target.value })}
                    />
                  </div>
                </>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-[#18181f]">
              {routerConnected ? (
                <button type="button" onClick={disconnectModem} className="btn-onyx-danger">
                  <LogOut className="w-4 h-4" /> Disconnect
                </button>
              ) : <span />}
              <div className="flex items-center gap-2 ml-auto">
                <button type="button" onClick={() => setShowModemLogin(false)} className="btn-onyx-secondary">Cancel</button>
                <button type="submit" disabled={loggingIn} className="btn-onyx-primary">
                  {loggingIn ? 'Connecting...' : 'Sign In & Sync'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
