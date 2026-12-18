import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { originGuard } from './origins.js';
import express from 'express';
import { fileURLToPath } from 'node:url';
import { initSchema, initCleanDatabase } from './db.js';
import { createApiRouter } from './routes.js';
import { startPhoneDiscovery } from './phoneLink.js';
import { startTelemetryEngine } from './engine.js';
import { guestRoutes, startPortal } from './portal.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

if (fs.existsSync(path.resolve(__dirname, '../data/android-controller'))) {
  throw Error('Android owns approval. Stop the phone agent and remove data/android-controller before starting the desktop.');
}

const PORT = Number(process.env.PORT) || 4000;

const app = express();

app.use(originGuard());
app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
app.use(express.json({ limit: '2mb' }));

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'OneWiFi Local Router Agent',
    version: '1.5.0',
    uptime: Math.round(process.uptime()),
  });
});

app.use(guestRoutes);
app.use('/api', createApiRouter());

const distDir = path.resolve(__dirname, '..', 'dist');
// Only expose the dashboard and packaged installer. An extracted agent
// under downloads may have its own server, dependencies and private data.
app.use('/assets', express.static(path.join(distDir, 'assets'), { index: false }));
app.get('/downloads/onewifi-agent.zip', (req, res) => {
  res.download(path.join(distDir, 'downloads', 'onewifi-agent.zip'));
});
app.get('*', (req, res, next) => {
  if (/^\/(api|downloads|assets)(\/|$)/i.test(req.path)) return next();
  const entry = path.join(distDir, 'index.html');
  if (!fs.existsSync(entry)) {
    return res.status(503).type('text').send(
      'OneWiFi is running, but the dashboard files are missing. Extract the complete agent ZIP or run npm run build in the OneWiFi project, then refresh.'
    );
  }
  res.sendFile(entry);
});

const localOnly = process.env.ONEWIFI_LOCAL_ONLY === '1';
const server = app.listen(PORT, localOnly ? '127.0.0.1' : '0.0.0.0', () => {
  initSchema();
  initCleanDatabase(false);
  if (!localOnly) {
    const stopDiscovery = startPhoneDiscovery(PORT);
    server.once('close', stopDiscovery);
    startPortal(app);
  }
  startTelemetryEngine();
  console.log(`[OneWiFi] Live Modem-Router Manager running on http://localhost:${PORT}`);
  if (process.platform === 'win32' && process.env.ONEWIFI_OPEN_BROWSER === '1') {
    execFile('explorer.exe', ['http://localhost:' + PORT]);
  }
});
server.on('error', error => {
  if (error.code !== 'EADDRINUSE') throw error;
  console.error('Port ' + PORT + ' is already in use. Close the other service or choose a different PORT.');
  process.exit(1);
});
