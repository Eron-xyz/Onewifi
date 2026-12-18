import { isIP } from 'node:net';
import { hostname } from 'node:os';

function parseOrigin(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) throw new Error('Invalid OneWiFi origin');
  return url.origin;
}

export function originGuard(origins = process.env.ONEWIFI_ALLOWED_ORIGINS || '') {
  const allowed = new Set(origins.split(',').map(s => s.trim()).filter(Boolean).map(parseOrigin));
  const machine = hostname().toLowerCase();
  return (req, res, next) => {
    const origin = req.get('Origin');
    res.vary('Origin');
    res.set('X-Frame-Options', 'DENY');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    const host = req.hostname?.toLowerCase();
    const local = host === 'localhost' || host === machine || host === machine + '.local' ||
      (host && isIP(host.replace(/^\[|\]$/g, '')));
    const self = req.protocol + '://' + req.get('Host')?.toLowerCase();
    if (!local && !allowed.has(self)) return res.sendStatus(403);
    if (origin !== undefined) {
      if (origin !== self && !allowed.has(origin)) return res.sendStatus(403);
      res.set('Access-Control-Allow-Origin', origin);
    } else if (req.get('Sec-Fetch-Site') === 'cross-site' && req.path.startsWith('/api')) {
      return res.sendStatus(403);
    }
    if (req.method === 'OPTIONS') {
      const method = req.get('Access-Control-Request-Method');
      const headers = req.get('Access-Control-Request-Headers');
      const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
      if ((method && !methods.includes(method)) ||
          headers?.split(',').some(h => !['content-type', 'authorization'].includes(h.trim().toLowerCase()))) {
        return res.sendStatus(403);
      }
      res.set('Access-Control-Allow-Methods', methods.join(', '));
      res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      if (origin && req.get('Access-Control-Request-Private-Network') === 'true') {
        res.set('Access-Control-Allow-Private-Network', 'true');
      }
      return res.status(204).end();
    }
    next();
  };
}
