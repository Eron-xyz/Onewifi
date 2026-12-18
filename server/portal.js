import fs from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import https from 'node:https';
import express from 'express';
import { portalEnabled, portalSession } from './admission.js';
import { renderGuestPortalHtml, redeemGuestCodeByClient, resolveMacForIp } from './guestManager.js';

export const guestRoutes = express.Router();
const guestAttempts = new Map();
guestRoutes.post('/api/public/guest-redeem', async (req, res) => {
  const clientIp = req.socket.remoteAddress || '';
  const now = Date.now();
  for (const [ip, entry] of guestAttempts) {
    if (entry.until <= now) guestAttempts.delete(ip);
  }
  const attempts = guestAttempts.get(clientIp) || { count: 0, until: now + 60000 };
  if (++attempts.count > 10) return res.status(429).json({ error: 'Too many attempts. Try again in a minute.' });
  guestAttempts.set(clientIp, attempts);
  try {
    const out = await redeemGuestCodeByClient({ code: req.body?.code, clientIp });
    res.json(out);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

guestRoutes.get('/guest', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.send(renderGuestPortalHtml(req.query?.code || ''));
});

guestRoutes.get('/api/public/guest-status', async (req, res, next) => {
  try {
    const active = portalEnabled();
    const client = active ? await resolveMacForIp(req.socket.remoteAddress) : null;
    res.set('Cache-Control', 'private, no-store').json({ active, ...portalSession(client) });
  } catch (error) {
    next(error);
  }
});

export function portalApp(origin) {
  const portal = express();
  const host = new URL(origin).host;
  portal.use((req, res, next) => {
    res.set({
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'",
    });
    if (req.get('Host') !== host || (req.method === 'POST' && req.get('Origin') !== origin)) return res.sendStatus(403);
    next();
  });
  portal.get('/capport', async (req, res, next) => {
    try {
      const client = portalEnabled() ? await resolveMacForIp(req.socket.remoteAddress) : null;
      const session = portalSession(client);
      if (session.captive) session['user-portal-url'] = origin + '/guest';
      res.type('application/captive+json').send(JSON.stringify(session));
    } catch (error) {
      next(error);
    }
  });
  portal.use((_req, res, next) => portalEnabled() ? next() : res.sendStatus(404));
  portal.get('/', (_req, res) => res.redirect(302, '/guest'));
  portal.use(express.json({ limit: '1kb' }), guestRoutes);
  return portal;
}

export function startPortal(app) {
  const { ONEWIFI_PORTAL_ORIGIN: origin, ONEWIFI_PORTAL_CERT: cert, ONEWIFI_PORTAL_KEY: key } = process.env;
  if (!origin) return;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.origin !== origin) throw Error('Invalid portal origin');
    const chain = fs.readFileSync(cert);
    const leaf = new X509Certificate(chain);
    const validName = isIP(url.hostname) ? leaf.checkIP(url.hostname) : leaf.checkHost(url.hostname);
    if (!validName || Date.parse(leaf.validFrom) > Date.now() || Date.parse(leaf.validTo) <= Date.now()) {
      throw Error('Check portal certificate hostname and dates');
    }
    const server = https.createServer({
      cert: chain, key: fs.readFileSync(key), minVersion: 'TLSv1.2',
    }, portalApp(origin));
    server.on('error', () => {
      app.locals.portalOrigin = '';
      console.error('OneWiFi guest HTTPS listener unavailable. Check the portal port and TLS configuration.');
    });
    server.listen(Number(url.port || 443), '0.0.0.0', () => { app.locals.portalOrigin = origin; });
  } catch {
    console.error('OneWiFi guest HTTPS disabled. Check the portal origin, certificate and key paths.');
  }
}
