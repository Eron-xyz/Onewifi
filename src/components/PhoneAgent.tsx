import { useEffect, useState } from 'react';
import { agentCommand } from '../nativeModem';

export function PhoneAgent() {
  const [status,setStatus] = useState<Awaited<ReturnType<typeof agentCommand>>>();
  const [worker,setWorker] = useState('');
  const [token,setToken] = useState('');
  const [message,setMessage] = useState('');
  const [busy,setBusy] = useState(false);
  useEffect(()=>{
    let current = true;
    const refresh=()=>agentCommand({action:'status'}).then(s=>{ if (current) setStatus(s); })
      .catch(()=>{ if (current) setMessage('Could not read phone agent status.'); });
    void refresh();
    const timer=setInterval(refresh,5000);
    return ()=>{ current=false; clearInterval(timer); };
  },[]);
  const run=async (action:string,id?:string)=>{
    setBusy(true);
    setMessage('');
    try {
      const args:Record<string,unknown>={action,id};
      if (action==='start') {
        if (worker || token) {
          const origin=worker.trim().replace(/\/$/,'');
          if (!/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(origin) || !/^[A-Za-z0-9_-]{32,128}$/.test(token))
            throw Error('Enter the Worker HTTPS address and a 32–128 character agent token.');
          Object.assign(args,{worker:origin,token});
        }
        if (!confirm('Start approval on this home Wi-Fi? Keep the PC agent stopped. Unknown devices may disconnect.')) return;
      }
      setStatus(await agentCommand(args));
      setToken(''); setWorker('');
      if (action==='grant') setMessage('One-hour approval queued. Check both router statuses.');
      if (action==='retire') window.location.reload();
    } catch(e) { setMessage((e as Error).message); }
    finally { setBusy(false); }
  };

  return <section className="onyx-card p-5 space-y-4 text-sm text-zinc-300">
    <h2 className="text-lg text-white font-semibold">Standalone phone agent</h2>
    {status?.paired && <>
      <p>{status.trusted ?? '…'} trusted · {status.running?'Agent running':'Agent stopped'}</p>
      {status.running ? <>
        {status.updated ? <>
          <p>Huawei {status.huawei?'connected':'offline'} · ZTE {status.zte?'connected':'offline'}</p>
          <p>Cloudflare {status.cloud} · {status.queued} changes pending · {status.temporary} timed</p>
          <p>Last check {new Date(status.updated).toLocaleTimeString()}</p>
          {status.pending?.map(d=><div key={d.id} className="border-t border-white/10 pt-3 space-y-2">
            <p className="break-all">{d.name} · {d.mac}</p>
            <p className="text-xs font-mono break-all">{d.id}</p>
            <button type="button" className="btn-onyx-secondary" disabled={busy} onClick={()=>run('grant',d.id)}>Allow for 1 hour</button>
          </div>)}
        </> : <p>Checking both routers…</p>}
        <button type="button" className="btn-onyx-secondary" disabled={busy} onClick={()=>{if(confirm('Stop monitoring? New devices and timed expirations will no longer be processed.')) void run('stop');}}>Stop agent</button>
      </> : <details className="space-y-3">
        <summary className="cursor-pointer py-2">Standalone settings</summary>
        <p>Leave this stopped when using the PC. {status.worker?'Saved Worker · '+status.worker:'Cloudflare is optional.'}</p>
        <input aria-label="Worker address" className="onyx-input w-full" placeholder="https://name.account.workers.dev" value={worker} onChange={e=>setWorker(e.target.value)}/>
        <input aria-label="Agent token" className="onyx-input w-full" autoComplete="off" type="password" placeholder="Agent token" value={token} onChange={e=>setToken(e.target.value)}/>
        <button type="button" className="btn-onyx-primary" disabled={busy} onClick={()=>run('start')}>Start phone agent</button>
        {status.worker && <button type="button" className="btn-onyx-secondary" disabled={busy} onClick={()=>run('disconnect')}>Disconnect Cloudflare</button>}
        <button type="button" className="btn-onyx-secondary" disabled={busy} onClick={()=>{
          if (confirm('Return to the original app? Timed access and queued changes must finish first. A new PC transfer will be required to resume.')) void run('retire');
        }}>Return to dashboard</button>
      </details>}
    </>}
    {(message || status?.issue) && <p role="status" className="text-amber-300">{message || status?.issue}</p>}
  </section>;
}
