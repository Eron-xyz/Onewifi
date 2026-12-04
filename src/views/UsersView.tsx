import React, { useMemo, useState } from 'react';
import { Ban, Check, Clock, RefreshCw, Search, SlidersHorizontal, Trash2, X } from 'lucide-react';
import { api } from '../api';
import type { BootstrapPayload, Device, TelemetrySnapshot } from '../types';

interface Props {
  data: BootstrapPayload;
  telemetry: TelemetrySnapshot;
  onRefresh: () => Promise<void>;
  notify: (msg: string, type?: 'success' | 'error' | 'info') => void;
}

export const UsersView: React.FC<Props> = ({ data, telemetry, onRefresh, notify }) => {
  const [filter, setFilter] = useState<'all' | 'online' | 'offline' | 'blocked' | 'paused'>('all');
  const [search, setSearch] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [editing, setEditing] = useState<Device | null>(null);
  const [saving, setSaving] = useState(false);

  const modemStatus = telemetry.modemStatus || data.modemStatus;
  const canMacBlock = Boolean(modemStatus?.capabilities?.macBlock);

  const enriched = useMemo(() => {
    return data.devices.map((d) => {
      const t = telemetry.devices[d.id];
      const isPausedNow = Boolean(d.pause_until && Date.parse(d.pause_until) > Date.now());
      const status =
        t?.effectiveStatus ||
        (isPausedNow ? 'paused' : d.is_blocked ? 'blocked' : d.is_online ? 'online' : 'offline');
      return {
        ...d,
        status,
        pingMs: t?.livePingMs ?? null,
      };
    });
  }, [data.devices, telemetry.devices]);

  const counts = useMemo(() => {
    let online = 0;
    let offline = 0;
    let blocked = 0;
    let paused = 0;
    for (const d of enriched) {
      if (d.status === 'paused') {
        paused++;
        blocked++;
      } else if (d.status === 'blocked') {
        blocked++;
      } else if (d.status === 'online' || d.status === 'limited') {
        online++;
      } else {
        offline++;
      }
    }
    return { all: enriched.length, online, offline, blocked, paused };
  }, [enriched]);

  const visible = useMemo(() => {
    return enriched
      .filter((d) => {
        if (filter === 'online' && d.status !== 'online' && d.status !== 'limited') return false;
        if (filter === 'offline' && d.status !== 'offline') return false;
        if (filter === 'blocked' && d.status !== 'blocked' && d.status !== 'paused') return false;
        if (filter === 'paused' && d.status !== 'paused') return false;
        if (search.trim()) {
          const q = search.toLowerCase();
          return (
            d.name.toLowerCase().includes(q) ||
            d.hostname.toLowerCase().includes(q) ||
            d.ip_address.toLowerCase().includes(q) ||
            d.mac_address.toLowerCase().includes(q) ||
            d.wifi_band.toLowerCase().includes(q) ||
            (d.node_label || '').toLowerCase().includes(q)
          );
        }
        return true;
      })
      .sort((a, b) => {
        const rank = (s: string) => (s === 'online' || s === 'limited' ? 0 : s === 'paused' || s === 'blocked' ? 1 : 2);
        return rank(a.status) - rank(b.status) || a.ip_address.localeCompare(b.ip_address, undefined, { numeric: true });
      });
  }, [enriched, filter, search]);

  const syncFromRouter = async () => {
    setSyncing(true);
    try {
      await api('/modem/sync', { method: 'POST', body: JSON.stringify({ fullSweep: true }) });
      await onRefresh();
      notify('Full network sweep complete — refreshed all connected devices & pings.', 'success');
    } catch (e) {
      notify((e as Error).message, 'error');
    } finally {
      setSyncing(false);
    }
  };

  const toggleBlock = async (dev: Device) => {
    try {
      const res = await api<Device & { hardwareMessage?: string; hardwareApplied?: boolean }>(`/devices/${dev.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ is_blocked: !dev.is_blocked, pause_until: null }),
      });
      await onRefresh();
      notify(res.hardwareMessage || (dev.is_blocked ? `Unblocked ${dev.name}` : `Blocked ${dev.name}`), res.hardwareApplied ? 'success' : 'info');
    } catch (e) {
      notify((e as Error).message, 'error');
    }
  };

  const pauseDevice = async (dev: Device, minutes: number) => {
    try {
      const res = await api<Device & { hardwareMessage?: string; hardwareApplied?: boolean }>(`/devices/${dev.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ pause_minutes: minutes }),
      });
      await onRefresh();
      notify(res.hardwareMessage || (minutes > 0 ? `Paused ${dev.name} for ${minutes}m` : `Resumed ${dev.name}`), res.hardwareApplied ? 'success' : 'info');
    } catch (e) {
      notify((e as Error).message, 'error');
    }
  };

  const deleteUser = async (dev: Device) => {
    if (!window.confirm(`Remove "${dev.name}" (${dev.mac_address}) from managed list?`)) return;
    try {
      const res = await api<{ hardwareMessage?: string }>(`/devices/${dev.id}`, { method: 'DELETE' });
      await onRefresh();
      notify(res.hardwareMessage || `Removed ${dev.name}`, 'info');
    } catch (e) {
      notify((e as Error).message, 'error');
    }
  };

  const saveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    setSaving(true);
    try {
      const res = await api<Device & { hardwareMessage?: string; hardwareApplied?: boolean }>(`/devices/${editing.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          name: editing.name,
          is_blocked: editing.is_blocked === 1,
          pause_until: editing.is_blocked === 0 ? null : editing.pause_until,
        }),
      });
      setEditing(null);
      await onRefresh();
      notify(res.hardwareMessage || `Saved changes for ${editing.name}`, res.hardwareApplied ? 'success' : 'info');
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Top Filter Strip & Search */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3.5">
        <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-1">
          {([
            ['all', `All (${counts.all})`],
            ['online', `Online (${counts.online})`],
            ['offline', `Offline (${counts.offline})`],
            ...(canMacBlock || counts.blocked > 0
              ? ([
                  ['blocked', `Blocked (${counts.blocked})`],
                  ['paused', `Paused (${counts.paused})`],
                ] as const)
              : []),
          ] as const).map(([key, label]) => (
            <button
              key={key}
              onClick={() => setFilter(key)}
              className={`px-3.5 py-2 rounded-xl text-sm font-medium border whitespace-nowrap shrink-0 transition ${
                filter === key
                  ? 'bg-white text-zinc-950 border-white font-semibold'
                  : 'bg-[#0b0b0e] text-zinc-300 border-[#22222c] hover:text-white'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2.5">
          <div className="relative flex-1 min-w-0 lg:w-72">
            <Search className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search device, IP, MAC..."
              className="onyx-input pl-10"
            />
          </div>
          <button onClick={syncFromRouter} disabled={syncing} className="btn-onyx-primary shrink-0">
            <RefreshCw className={`w-4 h-4 ${syncing ? 'animate-spin' : ''}`} />
            <span>{syncing ? 'Scanning...' : 'Scan All'}</span>
          </button>
        </div>
      </div>

      {/* MOBILE CARD LIST (Upscaled, Zero Horizontal Scroll!) */}
      <div className="md:hidden space-y-3">
        {visible.map((d) => {
          const dotColor =
            d.status === 'blocked'
              ? 'bg-red-500'
              : d.status === 'paused'
              ? 'bg-amber-500'
              : d.status === 'online' || d.status === 'limited'
              ? 'bg-emerald-500'
              : 'bg-zinc-600';

          const pauseLabel =
            d.status === 'paused' && d.pause_until
              ? `Paused → ${new Date(d.pause_until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
              : null;

          return (
            <div key={d.id} className="onyx-card p-4 space-y-3.5">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-3 min-w-0">
                  <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${dotColor}`} />
                  <div className="min-w-0">
                    <div className="text-base font-semibold text-zinc-100 truncate">{d.name}</div>
                    <div className="text-xs font-mono text-zinc-400 truncate mt-0.5">
                      {d.ip_address || '--'} • {d.node_label || d.wifi_band}
                    </div>
                  </div>
                </div>
                <div className="text-right font-mono text-sm tabular-nums shrink-0 font-medium">
                  {d.status === 'blocked' ? (
                    <span className="text-red-400">Blocked</span>
                  ) : d.status === 'paused' ? (
                    <span className="text-amber-400">Paused</span>
                  ) : d.pingMs != null ? (
                    <span className={d.pingMs < 15 ? 'text-emerald-400' : d.pingMs < 50 ? 'text-zinc-200' : 'text-amber-400'}>
                      {d.pingMs} ms
                    </span>
                  ) : d.status === 'online' ? (
                    <span className="text-emerald-400">Online</span>
                  ) : (
                    <span className="text-zinc-500">Offline</span>
                  )}
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 text-xs font-mono text-zinc-400 onyx-inset px-3.5 py-2">
                <span className="truncate">{d.mac_address}</span>
                <span className="shrink-0">
                  {pauseLabel ? (
                    <span className="text-amber-400">{pauseLabel}</span>
                  ) : d.is_blocked ? (
                    <span className="text-red-400">Blocked</span>
                  ) : d.rssi_dbm ? (
                    <span>{d.rssi_dbm} dBm</span>
                  ) : (
                    <span className="text-zinc-300">{d.vendor}</span>
                  )}
                </span>
              </div>

              <div className={`grid gap-2 ${canMacBlock ? 'grid-cols-4' : 'grid-cols-2'}`}>
                <button onClick={() => setEditing({ ...d })} className="btn-onyx-secondary px-2 py-2 text-xs">
                  <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">{canMacBlock ? 'Edit' : 'Rename'}</span>
                </button>
                {canMacBlock && (
                  <>
                    <button onClick={() => pauseDevice(d, d.status === 'paused' ? 0 : 60)} className="btn-onyx-secondary px-2 py-2 text-xs">
                      <Clock className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">{d.status === 'paused' ? 'Go' : '1h'}</span>
                    </button>
                    <button
                      onClick={() => toggleBlock(d)}
                      className={`px-2 py-2 text-xs ${d.is_blocked ? 'btn-onyx-secondary text-emerald-400' : 'btn-onyx-danger'}`}
                    >
                      {d.is_blocked ? <Check className="w-3.5 h-3.5 shrink-0" /> : <Ban className="w-3.5 h-3.5 shrink-0" />}
                      <span className="truncate">{d.is_blocked ? 'Allow' : 'Block'}</span>
                    </button>
                  </>
                )}
                <button onClick={() => deleteUser(d)} className="btn-onyx-secondary px-2 py-2 text-xs text-zinc-400 hover:text-red-400" title="Remove Device">
                  <Trash2 className="w-4 h-4" />
                  {!canMacBlock && <span>Remove</span>}
                </button>
              </div>
            </div>
          );
        })}
        {visible.length === 0 && (
          <div className="onyx-card py-12 px-4 text-center text-sm text-zinc-400">
            No users match this filter. Tap <strong className="text-white">Scan All</strong> to discover every device on your Wi-Fi.
          </div>
        )}
      </div>

      {/* DESKTOP TABLE (Upscaled & Readable) */}
      <div className="hidden md:block onyx-card overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#1b1b23] text-xs uppercase tracking-wider text-zinc-400 bg-[#08080b]">
                <th className="py-3.5 px-5">User / Device</th>
                <th className="py-3.5 px-3.5">IP &amp; MAC</th>
                <th className="py-3.5 px-3.5">Router / Band</th>
                <th className="py-3.5 px-3.5">Live Ping</th>
                {canMacBlock && <th className="py-3.5 px-3.5">Access</th>}
                <th className="py-3.5 px-5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#17171e] text-sm">
              {visible.map((d) => {
                const dotColor =
                  d.status === 'blocked'
                    ? 'bg-red-500'
                    : d.status === 'paused'
                    ? 'bg-amber-500'
                    : d.status === 'online' || d.status === 'limited'
                    ? 'bg-emerald-500'
                    : 'bg-zinc-600';

                const pauseLabel =
                  d.status === 'paused' && d.pause_until
                    ? `Paused until ${new Date(d.pause_until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                    : null;

                return (
                  <tr key={d.id} className="hover:bg-[#101016] transition">
                    <td className="py-3.5 px-5">
                      <div className="flex items-center gap-3">
                        <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${dotColor}`} />
                        <div className="min-w-0">
                          <div className="font-semibold text-zinc-100 truncate">{d.name}</div>
                          <div className="text-xs text-zinc-400 truncate">
                            {d.hostname && d.hostname !== d.name ? `${d.hostname} • ` : ''}
                            {d.status === 'blocked' ? 'Blocked on Router' : d.status === 'paused' ? 'Timed Pause Active' : d.vendor}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="py-3.5 px-3.5 font-mono tabular-nums">
                      <div className="text-zinc-100">{d.ip_address || '--'}</div>
                      <div className="text-xs text-zinc-500">{d.mac_address}</div>
                    </td>
                    <td className="py-3.5 px-3.5 font-mono text-xs text-zinc-200">
                      <span className="px-2.5 py-1 rounded-lg bg-[#14141a] border border-[#25252f]">
                        {d.node_label ? `${d.node_label} • ${d.wifi_band}` : d.wifi_band}
                      </span>
                      {d.rssi_dbm ? (
                        <div className="text-xs text-zinc-500 mt-1">
                          {d.rssi_dbm} dBm • {d.rx_rate_mbps || 0}/{d.tx_rate_mbps || 0}M
                        </div>
                      ) : null}
                    </td>
                    <td className="py-3.5 px-3.5 font-mono tabular-nums">
                      {d.status === 'blocked' || d.status === 'paused' ? (
                        <span className={d.status === 'paused' ? 'text-amber-400' : 'text-red-400'}>
                          {d.status === 'paused' ? 'Paused' : 'Blocked'}
                        </span>
                      ) : d.pingMs != null ? (
                        <span className={d.pingMs < 15 ? 'text-emerald-400' : d.pingMs < 50 ? 'text-zinc-100' : 'text-amber-400'}>
                          {d.pingMs} ms
                        </span>
                      ) : d.status === 'online' || d.status === 'limited' ? (
                        <span className="text-emerald-400/80">Online</span>
                      ) : (
                        <span className="text-zinc-500">Offline</span>
                      )}
                    </td>
                    {canMacBlock && (
                      <td className="py-3.5 px-3.5 font-mono tabular-nums text-xs">
                        {pauseLabel ? (
                          <span className="text-amber-400">{pauseLabel}</span>
                        ) : d.is_blocked ? (
                          <span className="text-red-400">MAC Blocked</span>
                        ) : (
                          <span className="text-zinc-300">Allowed</span>
                        )}
                      </td>
                    )}
                    <td className="py-3.5 px-5">
                      <div className="flex items-center justify-end gap-2">
                        <button onClick={() => setEditing({ ...d })} className="btn-onyx-secondary py-2 px-3 text-xs min-h-[36px]">
                          <SlidersHorizontal className="w-3.5 h-3.5" /> {canMacBlock ? 'Manage' : 'Rename'}
                        </button>
                        {canMacBlock && (
                          <>
                            <button onClick={() => pauseDevice(d, d.status === 'paused' ? 0 : 60)} className="btn-onyx-secondary py-2 px-3 text-xs min-h-[36px]">
                              <Clock className="w-3.5 h-3.5" /> {d.status === 'paused' ? 'Resume' : 'Pause 1h'}
                            </button>
                            <button
                              onClick={() => toggleBlock(d)}
                              className={`py-2 px-3 text-xs min-h-[36px] ${d.is_blocked ? 'btn-onyx-secondary text-emerald-400' : 'btn-onyx-danger'}`}
                            >
                              {d.is_blocked ? <Check className="w-3.5 h-3.5" /> : <Ban className="w-3.5 h-3.5" />}
                              {d.is_blocked ? 'Unblock' : 'Block'}
                            </button>
                          </>
                        )}
                        <button onClick={() => deleteUser(d)} className="p-2 rounded-lg text-zinc-500 hover:text-red-400 hover:bg-[#1a0d10] transition" title="Delete User">
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
              {visible.length === 0 && (
                <tr>
                  <td colSpan={canMacBlock ? 6 : 5} className="py-12 text-center text-sm text-zinc-400">
                    No users match this filter. Click <strong className="text-white">Scan All</strong> to discover live devices.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Manage User Access Modal */}
      {editing && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4">
          <form onSubmit={saveEdit} className="onyx-card w-full max-w-md max-h-[90dvh] overflow-y-auto p-6 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-base font-bold text-white">Manage User Access</h3>
                <p className="text-xs font-mono text-zinc-400 truncate mt-0.5">{editing.ip_address} • {editing.mac_address}</p>
              </div>
              <button type="button" onClick={() => setEditing(null)} className="text-zinc-400 hover:text-white p-1">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div>
              <label className="text-xs text-zinc-400 block mb-1.5">Display Name</label>
              <input className="onyx-input" value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
            </div>

            {canMacBlock && (
              <>
                <div className="onyx-inset p-4 space-y-3">
                  <div className="text-xs font-semibold text-zinc-200 flex items-center gap-2">
                    <Clock className="w-4 h-4 text-zinc-400" />
                    Timed Internet Pause
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    {[
                      { label: '15 min', m: 15 },
                      { label: '30 min', m: 30 },
                      { label: '1 hour', m: 60 },
                      { label: 'Resume', m: 0 },
                    ].map((opt) => (
                      <button
                        type="button"
                        key={opt.label}
                        onClick={async () => {
                          await pauseDevice(editing, opt.m);
                          setEditing(null);
                        }}
                        className="py-2.5 px-2 rounded-xl text-xs font-mono border bg-[#0b0b0e] border-[#262632] text-zinc-100 hover:bg-white hover:text-zinc-950 transition"
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <label className="flex items-center justify-between onyx-inset px-4 py-3 text-sm cursor-pointer">
                  <span className="text-red-400 font-medium">Block Internet Access</span>
                  <input
                    type="checkbox"
                    className="w-4 h-4"
                    checked={editing.is_blocked === 1}
                    onChange={(e) => setEditing({ ...editing, is_blocked: e.target.checked ? 1 : 0 })}
                  />
                </label>
              </>
            )}

            <div className="flex justify-end gap-2 pt-2 border-t border-[#18181f]">
              <button type="button" onClick={() => setEditing(null)} className="btn-onyx-secondary">Cancel</button>
              <button type="submit" disabled={saving} className="btn-onyx-primary">
                {saving ? 'Applying...' : 'Apply Changes'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
