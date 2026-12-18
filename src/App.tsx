import { Sheet, SheetFeedback } from './components/Sheet';
import React, { useCallback, useEffect, useState } from 'react';
import {
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  LayoutGrid,
  Lock,
  LogOut,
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
  isNativeApp,
  setAgentUrl,
  setStoredToken,
  subscribeTelemetryStream,
} from './api';
import type { BootstrapPayload, TelemetrySnapshot } from './types';
import { OverviewView } from './views/OverviewView';
import { UsersView } from './views/UsersView';
import { WifiBoostView, type SyncResult } from './views/WifiBoostView';
import { PhoneAgent } from './components/PhoneAgent';
import { SharedAccess } from './components/SharedAccess';
import { WaitingNotice } from './components/ApprovalAlerts';
import { NextExpiry } from './components/AccessActivity';
import { deviceGroup, type DeviceGroup } from './components/ApprovalPanel';
import { linkedHost } from './desktopLink';
import { SystemView } from './views/SystemView';

type NavTab = 'overview' | 'users' | 'wifi' | 'system';

interface Toast {
  id: number;
  msg: string;
  type: 'success' | 'error' | 'info';
}

const VALID_TABS: NavTab[] = ['overview', 'users', 'wifi', 'system'];

function getInitialTab(): NavTab {
  if (typeof window === 'undefined') return 'overview';
  const h = window.location.hash.replace(/^#\/?/, '').split('/')[0].trim().toLowerCase() as NavTab;
  if (VALID_TABS.includes(h)) return h;
  const q = new URLSearchParams(window.location.search).get('tab')?.toLowerCase() as NavTab;
  if (VALID_TABS.includes(q)) return q;
  return 'overview';
}

const NAV_ITEMS: { id: NavTab; list?: DeviceGroup; label: string; shortLabel: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { id: 'overview', label: 'Overview', shortLabel: 'Overview', icon: LayoutGrid },
  { id: 'users', label: 'Devices', shortLabel: 'Devices', icon: Users },
  { id: 'users', list: 'waiting', label: 'Device approval', shortLabel: 'Approval', icon: ShieldCheck },
  { id: 'wifi', label: 'Wi-Fi', shortLabel: 'Wi-Fi', icon: Wifi },
  { id: 'system', label: 'System', shortLabel: 'System', icon: Settings2 },
];

export default function App() {
  const [tab, setTab] = useState<NavTab>(getInitialTab);
  const [group, setGroup] = useState(deviceGroup);
  const [initialNode, setInitialNode] = useState<number>();
  const [results, setResults] = useState<SyncResult[]>([]);
  const [agentError, setAgentError] = useState('');
  const [lastUpdate, setLastUpdate] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const [linkedNow, setLinkedNow] = useState(false);
  const request = React.useRef(0);
  const pending = React.useRef<AbortController | null>(null);
  const [data, setData] = useState<BootstrapPayload | null>(null);
  const [telemetry, setTelemetry] = useState<TelemetrySnapshot | null>(null);
  const [streamAttempt, setStreamAttempt] = useState(0);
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

  const [modemCreds, setModemCreds] = useState({
    host: '',
    driver: 'auto',
    username: '',
    password: '',
    remember: true,
  });
  const [linkingModem, setLinkingModem] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState('');
  const [linkErr, setLinkErr] = useState('');
  const [showLinkPass, setShowLinkPass] = useState(false);

  const notify = useCallback((msg: string, type: 'success' | 'error' | 'info' = 'info') => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev.slice(-2), { id, msg, type }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3800);
  }, []);

  const selectTab = useCallback((next: NavTab, nodeId?: number, list: DeviceGroup = 'all') => {
    if (next !== tab) setInitialNode(nodeId);
    setTab(next);
    setGroup(list);
    const hash = next === 'users' && list !== 'all' ? '#users/' + list : '#' + next;
    if (typeof window !== 'undefined' && window.location.hash !== hash) {
      window.history.pushState(null, '', hash);
    }
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, [tab]);

  // Support Android hardware back button & hash navigation across tabs
  useEffect(() => {
    const onPop = () => {
      const next = getInitialTab();
      setInitialNode(undefined);
      setTab(next);
      setGroup(deviceGroup());
      if (next === 'users') window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', onPop);
    window.addEventListener('popstate', onPop);
    return () => {
      window.removeEventListener('hashchange', onPop);
      window.removeEventListener('popstate', onPop);
    };
  }, []);

  const loadBootstrap = useCallback(async () => {
    const id = ++request.current;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    let timer: number | undefined;
    setRetrying(true);
    try {
      const payload = await Promise.race([
        api<BootstrapPayload>('/bootstrap', { signal: controller.signal }),
        new Promise<never>((_, reject) => {
          timer = window.setTimeout(() => {
            controller.abort();
            reject(new Error('Timeout'));
          }, 15000);
        }),
      ]);
      if (id !== request.current) return;
      if (!payload?.telemetry?.wan || !payload.telemetry.system || !payload.router) throw new Error('Invalid response');
      setLastUpdate(Date.now());
      if (payload.approval?.serverTime) payload.approval.clockOffset = payload.approval.serverTime - Date.now();
      setData(payload);
      setTelemetry({ ...payload.telemetry, approvalAlerts: payload.approval?.alerts });
      setNeedsLogin(false);
      setAgentOffline(false);
    } catch (e) {
      if (id !== request.current) return;
      const msg = (e as Error).message;
      if (msg === 'UNAUTHORIZED') {
        setData(null);
        setResults([]);
        setNeedsLogin(true);
        setAgentOffline(false);
      } else {
        setAgentOffline(true);
        setStreamLive(false);
      }
    } finally {
      window.clearTimeout(timer);
      if (id === request.current) {
        pending.current = null;
        setRetrying(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadBootstrap();
    return () => { request.current++; pending.current?.abort(); };
  }, [loadBootstrap]);

  const isLinked = Boolean(data?.modemStatus?.huaweiAdminSession?.connected);
  const watchingGuests = (tab === 'users' && data?.approval?.enabled) || tab === 'wifi' && data?.guestPasses?.some(pass => pass.status === 'active' || pass.status === 'ready');
  useEffect(() => {
    if (!isLinked || needsLogin || agentOffline || retrying) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        loadBootstrap();
      }
    }, watchingGuests ? 2000 : 15000);
    return () => window.clearInterval(id);
  }, [isLinked, needsLogin, agentOffline, retrying, loadBootstrap, watchingGuests]);

  useEffect(() => {
    if (!agentOffline || retrying || needsLogin) return;
    const timer = window.setTimeout(loadBootstrap, 8000);
    return () => window.clearTimeout(timer);
  }, [agentOffline, retrying, needsLogin, loadBootstrap]);

  useEffect(() => {
    if (needsLogin || agentOffline || !data) return;
    let watchdog: number;
    const armWatchdog = () => {
      window.clearTimeout(watchdog);
      watchdog = window.setTimeout(() => {
        setStreamLive(false);
        setStreamAttempt(n => n + 1);
      }, 20000);
    };
    armWatchdog();
    const stop = subscribeTelemetryStream(
      (snap) => {
        if (!snap?.wan || !snap.system) return;
        armWatchdog();
        setTelemetry(snap);
        setLastUpdate(Date.now());
        setStreamLive(true);
      },
      (live) => { if (!live) setStreamLive(false); }
    );
    return () => { window.clearTimeout(watchdog); stop(); };
  }, [needsLogin, agentOffline, Boolean(data), activeAgent, streamAttempt]);

  const handleSaveAgentUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    setCheckingAgent(true);
    try {
      setAgentError('');
      const ok = await checkAgentHealth(agentInput);
      if (ok) {
        setAgentUrl(agentInput);
        setData(null);
        setResults([]);
        setInitialNode(undefined);
        setAgentOffline(false);
        setShowAgentModal(false);
        await loadBootstrap();
      } else {
        setAgentError('No response. Check the address and start the OneWiFi service on your PC.');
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
      setLoginForm(prev => ({ ...prev, password: '' }));
      setNeedsLogin(false);
      await loadBootstrap();
    } catch (err) {
      setLoginError((err as Error).message);
    }
  };

  if (agentOffline && (!data || !isLinked)) {
    return (
      <div
        className="min-h-[100dvh] bg-[#050507] text-zinc-100 flex items-center justify-center p-4"
        style={{
          paddingTop: 'max(1rem, env(safe-area-inset-top))',
          paddingBottom: 'max(1rem, env(safe-area-inset-bottom))',
        }}
      >
        <div className="onyx-card w-full max-w-xl p-5 sm:p-8 space-y-5">
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-3.5">
              <div className="w-11 h-11 rounded-xl bg-[var(--signal)] text-zinc-950 flex items-center justify-center shrink-0">
                <Wifi className="w-5 h-5" />
              </div>
              <div>
                <h1 className="text-xl font-bold tracking-tight text-white">OneWiFi</h1>
                <p className="text-sm text-zinc-400">Universal Modem &amp; Router Manager</p>
              </div>
            </div>
            <span className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-mono bg-[#111116] border border-[#24242d] text-zinc-300">
              <span className="w-2 h-2 rounded-full bg-amber-500 animate-pulse" />
              Offline
            </span>
          </div>

          <div role="alert" className="space-y-2">
            <h2 className="font-semibold text-lg">Unable to connect</h2>
            <p className="text-sm text-zinc-300">{isNativeApp() ? 'Connect to your home Wi-Fi and try again.' : 'Check your home Wi-Fi connection and make sure OneWiFi is running.'}</p>
          </div>
          <button type="button" disabled={retrying} className="btn-onyx-primary w-full" onClick={loadBootstrap}>
            {retrying ? 'Reconnecting…' : 'Try again'}
          </button>
          {isNativeApp() && <SharedAccess />}
          {!isNativeApp() && (
            <details className="space-y-4">
              <summary className="cursor-pointer py-2 text-sm">Connection settings</summary>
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
                <label htmlFor="local-agent-url" className="text-xs text-zinc-400 block">Local Agent URL</label>
                <div className="flex flex-col sm:flex-row gap-2.5">
                  <input id="local-agent-url"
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
                {agentError && <p role="alert" className="text-red-300 text-sm">{agentError}</p>}
              </form>
            </details>
          )}
        </div>
      </div>
    );
  }

  if (needsLogin) {
    return (
      <div
        className="min-h-[100dvh] bg-[#050507] flex items-center justify-center p-4"
        style={{
          paddingTop: 'max(1rem, env(safe-area-inset-top))',
          paddingBottom: 'max(1rem, env(safe-area-inset-bottom))',
        }}
      >
        <form onSubmit={handleLogin} className="onyx-card w-full max-w-md p-6 sm:p-8 space-y-5">
          <div className="space-y-2">
            <div className="w-12 h-12 rounded-xl bg-[var(--signal)] text-zinc-950 flex items-center justify-center">
              <Lock className="w-6 h-6" />
            </div>
            <h1 className="text-xl font-bold text-white pt-1">OneWiFi Console</h1>
            <p className="text-sm text-zinc-400">{linkedHost() ? 'Use your PC console login.' : 'Enter your console login.'}</p>
          </div>
          {loginError && <div className="rounded-xl bg-[#1c0d10] border border-[#451a22] px-4 py-3 text-sm text-red-400">{loginError}</div>}
          <div className="space-y-3">
            <input aria-label="Console username" autoComplete="username" className="onyx-input" placeholder="Username" value={loginForm.username} onChange={(e) => setLoginForm({ ...loginForm, username: e.target.value })} />
            <input aria-label="Console password" autoComplete="current-password" type="password" className="onyx-input" placeholder="Password" value={loginForm.password} onChange={(e) => setLoginForm({ ...loginForm, password: e.target.value })} />
          </div>
          <button type="submit" className="btn-onyx-primary w-full">Unlock</button>
        </form>
      </div>
    );
  }

  if (!data || !telemetry) {
    return (
      <div className="min-h-[100dvh] bg-[#050507] flex flex-col items-center justify-center gap-4 text-zinc-400 p-4">
        <Radio className="w-9 h-9 text-zinc-200 animate-pulse" />
        <div className="text-sm font-mono tracking-wide">Finding your router…</div>
      </div>
    );
  }

  if (isNativeApp() && 'phonePaired' in data && data.phonePaired) {
    return <main className="mx-auto max-w-md p-4 pt-12"><SharedAccess /><PhoneAgent /></main>;
  }
  const modemStatus = telemetry.modemStatus || data.modemStatus;
  const routerLinked = Boolean(modemStatus?.huaweiAdminSession?.connected);
  const stale = agentOffline || !streamLive;
  const navItems = NAV_ITEMS.filter(item => !item.list || data?.approval);
  const approvalOpen = tab === 'users' && !!data?.approval && (group === 'waiting' || group === 'approved');
  const pagedDevices = tab === 'users';
  const currentNav = navItems.find(item => item.id === tab && !!item.list === approvalOpen);
  const waiting = data?.approval?.enabled
    ? Object.values(data.approval.rules).filter(rule => rule.group === 'waiting').length : 0;
  const cleanHeaderModel = (data.router.model || '').replace(/\s*[-|–—]?\s*(login\s*(screen|page)?|home)$/i, '').trim();
  const detectedDriverLabel = modemStatus?.brandLabel || 'Wi-Fi Router';
  const detectedHost = modemStatus?.huaweiAdminSession?.host || data.router.lan_ip || '192.168.100.1';

  const logoutRouter = async () => {
    if (loggingOut || data.approval?.enabled) return;
    setLoggingOut(true);
    setLogoutError('');
    try {
      const result = await api<{ warning?: string }>('/modem/disconnect', { method: 'POST' });
      setLinkErr(result.warning || '');
      setModemCreds(prev => ({ ...prev, password: '' }));
      setShowLinkPass(false);
      setLinkedNow(false);
      setResults([]);
      setConfirmLogout(false);
      await loadBootstrap();
    } catch (error) {
      setLogoutError((error as Error).message);
    } finally {
      setLoggingOut(false);
    }
  };

  const handleLinkModemSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLinkingModem(true);
    setLinkErr('');
    try {
      const targetHost = (modemCreds.host || detectedHost || '192.168.100.1').trim();
      await api('/modem/connect', {
        method: 'POST',
        body: JSON.stringify({
          host: targetHost,
          driver: modemCreds.driver,
          username: modemCreds.username || 'admin',
          password: modemCreds.password,
          remember: modemCreds.remember,
        }),
      });
      setModemCreds((prev) => ({ ...prev, password: '' }));
      await loadBootstrap();
      setLinkedNow(true);
    } catch (err) {
      const msg = (err as Error).message;
      setLinkErr(msg);
      notify(msg, 'error');
    } finally {
      setLinkingModem(false);
    }
  };

  // STRICT MODEM-LINK GATE: If not signed in / linked to the modem, hide ALL router info, devices, Wi-Fi, and telemetry!
  if (!routerLinked) {
    return (
      <div
        className="min-h-[100dvh] bg-[#050507] text-zinc-100 flex items-center justify-center p-4"
        style={{
          paddingTop: 'max(1.25rem, env(safe-area-inset-top))',
          paddingBottom: 'max(1.25rem, env(safe-area-inset-bottom))',
        }}
      >
        <div className="w-full max-w-md space-y-4">
        {isNativeApp() && <SharedAccess />}
        <form onSubmit={handleLinkModemSubmit} className="onyx-card w-full max-w-md p-5 sm:p-7 space-y-5">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3.5 min-w-0">
              <div className="w-11 h-11 rounded-xl bg-[var(--signal)] text-zinc-950 flex items-center justify-center shrink-0">
                <Wifi className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <h1 className="text-xl font-bold tracking-tight text-white">OneWiFi</h1>
                <p className="text-xs font-mono text-zinc-400 break-words">
                  {detectedHost ? `Gateway ${detectedHost} • ${detectedDriverLabel}` : 'Sign in to link your modem'}
                </p>
              </div>
            </div>
          </div>

          <div className="space-y-2">
            <h2 className="text-lg font-semibold">Connect your router</h2>
            <p className="text-sm text-zinc-300">Use the administrator login on your router label or provided by your internet provider. Your Wi-Fi password may be different.</p>
          </div>

          {linkErr && (
            <div role="alert" className="rounded-xl bg-[#1c0d10] border border-[#451a22] px-4 py-3 text-sm text-red-400 break-words">
              {linkErr}
            </div>
          )}

          <div className="space-y-3.5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="admin-username" className="text-xs text-zinc-400 block mb-1.5">Admin username</label>
                <input id="admin-username" autoComplete="username" autoCapitalize="none"
                  required
                  className="onyx-input"
                  placeholder="admin or root"
                  value={modemCreds.username}
                  onChange={(e) => setModemCreds({ ...modemCreds, username: e.target.value })}
                />
              </div>
              <div>
                <label htmlFor="admin-password" className="text-xs text-zinc-400 block mb-1.5">Admin password</label>
                <div className="relative">
                  <input id="admin-password" autoComplete="current-password"
                    required
                    type={showLinkPass ? 'text' : 'password'}
                    className="onyx-input pr-12"
                    placeholder="Router password"
                    value={modemCreds.password}
                    onChange={(e) => setModemCreds({ ...modemCreds, password: e.target.value })}
                  />
                  <button
                    type="button"
                    onClick={() => setShowLinkPass((v) => !v)}
                    className="absolute right-1 top-1/2 -translate-y-1/2 w-11 h-11 inline-flex items-center justify-center rounded-lg text-zinc-400 hover:text-zinc-100"
                    aria-label={showLinkPass ? 'Hide password' : 'Show password'}
                  >
                    {showLinkPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>
            </div>

            <details className="space-y-3">
              <summary className="py-2 cursor-pointer text-sm text-zinc-300">Advanced connection settings</summary>
              <div>
                <label htmlFor="router-brand" className="text-xs text-zinc-400 block mb-1.5">Router brand</label>
                <select id="router-brand"
                  className="onyx-input"
                  value={modemCreds.driver}
                  onChange={(e) => setModemCreds({ ...modemCreds, driver: e.target.value })}
                >
                  <option value="auto">Auto-Detect ({detectedDriverLabel})</option>
                  <option value="huawei">Huawei EchoLife ONT</option>
                  <option value="tenda">Tenda Router (11N / AC / AX)</option>
                  <option value="openwrt">OpenWrt / LuCI</option>
                  <option value="zte">ZTE Fiber ONT</option>
                  <option value="tplink">TP-Link / Mercusys</option>
                  <option value="fiberhome">FiberHome ONT</option>
                  <option value="asus">ASUS Router</option>
                  <option value="universal">Standard Router (HTTP Login)</option>
                </select>
              </div>

              <div>
                <label htmlFor="router-address" className="text-xs text-zinc-400 block mb-1.5">Router address</label>
                <input id="router-address"

                  className="onyx-input font-mono"
                  placeholder={detectedHost}
                  value={modemCreds.host}
                  onChange={(e) => setModemCreds({ ...modemCreds, host: e.target.value })}
                />
              </div>
            </details>
            <label className="min-h-[44px] flex items-center gap-2.5 text-sm text-zinc-300 cursor-pointer">
              <input
                type="checkbox"
                className="w-5 h-5"
                checked={modemCreds.remember}
                onChange={(e) => setModemCreds({ ...modemCreds, remember: e.target.checked })}
              />
              <span>Remember login on this device</span>
            </label>
          </div>

          <button type="submit" disabled={linkingModem} className="btn-onyx-primary w-full">
            <Lock className="w-4 h-4" />
            {linkingModem ? 'Connecting…' : 'Connect router'}
          </button>

          <div className="flex items-start gap-2.5 text-xs text-zinc-400 pt-2 border-t border-[#18181f]">
            <ShieldCheck className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
            <span>Device information stays hidden until your router verifies this login.</span>
          </div>
        </form>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-[100dvh] bg-[#050507] text-zinc-100 flex w-full">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col w-56 xl:w-60 shrink-0 border-r border-[#1a1a22] bg-[#070709] p-5 justify-between sticky top-0 h-screen overflow-y-auto">
        <div className="space-y-8">
          <div className="flex items-center gap-3 px-2 pt-1">
            <div className="w-10 h-10 rounded-xl bg-[var(--signal)] text-zinc-950 flex items-center justify-center shrink-0">
              <Wifi className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <div className="text-lg font-bold tracking-tight text-white leading-tight">OneWiFi</div>
              <div className="text-xs font-mono text-zinc-400 truncate">{data.router.lan_ip || 'Auto Gateway'}</div>
            </div>
          </div>

          <nav className="space-y-1.5" aria-label="Primary navigation">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = currentNav === item;
              return (
                <button
                  key={item.label}
                  aria-current={active ? 'page' : undefined}
                  onClick={() => selectTab(item.id, undefined, item.list)}
                  className={`w-full min-h-[46px] flex items-center justify-between px-3.5 py-2.5 rounded-xl text-sm font-medium transition border ${
                    active
                      ? 'bg-[var(--signal-surface)] text-[var(--signal)] border-transparent'
                      : 'text-zinc-400 hover:text-zinc-100 hover:bg-[#0e0e13] border-transparent'
                  }`}
                >
                  <span className="flex items-center gap-3">
                    <Icon className={`w-5 h-5 ${active ? 'text-[var(--signal)]' : 'text-zinc-400'}`} />
                    {item.label}
                  </span>
                  {item.list && waiting > 0 && <span className="text-amber-300 tabular-nums">{waiting}</span>}
                  {item.id === 'users' && !item.list && (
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
                setAgentError('');
                setAgentInput(getAgentUrl() || DEFAULT_LOCAL_AGENT_URL);
                setShowAgentModal(true);
              }}
              className="w-full min-h-[44px] onyx-inset px-3.5 py-2.5 flex items-center justify-between text-xs font-mono text-zinc-400 hover:text-white transition"
            >
              <span className="flex items-center gap-2 truncate">
                <Server className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                <span className="truncate">{activeAgent.replace(/^https?:\/\//, '')}</span>
              </span>
              <span className="text-zinc-400">Edit</span>
            </button>
          )}

        </div>
      </aside>

      {/* Main Column */}
      <div className="flex-1 flex flex-col min-w-0 w-full">
        <header
          className="sticky top-0 z-30 border-b border-[#18181f] bg-[#050507]/95 backdrop-blur-md px-3.5 sm:px-8 flex items-center justify-between gap-2.5"
          style={{
            paddingTop: 'env(safe-area-inset-top, 0px)',
            minHeight: 'calc(3.65rem + env(safe-area-inset-top, 0px))',
          }}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="lg:hidden w-8 h-8 rounded-lg bg-[var(--signal)] text-zinc-950 flex items-center justify-center shrink-0">
              <Wifi className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h1 className="text-lg sm:text-xl font-bold tracking-tight text-white truncate leading-tight">
                {currentNav?.label}
              </h1>
              {cleanHeaderModel && (
                <div className="lg:hidden text-[11px] font-mono text-zinc-400 truncate max-w-[180px] sm:max-w-[260px]">
                  {cleanHeaderModel}
                </div>
              )}
            </div>
            <span className="hidden lg:inline text-sm text-zinc-700">/</span>
            <span className="hidden lg:inline text-sm font-mono text-zinc-400 truncate max-w-[320px]">
              {cleanHeaderModel}
            </span>
          </div>

          <div className="flex items-center gap-3 sm:gap-5 shrink-0">
            <span className="flex items-center gap-2 text-sm" role="status">
              <span className={`w-2 h-2 rounded-full ${stale ? "bg-amber-400" : "bg-emerald-400"}`} />
              <span className="max-[420px]:sr-only">{agentOffline ? 'Offline' : stale ? 'Reconnecting' : 'Live'}</span>
            </span>
            <button type="button" className="btn-onyx-secondary" aria-haspopup="dialog"
              onClick={() => { setLogoutError(''); setConfirmLogout(true); }}>
              <LogOut className="w-4 h-4" aria-hidden="true" /> Log out
            </button>
          </div>
        </header>
        {confirmLogout && (
          <Sheet title="Log out of the router" onDismiss={() => { if (!loggingOut) setConfirmLogout(false); }}>
            <div className="onyx-card w-full max-w-sm p-5 space-y-4">
              <h2 className="text-lg font-semibold">Log out of the router?</h2>
              <p className="text-sm leading-relaxed text-zinc-300">
                {data.approval?.enabled
                  ? 'Device Approval needs an active router session. Turn it off before logging out.'
                  : 'OneWiFi will end the router session and forget the saved router login. Anyone using this agent will need to reconnect.'}
              </p>
              {logoutError && <p role="alert" className="text-sm text-red-400">{logoutError}</p>}
              <div className="flex justify-end gap-3">
                <button type="button" autoFocus className="btn-onyx-secondary" disabled={loggingOut}
                  onClick={() => setConfirmLogout(false)}>{data.approval?.enabled ? 'Close' : 'Cancel'}</button>
                {!data.approval?.enabled && <button type="button" className="btn-onyx-danger" disabled={loggingOut}
                  onClick={logoutRouter}>{loggingOut ? 'Logging out…' : 'Log out'}</button>}
              </div>
            </div>
          </Sheet>
        )}

        <main
          className={'flex-1 px-3.5 sm:px-6 lg:px-8 max-w-[1380px] w-full mx-auto min-w-0 ' +
            (pagedDevices ? 'device-list-main' : 'pt-4 sm:pt-7 pb-[calc(5.75rem+var(--safe-bottom))]')}
        >
          {data.approval?.enabled && data.approval.local && telemetry.approvalAlerts &&
            <WaitingNotice alerts={telemetry.approvalAlerts} review={tab==='users' ? undefined : () => {
              selectTab('users',undefined,'waiting');
              void loadBootstrap();
            }} />}
          {tab === 'overview' && <NextExpiry data={data} review={()=>selectTab('users',undefined,'approved')} />}
          {tab === 'system' && <SharedAccess />}
          {stale && (
            <div role="alert" className="flex flex-wrap gap-3 items-center justify-between rounded-xl p-4 mb-4 bg-amber-950/40 text-amber-200 text-sm">
              <span>{agentOffline ? 'Connection lost.' : 'Reconnecting to live data.'} Last updated {new Date(lastUpdate).toLocaleTimeString()}. Controls paused.</span>
              <button className="btn-onyx-secondary" disabled={retrying} onClick={() => { setStreamAttempt(n => n + 1); void loadBootstrap(); }}>Try again</button>
            </div>
          )}
          {linkedNow && !stale && (
            <div className="flex flex-wrap items-center justify-between gap-3 mb-4 text-sm text-emerald-300" role="status">
              <span>Connected to {cleanHeaderModel || detectedHost}. You can now check devices{data.wifiNetworks.length ? ' and manage Wi-Fi' : ''}.</span>
              <button className="btn-onyx-secondary" onClick={() => { setLinkedNow(false); selectTab('overview'); }}>View overview</button>
            </div>
          )}
          <SheetFeedback.Provider value={stale ? 'Connection lost. Close this dialog to reconnect.' : toasts.at(-1)?.msg}>
            <fieldset disabled={stale} className={stale ? 'min-w-0 opacity-70' : 'min-w-0'}>
              {tab === 'overview' && (
                <OverviewView stale={stale} data={data} telemetry={telemetry} onRefresh={loadBootstrap} onNavigate={(t, id) => selectTab(t as NavTab, id)} notify={notify} />
              )}
              {tab === 'users' && <UsersView group={group} data={data} telemetry={telemetry} onRefresh={loadBootstrap} notify={notify} />}
              {tab === 'wifi' && <WifiBoostView initialNode={initialNode} results={results} setResults={setResults} data={data} telemetry={telemetry} onRefresh={loadBootstrap} notify={notify} />}
              {tab === 'system' && <SystemView data={data} telemetry={telemetry} onRefresh={loadBootstrap} notify={notify} />}
            </fieldset>
          </SheetFeedback.Provider>
        </main>

        {/* Thumb-Friendly Safe-Area Mobile Bottom Navigation Bar */}
        <nav
          aria-label="Mobile navigation"
          className={'lg:hidden fixed bottom-0 inset-x-0 z-40 bg-[#070709]/95 backdrop-blur-md border-t border-[#1c1c24] px-2 pt-1.5 grid gap-1 ' + (data.approval ? 'grid-cols-5' : 'grid-cols-4')}
          style={{
            paddingBottom: 'max(0.5rem, env(safe-area-inset-bottom, 0px))',
            paddingLeft: 'max(0.5rem, env(safe-area-inset-left, 0px))',
            paddingRight: 'max(0.5rem, env(safe-area-inset-right, 0px))',
          }}
        >
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = currentNav === item;
            const badge = item.list ? waiting : item.id === 'users' ? telemetry.system.onlineDevices : 0;
            return (
              <button
                key={item.label}
                type="button"
                onClick={() => selectTab(item.id, undefined, item.list)}
                aria-current={active ? 'page' : undefined}
                className={`min-h-[52px] flex flex-col items-center justify-center gap-1 py-1.5 px-1 rounded-xl text-xs font-medium transition min-w-0 ${
                  active ? 'bg-[var(--signal-surface)] text-[var(--signal)] font-semibold' : 'text-zinc-400 active:text-zinc-100 active:bg-[#101016]'
                }`}
              >
                <div className="relative flex items-center justify-center">
                  <Icon className={`w-5 h-5 ${active ? 'text-[var(--signal)]' : 'text-zinc-400'}`} />
                  {badge > 0 && (
                    <span className={'absolute -top-1.5 -right-3.5 px-1.5 min-w-[18px] text-center rounded-full text-zinc-950 ring-2 ring-[#070709] font-mono text-[10px] font-bold leading-4 tabular-nums ' + (item.list ? 'bg-amber-300' : 'bg-white')}>
                      {badge}
                    </span>
                  )}
                </div>
                <span className="max-w-full leading-tight max-[374px]:text-[11px]">{item.shortLabel}</span>
              </button>
            );
          })}
        </nav>
      </div>

      {/* Edit Local Agent Modal (Mobile Bottom Sheet) */}
      {showAgentModal && (
        <Sheet title="Connection settings" onDismiss={() => setShowAgentModal(false)}>
          <form onSubmit={handleSaveAgentUrl} className="onyx-modal-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="sm:hidden w-10 h-1 rounded-full bg-zinc-700 mx-auto mb-1" />
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-base font-bold text-white">Local Router Agent URL</h3>
              <button type="button" onClick={() => setShowAgentModal(false)} className="btn-onyx-icon" aria-label="Close">
                <X className="w-5 h-5" />
              </button>
            </div>
            <p className="text-sm text-zinc-400">
              Point this dashboard to the OneWiFi Local Agent running on your PC (default: <span className="font-mono text-zinc-200">http://localhost:4000</span>).
            </p>
            <input aria-label="Local agent address" className="onyx-input font-mono" value={agentInput} onChange={(e) => setAgentInput(e.target.value)} placeholder="http://localhost:4000" />
            {agentError && <p role="alert" className="text-red-300 text-sm">{agentError}</p>}
            <div className="grid grid-cols-2 sm:flex sm:justify-end gap-2.5 pt-2 border-t border-[#18181f]">
              <button type="button" onClick={() => setShowAgentModal(false)} className="btn-onyx-secondary">Cancel</button>
              <button type="submit" disabled={checkingAgent} className="btn-onyx-primary">
                {checkingAgent ? 'Testing...' : 'Save & Connect'}
              </button>
            </div>
          </form>
        </Sheet>
      )}

      {/* Safe-Area Mobile Toast Stack */}
      <div
        aria-live="polite"
        className="fixed left-3.5 right-3.5 sm:left-auto sm:right-6 z-50 space-y-2.5 sm:max-w-md sm:w-full pointer-events-none lg:bottom-6"
        style={{
          bottom: 'calc(5.25rem + env(safe-area-inset-bottom, 0px))',
        }}
      >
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
