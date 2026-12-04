import crypto from 'node:crypto';
import { db, getSetting, verifyPassword } from './db.js';

const TOKEN_SECRET = process.env.ONEWIFI_SECRET || crypto.createHash('sha256').update('onewifi-local-router-secret-v1').digest('hex');
const TOKEN_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days

export function createToken(payload) {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + TOKEN_TTL_MS })).toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyToken(token) {
  if (!token || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(body).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!parsed.exp || parsed.exp < Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function authenticateUser(username, password) {
  const row = db.prepare('SELECT id, username, password_hash, role FROM admins WHERE username = ?').get(username);
  if (!row || !verifyPassword(password, row.password_hash)) return null;
  const token = createToken({ id: row.id, username: row.username, role: row.role });
  return { user: { id: row.id, username: row.username, role: row.role }, token };
}

export function authMiddleware(req, res, next) {
  const routerSettings = getSetting('router', {});
  const authHeader = req.headers.authorization || '';
  const queryToken = req.query?.token;
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : (typeof queryToken === 'string' ? queryToken : null);

  if (token) {
    const user = verifyToken(token);
    if (user) {
      req.user = user;
      return next();
    }
  }

  // If local password lock is disabled, allow seamless local access as admin
  if (!routerSettings?.require_login) {
    req.user = { id: 1, username: 'admin', role: 'superadmin' };
    return next();
  }

  return res.status(401).json({ error: 'Authentication required' });
}
