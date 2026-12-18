// Shared by the local agent and the Android adapter.
export function portForward(input) {
  const name = String(input.name ?? '').trim();
  const protocol = String(input.protocol || 'TCP').trim().toUpperCase();
  const intIp = String(input.int_ip ?? '').trim();
  const extPort = String(input.ext_port ?? '').trim();
  const intPort = String(input.int_port || extPort).trim();
  if (!name) throw new Error('Enter a rule name.');
  if (!['TCP', 'UDP', 'TCP/UDP'].includes(protocol)) throw new Error('Select TCP, UDP or TCP/UDP.');
  if (![extPort, intPort].every(p => /^\d{1,5}$/.test(p) && Number(p) >= 1 && Number(p) <= 65535)) {
    throw new Error('Use a port from 1 to 65535.');
  }
  const parts = intIp.split('.');
  if (parts.length !== 4 || parts.some(p => !/^(0|[1-9]\d{0,2})$/.test(p) || Number(p) > 255)) {
    throw new Error('Enter a valid IPv4 address.');
  }
  return { name, protocol, intIp, extPort, intPort };
}

export function pauseExpiry(minutes) {
  const value = Number(minutes);
  const expiry = new Date(Date.now() + value * 60000);
  if (!/^\d+$/.test(String(minutes)) || !Number.isFinite(expiry.getTime())) {
    throw new Error('Pause duration must be a nonnegative whole number of minutes.');
  }
  return value === 0 ? null : expiry.toISOString();
}
