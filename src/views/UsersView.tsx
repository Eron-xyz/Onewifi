import { AccessChoice, ApprovalPanel, accessLabel, type DeviceGroup } from '../components/ApprovalPanel';
import { GuestTimer } from '../components/AccessActivity';
import { PagedList } from '../components/PagedList';
import { Sheet } from '../components/Sheet';
import React, { useMemo, useState } from 'react';
import { Ban, Check, Clock, RefreshCw, SlidersHorizontal, Trash2, X } from 'lucide-react';
import { api } from '../api';
import type { BootstrapPayload, Device, TelemetrySnapshot } from '../types';

interface Props {
  group: DeviceGroup;
  data: BootstrapPayload;
  telemetry: TelemetrySnapshot;
  onRefresh: () => Promise<void>;
  notify: (msg: string, type?: 'success' | 'error' | 'info') => void;
}

export const UsersView: React.FC<Props> = ({ group, data, telemetry, onRefresh, notify }) => {
  const [filter, setFilter] = useState('all');
  const [router, setRouter] = useState('');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filtered = !!router || filter !== 'all';
  const [syncing, setSyncing] = useState(false);
  const [editing, setEditing] = useState<Device | null>(null);
  const [saving, setSaving] = useState(false);

  // Blocking, timed pause, and removal work across ALL connected modems (192.168.100.1 & 192.168.100.2)
  const canMacBlock = !data.approval?.enabled;
  const editingRule = editing && data.approval?.enabled && data.approval.local ? data.approval.rules[editing.id] : null;
  const primaryGw = data.router.lan_ip || '';

  const enriched = useMemo(() => {
    return data.devices.map((d) => {
      const t = telemetry.devices[d.id];
      const isPausedNow = Boolean(d.pause_until && Date.parse(d.pause_until) > Date.now());
      const status =
        t?.effectiveStatus ||
        (isPausedNow ? 'paused' : d.is_blocked ? 'blocked' : d.is_online ? 'online' : 'offline');
      const isExt = Boolean(d.node_host && primaryGw && d.node_host !== primaryGw);
      return {
        ...d,
        status,
        isExt,
        pingMs: t?.livePingMs ?? null,
      };
    });
  }, [data.devices, telemetry.devices, primaryGw]);

  const routers = new Map<string, string>();
  if (primaryGw) routers.set(primaryGw, 'Main router');
  for (const n of data.nodes ?? []) routers.set(n.host, n.name);
  for (const d of enriched) {
    if (d.node_host && !routers.has(d.node_host)) routers.set(d.node_host, d.node_label || d.node_host);
  }

  const visible = useMemo(() => {
    return enriched
      .filter((d) => {
        if (filter === 'online' && d.status !== 'online' && d.status !== 'limited') return false;
        if (router && (d.node_host || primaryGw) !== router) return false;
        if (filter === 'offline' && d.status !== 'offline') return false;
        if (filter === 'blocked' && d.status !== 'blocked') return false;
        if (filter === 'paused' && d.status !== 'paused') return false;
        return true;
      })
      .sort((a, b) => {
        const rank = (s: string) => (s === 'online' || s === 'limited' ? 0 : s === 'paused' || s === 'blocked' ? 1 : 2);
        return rank(a.status) - rank(b.status) || a.ip_address.localeCompare(b.ip_address, undefined, { numeric: true });
      });
  }, [enriched, filter, router, primaryGw]);

  const syncFromRouter = async () => {
    setSyncing(true);
    try {
      await api('/modem/sync', { method: 'POST', body: JSON.stringify({ fullSweep: true }) });
      await onRefresh();
      notify('Device scan complete.', 'success');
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
    if (!window.confirm(`Remove "${dev.name}" (${dev.mac_address}) from the managed list and attempt to block its network access?`)) return;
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
          ...(canMacBlock && {
            is_blocked: editing.is_blocked === 1,
            pause_until: editing.is_blocked === 0 ? null : editing.pause_until,
          }),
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

  const tools = <div className="flex items-center gap-2">
        <button type="button" className="btn-onyx-secondary" aria-expanded={filtersOpen}
          onClick={()=>setFiltersOpen(!filtersOpen)}>
          <SlidersHorizontal size={16}/>Filters{filtered?' ('+visible.length+')':''}
        </button>
        {filtered && <button type="button" className="min-h-11 text-[var(--signal)]" onClick={()=>{setRouter('');setFilter('all');}}>Clear</button>}
        <button type="button" onClick={syncFromRouter} disabled={syncing} className="btn-onyx-primary ml-auto">
          <RefreshCw className={'w-4 h-4 '+(syncing?'animate-spin':'')}/>
          {syncing?'Scanning':'Scan'}<span className="hidden lg:inline"> devices</span>
        </button>
      </div>;

  return (
    <div className="space-y-2 text-sm">
      {data.approval && <ApprovalPanel key={group} tools={group==='all'?tools:null} group={group} manage={d=>setEditing({...d})}
        data={data} policy={data.approval} refresh={onRefresh} />}
      {(!data.approval || group === 'all') && <>
      {!data.approval && tools}
      {filtersOpen && <div className="grid grid-cols-2 gap-2">
          <label className="text-xs text-zinc-400 min-w-0">Status
            <select className="onyx-input mt-1" value={filter} onChange={e => setFilter(e.target.value)}>
              <option value="all">All devices</option>
              <option value="online">Online</option>
              <option value="offline">Offline</option>
              <option value="blocked">{data.approval?.enabled ? 'Restricted' : 'Blocked'}</option>
              <option value="paused">Paused</option>
            </select>
          </label>
          <label className="text-xs text-zinc-400 min-w-0">Router
            <select className="onyx-input mt-1" value={router} onChange={e => setRouter(e.target.value)}>
              <option value="">All routers</option>
              {[...routers].map(([host, name]) => <option key={host} value={host}>{name} · {host}</option>)}
              {router && !routers.has(router) && <option value={router}>{router} (unavailable)</option>}
            </select>
          </label>
      </div>}
      <PagedList items={visible} label="devices" filterKey={filter+'|'+router}
        empty={enriched.length?'No matching devices.':'Select Scan to find devices on your network.'}
        matches={(d,q)=>[d.name,d.hostname,d.ip_address,d.mac_address,d.vendor,d.wifi_band,d.node_label,
          d.node_host,routers.get(d.node_host || primaryGw),d.isExt?'ext extender':''].join(' ').toLowerCase().includes(q)}>
        {d=>{
          const online = d.status==='online' || d.status==='limited';
          const paused = d.status==='paused';
          const status = paused ? 'Paused' : d.status==='blocked' ? 'Blocked' : online ? 'Online' : 'Offline';
          const node = routers.get(d.node_host || primaryGw) || d.node_label;
          return <div className="inventory-entry py-1">
            <button type="button" aria-label={'Manage '+d.name+', '+d.mac_address+', '+status} onClick={()=>setEditing({...d})}
              className="w-full min-w-0 text-left py-2 px-1 rounded-lg flex items-center gap-2 hover:bg-white/5">
              <span className="min-w-0 flex-1">
                <strong className="block truncate font-semibold">{d.name}</strong>
                <span className="block truncate text-xs text-zinc-400 mt-0.5">{d.ip_address || 'No IP'} · {d.wifi_band || d.connection_type} · {node}</span>
                <span className="block text-xs text-zinc-400 tabular-nums">{d.mac_address}</span>
              </span>
              <span className="shrink-0 text-right">
                <span className={online?'text-[var(--signal)]':paused?'text-amber-300':d.status==='blocked'?'text-red-300':'text-zinc-400'}>{status}</span>
                {online && d.pingMs!=null && <span className="block text-xs tabular-nums text-zinc-300">{d.pingMs} ms</span>}
                {paused && d.pause_until && <span className="block text-xs text-amber-300">{new Date(d.pause_until).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}</span>}
              </span>
              <SlidersHorizontal className="w-4 h-4 text-zinc-400 shrink-0"/>
            </button>
            {canMacBlock && <div className="flex items-center gap-2 pb-1">
              <button className="btn-onyx-secondary flex-1 text-xs" onClick={()=>pauseDevice(d,paused?0:60)}>
                <Clock size={14}/>{paused?'Resume':'Pause 1h'}
              </button>
              <button className={'flex-1 text-xs '+(d.is_blocked?'btn-onyx-secondary':'btn-onyx-danger')} onClick={()=>toggleBlock(d)}>
                {d.is_blocked?<Check size={14}/>:<Ban size={14}/>}{d.is_blocked?'Allow':'Block'}
              </button>
              <button className="btn-onyx-icon" aria-label={'Remove '+d.name} onClick={()=>deleteUser(d)}><Trash2 size={16}/></button>
            </div>}
          </div>;
        }}
      </PagedList>
      </>}
      {/* Manage device access Modal (Mobile Bottom Sheet) */}
      {editing && (
        <Sheet title="Manage device access" onDismiss={() => setEditing(null)}>
          <div className="onyx-modal-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="sm:hidden w-10 h-1 rounded-full bg-zinc-700 mx-auto mb-1" />
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-base font-bold text-white break-words">{editing.name}</h3>
                <p className="text-xs font-mono text-zinc-400 truncate mt-0.5">
                  {editing.ip_address} • {editing.mac_address}
                </p>
              </div>
              <button type="button" onClick={() => setEditing(null)} className="btn-onyx-icon" aria-label="Close">
                <X className="w-5 h-5" />
              </button>
            </div>

            {editingRule && editingRule.mode !== 'protected' && (
              <fieldset className="onyx-inset min-w-0 p-4 space-y-3" disabled={saving}>
                <p className="text-sm">{accessLabel(editingRule)}
                  {editingRule.until && <GuestTimer until={editingRule.until} offset={data.approval?.clockOffset} />}</p>
                {!!editingRule.failed?.length && <p className="text-sm break-words text-amber-300">Retrying on {editingRule.failed.join(', ')}</p>}
                <AccessChoice key={editingRule.revision || editingRule.mode} device={editing} rule={editingRule} submit={async body => {
                  setSaving(true);
                  try {
                    await api('/approval', { method: 'POST', body: JSON.stringify(body) });
                    setEditing(null);
                    await onRefresh();
                    notify('Access updated. Check device approval for router confirmation.', 'success');
                    return true;
                  } catch (error) {
                    notify((error as Error).message, 'error');
                    return false;
                  } finally { setSaving(false); }
                }} />
              </fieldset>
            )}
            <details className="text-sm text-zinc-300">
              <summary className="py-3">Device details</summary>
              <div className="space-y-1 text-xs break-words text-zinc-400">
                <p>{[editing.hostname,editing.vendor].filter(Boolean).join(' · ')}</p>
                <p>{[editing.node_label || routers.get(editing.node_host || primaryGw),editing.node_host,editing.wifi_band || editing.connection_type].filter(Boolean).join(' · ')}</p>
                {editing.rssi_dbm!=null && <p>{editing.rssi_dbm} dBm · RX {editing.rx_rate_mbps ?? '–'} / TX {editing.tx_rate_mbps ?? '–'} Mbps</p>}
                {editing.pause_until && <p>Paused until {new Date(editing.pause_until).toLocaleString()}</p>}
              </div>
            </details>
            <details open={!editingRule || editingRule.mode==='protected'}>
              <summary className={editingRule && editingRule.mode!=='protected'?'text-sm text-zinc-300 py-3':'hidden'}>Rename device</summary>
            <form onSubmit={saveEdit} className="space-y-4">
              <div>
                <label htmlFor="display-name" className="text-xs text-zinc-400 block mb-1.5">Display Name</label>
                <input id="display-name"
                  className="onyx-input"
                  value={editing.name}
                  onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                />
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
                          className="min-h-[44px] py-2.5 px-2 rounded-xl text-xs font-mono border bg-[#0b0b0e] border-[#262632] text-zinc-100 hover:bg-white hover:text-zinc-950 active:scale-[0.98] transition"
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <label className="min-h-[50px] flex items-center justify-between onyx-inset px-4 py-3 text-sm cursor-pointer">
                    <span className="text-red-400 font-medium">Block Internet Access</span>
                    <input
                      type="checkbox"
                      className="w-5 h-5"
                      checked={editing.is_blocked === 1}
                      onChange={(e) => setEditing({ ...editing, is_blocked: e.target.checked ? 1 : 0 })}
                    />
                  </label>
                </>
              )}

              <div className="grid grid-cols-2 sm:flex sm:justify-end gap-2.5 pt-2 border-t border-[#18181f]">
                <button type="button" onClick={() => setEditing(null)} className="btn-onyx-secondary">
                  Cancel
                </button>
                <button type="submit" disabled={saving} className="btn-onyx-primary">
                  {saving ? 'Applying...' : canMacBlock ? 'Apply Changes' : 'Save name'}
                </button>
              </div>
            </form>
            </details>
          </div>
        </Sheet>
      )}
    </div>
  );
};
