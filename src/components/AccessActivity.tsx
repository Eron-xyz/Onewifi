import { PagedList } from './PagedList';
import type { AuditLog, BootstrapPayload } from '../types';
import { formatCountdown, useGuestClock } from '../accessTime';

export function GuestTimer({ until, offset }: { until:string; offset?:number }) {
  const remaining = formatCountdown(until, useGuestClock(true, offset));
  const ended = remaining === 'Expired';
  return <span className="block tabular-nums text-sm">
    <strong className={ended ? 'text-amber-300' : 'text-[var(--signal)]'}>{ended ? 'Time ended' : remaining + ' left'}</strong>
    <span className="text-zinc-300"> · {new Date(until).toLocaleString()}</span>
  </span>;
}

export function NextExpiry({ data, review }: { data:BootstrapPayload; review:()=>void }) {
  const policy = data.approval;
  if (!policy?.enabled || !policy.local) return null;
  const timed = data.devices.flatMap(device => {
    const rule = policy.rules[device.id];
    return rule?.mode === 'temporary' && !rule.pending && rule.until ? [{ name:device.name, until:rule.until }] : [];
  }).sort((a,b)=>Date.parse(a.until)-Date.parse(b.until));
  if (!timed.length) return null;
  return <button type="button" className="onyx-inset w-full p-3 mb-4 text-left text-sm break-words" onClick={review}>
    <span>{timed.length === 1 ? 'Temporary access' : 'Next of ' + timed.length + ' timers'} · {timed[0].name}</span>
    <GuestTimer until={timed[0].until} offset={policy.clockOffset}/>
  </button>;
}

export function AccessHistory({ events }: { events:AuditLog[] }) {
  if (!events.length) return <p className="text-sm text-zinc-400">New approvals, blocks and expirations will appear here.</p>;
  return <PagedList items={events} label="access history" empty="No matching events."
    matches={(event,term)=>[event.action,event.target,event.actor,event.details,event.created_at]
      .join(' ').toLowerCase().includes(term)}>
    {event=>{
      const date = new Date(event.created_at.replace(' ','T')+'Z');
      return <article className="py-3 text-sm break-words">
        <div className="flex flex-wrap justify-between gap-x-3 gap-y-1">
          <strong className={event.severity==='warning'?'text-amber-300':'text-zinc-100'}>{event.action}</strong>
          <time className="text-xs text-zinc-400 tabular-nums">{date.toLocaleString()}</time>
        </div>
        <p className="text-zinc-300">{event.target} · {event.actor}</p>
        <p className="text-xs text-zinc-400">{event.details}</p>
      </article>;
    }}
  </PagedList>;
}
