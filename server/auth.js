import crypto from 'node:crypto';
import { db, getSetting, setSetting, verifyPassword } from './db.js';

const TOKEN_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days

function sign(body) {
  const secret = process.env.ONEWIFI_SECRET || getSetting('token_secret') ||
    setSetting('token_secret', crypto.randomBytes(32).toString('hex'));
  return crypto.createHmac('sha256', secret).update(body).digest('base64url');
}

export function createToken(payload) {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + TOKEN_TTL_MS })).toString('base64url');
  return `${body}.${sign(body)}`;
}

export function verifyToken(token) {
  if (typeof token !== 'string' || !/^[\w-]+\.[\w-]+$/.test(token)) return null;
  const [body, sig] = token.split('.');
  const expected = sign(body);
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!Number.isFinite(parsed.exp) || parsed.exp <= Date.now()) return null;
    if ((parsed.version ?? 0) !== getSetting('session_version', 0)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function authenticateUser(username, password) {
  const row = db.prepare('SELECT id, username, password_hash, role FROM admins WHERE username = ?').get(username);
  if (!row || !verifyPassword(password, row.password_hash)) return null;
  const token = createToken({ id: row.id, username: row.username, role: row.role, version: getSetting('session_version', 0) });
  return { user: { id: row.id, username: row.username, role: row.role }, token };
}

export function authMiddleware(req, res, next) {
  const routerSettings = getSetting('router', {});
  const authHeader = req.headers.authorization || '';
  const queryToken = req.path === '/telemetry/stream' ? req.query?.token : null;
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
