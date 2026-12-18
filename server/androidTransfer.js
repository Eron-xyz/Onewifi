import { randomBytes, createCipheriv } from 'node:crypto';
import { writeFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { pathToFileURL } from 'node:url';

export function sealTransfer(snapshot) {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const bytes = Buffer.concat([iv, cipher.update(JSON.stringify(snapshot)), cipher.final(), cipher.getAuthTag()]);
  return { file: bytes.toString('base64'), key: key.toString('base64') };
}

export function snapshotForPhone({db, getSetting, decryptLocalSecret}) {
  const approval = getSetting('admission');
  if (!approval?.enabled || approval.portal || Object.values(approval.rules).some(r => r.pending))
    throw Error('Requires active standard approval and a settled router queue.');
  const router = getSetting('router');
  const nodes = db.prepare('SELECT host, driver, username, enc_password FROM managed_nodes').all();
  const vault = getSetting('modem_vaults', {})[router.lan_ip] || getSetting('modem_vault');
  const routers = {};
  for (const n of nodes) {
    const main = n.host === router.lan_ip && n.driver === 'huawei';
    if ((!main && n.driver !== 'zte') || routers[n.driver]) throw Error('Expected one Huawei and one ZTE.');
    const v = main && vault?.host === n.host ? vault : null;
    const password = decryptLocalSecret(v?.encPassword || n.enc_password);
    if (!password) throw Error('Missing router credential.');
    routers[n.driver] = { host:n.host, username:v?.username || n.username, password };
  }
  if (!routers.huawei || !routers.zte) throw Error('Both routers are required.');
  const protect = [router.local_pc_mac, router.gateway_mac];
  const names = {};
  for (const d of db.prepare('SELECT mac_address, ip_address, name, pause_until FROM devices').all()) {
    if (d.pause_until) throw Error('Wait for timed pauses to finish.');
    names[d.mac_address.toUpperCase()] = d.name;
    if ([router.local_pc_ip, ...nodes.map(n=>n.host)].includes(d.ip_address)) protect.push(d.mac_address);
  }
  return { version:1, created:Date.now(), routers, protect:protect.filter(Boolean), names, approval };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const marker = new URL('../data/android-controller', import.meta.url);
  if (existsSync(marker)) throw Error('A handoff already exists. Stop the phone before returning control.');
  const lock = createServer();
  lock.on('error', () => { console.error('Stop the desktop agent before handoff.'); process.exitCode = 1; });
  lock.listen(Number(process.env.PORT) || 4000, '0.0.0.0', async () => {
    try {
      const storage = await import('./db.js');
      if (!storage.getSetting('vault_check')) throw Error('Run from the installed agent folder with its original data.');
      storage.initSchema();
      const snapshot = snapshotForPhone(storage);
      const {file,key} = sealTransfer(snapshot);
      writeFileSync(new URL('../data/phone.owifi', import.meta.url), file, {flag:'wx',mode:0o600});
      writeFileSync(marker, 'Stop Android before returning control to this desktop.', {flag:'wx'});
      console.log('Trusted devices:',Object.values(snapshot.approval.rules).filter(r=>r.mode==='trusted').length);
      console.log('Transfer data/phone.owifi privately. Enter this key on the phone within 30 minutes:', key);
    } finally { lock.close(); }
  });
}
