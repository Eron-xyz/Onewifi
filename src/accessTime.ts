import { useEffect, useState } from 'react';

export function formatCountdown(until: string | null, now: number) {
  const end = Date.parse(until || '');
  if (!Number.isFinite(end)) return '--';
  const left = Math.ceil((end - now) / 1000);
  if (left <= 0) return 'Expired';
  const days = Math.floor(left / 86400);
  const hours = Math.floor(left / 3600) % 24;
  const pad = (n: number) => String(n).padStart(2, '0');
  return (days ? days + 'd ' : '') + (days || hours ? pad(hours) + ':' : '') +
    pad(Math.floor(left / 60) % 60) + ':' + pad(left % 60);
}

export function useGuestClock(active: boolean, offset = 0) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    const update = () => setNow(Date.now());
    update();
    const timer = window.setInterval(update, 1000);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [active]);
  return now + offset;
}
