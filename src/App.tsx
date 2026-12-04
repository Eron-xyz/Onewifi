import React, { useCallback, useEffect, useState } from 'react';
import {
  Download,
  ExternalLink,
  LayoutGrid,
  Lock,
  Radio,
  RefreshCw,
  Server,
  Settings2,
  ShieldCheck,
  Users,
  Wifi,
  X,
} from 'lucide-react';
import {
  api,
  checkAgentHealth,
  DEFAULT_LOCAL_AGENT_URL,
  getAgentUrl,
  isHostedMode,
  setAgentUrl,
  setStoredToken,
  subscribeTelemetryStream,
} from './api';
import type { BootstrapPayload, TelemetrySnapshot } from './types';
import { OverviewView } from './views/OverviewView';
import { UsersView } from './views/UsersView';
import { WifiBoostView } from './views/WifiBoostView';
import { SystemView } from './views/SystemView';

type NavTab = 'overview' | 'users' | 'wifi' | 'system';

interface Toast {
  id: number;
  msg: string;
  type: 'success' | 'error' | 'info';
}

const NAV_ITEMS: { id: NavTab; label: string; shortLabel: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { id: 'overview', label: 'Overview', shortLabel: 'Overview', icon: LayoutGrid },
  { id: 'users', label: 'Users', shortLabel: 'Users', icon: Users },
  { id: 'wifi', label: 'Wi-Fi', shortLabel: 'Wi-Fi', icon: Wifi },
  { id: 'system', label: 'System', shortLabel: 'System', icon: Settings2 },
];

function formatCompactRate(mbps: number): string {
  if (mbps < 1) return `${Math.round(mbps * 1000)} Kbps`;
  return `${mbps.toFixed(1)} Mbps`;
}

export default function App() {
  const [tab, setTab] = useState<NavTab>('overview');
  const [data, setData] = useState<BootstrapPayload | null>(null);
  const [telemetry, setTelemetry] = useState<TelemetrySnapshot | null>(null);
  const [streamLive, setStreamLive] = useState(false);
  const [needsLogin, setNeedsLogin] = useState(false);
  const [agentOffline, setAgentOffline] = useState(false);
  const [agentInput, setAgentInput] = useState(() => getAgentUrl() || DEFAULT_LOCAL_AGENT_URL);
  const [checkingAgent, setCheckingAgent] = useState(false);
  const [showAgentModal, setShowAgentModal] = useState(false);
  const [loginForm, setLoginForm] = useState({ username: 'admin', password: '' });
  const [loginError, setLoginError] = useState('');
  const [toasts, setToasts] = useState<Toast[]>([]);

  const hosted = isHostedMode();
  const activeAgent = getAgentUrl();

  const notify = useCallback((msg: string, type: 'success' | 'error' | 'info' = 'info') => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev.slice(-2), { id, msg, type }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3800);
  }, []);

  const selectTab = useCallback((next: NavTab) => {
    setTab(next);
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, []);

  const loadBootstrap = useCallback(async () => {
    try {
      const payload = await api<BootstrapPayload>('/bootstrap');
      setData(payload);
      setTelemetry(payload.telemetry);
      setNeedsLogin(false);
      setAgentOffline(false);
    } catch (e) {
      const msg = (e as Error).message;
      if (msg === 'UNAUTHORIZED') {
        setNeedsLogin(true);
        setAgentOffline(false);
      } else if (msg === 'AGENT_OFFLINE') {
        setAgentOffline(true);
      } else {
        notify(`Connection error: ${msg}`, 'error');
      }
    }
  }, [notify]);

  useEffect(() => {
    loadBootstrap();
  }, [loadBootstrap]);

  // Auto-refresh devices list once background full LAN sweep finishes (6s after initial open)
  useEffect(() => {
    if (!data) return;
    const t = window.setTimeout(() => {
      loadBootstrap();
    }, 6500);
    return () => window.clearTimeout(t);
  }, [Boolean(data), loadBootstrap]);

  useEffect(() => {
    if (!agentOffline) return;
    const id = window.setInterval(async () => {
      const ok = await checkAgentHealth();
      if (ok) {
        setAgentOffline(false);
        loadBootstrap();
      }
    }, 2500);
    return () => window.clearInterval(id);
  }, [agentOffline, loadBootstrap]);

  useEffect(() => {
    if (needsLogin || agentOffline || !data) return;
    return subscribeTelemetryStream(
      (snap) => setTelemetry(snap),
      (live) => setStreamLive(live)
    );
  }, [needsLogin, agentOffline, Boolean(data), activeAgent]);

  const handleSaveAgentUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    setCheckingAgent(true);
    try {
      setAgentUrl(agentInput);
      const ok = await checkAgentHealth(agentInput);
      if (ok) {
        setAgentOffline(false);
        setShowAgentModal(false);
        await loadBootstrap();
        notify(`Connected to OneWiFi Local Agent (${getAgentUrl() || 'local'})`, 'success');
      } else {
        notify(`No OneWiFi Agent responding at ${agentInput}. Start start-agent.bat first.`, 'error');
      }
    } finally {
      setCheckingAgent(false);
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError('');
    try {
      const res = await api<{ token: string }>('/auth/login', {
        method: 'POST',
        body: JSON.stringify(loginForm),
      });
      setStoredToken(res.token);
      setNeedsLogin(false);
      await loadBootstrap();
    } catch (err) {
      setLoginError((err as Error).message);
    }
  };

  if (agentOffline && !data) {
    return (
      <div className="min-h-[100dvh] bg-[#050507] text-zinc-100 flex items-center justify-center p-4">
        <div className="onyx-card w-full max-w-xl p-6 sm:p-8 space-y-6">
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-3.5">
              <div className="w-12 h-12 rounded-xl bg-white text-zinc-950 flex items-center justify-center shrink-0">
                <Wifi className="w-6 h-6" />
              </div>
              <div>
                <h1 className="text-xl font-bold tracking-tight text-white">OneWiFi</h1>
                <p className="text-sm text-zinc-400">Universal Modem &amp; Router Manager</p>
              </div>
            </div>
            <span className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-mono bg-[#111116] border border-[#24242d] text-zinc-300">
              <span className="w-2 h-2 rounded-full bg-amber-500 animate-pulse" />
              Waiting for Agent
            </span>
          </div>

          <p className="text-sm text-zinc-400 leading-relaxed">
            Run the lightweight <strong className="text-zinc-200">OneWiFi Local Agent</strong> on any PC on your Wi-Fi (or install <strong className="text-zinc-200">OneWiFi.apk</strong> on Android). This page connects automatically once started.
          </p>

          <div className="space-y-3">
            <div className="onyx-inset p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="space-y-1">
                <div className="text-sm font-semibold text-white">1. Download OneWiFi Local Agent</div>
                <div className="text-xs text-zinc-400">
                  Windows / macOS / Linux. Requires{' '}
                  <a href="https://nodejs.org" target="_blank" rel="noreferrer" className="text-zinc-200 underline underline-offset-2 inline-flex items-center gap-1">
                    Node.js 22+ <ExternalLink className="w-3 h-3" />
                  </a>
                </div>
              </div>
              <a href="/downloads/onewifi-agent.zip" download="onewifi-agent.zip" className="btn-onyx-primary w-full sm:w-auto">
                <Download className="w-4 h-4" />
                Download Agent
              </a>
            </div>

            <div className="onyx-inset p-4 space-y-1.5">
              <div className="text-sm font-semibold text-white">2. Unzip &amp; Launch</div>
              <div className="text-xs text-zinc-400 leading-relaxed">
                Extract <span className="font-mono text-zinc-200">onewifi-agent.zip</span> and run{' '}
                <span className="font-mono text-zinc-200">start-agent.bat</span> (Windows) or{' '}
                <span className="font-mono text-zinc-200">./start-agent.sh</span>.
              </div>
            </div>
          </div>

          <form onSubmit={handleSaveAgentUrl} className="space-y-2.5 pt-2 border-t border-[#18181f]">
            <label className="text-xs text-zinc-400 block">Local Agent URL</label>
            <div className="flex flex-col sm:flex-row gap-2.5">
              <input
                className="onyx-input font-mono flex-1"
                value={agentInput}
                onChange={(e) => setAgentInput(e.target.value)}
                placeholder="http://localhost:4000"
              />
              <button type="submit" disabled={checkingAgent} className="btn-onyx-secondary w-full sm:w-auto">
                <RefreshCw className={`w-4 h-4 ${checkingAgent ? 'animate-spin' : ''}`} />
                {checkingAgent ? 'Checking...' : 'Connect'}
              </button>
            </div>
          </form>

          <div className="flex items-start gap-3 text-xs text-zinc-400 leading-relaxed">
            <ShieldCheck className="w-5 h-5 text-emerald-500 shrink-0 mt-0.5" />
            <span>
              <strong className="text-zinc-200">Universal &amp; Private:</strong> Manage Main Modems, Wi-Fi Routers, and LAN Extenders together. Passwords stay 100% encrypted on your own device.
            </span>
          </div>
        </div>
      </div>
    );
  }

  if (needsLogin) {
    return (
      <div className="min-h-[100dvh] bg-[#050507] flex items-center justify-center p-4">
        <form onSubmit={handleLogin} className="onyx-card w-full max-w-md p-6 sm:p-8 space-y-5">
          <div className="space-y-2">
            <div className="w-12 h-12 rounded-xl bg-white text-zinc-950 flex items-center justify-center">
              <Lock className="w-6 h-6" />
            </div>
            <h1 className="text-xl font-bold text-white pt-1">OneWiFi Console</h1>
            <p className="text-sm text-zinc-400">Default: admin / onewifi123</p>
          </div>
          {loginError && <div className="rounded-xl bg-[#1c0d10] border border-[#451a22] px-4 py-3 text-sm text-red-400">{loginError}</div>}
          <div className="space-y-3">
            <input className="onyx-input" placeholder="Username" value={loginForm.username} onChange={(e) => setLoginForm({ ...loginForm, username: e.target.value })} />
            <input type="password" className="onyx-input" placeholder="Password" value={loginForm.password} onChange={(e) => setLoginForm({ ...loginForm, password: e.target.value })} />
          </div>
          <button type="submit" className="btn-onyx-primary w-full py-3">Unlock</button>
        </form>
      </div>
    );
  }

  if (!data || !telemetry) {
    return (
      <div className="min-h-[100dvh] bg-[#050507] flex flex-col items-center justify-center gap-4 text-zinc-400 p-4">
        <Radio className="w-9 h-9 text-zinc-200 animate-pulse" />
        <div className="text-sm font-mono tracking-wide uppercase">Detecting Wi-Fi Router &amp; Devices...</div>
      </div>
    );
  }

  const modemStatus = telemetry.modemStatus || data.modemStatus;
  const routerLinked = Boolean(modemStatus?.huaweiAdminSession?.connected);
  const currentNav = NAV_ITEMS.find((n) => n.id === tab);

  return (
    <div className="min-h-[100dvh] bg-[#050507] text-zinc-100 flex w-full">
      {/* Upscaled Black Onyx Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col w-64 shrink-0 border-r border-[#1a1a22] bg-[#070709] p-5 justify-between sticky top-0 h-screen overflow-y-auto">
        <div className="space-y-8">
          <div className="flex items-center gap-3 px-2 pt-1">
            <div className="w-10 h-10 rounded-xl bg-white text-zinc-950 flex items-center justify-center shrink-0">
              <Wifi className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="text-lg font-bold tracking-tight text-white leading-tight">OneWiFi</div>
              <div className="text-xs font-mono text-zinc-500 truncate">{data.router.lan_ip || 'Auto Gateway'}</div>
            </div>
          </div>

          <nav className="space-y-1.5">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  onClick={() => selectTab(item.id)}
                  className={`w-full flex items-center justify-between px-3.5 py-3 rounded-xl text-sm font-medium transition border ${
                    active
                      ? 'bg-[#15151b] text-white border-[#2a2a34]'
                      : 'text-zinc-400 hover:text-zinc-100 hover:bg-[#0e0e13] border-transparent'
                  }`}
                >
                  <span className="flex items-center gap-3">
                    <Icon className={`w-5 h-5 ${active ? 'text-white' : 'text-zinc-500'}`} />
                    {item.label}
                  </span>
                  {item.id === 'users' && (
                    <span className="font-mono text-xs px-2 py-0.5 rounded-md bg-[#111116] text-zinc-200 tabular-nums">
                      {telemetry.system.onlineDevices}
                    </span>
                  )}
                  {item.id === 'wifi' && (data.nodes?.length || 0) > 0 && (
                    <span className="font-mono text-xs px-2 py-0.5 rounded-md bg-[#111116] text-zinc-300 tabular-nums">
                      {data.nodes?.length}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>

        {/* Live Status Footer */}
        <div className="space-y-2.5">
          {hosted && (
            <button
              onClick={() => {
                setAgentInput(getAgentUrl() || DEFAULT_LOCAL_AGENT_URL);
                setShowAgentModal(true);
              }}
              className="w-full onyx-inset px-3.5 py-2.5 flex items-center justify-between text-xs font-mono text-zinc-400 hover:text-white transition"
            >
              <span className="flex items-center gap-2 truncate">
                <Server className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                <span className="truncate">{activeAgent.replace(/^https?:\/\//, '')}</span>
              </span>
              <span className="text-zinc-500">Edit</span>
            </button>
          )}

          <div className="onyx-inset p-4 space-y-3">
            <div className="flex items-center justify-between text-xs">
              <span className="flex items-center gap-2 text-zinc-300 truncate">
                <span className={`w-2 h-2 rounded-full shrink-0 ${streamLive ? 'bg-emerald-500' : 'bg-zinc-600'}`} />
                {routerLinked ? 'Router Linked' : modemStatus?.upnpConnected ? 'UPnP Live' : 'LAN Live'}
              </span>
              <span className="font-mono text-zinc-100 font-semibold tabular-nums shrink-0">{telemetry.wan.pingMs > 0 ? `${telemetry.wan.pingMs}ms` : '--'}</span>
            </div>
            <div className="grid grid-cols-2 gap-2 pt-2 border-t border-[#18181f] font-mono text-xs tabular-nums">
              <div>
                <div className="text-[11px] text-zinc-500 uppercase">Down</div>
                <div className="text-zinc-100 font-medium truncate">{formatCompactRate(telemetry.wan.downMbps)}</div>
              </div>
              <div>
                <div className="text-[11px] text-zinc-500 uppercase">Up</div>
                <div className="text-zinc-400 truncate">{formatCompactRate(telemetry.wan.upMbps)}</div>
              </div>
            </div>
          </div>
        </div>
      </aside>

      {/* Main Column */}
      <div className="flex-1 flex flex-col min-w-0 w-full">
        <header className="sticky top-0 z-30 h-16 border-b border-[#18181f] bg-[#050507]/95 backdrop-blur-md px-4 sm:px-8 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="lg:hidden w-8 h-8 rounded-lg bg-white text-zinc-950 flex items-center justify-center shrink-0">
              <Wifi className="w-4 h-4" />
            </div>
            <h1 className="text-base sm:text-lg font-bold tracking-tight text-white truncate">
              {currentNav?.label}
            </h1>
            <span className="hidden md:inline text-sm text-zinc-700">/</span>
            <span className="hidden md:inline text-sm font-mono text-zinc-400 truncate max-w-[320px]">
              {(data.router.model || '').replace(/\s*[-|–—]?\s*(login\s*(screen|page)?|home)$/i, '').trim()}
            </span>
          </div>

          <div className="flex items-center gap-2.5 text-xs sm:text-sm font-mono tabular-nums shrink-0">
            <span className="hidden md:inline-flex items-center gap-2.5 px-3.5 py-1.5 rounded-xl bg-[#0b0b0e] border border-[#1d1d24] text-zinc-200">
              ↓ {formatCompactRate(telemetry.wan.downMbps)}
              <span className="text-zinc-700">|</span>
              ↑ {formatCompactRate(telemetry.wan.upMbps)}
            </span>
            <span className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-[#0b0b0e] border border-[#1d1d24] text-zinc-100">
              <span className={`w-2 h-2 rounded-full ${telemetry.wan.pingMs > 0 && telemetry.wan.pingMs < 40 ? 'bg-emerald-500' : telemetry.wan.pingMs > 0 ? 'bg-amber-500' : 'bg-zinc-600'}`} />
              {telemetry.wan.pingMs > 0 ? `${telemetry.wan.pingMs.toFixed(0)} ms` : '--'}
            </span>
          </div>
        </header>

        <main className="flex-1 px-4 sm:px-6 lg:px-8 py-5 sm:py-7 pb-28 lg:pb-12 max-w-[1380px] w-full mx-auto min-w-0">
          {tab === 'overview' && (
            <OverviewView data={data} telemetry={telemetry} onRefresh={loadBootstrap} onNavigate={(t) => selectTab(t as NavTab)} notify={notify} />
          )}
          {tab === 'users' && <UsersView data={data} telemetry={telemetry} onRefresh={loadBootstrap} notify={notify} />}
          {tab === 'wifi' && <WifiBoostView data={data} telemetry={telemetry} onRefresh={loadBootstrap} notify={notify} />}
          {tab === 'system' && <SystemView data={data} telemetry={telemetry} onRefresh={loadBootstrap} notify={notify} />}
        </main>

        {/* Native Upscaled Mobile Bottom Navigation Bar */}
        <nav
          className="lg:hidden fixed bottom-0 inset-x-0 z-40 bg-[#070709]/95 backdrop-blur-md border-t border-[#1c1c24] px-2 pt-2 grid grid-cols-4 gap-1"
          style={{ paddingBottom: 'max(0.55rem, env(safe-area-inset-bottom))' }}
        >
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => selectTab(item.id)}
                className={`flex flex-col items-center justify-center gap-1 py-2 rounded-xl text-xs font-medium transition min-w-0 ${
                  active ? 'bg-[#16161d] text-white' : 'text-zinc-500 active:text-zinc-200'
                }`}
              >
                <div className="relative">
                  <Icon className={`w-5 h-5 ${active ? 'text-white' : 'text-zinc-500'}`} />
                  {item.id === 'users' && telemetry.system.onlineDevices > 0 && (
                    <span className="absolute -top-1.5 -right-3.5 px-1.5 min-w-[18px] text-center rounded-full bg-white text-zinc-950 font-mono text-[10px] font-bold leading-4">
                      {telemetry.system.onlineDevices}
                    </span>
                  )}
                </div>
                <span className="truncate">{item.shortLabel}</span>
              </button>
            );
          })}
        </nav>
      </div>

      {/* Edit Local Agent Modal */}
      {showAgentModal && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <form onSubmit={handleSaveAgentUrl} className="onyx-card w-full max-w-md p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-white">Local Router Agent URL</h3>
              <button type="button" onClick={() => setShowAgentModal(false)} className="text-zinc-400 hover:text-white p-1">
                <X className="w-5 h-5" />
              </button>
            </div>
            <p className="text-sm text-zinc-400">
              Point this dashboard to the OneWiFi Local Agent running on your PC (default: <span className="font-mono text-zinc-200">http://localhost:4000</span>).
            </p>
            <input className="onyx-input font-mono" value={agentInput} onChange={(e) => setAgentInput(e.target.value)} placeholder="http://localhost:4000" />
            <div className="flex justify-end gap-2 pt-2 border-t border-[#18181f]">
              <button type="button" onClick={() => setShowAgentModal(false)} className="btn-onyx-secondary">Cancel</button>
              <button type="submit" disabled={checkingAgent} className="btn-onyx-primary">
                {checkingAgent ? 'Testing...' : 'Save & Connect'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Mobile-Safe Upscaled Onyx Toast Stack */}
      <div className="fixed bottom-24 lg:bottom-6 left-4 right-4 sm:left-auto sm:right-6 z-50 space-y-2.5 sm:max-w-md sm:w-full pointer-events-none">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`pointer-events-auto rounded-xl px-4 py-3.5 text-sm font-medium shadow-2xl border break-words ${
              t.type === 'success'
                ? 'bg-[#0b120e] border-emerald-900/80 text-emerald-300'
                : t.type === 'error'
                ? 'bg-[#140a0c] border-red-900/80 text-red-300'
                : 'bg-[#111116] border-[#272730] text-zinc-100'
            }`}
          >
            {t.msg}
          </div>
        ))}
      </div>
    </div>
  );
}
