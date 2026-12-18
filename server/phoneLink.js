import { createHash, createPublicKey, publicEncrypt, randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { getSetting, setSetting, encryptLocalSecret, decryptLocalSecret } from './db.js';
import { localAdmin } from './admission.js';
import { seal, unseal } from './linkCrypto.js';

const random = bytes => randomBytes(bytes).toString('hex');
const linked = () => getSetting('linked_phone', '');
const challenges = new Map();
let invitation;

const requests = new Map();
const privateIP = ip => /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip);

export function startPhoneDiscovery(port) {
  const socket = createSocket('udp4');
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    socket.close();
  };
  socket.on('message', (message, peer) => {
    if (message.length !== 41 || !privateIP(peer.address)) return;
    const query = message.toString('utf8');
    if (!/^ONEWIFI\? [a-f0-9]{32}$/.test(query)) return;
    socket.send(query.replace('?', '!'), peer.port, peer.address, () => {});
  });
  socket.on('error', () => {
    console.warn('Phone discovery unavailable. Connect using the PC address.');
    stop();
  });
  socket.bind(port);
  socket.unref();
  return stop;
}

function pruneRequests() {
  const now = Date.now();
  for (const [id,r] of requests) if (r.expires <= now) requests.delete(id);
  if (invitation?.expires <= now) invitation = null;
}

// The encrypted invitation stays inactive until the PC owner confirms its fingerprint.
function requestAccess(req, res) {
  const address = req.socket.remoteAddress?.replace(/^::ffff:/,'');
  if (req.method !== 'POST' || req.get('Origin') || !(privateIP(address) || localAdmin(req))) return res.sendStatus(403);
  const { publicKey } = req.body || {};
  if (typeof publicKey !== 'string' || !/^[a-zA-Z0-9+/]{392}$/.test(publicKey)) return res.sendStatus(400);
  pruneRequests();
  if (requests.size >= 6) return res.sendStatus(429);
  for (const r of requests.values()) if (r.address === address && Date.now()-r.created < 2000) return res.sendStatus(429);
  try {
    const key = createPublicKey({key:Buffer.from(publicKey,'base64'),format:'der',type:'spki'});
    if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength !== 2048 ||
        key.asymmetricKeyDetails.publicExponent !== 65537n) return res.sendStatus(400);
    const code = random(16);
    const wrapped = publicEncrypt({key,oaepHash:'sha256'},Buffer.from(code,'hex')).toString('base64');
    const fingerprint = createHash('sha256').update(code,'hex').digest('hex').slice(0,16);
    const id = random(16);
    const created = Date.now();
    for (const [other,r] of requests) if (r.address===address) requests.delete(other);
    requests.set(id, {code, fingerprint, address, created, expires:created+120000});
    res.json({ wrapped });
  } catch { res.sendStatus(400); }
}

export function manageLink(req, res) {
  if (!localAdmin(req) || req.linkedPhone) return res.sendStatus(403);
  pruneRequests();
  if (req.method === 'DELETE') {
    invitation = null;
    challenges.clear();
    requests.clear();
    setSetting('linked_phone', '');
  }
  if (req.method === 'POST') {
    const { requestId, decision } = req.body || {};
    if (requestId !== undefined || decision !== undefined) {
      const request = requests.get(requestId);
      if (!request || !['allow','deny'].includes(decision)) return res.status(409).json({error:'Request expired. Try again from the phone.'});
      requests.delete(requestId);
      if (decision === 'allow') {
        requests.clear();
        invitation = {code:request.code,expires:request.expires,approved:true};
      }
      return res.json({ok:true});
    }
    requests.clear();
    invitation = { code: random(16), expires: Date.now() + 300000 };
    return res.json({ ...invitation, host:getSetting('router', {}).local_pc_ip });
  }
  res.json({ linked:Boolean(linked()), inviting:Boolean(invitation), approved:!!invitation?.approved, host:getSetting('router',{}).local_pc_ip,
    requests:[...requests].map(([id,{fingerprint,address}])=>({id,fingerprint,address})) });
}

// The challenge is consumed before dispatch. Responses bind to this exact encrypted request.
export async function phoneTransport(req, res, next) {
  if (req.path === '/phone-access') return requestAccess(req, res);
  if (req.path !== '/phone-request') return next();
  if (req.method === 'GET') {
    const challenge = random(16);
    if (challenges.size >= 256) challenges.delete(challenges.keys().next().value);
    challenges.set(challenge, Date.now() + 30000);
    return res.json({ challenge });
  }
  const { challenge, pair, packet } = req.body || {};
  if (req.method !== 'POST' || !(challenges.get(challenge) > Date.now())) return res.sendStatus(403);
  challenges.delete(challenge);
  const invite = invitation;
  const stored = linked();
  try {
    const secret = pair ? invite?.code : decryptLocalSecret(stored);
    if (!secret) return res.sendStatus(403);
    const input = await unseal(secret, 'request/' + challenge, packet);
    const reply = (status, body) => seal(secret, 'reply/' + challenge + '/' + packet.iv, { status, body });
    if (pair) {
      if (input.path !== '/pair' || invitation !== invite || invite.expires <= Date.now()) return res.sendStatus(403);
      invitation = null;
      requests.clear();
      const key = random(32);
      setSetting('linked_phone', encryptLocalSecret(key));
      return res.json(await reply(200, { key }));
    }
    if (stored !== linked() || !['GET','POST','PATCH','DELETE'].includes(input.method) ||
        !/^\/(bootstrap|telemetry\/latest|auth\/(login|status)|approval|devices|nodes|guest-passes|wifi|boost|lan-ports|port-forwards|tools|router|modem)(\/[a-z0-9-]+)*$/.test(input.path) ||
        input.path.startsWith('/telemetry/stream') || (input.path === '/approval' && input.body?.enabled !== undefined)) {
      return res.sendStatus(403);
    }
    const send = res.json.bind(res);
    res.json = body => {
      const status = res.statusCode;
      res.status(200);
      reply(status, body).then(send).catch(() => res.end());
      return res;
    };
    req.linkedPhone = true;
    req.method = input.method;
    req.url = input.path;
    req.body = input.body || {};
    req.headers.authorization = input.token ? 'Bearer ' + input.token : '';
  } catch {
    return res.sendStatus(403);
  }
  next();
}
