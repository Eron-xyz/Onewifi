import { Sheet } from '../components/Sheet';
import React, { useState } from 'react';
import {
  ExternalLink,
  Gauge,
  KeyRound,
  LogOut,
  RefreshCw,
  RotateCcw,
  Wifi,
  X,
  Zap,
} from 'lucide-react';
import { api, formatUptime } from '../api';
import type { BootstrapPayload, SpeedTestResult, TelemetrySnapshot } from '../types';
import { BandwidthChart, PingChart } from '../components/Charts';

interface Props {
  stale: boolean;
  data: BootstrapPayload;
  telemetry: TelemetrySnapshot;
  onRefresh: () => Promise<void>;
  onNavigate: (tab: string, nodeId?: number) => void;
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
  { value: 'universal', label: 'Standard Router (HTTP Login)' },
];

function formatBytesCompact(bytes: number): string {
  if (!bytes) return '0 MB';
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 10) return `${gb.toFixed(1)} GB`;
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
}

function splitRate(mbps: number): { value: string; unit: string } {
  if (mbps < 1) {
    return { value: `${Math.round(mbps * 1000)}`, unit: 'Kbps' };
  }
  return { value: mbps >= 100 ? mbps.toFixed(0) : mbps >= 10 ? mbps.toFixed(1) : mbps.toFixed(2), unit: 'Mbps' };
}

export const OverviewView: React.FC<Props> = ({ data, telemetry, onRefresh, onNavigate, notify, stale }) => {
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
  const cleanModel =
    (data.router.model || 'Wi-Fi Router').replace(/\s*[-|–—]?\s*(login\s*(screen|page)?|home)$/i, '').trim() || 'Wi-Fi Router';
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
      const { warning } = await api<{ warning?: string }>('/modem/disconnect', { method: 'POST' });
      if (warning) window.alert(warning);
      setShowModemLogin(false);
      await onRefresh();
      if (!warning) notify('Disconnected router admin session.', 'info');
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
      return st ? st === 'online' || st === 'limited' : d.is_online && !d.is_blocked;
    })
    .slice(0, 5);

  const up = splitRate(telemetry.wan.upMbps);
  const down = splitRate(telemetry.wan.downMbps);
  const metrics = [
    ['Download', down.value, down.unit],
    ['Upload', up.value, up.unit],
    ['Ping', telemetry.wan.pingMs > 0 ? Math.round(telemetry.wan.pingMs) : '—', 'ms'],
  ];

  return (
    <div className="space-y-4 sm:space-y-6">
      <section className="network-summary" aria-label="Network overview">
        <div className="min-w-0 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xl sm:text-2xl font-semibold tracking-tight break-words min-w-0">
              {data.wifiNetworks.find(r => r.enabled)?.ssid || cleanModel}
            </h2>
            <span className="text-sm text-zinc-300 inline-flex items-center gap-2">
              <Wifi className={`w-4 h-4 ${!stale && telemetry.wan.connectionStatus === 'Connected' ? 'text-[var(--signal)]' : 'text-amber-300'}`} />
              {stale ? 'Status unknown' : telemetry.wan.connectionStatus || 'Checking'}
            </span>
          </div>
          <dl className="grid grid-cols-3 gap-2 sm:gap-4">
            {metrics.map(([name, value, unit]) => (
              <div key={name}>
                <dt className="text-xs sm:text-sm text-zinc-400">{name}</dt>
                <dd className="flex flex-wrap items-baseline gap-x-1.5 mt-1 tabular-nums">
                  <span className="text-2xl sm:text-3xl font-semibold tracking-tight">{value}</span>
                  <span className="text-xs text-zinc-400">{unit}</span>
                </dd>
              </div>
            ))}
          </dl>
          <div className="grid grid-cols-2 gap-2 sm:flex sm:gap-3">
              <button
                onClick={runSpeedTest}
                disabled={testingSpeed}
                className="btn-onyx-primary flex-1 sm:flex-initial px-2.5 sm:px-4 text-xs sm:text-sm min-w-0"
              >
                <Gauge className={`w-4 h-4 shrink-0 ${testingSpeed ? 'animate-spin' : ''}`} />
                <span className="truncate">{testingSpeed ? 'Testing...' : 'Speed test'}</span>
              </button>
              <button
                onClick={syncAll}
                disabled={syncing}
                className="btn-onyx-secondary flex-1 sm:flex-initial px-2.5 sm:px-4 text-xs sm:text-sm min-w-0"
              >
                <RefreshCw className={`w-4 h-4 shrink-0 ${syncing ? 'animate-spin' : ''}`} />
                <span className="truncate">{syncing ? 'Scanning' : 'Scan devices'}</span>
              </button>
          </div>
        </div>
        <figure>
          <figcaption className="flex items-center justify-between gap-2 text-xs sm:text-sm mb-2">
            <span className="font-semibold">{stale ? 'Last activity' : 'Live traffic'}</span>
            <span className="flex items-center gap-3 text-xs">
              <span className="text-[var(--signal)]">━ Download</span>
              <span className="text-[#b5b5ff]">┄ Upload</span>
            </span>
          </figcaption>
          {telemetry.history.length > 1 ? <BandwidthChart history={telemetry.history} /> :
            <p className="py-8 text-center text-sm text-zinc-400">{stale ? 'Traffic unavailable' : 'Waiting for traffic data…'}</p>}
        </figure>
      </section>
      {/* Measured Real Speed Strip */}
      {speedResult && (
        <div className="onyx-card p-4 sm:px-5 sm:py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-sm font-mono">
          <span className="text-xs sm:text-sm text-zinc-400">Last speed test</span>
          <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-x-5 gap-y-2 tabular-nums text-xs sm:text-sm">
            <span className="text-white font-bold">↓ {speedResult.measuredDownMbps} Mbps</span>
            <span className="text-zinc-200">↑ {speedResult.measuredUpMbps} Mbps</span>
            <span className="text-zinc-400">Ping {Math.round(speedResult.idlePingMs)}→{Math.round(speedResult.loadedPingMs)}ms</span>
            <span className="px-2.5 py-0.5 rounded-lg bg-[#141419] border border-[#27272f] text-emerald-400 font-semibold w-fit">
              Bufferbloat {speedResult.bufferbloatGrade}
            </span>
          </div>
        </div>
      )}

      {/* Online Users + Centralized Router & Extender Fleet */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <div className="onyx-card p-4 sm:p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-base font-semibold text-white">{stale ? 'Last seen online' : 'Devices online'} · {telemetry.system.onlineDevices}</h3>
            <button
              type="button"
              onClick={() => onNavigate('users')}
              className="min-h-[44px] px-2 -mr-2 inline-flex items-center text-sm text-[var(--signal)] hover:text-white whitespace-nowrap shrink-0 transition"
            >
              Manage all →
            </button>
          </div>
          <div className="divide-y divide-[#18181f]">
            {onlineList.map((d) => {
              const live = telemetry.devices[d.id];
              const isExt = Boolean(d.node_host && data.router.lan_ip && d.node_host !== data.router.lan_ip);
              return (
                <div key={d.id} className="py-3 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-zinc-100 truncate flex items-center gap-2">
                      <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
                      <span className="truncate">{d.name}</span>
                      {isExt && (
                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-white text-zinc-950 font-semibold shrink-0">
                          EXT
                        </span>
                      )}
                    </div>
                    <div className="text-xs font-mono text-zinc-400 truncate mt-0.5">
                      {d.ip_address} • {isExt ? `${d.node_host} • ${d.wifi_band}` : d.wifi_band}
                    </div>
                  </div>
                  <div className="text-right font-mono text-xs sm:text-sm tabular-nums shrink-0 text-zinc-200">
                    {live?.livePingMs != null ? `${live.livePingMs} ms` : 'Online'}
                  </div>
                </div>
              );
            })}
            {onlineList.length === 0 && (
              <div className="py-8 text-center text-sm text-zinc-400">
                Select <strong className="text-white">Scan devices</strong> above to discover all devices on your Wi-Fi.
              </div>
            )}
          </div>
        </div>

        <div className="onyx-card p-4 sm:p-5 space-y-3">
          <div className="flex items-center flex-wrap justify-between gap-x-2">
            <h3 className="text-base font-semibold text-white">Routers &amp; extenders</h3>
            <button
              type="button"
              onClick={() => onNavigate('wifi')}
              className="min-h-[44px] px-2 -mr-2 inline-flex items-center text-sm text-[var(--signal)] hover:text-white whitespace-nowrap shrink-0 transition"
            >
              Settings →
            </button>
          </div>
          <div className="divide-y divide-[#26282e]">
            {managedNodes.map((n) => (
              <button
                key={n.id}
                type="button"
                onClick={() => onNavigate('wifi', n.id)}
                className="w-full text-left py-3.5 flex items-center justify-between gap-3 hover:bg-white/5 active:scale-[0.99] transition"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <Wifi className={`w-5 h-5 shrink-0 ${n.connected ? 'text-[var(--signal)]' : 'text-zinc-500'}`} />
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
                <span
                  className={`text-[11px] font-mono px-2.5 py-1 rounded-lg border shrink-0 ${
                    n.connected ? 'border-emerald-900 text-emerald-400 bg-emerald-950/30' : 'border-zinc-800 text-zinc-400'
                  }`}
                >
                  {stale ? 'Last seen' : n.connected ? 'Connected' : 'Sign in'}
                </span>
              </button>
            ))}
            {managedNodes.length === 0 && (
              <div className="onyx-inset p-4 text-sm text-zinc-400 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <span>Connect your Main Modem or Extender Router to manage network names and passwords centrally.</span>
                <button onClick={openModemLogin} className="btn-onyx-secondary w-full sm:w-auto">
                  Connect
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      <details className="onyx-card px-4 sm:px-6">
        <summary className="py-4 font-semibold">Connection details</summary>
        <p className="text-sm text-zinc-400 pb-4 break-words">
          Received {formatBytesCompact(telemetry.wan.totalBytesReceived)} · Gateway {telemetry.wan.gatewayPingMs || '—'} ms · Jitter {telemetry.wan.jitterMs} ms
        </p>
        <div className="min-w-0 pb-4 space-y-2.5">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <h3 className="text-sm font-semibold text-zinc-100">Latency &amp; Jitter (1.1.1.1)</h3>
            <div className="flex items-center gap-3 text-xs font-mono text-zinc-400 shrink-0">
              <span className="text-emerald-400">— Ping</span>
              <span>- - Jitter</span>
            </div>
          </div>
          <PingChart history={telemetry.history} />
        </div>
      </details>

      <details className="onyx-card px-4 sm:px-6">
        <summary className="py-4 font-semibold">Manage router</summary>
        <div className="space-y-4 pb-4">
          <p className="break-words text-sm">{cleanModel} · {activeDriverLabel}</p>
          <div className="text-xs sm:text-sm font-mono text-zinc-400 flex flex-wrap gap-x-3.5 gap-y-1">
            <span>Gateway {data.router.lan_ip || '--'}</span>
            {data.router.public_ip && <span>Public {data.router.public_ip}</span>}
            {data.router.isp && <span className="truncate max-w-full sm:max-w-[260px]">{data.router.isp}</span>}
            {telemetry.system.uptimeSec > 0 && <span>Uptime {formatUptime(telemetry.system.uptimeSec)}</span>}
          </div>
          {hasHardwareMetrics && (
            <p className="text-sm text-zinc-300 break-words">
              CPU {telemetry.system.cpuPct ?? '—'}% · RAM {telemetry.system.ramPct ?? '—'}% · Temperature {telemetry.system.tempC ?? '—'}°C · Optical RX {telemetry.system.opticRxDbm || '—'}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              onClick={openModemLogin}
              className={`${routerConnected ? 'btn-onyx-secondary' : 'btn-onyx-primary'} px-3 sm:px-4 text-xs sm:text-sm min-w-0`}
            >
              <KeyRound className="w-4 h-4 shrink-0" />
              <span className="truncate">{routerConnected ? 'Change login' : 'Connect router'}</span>
            </button>
            {caps?.wifiBoost && (
              <button
                onClick={toggleBoost}
                disabled={boosting}
                className={`${data.qos.gaming_boost_enabled ? 'btn-onyx-primary' : 'btn-onyx-secondary'} px-3 sm:px-4 text-xs sm:text-sm min-w-0`}
              >
                <Zap className="w-4 h-4 shrink-0" />
                <span className="truncate">{data.qos.gaming_boost_enabled ? 'Boost: ON' : 'Boost Ping'}</span>
              </button>
            )}
            {caps?.reboot !== false && (
              <button onClick={rebootModem} title="Reboot Router" aria-label="Reboot Router" className="btn-onyx-danger">
                <RotateCcw className="w-4 h-4" /> Reboot router
              </button>
            )}
          </div>
          {data.router.lan_ip && (
            <div className="pt-1 flex justify-end">
              <a
                href={`http://${data.router.lan_ip}`}
                target="_blank"
                rel="noreferrer"
                className="min-h-[44px] inline-flex items-center gap-1.5 text-xs text-zinc-400 hover:text-zinc-100"
              >
                Open router settings (http://{data.router.lan_ip}) <ExternalLink className="w-3.5 h-3.5 shrink-0" />
              </a>
            </div>
          )}
        </div>
      </details>

      {/* Universal Router Login Modal (Mobile Bottom Sheet) */}
      {showModemLogin && (
        <Sheet title="Connect router" onDismiss={() => setShowModemLogin(false)}>
          <form onSubmit={connectModem} className="onyx-modal-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="sm:hidden w-10 h-1 rounded-full bg-zinc-700 mx-auto mb-1" />
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-base font-bold text-white">Connect Modem / Extender</h3>
                <p className="text-xs font-mono text-zinc-400 truncate mt-0.5">Detected: {cleanModel}</p>
              </div>
              <button type="button" onClick={() => setShowModemLogin(false)} className="btn-onyx-icon" aria-label="Close">
                <X className="w-5 h-5" />
              </button>
            </div>
            <p className="text-sm text-zinc-400 leading-relaxed">
              Use your router administrator login. This can differ from your Wi-Fi password.
            </p>
            {modemLoginErr && (
              <div className="rounded-xl bg-[#1c0d10] border border-[#451a22] px-4 py-3 text-sm text-red-400">
                {modemLoginErr}
              </div>
            )}
            <div className="space-y-3.5">
              <div>
                <label htmlFor="admin-username" className="text-xs text-zinc-400 block mb-1.5">Admin Username</label>
                <input id="admin-username"
                  required
                  className="onyx-input"
                  placeholder="admin or root"
                  value={modemCreds.username}
                  onChange={(e) => setModemCreds({ ...modemCreds, username: e.target.value })}
                />
              </div>
              <div>
                <label htmlFor="admin-password" className="text-xs text-zinc-400 block mb-1.5">Admin Password</label>
                <input id="admin-password"
                  required
                  type="password"
                  className="onyx-input"
                  placeholder="Router password"
                  value={modemCreds.password}
                  onChange={(e) => setModemCreds({ ...modemCreds, password: e.target.value })}
                />
              </div>
              <details className="space-y-3">
                <summary className="py-2 text-sm text-zinc-300">Advanced connection settings</summary>
                <div>
                  <label htmlFor="router-brand-driver" className="text-xs text-zinc-400 block mb-1.5">Router brand</label>
                  <select id="router-brand-driver"
                    className="onyx-input"
                    value={modemCreds.driver}
                    onChange={(e) => setModemCreds({ ...modemCreds, driver: e.target.value })}
                  >
                    {DRIVER_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="router-gateway-ip" className="text-xs text-zinc-400 block mb-1.5">Router address</label>
                  <input id="router-gateway-ip"
                    className="onyx-input font-mono"
                    placeholder="192.168.100.1 or 192.168.0.1"
                    value={modemCreds.host}
                    onChange={(e) => setModemCreds({ ...modemCreds, host: e.target.value })}
                  />
                </div>
              </details>
            </div>
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pt-3 border-t border-[#18181f]">
              {routerConnected ? (
                <button type="button" onClick={disconnectModem} className="btn-onyx-danger w-full sm:w-auto">
                  <LogOut className="w-4 h-4" /> Disconnect
                </button>
              ) : (
                <span className="hidden sm:inline" />
              )}
              <div className="grid grid-cols-2 sm:flex items-center gap-2 sm:ml-auto">
                <button type="button" onClick={() => setShowModemLogin(false)} className="btn-onyx-secondary">
                  Cancel
                </button>
                <button type="submit" disabled={loggingIn} className="btn-onyx-primary">
                  {loggingIn ? 'Connecting...' : 'Connect'}
                </button>
              </div>
            </div>
          </form>
        </Sheet>
      )}
    </div>
  );
};
