// A partial write on the primary router must not overwrite the last confirmed
// state during polling. Manual retries bypass the timer's retry delay.
const pending = new Map();

export function pendingAccess(mac) {
  return pending.has(mac.toUpperCase());
}

/** @param {string | null} [expiry] */
export async function writeAccess(mac, write, expiry = null) {
  const key = mac.toUpperCase();
  const previous = pending.get(key);
  if (previous?.busy) {
    return expiry ? null : { hardwareApplied: false, hardwareMessage: 'Access update in progress. Try again shortly.' };
  }
  if (expiry && previous?.expiry === expiry && Date.now() < previous.retryAt) return null;
  pending.set(key, { busy: true });
  try {
    const result = await write();
    if (result?.hardwareApplied === true && result.allApplied !== false && result.verified !== false) {
      pending.delete(key);
      return result;
    }
  } catch {
    // A transport failure leaves the actual router state unknown.
  }
  pending.set(key, { expiry, retryAt: Date.now() + 30000 });
  return { hardwareApplied: false, hardwareMessage: 'Could not confirm access on all routers. Check the connection and retry.' };
}
