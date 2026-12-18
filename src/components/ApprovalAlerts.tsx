import { useEffect, useState } from 'react';
import { Bell } from 'lucide-react';
import { isNativeApp } from '../api';
import { linkedHost, phoneAlerts } from '../desktopLink';
import type { ApprovalAlerts } from '../types';

const enabledKey = 'onewifi.approvalAlerts';
const seenKey = 'onewifi.seenRequest';

export function WaitingNotice({ alerts, review }: { alerts:ApprovalAlerts; review?:()=>void }) {
  useEffect(() => {
    if (isNativeApp() || !alerts.latest) return;
    const last = Number(localStorage.getItem(seenKey) || 0);
    if (alerts.latest <= last) return;
    localStorage.setItem(seenKey, String(alerts.latest));
    if (localStorage.getItem(enabledKey) !== 'on' || !('Notification' in window) || Notification.permission !== 'granted') return;
    try {
      const note = new Notification('OneWiFi · Approval needed', {
        body:'A new device is waiting. Open Approval to review access.', tag:'onewifi-approval',
      });
      note.onclick = () => { window.focus(); window.location.hash = 'users/waiting'; note.close(); };
    } catch { /* The in-app waiting count stays available. */ }
  },[alerts.latest]);
  if (!alerts.count || !review) return null;
  return <button type="button" onClick={review} className="onyx-inset flex w-full items-center gap-3 p-3 mb-4 text-left text-sm">
    <Bell className="w-4 h-4 text-[var(--signal)] shrink-0"/>
    <span role="status" className="flex-1">{alerts.count} {alerts.count===1?'device':'devices'} waiting for approval</span>
    <span className="text-[var(--signal)] font-semibold">Review</span>
  </button>;
}

export function AlertSettings({ latest }: {latest:number}) {
  const phone = isNativeApp();
  const [on,setOn] = useState(()=>!phone && localStorage.getItem(enabledKey)==='on' &&
    'Notification' in window && Notification.permission==='granted');
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  useEffect(()=>{
    if (!phone || !linkedHost()) return;
    const sync = () => phoneAlerts('status').then(s=>setOn(s.running)).catch(()=>setOn(false));
    void sync();
    document.addEventListener('visibilitychange',sync);
    return ()=>document.removeEventListener('visibilitychange',sync);
  },[phone]);
  async function toggle() {
    setBusy(true);
    setError('');
    try {
      if (phone) {
        const result = await phoneAlerts(on?'stop':'start',latest);
        setOn(result.running);
      } else {
        if (!on) {
          if (!window.isSecureContext || !('Notification' in window)) throw Error('Open OneWiFi at localhost:4000 in a browser that supports notifications.');
          if (await Notification.requestPermission() !== 'granted') throw Error('Allow notifications in your browser’s site settings and try again.');
          localStorage.setItem(seenKey,String(latest));
        }
        localStorage.setItem(enabledKey,on?'off':'on');
        setOn(!on);
      }
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <div className="text-sm">
    <label className="flex gap-3 items-center min-h-11 cursor-pointer">
      <input type="checkbox" className="w-5 h-5 shrink-0" checked={on} disabled={busy} onChange={toggle}/>
      Notify me about new devices
    </label>
    <p className="text-xs text-zinc-400 pl-8">{phone ? 'Uses a background notification on home Wi-Fi. Enable again after restart.' : 'Keep this browser tab open to receive desktop alerts.'}</p>
    {error && <p role="alert" className="text-amber-300 mt-2">{error}</p>}
  </div>;
}
