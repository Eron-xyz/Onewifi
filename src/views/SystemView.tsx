import React, { useState } from 'react';
import { linkedHost } from '../desktopLink';
import { Cable, Cpu, ExternalLink, FileText, KeyRound, Network, Plus, Power, RotateCcw, Shield, Trash2 } from 'lucide-react';
import { api } from '../api';
import type { BootstrapPayload, LanPort, ManagedNode, TelemetrySnapshot } from '../types';

interface Props {
  data: BootstrapPayload;
  telemetry: TelemetrySnapshot;
  onRefresh: () => Promise<void>;
  notify: (msg: string, type?: 'success' | 'error' | 'info') => void;
}

type SystemSubTab = 'router' | 'security' | 'logs';

export const SystemView: React.FC<Props> = ({ data, telemetry, onRefresh, notify }) => {
  const [subTab, setSubTab] = useState<SystemSubTab>('router');
  const [newPf, setNewPf] = useState({
    name: '',
    protocol: 'TCP',
    ext_port: '',
    int_ip: data.router.local_pc_ip || '',
    int_port: '',
  });
  const [newPass, setNewPass] = useState('');

  const modemStatus = telemetry.modemStatus || data.modemStatus;
  const caps = modemStatus?.capabilities;
  const driverLabel = modemStatus?.brandLabel || 'Universal Router';
  const cleanModel = (data.router.model || 'Wi-Fi Router')
    .replace(/\s*[-|–—]?\s*(login\s*(screen|page)?|home)$/i, '')
    .trim();

  const runAction = async (action: () => Promise<void>) => {
    try {
      await action();
    } catch (error) {
      notify((error as Error).message, 'error');
    }
  };

  const togglePort = async (p: LanPort) => {
    try {
      const res = await api<LanPort & { hardwareMessage?: string; hardwareApplied?: boolean }>(`/lan-ports/${p.port_number}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: !p.enabled }),
      });
      await onRefresh();
      notify(res.hardwareMessage || `Updated ${p.label}`, res.hardwareApplied ? 'success' : 'info');
    } catch (e) {
      notify((e as Error).message, 'error');
    }
  };

  const addPortForward = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const result = await api<{ appliedToModem: boolean }>('/port-forwards', {
        method: 'POST',
        body: JSON.stringify({ ...newPf, int_port: newPf.int_port || newPf.ext_port }),
      });
      setNewPf({ name: '', protocol: 'TCP', ext_port: '', int_ip: data.router.local_pc_ip || '', int_port: '' });
      await onRefresh();
      if (result.appliedToModem) notify('Port forward added via UPnP.', 'success');
      else notify('The router did not confirm all mappings. Check the saved rule.', 'info');
    } catch (err) {
      notify((err as Error).message, 'error');
    }
  };

  const deletePortForward = async (id: number) => {
    try {
      const result = await api<{ localOnly?: boolean }>(`/port-forwards/${id}`, { method: 'DELETE' });
      await onRefresh();
      notify(result.localOnly ? 'Removed local rule.' : 'Removed UPnP port forward.', 'info');
    } catch (err) {
      notify((err as Error).message, 'error');
    }
  };

  const lanOnly = data.lanPorts.filter((p) => p.port_type === 'LAN');
  const nodes = data.nodes || [];
  const primaryGw = data.router.lan_ip || '';
  const secondaryNodes = nodes.filter((n) => n.host && n.host !== primaryGw);

  const rebootLinkedNode = async (node: ManagedNode) => {
    const cleanName = node.name.replace(/\s*[-|–—]?\s*(login\s*(screen|page)?|home)$/i, '').trim() || node.host;
    if (!window.confirm(`Reboot "${cleanName}" (${node.host}) now? Connected devices will briefly reconnect.`)) return;
    try {
      const res = await api<{ message: string; hardwareApplied: boolean }>(`/nodes/${node.id}/reboot`, { method: 'POST' });
      notify(res.message, res.hardwareApplied ? 'success' : 'info');
    } catch (e) {
      notify((e as Error).message, 'error');
    }
  };

  const activeFeatures = [
    'LAN Scan & Ping',
    'Multi-Router Sync',
    'Speed & Bloat Test',
    caps?.upnpPortForward !== false ? 'UPnP Port Forward' : null,
    caps?.wifiEdit ? 'Live Wi-Fi Edit' : null,
    caps?.wifiBoost ? 'Wi-Fi Low-Ping Boost' : null,
    caps?.macBlock ? 'Hardware MAC Block' : null,
    caps?.lanPortControl ? 'LAN 1–4 Port Control' : null,
    caps?.reboot ? 'Remote Reboot' : null,
  ].filter(Boolean) as string[];

  return (
    <div className="space-y-5 sm:space-y-6">
      {/* 360px-safe Segmented Category Bar with >=44px touch targets */}
      <div className="bg-[#09090d] border border-[#1d1d25] p-1 rounded-2xl grid grid-cols-3 sm:inline-flex gap-1 w-full sm:w-auto">
        <button
          type="button"
          aria-pressed={subTab === 'router'}
          onClick={() => setSubTab('router')}
          className={`min-h-[44px] inline-flex items-center justify-center gap-1.5 sm:gap-2 px-2 sm:px-4 py-2 rounded-xl text-xs sm:text-sm font-medium transition min-w-0 ${
            subTab === 'router' ? 'bg-[var(--signal-surface)] text-[var(--signal)] font-semibold' : 'text-zinc-400 hover:text-zinc-100 hover:bg-[#121218]'
          }`}
        >
          <Cpu className="w-4 h-4 shrink-0" />
          <span className="sm:hidden truncate">Router</span>
          <span className="hidden sm:inline">Router &amp; Ports</span>
        </button>
        <button
          type="button"
          aria-pressed={subTab === 'security'}
          onClick={() => setSubTab('security')}
          className={`min-h-[44px] inline-flex items-center justify-center gap-1.5 sm:gap-2 px-2 sm:px-4 py-2 rounded-xl text-xs sm:text-sm font-medium transition min-w-0 ${
            subTab === 'security' ? 'bg-[var(--signal-surface)] text-[var(--signal)] font-semibold' : 'text-zinc-400 hover:text-zinc-100 hover:bg-[#121218]'
          }`}
        >
          <KeyRound className="w-4 h-4 shrink-0" />
          <span className="truncate">Security</span>
        </button>
        <button
          type="button"
          aria-pressed={subTab === 'logs'}
          onClick={() => setSubTab('logs')}
          className={`min-h-[44px] inline-flex items-center justify-center gap-1.5 sm:gap-2 px-2 sm:px-4 py-2 rounded-xl text-xs sm:text-sm font-medium transition min-w-0 ${
            subTab === 'logs' ? 'bg-[var(--signal-surface)] text-[var(--signal)] font-semibold' : 'text-zinc-400 hover:text-zinc-100 hover:bg-[#121218]'
          }`}
        >
          <FileText className="w-4 h-4 shrink-0" />
          <span className="sm:hidden truncate">Activity</span>
          <span className="hidden sm:inline">Activity Log</span>
        </button>
      </div>

      {/* CATEGORY 1: ROUTER & PORTS (DYNAMIC PER-MODEM CONTROLS) */}
      {subTab === 'router' && (
        <div className="space-y-4 sm:space-y-5">
          <div className="onyx-card p-4 sm:p-6 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="min-w-0">
                <h2 className="text-base sm:text-lg font-bold text-white flex items-center gap-2.5">
                  <Cpu className="w-5 h-5 text-zinc-300 shrink-0" />
                  <span className="break-words">{cleanModel}</span>
                </h2>
                <p className="text-xs sm:text-sm font-mono text-zinc-400 mt-1 truncate">
                  Driver: {driverLabel} • Gateway: {data.router.lan_ip || '--'}
                </p>
              </div>
              {data.router.lan_ip && (
                <a href={`http://${data.router.lan_ip}`} target="_blank" rel="noreferrer" className="btn-onyx-secondary w-full sm:w-auto">
                  Open router settings <ExternalLink className="w-4 h-4" />
                </a>
              )}
            </div>

            <div className="flex flex-wrap gap-2 text-xs font-mono">
              {activeFeatures.map((label) => (
                <span
                  key={label}
                  className="px-2.5 sm:px-3 py-1.5 rounded-xl border bg-[#0b120e] border-emerald-900/70 text-emerald-400"
                >
                  ✓ {label}
                </span>
              ))}
            </div>
          </div>

          {/* Physical LAN 1-4 Ports — ONLY shown on modems that support live LAN port control */}
          {caps?.lanPortControl && lanOnly.length > 0 && (
            <div className="onyx-card p-4 sm:p-6 space-y-4">
              <div>
                <h2 className="text-base font-bold text-white flex items-center gap-2.5">
                  <Cable className="w-5 h-5 text-zinc-300 shrink-0" />
                  Router Ethernet Ports (LAN 1 – LAN 4)
                </h2>
                <p className="text-sm text-zinc-400 mt-0.5">Live physical link status &amp; port toggles on your router.</p>
              </div>

              <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-3">
                {lanOnly.map((p) => {
                  const isUp = p.enabled === 1 && p.link_status === 'up';
                  const directLanDevs = data.devices.filter(
                    (d) => d.is_online === 1 && d.lan_port_number === p.port_number && (!d.node_host || d.node_host === primaryGw)
                  );
                  const extOnPort =
                    isUp && directLanDevs.length === 0 && secondaryNodes.length > 0
                      ? secondaryNodes.find((n) => n.connected) || null
                      : null;
                  const portSubtitle = extOnPort
                    ? `Wired → ${extOnPort.name} (${extOnPort.host})`
                    : directLanDevs.length > 0
                    ? `${directLanDevs.length} wired device${directLanDevs.length === 1 ? '' : 's'} • ${p.link_speed_mbps}M`
                    : p.connected_label;
                  return (
                    <div key={p.port_number} className="onyx-inset p-3.5 sm:p-4 space-y-3">
                      <div className="flex items-center justify-between gap-1">
                        <span className="text-sm font-mono font-bold text-white">{p.label}</span>
                        <span
                          className={`inline-flex items-center gap-1.5 text-xs font-mono tabular-nums ${
                            !p.enabled ? 'text-red-400' : isUp ? 'text-emerald-400' : 'text-zinc-400'
                          }`}
                        >
                          <span className={`w-2 h-2 rounded-full ${!p.enabled ? 'bg-red-500' : isUp ? 'bg-emerald-500' : 'bg-zinc-600'}`} />
                          {!p.enabled ? 'OFF' : isUp ? `${p.link_speed_mbps}M` : 'IDLE'}
                        </span>
                      </div>
                      <div className="text-xs text-zinc-400 truncate" title={portSubtitle}>{portSubtitle}</div>
                      <button
                        onClick={() => togglePort(p)}
                        className={`w-full px-2.5 text-xs ${p.enabled ? 'btn-onyx-secondary' : 'btn-onyx-primary'}`}
                      >
                        <Power className="w-3.5 h-3.5 shrink-0" />
                        <span>{p.enabled ? 'Disable' : 'Enable'}</span>
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Wired & Linked Routers Fleet Summary (192.168.100.1 + 192.168.100.2 + any other LAN routers) */}
          {nodes.length > 1 && (
            <div className="onyx-card p-4 sm:p-6 space-y-4">
              <div>
                <h2 className="text-base font-bold text-white flex items-center gap-2.5">
                  <Network className="w-5 h-5 text-zinc-300 shrink-0" />
                  Wired Routing &amp; Linked Routers ({nodes.length})
                </h2>
                <p className="text-sm text-zinc-400 mt-0.5">
                  All wired gateways and extenders synced under OneWiFi — edit all SSIDs from the Wi-Fi tab.
                </p>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {nodes.map((n) => {
                  const isMain = n.host === primaryGw;
                  const nRadios = isMain && data.wifiNetworks.length > 0 ? data.wifiNetworks : n.wifi_radios || [];
                  const activeSsids = nRadios.filter((r) => r.ssid).map((r) => `${r.ssid}${r.enabled ? '' : ' (OFF)'}`);
                  const nodeDevCount = data.devices.filter((d) =>
                    isMain ? !d.node_host || d.node_host === primaryGw : d.node_host === n.host
                  ).filter((d) => d.is_online === 1).length;
                  return (
                    <div key={n.id} className="onyx-inset p-4 space-y-3">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-sm font-bold text-white truncate">{n.name}</span>
                            <span className="text-[11px] font-mono px-2 py-0.5 rounded-md border bg-[#111116] border-[#262632] text-zinc-300">
                              {isMain ? 'MAIN' : 'EXT'}
                            </span>
                          </div>
                          <div className="text-xs font-mono text-zinc-400 mt-0.5">
                            {n.host} • {n.brand_label} • {nodeDevCount} online
                          </div>
                        </div>
                        <span className={`inline-flex items-center gap-1.5 text-xs font-mono shrink-0 ${n.connected ? 'text-emerald-400' : 'text-zinc-400'}`}>
                          <span className={`w-2 h-2 rounded-full ${n.connected ? 'bg-emerald-500' : 'bg-zinc-600'}`} />
                          {n.connected ? 'Linked' : 'Offline'}
                        </span>
                      </div>
                      <div className="text-xs text-zinc-300 font-mono truncate">
                        SSIDs: {activeSsids.length ? activeSsids.join(', ') : 'None synced'}
                      </div>
                      <div className="flex items-center gap-2 pt-0.5">
                        <a href={`http://${n.host}`} target="_blank" rel="noreferrer" className="btn-onyx-secondary text-xs flex-1">
                          Web UI <ExternalLink className="w-3.5 h-3.5" />
                        </a>
                        <button
                          type="button"
                          onClick={() => rebootLinkedNode(n)}
                          className="btn-onyx-secondary text-xs flex-1"
                        >
                          <RotateCcw className="w-3.5 h-3.5" /> Reboot
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Live UPnP Port Forwarding */}
          {caps?.upnpPortForward !== false && (
            <div className="onyx-card p-4 sm:p-6 space-y-4">
              <div>
                <h3 className="text-base font-bold text-white flex items-center gap-2.5">
                  <Shield className="w-5 h-5 text-zinc-300 shrink-0" />
                  Live Port Forwarding (UPnP IGD)
                </h3>
                <p className="text-sm text-zinc-400 mt-0.5">Reads, adds, and deletes real UPnP port mappings on this router.</p>
              </div>

              <form onSubmit={addPortForward} className="grid grid-cols-2 sm:grid-cols-6 gap-2.5">
                <input aria-label="Rule name"
                  required
                  className="onyx-input col-span-2"
                  placeholder="Rule Name (e.g. Game Server)"
                  value={newPf.name}
                  onChange={(e) => setNewPf({ ...newPf, name: e.target.value })}
                />
                <select aria-label="Protocol" className="onyx-input" value={newPf.protocol} onChange={(e) => setNewPf({ ...newPf, protocol: e.target.value })}>
                  <option value="TCP">TCP</option>
                  <option value="UDP">UDP</option>
                  <option value="TCP/UDP">TCP/UDP</option>
                </select>
                <input aria-label="Port"
                  required
                  className="onyx-input font-mono"
                  placeholder="Port"
                  value={newPf.ext_port}
                  onChange={(e) => setNewPf({ ...newPf, ext_port: e.target.value })}
                />
                <input aria-label="Target LAN IP"
                  required
                  className="onyx-input font-mono col-span-2 sm:col-span-1"
                  placeholder="Target LAN IP"
                  value={newPf.int_ip}
                  onChange={(e) => setNewPf({ ...newPf, int_ip: e.target.value })}
                />
                <button type="submit" className="btn-onyx-primary col-span-2 sm:col-span-1">
                  <Plus className="w-4 h-4" /> Add
                </button>
              </form>

              <div className="divide-y divide-[#18181f]">
                {data.portForwards.map((pf) => (
                  <div key={pf.id} className="py-3 flex items-center justify-between gap-2.5 text-sm">
                    <div className="min-w-0">
                      <div className="font-semibold text-zinc-100 truncate">{pf.name}</div>
                      <div className="font-mono text-xs text-zinc-400 truncate mt-0.5">
                        {pf.protocol} :{pf.ext_port} → {pf.int_ip}:{pf.int_port}
                      </div>
                    </div>
                    <button
                      onClick={() => deletePortForward(pf.id)}
                      className="btn-onyx-icon text-zinc-400 hover:text-red-400"
                      aria-label={`Delete ${pf.name}`}
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))}
                {data.portForwards.length === 0 && (
                  <div className="py-4 text-sm text-zinc-400">No active UPnP port mappings detected on router.</div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* CATEGORY 2: CONSOLE SECURITY & MAINTENANCE */}
      {subTab === 'security' && linkedHost() && <p>Manage the console password and reset settings on the PC.</p>}
      {subTab === 'security' && !linkedHost() && (
        <div className="onyx-card p-4 sm:p-6 space-y-5 max-w-xl">
          <h3 className="text-base font-bold text-white flex items-center gap-2.5">
            <KeyRound className="w-5 h-5 text-zinc-300 shrink-0" />
            Console Security &amp; Maintenance
          </h3>

          <label className="min-h-[54px] flex items-center justify-between gap-3 onyx-inset px-4 py-3.5 text-sm cursor-pointer">
            <div className="min-w-0">
              <div className="font-medium text-zinc-100">Lock App with Password</div>
              <div className="text-xs text-zinc-400">Default: admin / onewifi123</div>
            </div>
            <input
              type="checkbox"
              className="w-5 h-5 shrink-0"
              checked={data.router.require_login}
              onChange={e => {
                const enabled = e.target.checked;
                void runAction(async () => {
                  await api('/settings/router', { method: 'PATCH', body: JSON.stringify({ require_login: enabled }) });
                  await onRefresh();
                  notify(enabled ? 'Console login lock enabled.' : 'Console login lock disabled.', 'info');
                });
              }}
            />
          </label>

          <div className="space-y-1.5">
            <label htmlFor="change-console-password" className="text-xs text-zinc-400 block">Change Console Password</label>
            <div className="flex gap-2">
              <input id="change-console-password"
                type="password"
                className="onyx-input flex-1 min-w-0"
                placeholder="New password (6+ chars)"
                value={newPass}
                onChange={(e) => setNewPass(e.target.value)}
              />
              <button
                onClick={async () => {
                  try {
                    await api('/auth/change-password', { method: 'POST', body: JSON.stringify({ newPassword: newPass }) });
                    setNewPass('');
                    await onRefresh();
                    notify('Console password updated.', 'success');
                  } catch (err) {
                    notify((err as Error).message, 'error');
                  }
                }}
                className="btn-onyx-secondary shrink-0"
              >
                Save
              </button>
            </div>
          </div>

          <div className={`grid gap-2.5 pt-3 border-t border-[#18181f] ${caps?.reboot !== false ? 'grid-cols-1 sm:grid-cols-3' : 'grid-cols-1 sm:grid-cols-2'}`}>
            <button
              onClick={() => runAction(async () => {
                if (!window.confirm('Unlink this modem and lock OneWiFi until you sign in again?')) return;
                const { warning } = await api<{ warning?: string }>('/modem/disconnect', { method: 'POST' });
                if (warning) window.alert(warning);
                await onRefresh();
                if (!warning) notify('Modem unlinked.', 'info');
              })}
              className="btn-onyx-secondary"
            >
              Unlink Modem
            </button>
            {caps?.reboot !== false && (
              <button
                onClick={() => runAction(async () => {
                  if (!window.confirm('Reboot your main Wi-Fi router?')) return;
                  const r = await api<{ message: string; hardwareApplied: boolean }>('/router/reboot', { method: 'POST' });
                  notify(r.message, r.hardwareApplied ? 'success' : 'info');
                })}
                className="btn-onyx-secondary"
              >
                <RotateCcw className="w-4 h-4" /> Reboot Router
              </button>
            )}
            <button
              onClick={() => runAction(async () => {
                if (!window.confirm('Reset OneWiFi settings, devices, guest passes, rules and logs, then sync again?')) return;
                await api('/system/factory-reset', { method: 'POST' });
                await onRefresh();
                notify('OneWiFi reset.', 'info');
              })}
              className="btn-onyx-danger"
            >
              Reset &amp; sync
            </button>
          </div>
        </div>
      )}

      {/* CATEGORY 3: ACTIVITY LOG */}
      {subTab === 'logs' && (
        <div className="onyx-card p-4 sm:p-6 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-base font-bold text-white">Activity Log</h3>
            {!linkedHost() && <button
              onClick={() => runAction(async () => {
                await api('/audit-logs', { method: 'DELETE' });
                await onRefresh();
              })}
              className="min-h-[44px] px-3 -mr-2 inline-flex items-center text-sm text-zinc-400 hover:text-red-400 transition"
            >
              Clear Log
            </button>}
          </div>
          <div className="space-y-2">
            {data.auditLogs.map((l) => (
              <div
                key={l.id}
                className="onyx-inset px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-1 text-xs sm:text-sm"
              >
                <div className="min-w-0 break-words">
                  <span className="font-mono text-xs text-zinc-400 mr-2">[{l.category}]</span>
                  <span className="text-zinc-100 font-medium">{l.action}</span>
                  {l.target && <span className="text-zinc-300 ml-1.5">{l.target}</span>}
                  {l.details && <span className="text-zinc-400 ml-1.5">— {l.details}</span>}
                </div>
                <span className="text-xs font-mono text-zinc-400 shrink-0 tabular-nums">{l.created_at.slice(11, 19)}</span>
              </div>
            ))}
            {data.auditLogs.length === 0 && (
              <div className="py-10 text-center text-sm text-zinc-400">No activity recorded yet.</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
