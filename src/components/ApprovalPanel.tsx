import { PagedList } from './PagedList';
import { useState } from 'react';
import { Sheet } from './Sheet';
import { ChevronRight, History, Settings2, ShieldCheck, ShieldOff, X } from 'lucide-react';
import { api } from '../api';
import { linkedHost } from '../desktopLink';
import { AccessHistory } from './AccessActivity';
import { formatCountdown, useGuestClock } from '../accessTime';
import { AlertSettings } from './ApprovalAlerts';
import type { AccessRule, BootstrapPayload, Device } from '../types';

interface Props {
  data: BootstrapPayload;
  policy: NonNullable<BootstrapPayload['approval']>;
  refresh: () => Promise<void>;
}

export function AccessChoice({ device, rule, submit }: {
  device: Device;
  rule: AccessRule;
  submit: (body: object) => Promise<boolean>;
}) {
  const [action, setAction] = useState('');
  const [duration, setDuration] = useState({ days: '0', hours: '1', minutes: '0' });
  const minutes = Number(duration.days) * 1440 + Number(duration.hours) * 60 + Number(duration.minutes);
  const invalid = action === 'temporary' && (Object.values(duration).some(v => !/^\d*$/.test(v)) || !Number.isInteger(minutes) || minutes < 1 || minutes > 43200);
  const [code, setCode] = useState('');
  if (rule.mode === 'protected' || device.pause_until) return null;
  const choices = [
    ['temporary', 'Temporary', 'Allow access'],
    ['trusted', 'Permanent', 'Trust permanently'],
    rule.mode === 'pending' ? ['code', 'Guest code', 'Redeem code'] : ['pending', 'Require approval', 'Move to waiting'],
    ['blocked', 'Block', 'Block device'],
  ].filter(([mode])=>mode==='temporary' || mode!==rule.mode);
  return (
    <form className="flex flex-wrap gap-2 min-w-0" onSubmit={async e => {
      e.preventDefault();
      if (!action || invalid) return;
      if ((rule.manual || rule.mode === 'blocked') && ['temporary','trusted'].includes(action) &&
          !window.confirm('Remove the block on ' + device.name + ' and allow ' + (action === 'trusted' ? 'permanent access?' : minutes + ' minutes of access?'))) return;
      const expected = { mac: device.mac_address, mode: rule.mode, until: rule.until || null, revision: rule.revision || null };
      if (!await submit({ id: device.id, mode: action, minutes, code, expected })) return;
      setCode('');
      setAction('');
    }}>
      <div role="group" aria-label={'Access for ' + device.name} className="basis-full grid grid-cols-2 gap-2">
        {choices.map(([mode,label])=><button key={mode} type="button" aria-pressed={action===mode}
          onClick={()=>setAction(mode)}
          className={'min-h-11 rounded-xl px-1 py-2 text-sm font-medium border last:odd:col-span-2 '+
            (action===mode
              ? mode==='blocked' ? 'border-red-400 bg-red-950 text-red-200' : 'border-[var(--signal)] bg-[var(--signal-surface)] text-[var(--signal)]'
              : 'bg-[#121218] border-[#383b43] hover:border-zinc-400 '+(mode==='blocked'?'text-red-300':'text-zinc-200'))}>
          {label}
        </button>)}
      </div>
      {action === 'temporary' && (
        <div className="basis-full space-y-2">
          <div className="grid grid-cols-3 gap-2">
            {(['days', 'hours', 'minutes'] as const).map(unit => (
              <label key={unit} className="min-w-0 text-xs text-zinc-300">
                <span className="block capitalize mb-1">{unit}</span>
                <input type="number" inputMode="numeric" min={0} max={unit === 'days' ? 30 : unit === 'hours' ? 720 : 43200}
                  step={1} className="onyx-input w-full min-w-0" value={duration[unit]}
                  onChange={e => setDuration({ ...duration, [unit]: e.target.value })} />
              </label>
            ))}
          </div>
          <p role="status" className={invalid ? 'text-xs text-amber-300' : 'text-xs text-zinc-400'}>
            {invalid ? 'Choose a total of 1 minute to 30 days.' :
              'Time ends at ' + new Date(Date.now() + minutes * 60000).toLocaleString()}
          </p>
        </div>
      )}
      {action === 'code' && <input aria-label="Guest code" className="onyx-input flex-1 min-w-[130px]" required placeholder="OW-XXXXXX" autoComplete="off" value={code} onChange={e => setCode(e.target.value)} />}
      {action && <button type="submit" disabled={invalid} className={'w-full '+(action === 'blocked' ? 'btn-onyx-danger' : 'btn-onyx-primary')}>
        {choices.find(([mode])=>mode===action)?.[2]}
      </button>}
    </form>
  );
}

const groups = ['all', 'waiting', 'approved', 'blocked'] as const;
export type DeviceGroup = typeof groups[number];
export function deviceGroup(): DeviceGroup {
  const part = location.hash.split('/').pop();
  return groups.find(group => group === part) || 'all';
}

const names = { all:'All devices', waiting:'Waiting', approved:'Approved', blocked:'Blocked' };
const empty = {
  waiting: 'No devices are waiting for approval.',
  approved: 'No trusted devices or active guests yet.',
  blocked: 'No devices have been blocked manually.',
};

export function accessLabel(rule: AccessRule) {
  if (rule.mode === 'protected') return 'Protected device';
  if (rule.mode === 'release') return 'Restoring access';
  if (rule.pending) {
    const deny = rule.mode === 'pending' || rule.mode === 'blocked';
    if (rule.attempts || rule.failed?.length) return deny ? 'Block unconfirmed · Retrying' : 'Access unconfirmed · Retrying';
    return deny ? 'Applying block' : 'Applying approval';
  }
  if (rule.mode === 'trusted') return 'Trusted';
  if (rule.mode === 'temporary') return 'Temporary access';
  if (rule.mode === 'pending') return rule.managed ? 'Waiting · Block confirmed' : 'No decision yet';
  return rule.manual ? 'Existing block' : 'Blocked';
}

function matches(d: Device, query: string) {
  return [d.name, d.mac_address, d.ip_address, d.hostname, d.node_label, d.node_host, d.wifi_band]
    .join(' ').toLowerCase().includes(query);
}

function DeviceIdentity({device, detail}: {device:Device; detail?:React.ReactNode}) {
  return <span className="min-w-0 flex-1">
    <span className="flex items-center gap-2">
      <strong className="truncate font-semibold text-zinc-100" title={device.name}>{device.name}</strong>
      <span className={'w-2 h-2 shrink-0 rounded-full '+(device.is_online ? 'bg-emerald-400' : 'bg-zinc-600')}
        role="img" aria-label={device.is_online ? 'Online' : 'Offline'} title={device.is_online ? 'Online' : 'Offline'}/>
      <span className="hidden sm:inline text-xs text-zinc-400">{device.is_online ? 'Online' : 'Offline'}</span>
    </span>
    <span className="block text-xs text-zinc-400 tabular-nums mt-0.5">{device.mac_address}
      {device.ip_address && <span className="device-ip"> · {device.ip_address}</span>}
    </span>
    {detail && <span className="access-inline block text-xs mt-1">{detail}</span>}
  </span>;
}

function ApprovalSetup({data,policy,refresh,close}: Props & {close:()=>void}) {
  const [selected,setSelected] = useState<number[]>([]);
  const [portal,setPortal] = useState(false);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const {enabled, rules, local} = policy;
  const desktop = local && !linkedHost();
  const eligible = data.devices.filter(d => rules[d.id]?.mode === 'pending' && !d.is_blocked && !d.pause_until);
  const chosen = eligible.filter(d=>selected.includes(d.id));
  const saved = policy.savedIds || [];
  async function change() {
    const message = enabled
      ? 'Turn off approval and release waiting devices? Manual timers will end. Explicit blocks and active guest passes stay in place.'
      : 'Trust ' + chosen.length + ' devices and enable approval? Other devices may lose access, including your phone if it is missing from this list.';
    if (!window.confirm(message)) return;
    setBusy(true);
    setError('');
    try {
      await api('/approval', {method:'POST', body:JSON.stringify({
        enabled:!enabled, trustedIds:chosen.map(d=>d.id), portal,
      })});
      await refresh();
      close();
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  }

  const title = enabled ? 'Approval settings' : 'Choose trusted devices';
  return <Sheet title={title} onDismiss={()=>{if (!busy) close();}}>
    <div className="onyx-modal-sheet text-sm space-y-2" onClick={e=>e.stopPropagation()}>
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">{title}</h2>
        <button className="btn-onyx-icon" aria-label="Close settings" disabled={busy} onClick={close}><X size={18}/></button>
      </div>
      {enabled && local && <AlertSettings latest={policy.alerts?.latest || 0}/>}
      {!enabled && desktop && <>
        <p className="text-zinc-300">Select devices to always allow, including your phone.</p>
        {!!saved.length && <button type="button" className="btn-onyx-secondary w-full" onClick={()=>setSelected(saved)}>Select previous list ({saved.length})</button>}
        <PagedList matches={matches} items={eligible} label="eligible devices">{d=>
          <label className="flex items-center gap-3 py-2 min-h-[56px] cursor-pointer">
            <input type="checkbox" className="shrink-0 w-5 h-5" checked={selected.includes(d.id)} disabled={busy}
              onChange={e=>setSelected(e.target.checked ? [...selected,d.id] : selected.filter(id=>id!==d.id))}/>
            <DeviceIdentity device={d}/>
          </label>}
        </PagedList>
        {policy.portalAvailable && <details>
          <summary className="py-3 text-zinc-300">Guest portal options</summary>
          <label className="flex gap-3 items-center min-h-11"><input type="checkbox" checked={portal} className="w-5 h-5" onChange={e=>setPortal(e.target.checked)}/>Use internet-only filtering</label>
          <p className="text-amber-200">Requires both access points to use the Huawei gateway. Guests can reach local devices. Verify the internet block before relying on this mode.</p>
        </details>}
      </>}
      {enabled && policy.portal && <p className="break-all text-amber-200">Internet-only filtering is on. Guest link · {policy.portalOrigin || 'http://' + data.router.local_pc_ip + ':4000'}/guest</p>}
      <p className="text-zinc-400">Keep the PC running. New devices may briefly have internet before detection and blocking.</p>
      {!desktop && <p className="text-zinc-300">Turn approval on or off from the PC.</p>}
      {error && <p role="alert" className="text-amber-300">{error}</p>}
      {desktop && <button disabled={busy || (!enabled && !chosen.length)} className={(enabled?'btn-onyx-danger':'btn-onyx-primary')+' w-full'}
        onClick={change}>{busy?'Saving…':enabled?'Turn off approval':'Enable approval (' + chosen.length + ' trusted)'}</button>}
    </div>
  </Sheet>;
}

export function ApprovalPanel({ data, policy, refresh, group, manage, tools }: Props & {tools?:React.ReactNode; group:DeviceGroup; manage:(d:Device)=>void}) {
  const [settings,setSettings] = useState(false);
  const [history,setHistory] = useState(false);
  const {enabled,rules,local,savedIds=[]} = policy;
  const rows = data.devices.filter(d=>rules[d.id]);
  const approval = group === 'waiting' || group === 'approved';
  const tabs:DeviceGroup[] = approval ? ['waiting','approved'] : ['all','blocked'];
  const count = (key:DeviceGroup) => key === 'all' ? data.devices.length : rows.filter(d=>rules[d.id].group===key).length;
  const preview = !enabled && group==='approved' && savedIds.length>0;
  const list = rows.filter(d=>preview ? savedIds.includes(d.id) : rules[d.id].group===group).sort((a,b)=>{
    const x = rules[a.id], y = rules[b.id];
    if (group === 'approved') return (x.until || 'z').localeCompare(y.until || 'z') || a.name.localeCompare(b.name);
    return (y.changedAt || 0) - (x.changedAt || 0) || a.name.localeCompare(b.name);
  });
  const failed = rows.filter(d=>rules[d.id].pending && (rules[d.id].attempts || rules[d.id].failed?.length));
  const now = useGuestClock(list.some(d=>!!rules[d.id].until), policy.clockOffset);
  const setup = !enabled && !linkedHost();
  return <section className={'text-sm '+(group!=='all'?'max-w-6xl mx-auto':'')} aria-label={approval?'Device approval':'Device lists'}>
    <div className={approval?'approval-toolbar':'grid gap-2 min-[560px]:flex min-[560px]:items-center'}>
    {approval && <>
      <span className={'flex items-center gap-2 font-medium '+(enabled?'text-[var(--signal)]':'text-zinc-300')}>
        {enabled ? <ShieldCheck size={19}/> : <ShieldOff size={19}/>}
        Approval {enabled ? 'on' : 'off'}
      </span>
      <div className="flex items-center gap-1.5">
        {policy.history && <button type="button" className="btn-onyx-icon sm:px-3 sm:gap-2" aria-label="Access history" title="Access history" onClick={()=>setHistory(true)}>
          <History size={18}/><span className="hidden sm:inline">History</span>
        </button>}
        {local && <button type="button" onClick={()=>setSettings(true)} className={setup?'btn-onyx-primary':'btn-onyx-secondary'}>
          <Settings2 size={16}/>{setup?'Set up':'Settings'}
        </button>}
      </div>
    </>}
    <nav aria-label={approval?'Approval lists':'Device lists'} className="flex-1 flex items-center gap-2 sm:gap-4">
      <div className="flex-1 grid grid-cols-2 gap-1 rounded-2xl bg-[#15161b] p-1">
        {tabs.map(key=><a key={key} href={key==='all'?'#users':'#users/'+key} aria-current={group===key?'page':undefined}
          className={'flex items-center justify-center min-h-11 gap-2 rounded-xl font-semibold transition-colors '+
          (group===key?'text-zinc-950 bg-[var(--signal)]':'text-zinc-300 hover:text-white hover:bg-white/5')}>
          {names[key]}
          {(!approval || enabled) && <span className={'tabular-nums text-xs '+(group===key?'text-[#124339]':key==='waiting' && count(key)?'text-amber-300':'text-zinc-400')}>{count(key)}</span>}
        </a>)}
      </div>
      {group==='blocked' && <a href="#users/waiting" aria-label="Device approval" title="Device approval" className="btn-onyx-icon sm:gap-2 sm:px-4">
        <ShieldCheck size={18}/><span className="hidden sm:inline">Approval</span>
      </a>}
    </nav>
    {tools}
    </div>
    {approval && !local && <p className="mt-3 text-zinc-300">Manage approvals on the PC or a linked phone.</p>}
    {!!failed.length && <p role="alert" className="mt-3 text-amber-300">
      Retrying router changes for {failed.length} {failed.length===1?'device':'devices'}.
      {groups.filter(key=>key!==group && failed.some(d=>rules[d.id].group===key)).map(key=>
        <a key={key} href={'#users/'+key} className="ml-2 underline underline-offset-4">{names[key]}</a>)}
    </p>}
    {preview && <p className="mt-3 text-zinc-300">{savedIds.length} saved · Inactive until you enable approval</p>}
    {group!=='all' && !list.length && <div role="status" className="py-10 text-center text-zinc-300">
      {!enabled && approval ? <>
        <p className="font-semibold text-base text-white">{group==='waiting'?'Waiting list paused':'No active approvals'}</p>
        <p className="mt-1">New devices can get online without approval.</p>
        {savedIds.length>0 && <a href="#users/approved" className="inline-flex items-center gap-1 min-h-11 mt-2 font-medium text-[var(--signal)]">
          View {savedIds.length} saved devices <ChevronRight size={16}/>
        </a>}
      </> : empty[group]}
    </div>}
    {list.length>0 && <div className="mt-2">
      <PagedList matches={matches} items={list} label={names[group]}>{d=>{
        const rule = rules[d.id];
        const remaining = rule.until && formatCountdown(rule.until,now);
        const status = preview ? null : d.pause_until ? 'Timed pause' : rule.pending ? accessLabel(rule) :
          remaining ? (remaining==='Expired'?'Time ended':remaining+' left') :
          rule.mode==='pending'?'Block confirmed':accessLabel(rule);
        const action = group==='waiting' && local ? 'Review' : 'Manage';
        const detail = status && <span className={rule.pending || remaining==='Expired'?'text-amber-300':group==='approved'?'text-[var(--signal)]':'text-zinc-300'}>
          {status}
        </span>;
        return <button type="button" onClick={()=>manage(d)} aria-label={action+' '+d.name+', '+d.mac_address+(status?', '+status:'')}
          className="device-action flex items-center gap-2 w-full rounded-lg text-left py-2 px-1 sm:px-2 hover:bg-white/5 active:bg-white/10">
          <DeviceIdentity device={d} detail={detail}/>
          <span className="access-column w-[29%] text-sm tabular-nums">{detail}</span>
          <span className={'inline-flex gap-1 items-center justify-end font-medium '+(action==='Review'?'text-[var(--signal)]':'text-zinc-300')}>
            {action}<ChevronRight size={17}/>
          </span>
        </button>;
      }}</PagedList>
    </div>}
    {settings && <ApprovalSetup data={data} policy={policy} refresh={refresh} close={()=>setSettings(false)}/>}
    {history && <Sheet title="Access history" onDismiss={()=>setHistory(false)}>
      <div className="onyx-modal-sheet sm:max-w-3xl" onClick={e=>e.stopPropagation()}>
        <div className="flex items-center justify-between"><h2 className="text-lg font-semibold">Access history</h2>
          <button className="btn-onyx-icon" aria-label="Close history" onClick={()=>setHistory(false)}><X size={18}/></button>
        </div>
        <AccessHistory events={policy.history || []}/>
      </div>
    </Sheet>}
  </section>;
}
