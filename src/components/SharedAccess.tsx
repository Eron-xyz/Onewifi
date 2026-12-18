import { useEffect, useState } from 'react';
import { api, isNativeApp } from '../api';
import { connectPC, forgetPC, linkedHost, requestPhoneAccess } from '../desktopLink';

type Invite = { host:string; code:string; expires:number };
type PhoneRequest = { id:string; address:string; fingerprint:string };
type Status = { linked:boolean; inviting:boolean; approved?:boolean; host?:string; requests?:PhoneRequest[] };
const display = (value:string) => value.match(/.{1,4}/g)?.join(' ') || '';

export function SharedAccess() {
  const phone = isNativeApp();
  const local = ['localhost','127.0.0.1','[::1]'].includes(location.hostname);
  const [invite,setInvite] = useState<Invite>();
  const [status,setStatus] = useState<Status>();
  const [request,setRequest] = useState<Awaited<ReturnType<typeof requestPhoneAccess>>>();
  const [host,setHost] = useState('');
  const [code,setCode] = useState('');
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);

  useEffect(() => {
    if (phone || !local || busy) return;
    let active = true;
    const refresh = async () => {
      try {
        const result = await api<Status>('/phone-link');
        if (!active) return;
        setStatus(result);
        if (!result.inviting) setInvite(undefined);
      } catch { if (active) setStatus(undefined); }
    };
    void refresh();
    const timer = window.setInterval(refresh, 2500);
    return () => { active = false; window.clearInterval(timer); };
  },[phone,local,busy]);

  useEffect(()=>{
    if (!request) return;
    const timeout=window.setTimeout(()=>{
      setRequest(undefined);
      setError('The request expired. Find the PC again.');
    },120000);
    return ()=>window.clearTimeout(timeout);
  },[request]);

  if (!phone && !local) return null;
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  function decide(requestId:string,decision:'allow'|'deny') {
    if (decision==='allow' && status?.linked && !confirm('Replace the current phone when the new phone connects?')) return;
    void run(async()=>{
      await api('/phone-link',{method:'POST',body:JSON.stringify({requestId,decision})});
      if (decision==='allow') setInvite(undefined);
      setStatus(await api<Status>('/phone-link'));
    });
  }

  return <section className="onyx-card mb-4 p-5 space-y-3 text-sm text-zinc-300">
    <h2 className="text-lg font-semibold text-white">{phone ? 'Manage with PC' : 'Phone access'}</h2>
    {phone ? linkedHost() ? <>
      <p>Using OneWiFi on {linkedHost()}. Keep the PC on for approvals and timers.</p>
      <button type="button" disabled={busy} className="btn-onyx-secondary" onClick={() => {
        if (confirm('Forget this PC on the phone? Approval will keep running on the PC.')) void run(forgetPC);
      }}>Forget PC</button>
    </> : request ? <>
      <p>On the PC, open System → Phone access. Allow this phone only if both screens match.</p>
      <p className="font-mono text-lg text-[var(--signal)]">{display(request.fingerprint)}</p>
      <p>PC {request.host} · Valid for two minutes</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={busy} className="btn-onyx-primary" onClick={()=>run(request.finish)}>{busy?'Connecting…':'Finish connection'}</button>
        <button type="button" disabled={busy} className="btn-onyx-secondary" onClick={()=>{setRequest(undefined);setError('');}}>Cancel</button>
      </div>
    </> : <>
      <p>Use both screens at once. Keep OneWiFi running on the PC and connect this phone to home Wi-Fi.</p>
      <button className="btn-onyx-primary w-full" type="button" disabled={busy}
        onClick={()=>run(async()=>setRequest(await requestPhoneAccess()))}>{busy?'Connecting…':'Find my PC'}</button>
      <details>
        <summary className="py-3">Enter the PC address instead</summary>
        <div className="space-y-3">
          <label className="block">PC address from System → Phone access
            <input className="onyx-input w-full mt-1" inputMode="decimal" autoComplete="off" value={host} onChange={e=>setHost(e.target.value)} placeholder="192.168.100.10" />
          </label>
          <button type="button" className="btn-onyx-secondary" disabled={busy || !host.trim()}
            onClick={()=>run(async()=>setRequest(await requestPhoneAccess(host.trim())))}>Request access</button>
          <details>
            <summary className="py-3">Use a manual link code</summary>
            <input aria-label="Link code" className="onyx-input mb-3" type="password" autoComplete="off" value={code} onChange={e=>setCode(e.target.value)} />
            <button className="btn-onyx-secondary" type="button" disabled={busy || !host.trim() || !code}
              onClick={()=>run(()=>connectPC(host.trim(),code))}>Link to PC</button>
          </details>
        </div>
      </details>
    </> : <>
      <p role="status">{!status?'Checking phone access…':status.approved?'Approved. Tap Finish connection on your phone.':
        status.linked?'Phone authorized. Both screens share approvals and timers.':'In OneWiFi on Android, tap Find my PC. Keep this screen open.'}</p>
      {status?.host && <p>PC address <span className="font-mono">{status.host}</span></p>}
      {status?.requests?.map(r=><div key={r.id} className="border-y border-white/10 space-y-3 py-3">
        <p>Allow {r.address} to manage both routers? Check that your phone shows the same text.</p>
        <p className="font-mono text-lg text-[var(--signal)]">{display(r.fingerprint)}</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn-onyx-primary" disabled={busy} onClick={()=>decide(r.id,'allow')}>Allow this phone</button>
          <button type="button" className="btn-onyx-secondary" disabled={busy} onClick={()=>decide(r.id,'deny')}>Deny</button>
        </div>
      </div>)}
      {invite && <div role="status" className="space-y-2">
        <p>On Android, choose Enter the PC address instead, then Use a manual link code.</p>
        <p className="font-mono text-lg text-[var(--signal)] break-words">{display(invite.code)}</p>
        <p>Private code for one phone. Expires at {new Date(invite.expires).toLocaleTimeString()}.</p>
      </div>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-onyx-secondary" disabled={busy || !!status?.requests?.length} onClick={()=>run(async()=>{
          setInvite(await api<Invite>('/phone-link',{method:'POST'}));
        })}>{invite?'New link code':'Show manual link code'}</button>
        {(status?.linked || status?.inviting || invite) && <button type="button" className="btn-onyx-secondary" disabled={busy} onClick={()=>{
          if (status?.linked && !confirm('Revoke phone access and cancel all requests? PC approval stays on.')) return;
          void run(async()=>{ await api('/phone-link',{method:'DELETE'}); setStatus(undefined); setInvite(undefined); });
        }}>{status?.linked?'Revoke phone access':'Cancel invitation'}</button>}
      </div>
    </>}
    {error && <p role="alert" className="text-amber-300">{error}</p>}
  </section>;
}
