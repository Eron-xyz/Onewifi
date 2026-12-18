import crypto from 'node:crypto';
import { createServer } from 'node:http';
import os from 'node:os';
import { originGuard } from '../server/origins.js';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import express from 'express';
import ts from 'typescript';
import { pauseExpiry, portForward } from '../server/validation.js';
import { radioPassword, syncWifi } from '../server/wifiSync.js';
import { pendingAccess, writeAccess } from '../server/deviceAccess.js';

test('a pending manual update prevents overlapping timer writes and permits recovery after a timeout', async () => {
  const mac = '02:00:00:00:00:AB';
  let fail;
  const request = writeAccess(mac, () => new Promise((_, reject) => { fail = reject; }));
  let attempts = 0;
  const write = async () => { attempts++; return { hardwareApplied: true }; };
  assert.equal(await writeAccess(mac.toLowerCase(), write, 'expired'), null);
  assert.equal((await writeAccess(mac, write)).hardwareApplied, false);
  assert.equal(attempts, 0);
  fail(new Error('Dummy timeout'));
  assert.equal((await request).hardwareApplied, false);
  assert.equal(pendingAccess(mac), true);
  assert.equal((await writeAccess(mac, write)).hardwareApplied, true);
  assert.equal(attempts, 1);
  assert.equal(pendingAccess(mac), false);
});

test('Huawei distinguishes a failed login from an unavailable device list', async t => {
  const dir = mkdtempSync(join(import.meta.dirname, 'huawei-'));
  cpSync(new URL('../server/', import.meta.url), join(dir, 'server'), { recursive: true });
  const load = file => import(pathToFileURL(join(dir, 'server', file)).href);
  const { db } = await load('db.js');
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { connectHuaweiModem, syncHuaweiLiveData } = await load('liveModem.js');
  let login, devices, stationPage, portPage, tokens = 0, attempts = 0;
  let dashboard = '', sentSession = false;
  let tokenResponse = 'fixture', deviceReads = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/login.cgi') || url.endsWith('/GetRandCount.asp')) {
      assert.equal(options.headers.Origin, 'http://router.invalid');
      assert.equal(options.redirect, 'manual');
    }
    if (url.endsWith('/index.asp')) {
      sentSession = options.headers.Cookie.includes('id=script-session');
      return new Response(dashboard);
    }
    if (url.endsWith('/login.cgi')) {
      attempts++;
      return login;
    }
    if (url.endsWith('/GetRandCount.asp')) {
      tokens++;
      assert.equal(options.headers['X-Requested-With'], 'XMLHttpRequest');
      return new Response(tokenResponse);
    }
    if (url.endsWith('/GetLanUserDevInfo.asp')) {
      deviceReads++;
      return devices.clone();
    }
    if (url.endsWith('/getassociateddeviceinfo.asp')) return new Response(stationPage);
    if (url.endsWith('/ethinfo.asp')) return new Response(portPage);
    if (url.includes('/html/')) return new Response('', { status: 403 });
    return new Response('fixture');
  });
  const connect = () => connectHuaweiModem('router.invalid', 'test', 'test', { driver: 'huawei', skipSync: true, manual: true });
  for (const [response, expected] of [
    [new Response("LockLeftTime = '30'; FailStat = '1'"), /locked for 30s/],
    [new Response("FailStat = '1'"), /failed login/],
    [new Response(null, { status: 302, headers: { Location: '/login.asp' } }), /redirected/],
    [new Response(''), /could not verify/],
  ]) {
    login = response;
    devices = new Response('', { status: 403 });
    const result = await connect();
    assert.equal(result.ok, false);
    assert.match(result.error, expected);
  }
  login = new Response("FailStat = '0'");
  devices = new Response("new USERDevice('host','192.0.2.1','02:00:00:00:00:01')");
  assert.equal((await connect()).ok, true);
  const session = () => new Response(null, { status: 302, headers: {
    Location: '/index.asp', 'Set-Cookie': 'Cookie=body:Language:english:id=fixture; Path=/',
  } });
  devices = new Response('Forbidden', { status: 403 });
  stationPage = "new stAssociatedDevice('WLANConfiguration.1','02:00:00:00:00:05')";
  login = new Response('');
  assert.equal((await connect()).ok, false);
  login = session();
  const result = await connectHuaweiModem('router.invalid', 'test', 'test', { driver: 'huawei', manual: true });
  assert.equal(result.ok, true);
  assert.equal(result.synced.clients[0].mac, '02:00:00:00:00:05');
  assert.equal(result.synced.connected, true);
  assert.equal((await syncHuaweiLiveData({ triggerArp: true })).connected, true);
  login = session();
  stationPage = '<html>txt_Username login.cgi</html>';
  devices = new Response('<html>Access denied</html>');
  assert.equal((await connect()).ok, false);
  login = session();
  portPage = "new GEInfo('LANPort.1','1','2','1')";
  assert.equal((await connect()).ok, true);
  portPage = '';
  devices = new Response('', { status: 403 });
  stationPage = '';
  const script = () => new Response(`<script>document.cookie = 'Cookie=body:Language:english:id=script-session;path=/';window.location.href='/index.asp';</script>`);
  login = script();
  dashboard = 'var UserLevel = 1; function logout() {}';
  assert.equal((await connect()).ok, true);
  assert.equal(sentSession, true);
  assert.equal((await syncHuaweiLiveData()).connected, true);
  login = script();
  dashboard = 'txt_Username login.cgi function logout() {} var UserLevel = 1;';
  assert.equal((await connect()).ok, false);
  login = new Response("window.location.replace('/login.asp')");
  assert.match((await connect()).error, /redirected/);
  const before = deviceReads;
  login = new Response("var target = '/login.asp'; window.location.href = target;");
  assert.match((await connect()).error, /without a session/);
  assert.equal(deviceReads, before);
  assert.equal(attempts, 13);
  assert.equal(tokens, attempts);
  tokenResponse = '<html>Sign in</html>';
  assert.equal((await connect()).ok, false);
  assert.equal(attempts, 13);
});

test('Huawei sends one challenge per sign-in and stops on a 200 Failed page', async t => {
  const dir = mkdtempSync(join(import.meta.dirname, 'huawei-http-'));
  cpSync(new URL('../server/', import.meta.url), join(dir, 'server'), { recursive: true });
  const load = file => import(pathToFileURL(join(dir, 'server', file)).href);
  const { db } = await load('db.js');
  const { connectStandaloneHuawei, connectHuaweiModem } = await load('liveModem.js');
  const paths = [];
  let accepted = false;
  const router = createServer(async (req, res) => {
    paths.push(req.url);
    if (req.url === '/asp/GetRandCount.asp') {
      res.setHeader('Set-Cookie', 'challenge=test; Path=/');
      return res.end('a'.repeat(64));
    }
    if (req.url === '/login.cgi') {
      let text = '';
      for await (const chunk of req) text += chunk;
      const form = new URLSearchParams(text);
      if (req.method !== 'POST' || !req.headers.cookie?.includes('challenge=test') ||
          form.get('UserName') !== 'fixture' || form.get('PassWord') !== 'dGVzdA==' ||
          form.get('x.X_HW_Token') !== 'a'.repeat(64)) return res.writeHead(400).end();
      if (!accepted) return res.end('<title>Failed</title><script>var target="login.asp";top.location.replace(target)</script>');
      return res.writeHead(302, { Location: '/index.asp', 'Set-Cookie': 'Cookie=body:Language:english:id=demo; Path=/' }).end();
    }
    if (req.url === '/index.asp' && req.headers.cookie?.includes('id=demo')) {
      return res.end('var UserLevel=1; function logout() {}');
    }
    res.writeHead(403).end();
  });
  t.after(() => {
    router.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise(resolve => router.listen(0, '127.0.0.1', resolve));
  const host = '127.0.0.1:' + router.address().port;
  const first = connectStandaloneHuawei(host, 'fixture', 'test');
  assert.equal((await connectStandaloneHuawei(host, 'other', 'other')).busy, true);
  assert.match((await first).error, /declined the sign-in/);
  assert.deepEqual(paths, ['/asp/GetRandCount.asp', '/login.cgi']);
  accepted = true;
  assert.match((await connectStandaloneHuawei(host, 'fixture', 'test')).error, /paused/);
  assert.equal(paths.length, 2);
  assert.equal((await connectStandaloneHuawei(host, 'fixture', 'test', { manual: true })).ok, true);
  const previous = process.env.ONEWIFI_MANUAL_LOGIN;
  try {
    process.env.ONEWIFI_MANUAL_LOGIN = '1';
    paths.length = 0;
    assert.equal((await connectHuaweiModem(host, 'fixture', 'test')).ok, false);
    assert.equal((await connectStandaloneHuawei(host, 'fixture', 'test')).ok, false);
    assert.deepEqual(paths, []);
    assert.equal((await connectHuaweiModem(host, 'fixture', 'test', { driver: 'huawei', manual: true, skipSync: true })).ok, true);
    assert.equal(paths.filter(path => path === '/login.cgi').length, 1);
  } finally {
    if (previous === undefined) delete process.env.ONEWIFI_MANUAL_LOGIN;
    else process.env.ONEWIFI_MANUAL_LOGIN = previous;
  }
});

test('both disconnect routes release only the active Huawei session and respect Device Approval', async t => {
  const dir = mkdtempSync(join(import.meta.dirname, 'logout-'));
  cpSync(new URL('../server/', import.meta.url), join(dir, 'server'), { recursive: true });
  const load = file => import(pathToFileURL(join(dir, 'server', file)).href);
  const db = await load('db.js');
  db.initSchema();
  db.initCleanDatabase();
  const modem = await load('liveModem.js');
  const { createApiRouter } = await load('routes.js');
  const calls = [];
  let fail = false;
  const router = createServer(async (req, res) => {
    if (req.url === '/asp/GetRandCount.asp') return res.end('challenge');
    if (req.url === '/login.cgi') {
      res.setHeader('Set-Cookie', 'Cookie=body:Language:english:id=original');
      return res.end('');
    }
    if (req.url.endsWith('GetLanUserDevInfo.asp')) return res.end('new USERDevice("fixture")');
    if (req.url === '/') return res.end('Huawei');
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push([req.url, req.method, req.headers.cookie, body]);
    if (req.url.endsWith('GetRandToken.asp')) {
      res.setHeader('Set-Cookie', 'Cookie=rotated; Path=/');
      return res.end('logout+token=');
    }
    if (fail) return res.end('<title>Failed</title>');
    res.writeHead(302, { Location: '/html/logout.html' }).end();
  });
  const app = express().use(express.json()).use(createApiRouter());
  const api = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  await new Promise(resolve => router.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    api.close();
    router.close();
    db.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const host = '127.0.0.1:' + router.address().port;
  const connect = async () => {
    const result = await modem.connectHuaweiModem(host, 'fixture', 'test', { manual: true, driver: 'huawei', skipSync: true });
    assert.equal(result.ok, true);
  };
  const send = path => fetch('http://127.0.0.1:' + api.address().port + '/modem/' + path, { method: 'POST' });
  await connect();
  modem.disconnectHuaweiModem();
  assert.equal(calls.length, 0);
  await connect();
  db.setSetting('admission', { enabled: true, rules: {} });
  assert.equal((await send('disconnect')).status, 409);
  assert.equal(calls.length, 0);
  assert.equal(modem.getModemRuntimeStatus().huaweiAdminSession.connected, true);
  db.setSetting('admission', { enabled: false, rules: {} });
  db.setSetting('modem_vaults', { [host]: { host }, other: { host: 'other' } });
  assert.deepEqual(await (await send('disconnect')).json(), { ok: true, released: true });
  assert.deepEqual(calls, [
    ['/html/ssmp/common/GetRandToken.asp', 'POST', 'Cookie=body:Language:english:id=original', ''],
    ['/logout.cgi?RequestFile=html/logout.html', 'POST', 'Cookie=rotated', 'x.X_HW_Token=logout%2Btoken%3D'],
  ]);
  assert.deepEqual(Object.keys(db.getSetting('modem_vaults')), ['other']);
  assert.equal(modem.getModemRuntimeStatus().huaweiAdminSession.connected, false);
  await send('disconnect');
  assert.equal(calls.length, 2);
  await connect();
  fail = true;
  const result = await (await send('huawei-logout')).json();
  assert.equal(result.released, false);
  assert.match(result.warning, /disconnected locally/);
  assert.equal(modem.getModemRuntimeStatus().huaweiAdminSession.connected, false);
});

test('countdown covers days, hours, the final second and expiration', async () => {
  const source = readFileSync(new URL('../src/accessTime.ts',import.meta.url),'utf8');
  const code = ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText;
  const {formatCountdown} = await import('data:text/javascript,'+encodeURIComponent(code.replace(/import .* from 'react';/,'')));
  const at = ms => formatCountdown(new Date(ms).toISOString(),0);
  assert.equal(at(90061000),'1d 01:01:01');
  assert.equal(at(3600000),'01:00:00');
  assert.equal(at(1),'00:01');
  assert.equal(at(0),'Expired');
  assert.equal(at(-1000),'Expired');
});

test('blank and masked radio reads preserve only the matching secured network', () => {
  const radio = { instance: 1, ssid: 'Test', band: '2.4 GHz', security: 'WPA2', password: '' };
  const saved = [{ ...radio, wlan_instance: 1, password: 'existing' }];
  assert.equal(radioPassword(radio, saved), 'existing');
  assert.equal(radioPassword({ ...radio, password: '********' }, saved), 'existing');
  assert.equal(radioPassword({ ...radio, password: 'replacement' }, saved), 'replacement');
  assert.equal(radioPassword({ ...radio, ssid: 'Other' }, saved), '');
  assert.equal(radioPassword({ ...radio, security: 'Open' }, saved), '');
});

test('only selected routers are updated and partial radio failure is reported', async () => {
  const nodes = [{ id: 1 }, { id: 2, role: 'extender', wifi_radios: [{ id: 1 }, { id: 5 }, { id: 5 }] }];
  const calls = [];
  const apply = async (id, radio) => {
    calls.push([id, radio.ssid]);
    if (radio.wlan_instance === 5) throw new Error('Band offline');
    return { hardwareApplied: true };
  };
  for (const nodeIds of [[], [1, 99], null]) {
    await assert.rejects(syncWifi(nodes, { nodeIds, ssid: 'Home' }, apply));
  }
  const result = await syncWifi(nodes, { nodeIds: [2], ssid: 'Home', appendExtenderSuffix: true }, apply);
  assert.deepEqual(calls, [[2, 'Home_EXT'], [2, 'Home_EXT_5G']]);
  assert.equal(result.updatedCount, 0);
  assert.equal(result.results[0].message, 'Band offline');
});

test('reject invalid settings before applying them to hardware', () => {
  const rule = { name: 'Test', protocol: 'udp', int_ip: '192.168.1.4', ext_port: '443' };
  assert.equal(portForward(rule).intPort, '443');
  assert.equal(portForward(rule).protocol, 'UDP');
  for (const patch of [{ ext_port: 0 }, { int_port: 65536 }, { ext_port: 1.5 }, { int_ip: '1.2.3.256' }, { protocol: 'other' }]) {
    assert.throws(() => portForward({ ...rule, ...patch }));
  }
  assert.equal(pauseExpiry(0), null);
  assert.ok(Date.parse(pauseExpiry(1)) > Date.now());
  for (const value of [null, -1, 0.5, 'invalid', Infinity]) assert.throws(() => pauseExpiry(value));
});

test('console sessions, lock persistence and invalid updates', async t => {
  // The agent resolves its database relative to its modules. Never import the live database.
  const dir = mkdtempSync(join(import.meta.dirname, 'fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(new URL('../server/', import.meta.url), join(dir, 'server'), { recursive: true });
  writeFileSync(join(dir,'server/liveModem.js'), '\nexport const simulatedSession = modemRuntime.huaweiSession;\n', {flag:'a'});
  const load = file => import(pathToFileURL(join(dir, file)).href);
  const db = await load('server/db.js');
  db.initSchema();
  db.initCleanDatabase();
  const { createApiRouter } = await load('server/routes.js');
  const app = express().use(express.json()).use(createApiRouter());
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  try {
    const post = (path, body, token) => fetch('http://127.0.0.1:' + server.address().port + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (token || '') },
      body: JSON.stringify(body),
    });
    db.setSetting('router', { require_login: true });
    const login = async password => (await post('/auth/login', { username: 'admin', password })).json();
    const { token } = await login('onewifi123');
    assert.ok(token);
    assert.equal((await post('/auth/change-password', { newPassword: 'test-password' }, token)).status, 200);
    assert.equal((await post('/nodes/sync-wifi', { nodeIds: [] }, token)).status, 401);
    db.initCleanDatabase(true);
    assert.equal(db.getSetting('router').require_login, true);
    const session = await login('test-password');
    assert.equal((await post('/nodes/sync-wifi', { nodeIds: [] }, session.token)).status, 400);
    assert.equal((await post('/port-forwards', { name: 'Test', ext_port: 'abc', int_ip: '192.168.1.1' }, session.token)).status, 400);
    assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM port_forwards').get().n, 0);
    await t.test('encrypted phone management shares approval state and rejects replay, stale decisions and revoked links', async () => {
      const { seal, unseal } = await load('server/linkCrypto.js');
      const mac = '02:11:22:33:44:55';
      const id = db.db.prepare('INSERT INTO devices(name,ip_address,mac_address) VALUES (?,?,?)').run('Guest','192.0.2.9',mac).lastInsertRowid;
      db.setSetting('admission',{enabled:true,rules:{[mac]:{mode:'pending',managed:true}}});
      const {code} = await (await post('/phone-link',{},session.token)).json();
      const send = async (key,input,pair=false) => {
        const {challenge} = await (await fetch('http://127.0.0.1:'+server.address().port+'/phone-request')).json();
        const packet = await seal(key,'request/'+challenge,input);
        const request = {pair,challenge,packet};
        const response = await post('/phone-request',request);
        if (!response.ok) return {status:response.status};
        const encrypted = await response.json();
        assert.ok(encrypted.data && !encrypted.key);
        assert.equal((await post('/phone-request',request)).status,403);
        return unseal(key,'reply/'+challenge+'/'+packet.iv,encrypted);
      };
      const {body:{key}} = await send(code,{path:'/pair'},true);
      assert.equal((await send(code,{path:'/pair'},true)).status,403);
      const read = {path:'/bootstrap',method:'GET'};
      assert.equal((await send(key,read)).status,401);
      assert.equal((await send(key,{...read,token:session.token})).status,200);
      const change = {path:'/approval',method:'POST',token:session.token,
        body:{id,mode:'temporary',minutes:80,expected:{mac,mode:'pending',until:null}}};
      assert.equal((await send(key,change)).status,200);
      const event = db.db.prepare("SELECT * FROM audit_logs WHERE category='access' ORDER BY id DESC LIMIT 1").get();
      assert.equal(event.actor,'Android');
      assert.match(event.details,/80 min/);
      assert.equal(event.action,'Temporary access selected');
      assert.equal(db.getSetting('admission').rules[mac].mode,'temporary');
      assert.equal((await send(key,change)).status,409);
      const stale = {...change,body:{...change.body,expected:{mac,mode:'temporary',
        until:db.getSetting('admission').rules[mac].until,revision:'previous-decision'}}};
      assert.equal((await send(key,stale)).status,409);
      assert.equal((await send(key,{...change,body:{enabled:false}})).status,403);
      assert.equal(db.getSetting('admission').enabled,true);
      await fetch('http://127.0.0.1:'+server.address().port+'/phone-link',{method:'DELETE',headers:{Authorization:'Bearer '+session.token}});
      assert.equal((await send(key,change)).status,403);
    });
    await t.test('Android client links once, unlocks the PC session and reads the shared telemetry', async () => {
      const source = readFileSync(new URL('../src/desktopLink.ts', import.meta.url), 'utf8')
        .replace("from './nativeModem'", "from './mock.mjs'").replace("from '../server/linkCrypto.js'", "from './server/linkCrypto.js'")
        .replace('location.reload()', 'return');
      writeFileSync(join(dir,'client.mjs'),ts.transpileModule(source,{compilerOptions:{
        module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022,
      }}).outputText);
      writeFileSync(join(dir,'mock.mjs'),`
        export const agentCommand = async () => ({running:false});
        export const OneWifiNative = {
          hosts:['192.168.1.20'],
          async findDesktop() { return {hosts:this.hosts}; },
          async writeSecureState({scope,value}) { if(scope!=='desktop') throw Error(); this.value=value; },
          async readSecureState() { return {value:this.value}; },
          async httpRequest({url,...options}) {
            if(new URL(url).hostname===this.unavailable) throw Error('PC moved');
            const response = await fetch('http://127.0.0.1:${server.address().port}'+new URL(url).pathname.slice(4),options);
            return {ok:response.ok,body:await response.text()};
          }
        };
      `);
      const client = await load('client.mjs');
      const {code} = await (await post('/phone-link',{},session.token)).json();
      await assert.rejects(client.connectPC('example.org',code));
      await client.connectPC('192.168.1.20',code.match(/.{4}/g).join(' '));
      await client.loadLink();
      assert.equal(client.linkedHost(),'192.168.1.20');
      await assert.rejects(client.desktopApi('/bootstrap',{}), /UNAUTHORIZED/);
      const result = await client.desktopApi('/auth/login',{method:'POST',body:JSON.stringify({username:'admin',password:'test-password'})});
      client.setLinkToken(result.token);
      assert.deepEqual(await client.desktopApi('/approval/alerts',{}),{count:0,latest:0});
      assert.ok((await client.desktopApi('/bootstrap',{})).router);
      await client.desktopApi('/telemetry/latest',{});
      const {OneWifiNative:phone} = await load('mock.mjs');
      const status = async () => (await fetch('http://127.0.0.1:'+server.address().port+'/phone-link',
        {headers:{Authorization:'Bearer '+session.token}})).json();
      assert.equal((await post('/phone-access',{publicKey:'invalid'})).status,400);
      phone.hosts=[];
      await assert.rejects(client.findPC(),/No PC/);
      phone.hosts=['192.168.1.20','192.168.1.21'];
      await assert.rejects(client.findPC(),/Several/);
      phone.hosts=['192.168.1.20'];
      const request=await client.requestPhoneAccess();
      const [{id,fingerprint}]=(await status()).requests;
      assert.equal(request.fingerprint,fingerprint);
      const previous=db.getSetting('linked_phone');
      await assert.rejects(request.finish(),/Allow the matching/);
      assert.equal((await post('/phone-link',{requestId:id,decision:'allow'})).status,401);
      assert.equal((await post('/phone-link',{requestId:'stale',decision:'allow'},session.token)).status,409);
      assert.equal(db.getSetting('linked_phone'),previous);
      assert.equal((await post('/phone-link',{requestId:id,decision:'allow'},session.token)).status,200);
      await request.finish();
      assert.notEqual(db.getSetting('linked_phone'),previous);
      await assert.rejects(request.finish());
      const fresh=await import(pathToFileURL(join(dir,'client.mjs')).href+'?new-phone');
      await fresh.loadLink();
      fresh.setLinkToken(result.token);
      const policy=db.getSetting('admission');
      assert.equal((await fresh.desktopApi('/bootstrap',{})).approval,undefined);
      const {simulatedSession}=await load('server/liveModem.js');
      simulatedSession.connected=true;
      const shared=await fresh.desktopApi('/bootstrap',{});
      assert.equal(shared.approval.enabled,true);
      assert.ok(shared.approval.history.length);
      assert.equal(shared.approval.local,true);
      assert.deepEqual((await (await fetch('http://127.0.0.1:'+server.address().port+'/bootstrap',
        {headers:{Authorization:'Bearer '+session.token}})).json()).approval.history,shared.approval.history);
      phone.unavailable='192.168.1.20';
      phone.hosts=['192.168.1.32'];
      assert.ok((await fresh.desktopApi('/bootstrap',{})).router);
      assert.equal(fresh.linkedHost(),'192.168.1.32');
      assert.deepEqual(db.getSetting('admission'),policy);
      await fetch('http://127.0.0.1:'+server.address().port+'/phone-link',{method:'DELETE',headers:{Authorization:'Bearer '+session.token}});
      await assert.rejects(fresh.desktopApi('/approval/alerts',{}));
    });
  } finally {
    server.close();
    db.db.close();
  }
});

test('Android lock blocks access before login and after a password change', async t => {
  const dir = mkdtempSync(join(import.meta.dirname, 'native-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = readFileSync(new URL('../src/nativeModem.ts', import.meta.url), 'utf8');
  const module = join(dir, 'native.mjs');
  cpSync(new URL('../server/', import.meta.url), join(dir, 'server'), { recursive: true });
  const code = ts.transpile(source.replaceAll('../server/', './server/'), {
    module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022,
  });
  writeFileSync(module, `
    export const legacy = new Map([
      ['onewifi_native_vault_v1', JSON.stringify({ password: 'saved-modem' })],
      ['onewifi_native_state_v2', JSON.stringify({ consolePassword: 'saved-console' })],
    ]);
    const localStorage = { getItem: k => legacy.get(k), removeItem: k => legacy.delete(k) };
    export const storage = {
      fail: true,
      async readSecureState() { return { value: this.value }; },
      async writeSecureState({ value }) {
        if (this.fail) throw new Error('Storage unavailable');
        this.value = value;
      },
    };
  ` + code.replace(/const OneWifiNative = registerPlugin.*?;/, 'const OneWifiNative = storage;') + `
    export { session, store, expireNativePauses };
    export const dummy = { primary: false, secondary: false, writes: [] };
    const filters = new Map();
    huaweiGetRaw = async (_, path) => {
      if (!dummy.primary) return null;
      const wifi = path.includes('wlanmacfilter');
      return 'function stMacFilter() {}' + Array.from(filters, ([key, mac]) =>
        wifi === (key !== 'lan') ? "new stMacFilter('" + key + "','" + mac + "')" : '').join(';');
    };
    huaweiPostCgi = async (path, form) => {
      if (path.startsWith('/add')) filters.set(form['x.SSIDName'] || 'lan', form['x.SourceMACAddress']);
      if (path.startsWith('/del')) for (const key of Object.keys(form)) filters.delete(key);
      return { ok: true };
    };
    applySecondaryNodeMacBlock = async (_, mac, deny) => {
      dummy.writes.push(deny);
      if (!dummy.secondary) throw Error('Dummy extender offline');
      return { hardwareApplied: true };
    };
  `);
  const { handleNativeApi, legacy, storage, session, expireNativePauses, dummy } = await import(pathToFileURL(module).href);
  await assert.rejects(handleNativeApi('/bootstrap'), /Storage unavailable/);
  assert.equal(legacy.size, 2);
  storage.fail = false;
  const send = (path, body, method = 'POST') => handleNativeApi(path, { method, body: JSON.stringify(body) });
  await send('/settings/router', { require_login: true }, 'PATCH');
  assert.equal(legacy.size, 0);
  assert.equal(JSON.parse(storage.value).vault.password, 'saved-modem');
  await assert.rejects(handleNativeApi('/bootstrap'), /UNAUTHORIZED/);
  await assert.rejects(send('/auth/login', { username: 'admin', password: 'wrong' }), /Invalid/);
  await send('/auth/login', { username: 'admin', password: 'saved-console' });
  await assert.rejects(send('/nodes/sync-wifi', { nodeIds: [] }), /selected/);
  await send('/auth/change-password', { newPassword: 'test-password' });
  await assert.rejects(handleNativeApi('/bootstrap'), /UNAUTHORIZED/);
  await send('/auth/login', { username: 'admin', password: 'test-password' });
  await assert.rejects(handleNativeApi('/unknown'), /unavailable/);
  await t.test('Android retries partial access writes and expired pauses across both routers', async t => {
    const { store } = await import(pathToFileURL(module).href);
    const d = { id: 99, name: 'Dummy', mac_address: '02:00:00:00:00:99', is_blocked: 0, pause_until: null };
    Object.assign(session, { connected: true, driver: 'huawei', host: 'main.test' });
    store.devices.push(d);
    store.nodes.push({ id: 99, host: 'dummy.test', password: 'dummy' });
    const patch = body => send('/devices/99', body, 'PATCH');
    dummy.primary = true;
    await assert.rejects(patch({ is_blocked: true }), /confirm access/);
    assert.equal(d.is_blocked, 0);
    dummy.secondary = true;
    await patch({ is_blocked: true });
    assert.equal(d.is_blocked, 1);
    dummy.primary = false;
    await assert.rejects(patch({ is_blocked: false }), /confirm access/);
    assert.equal(d.is_blocked, 1);
    dummy.primary = true;
    await patch({ is_blocked: false });
    assert.equal(d.is_blocked, 0);
    await patch({ pause_minutes: 5 });
    const expiry = d.pause_until;
    assert.ok(expiry);
    dummy.secondary = false;
    const now = Date.parse(expiry) + 1;
    await expireNativePauses(now);
    assert.equal(d.is_blocked, 1);
    assert.equal(d.pause_until, expiry);
    dummy.secondary = true;
    await expireNativePauses(now);
    assert.equal(d.is_blocked, 1);
    t.mock.method(Date, 'now', () => now + 31000);
    await expireNativePauses(now + 31000);
    assert.equal(d.is_blocked, 0);
    assert.equal(d.pause_until, null);
    assert.deepEqual(dummy.writes, [true, true, false, false, true, false, false]);
    store.devices.pop();
    store.nodes.pop();
  });
  await t.test('Android logout retains the session cookies for the two requests only', async () => {
    const requests = [];
    storage.httpRequest = async request => {
      requests.push(request);
      return requests.length === 1 ? { status: 200, body: 'nonce' } :
        { status: 302, location: '/login.asp', body: '' };
    };
    Object.assign(session, { connected: true, driver: 'huawei', host: 'router.invalid', cookies: { Cookie: 'fixture' } });
    assert.equal((await send('/modem/disconnect', {})).released, true);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].headers.Cookie, 'Cookie=fixture');
    assert.equal(requests[1].body, 'x.X_HW_Token=nonce');
    assert.equal(requests[1].followRedirects, false);
    assert.deepEqual(session.cookies, {});
    assert.equal(session.connected, false);
  });
});

test('browser access requires same origin or exact trust, including private network preflight', async t => {
  const trusted = 'https://dashboard.example';
  const app = express().use(originGuard(trusted)).use((_req, res) => res.sendStatus(200));
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const request = (headers, method = 'POST') => fetch(base + '/api/bootstrap', { method, headers });
  const preflight = {
    'Access-Control-Request-Method': 'PATCH',
    'Access-Control-Request-Headers': 'Authorization, Content-Type',
    'Access-Control-Request-Private-Network': 'true',
  };
  assert.equal((await request({})).headers.get('access-control-allow-origin'), null);
  assert.equal((await request({ Origin: base })).status, 200);
  assert.equal((await request({ Origin: trusted })).status, 200);
  assert.equal((await request({ 'Sec-Fetch-Site': 'cross-site' }, 'GET')).status, 403);
  for (const Origin of ['null', trusted + '.invalid', trusted + ':8080', 'http://dashboard.example']) {
    assert.equal((await request({ Origin })).status, 403);
    const denied = await request({ Origin, ...preflight }, 'OPTIONS');
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get('access-control-allow-origin'), null);
    assert.equal(denied.headers.get('access-control-allow-private-network'), null);
  }
  const allowed = await request({ Origin: trusted, ...preflight }, 'OPTIONS');
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get('access-control-allow-origin'), trusted);
  assert.equal(allowed.headers.get('access-control-allow-private-network'), 'true');
  assert.equal((await request({ Origin: trusted, 'Access-Control-Request-Headers': 'X-Test' }, 'OPTIONS')).status, 403);
});

test('legacy desktop vault migration preserves credentials and guest codes across restarts', async t => {
  const dir = mkdtempSync(join(import.meta.dirname, 'vault-'));
  cpSync(new URL('../server/', import.meta.url), join(dir, 'server'), { recursive: true });
  const load = file => import(pathToFileURL(join(dir, 'server', file)).href);
  const vault = await load('db.js');
  const { db, decryptLocalSecret, initSchema } = vault;
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  initSchema();
  db.exec("DELETE FROM settings WHERE key = 'vault_check'");
  const key = crypto.createHash('sha256').update('onewifi-local-vault-' + os.hostname() + '-' + os.userInfo().username).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update('saved-modem'), cipher.final()]);
  const legacy = [iv, cipher.getAuthTag(), data].map(b => b.toString('hex')).join(':');
  vault.setSetting('modem_vaults', { router: { encPassword: legacy } });
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('token_secret', JSON.stringify('saved-token'));
  db.exec(`
    INSERT INTO wifi_networks (name, ssid, password) VALUES ('Main', 'Home', 'saved-wifi');
    INSERT INTO guest_passes (code, ssid, wifi_password, code_only) VALUES ('OW-ABCDEF', 'Home', 'saved-guest', 0);
  `);
  db.prepare('INSERT INTO managed_nodes (name, host, enc_password, wifi_json) VALUES (?, ?, ?, ?)')
    .run('Router', 'router', legacy, JSON.stringify([{ password: 'saved-radio' }]));
  initSchema();
  initSchema();
  const node = db.prepare('SELECT * FROM managed_nodes').get();
  assert.equal(decryptLocalSecret(node.enc_password), 'saved-modem');
  assert.equal(decryptLocalSecret(vault.getSetting('modem_vaults').router.encPassword), 'saved-modem');
  assert.equal(JSON.parse(decryptLocalSecret(node.wifi_json))[0].password, 'saved-radio');
  assert.equal(vault.getSetting('token_secret'), 'saved-token');
  assert.equal(vault.readWifi(db.prepare('SELECT * FROM wifi_networks').get()).password, 'saved-wifi');
  const guests = await load('guestManager.js');
  const [pass] = guests.listGuestPasses();
  assert.equal(pass.code, 'OW-ABCDEF');
  assert.equal(pass.wifi_password, 'saved-guest');
  assert.equal(vault.guestCodeIndex('ow-abcdef'), db.prepare('SELECT code FROM guest_passes').get().code);
  const [created] = await guests.createGuestPasses({ ssid: 'Home', code_only: false });
  assert.match(created.code, /^OW-/);
  assert.equal(created.wifi_password, 'saved-wifi');
  for (const table of ['settings', 'managed_nodes', 'guest_passes', 'wifi_networks', 'audit_logs']) {
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM ' + table).all()), /saved-|OW-/);
  }
  assert.throws(() => decryptLocalSecret(node.enc_password + '00'));
  rmSync(join(dir, 'data', 'onewifi.key'));
  assert.throws(initSchema, /Missing/);
});

test('approval mode enforces access on simulated Huawei and ZTE radios, retries, and expires guests', async t => {
  const dir = mkdtempSync(join(import.meta.dirname, 'approval-'));
  const folder = join(dir, 'server');
  cpSync(new URL('../server/', import.meta.url), folder, { recursive: true });
  const patch = (file, transform) => {
    const path = join(folder, file);
    writeFileSync(path, transform(readFileSync(path, 'utf8')));
  };
  const load = file => import(pathToFileURL(join(folder, file)).href);
  // Replace transport and session setup only. Exercise the real filter writers and policy.
  patch('liveModem.js', source => source.replace('async function huaweiPostCgi(', 'async function unusedPost(')
    .replace('export async function syncHuaweiLiveData(', 'async function unusedSync(') + `
    export const primary = modemRuntime.huaweiSession;
    Object.assign(primary, { internetFiltersRead: true, filtersRead: true, connected: true, host: 'main.test', driver: 'huawei' });
    export async function syncHuaweiLiveData() { return primary; }
    async function huaweiPostCgi(path, form) {
      if (path.startsWith('/add')) {
        const list = path.includes('WLAN') ? primary.wlanMacFilters : primary.macFilters;
        list.push({ mac: form['x.SourceMACAddress'], ssid: form['x.SSIDName'], domain: form['x.SSIDName'] || 'lan' });
      }
      if (path.startsWith('/del')) {
        for (const key of ['macFilters','wlanMacFilters']) primary[key] = primary[key].filter(f => !(f.domain in form));
      }
      return { ok: true };
    }
  `);
  patch('liveModem.js', source => source.replace('async function huaweiGetRaw(', 'async function unusedGet(') + `
    async function huaweiGetRaw() { return "new stAssociatedDevice('WLANConfiguration.1','02:00:00:00:00:05')"; }
  `);
  patch('engine.js', source => source + '\nexport { expirePausedDevices };');
  patch('nodeManager.js', source => source + "\nnodeSessions.set('ext.test', {connected:true, driver:'zte'});\n");
  patch('universalModems.js', source => source.replace('async function zteFetch(', 'async function unusedFetch(')
    .replace('async function ztePostLua(', 'async function unusedLua(')
    .replace('export async function connectZte(', 'async function unusedConnect(') + `
    export const secondary = { rules: [], partial: false };
    export async function connectZte() { return {ok:false}; }
    async function ztePostLua(host, cookies, page, target, args) {
      if (args.IF_ACTION === 'Delete') secondary.rules = secondary.rules.filter(r => r._InstID !== args._InstID);
      else if (args.MACAddress && !(secondary.partial && args.Interface.endsWith('5'))) {
        secondary.rules.push({ ...args, _InstID: args.Interface });
      }
      return { ok: true };
    }
    async function zteFetch(host,cookies,path) {
      if (path.includes('wlan_client_stat')) return {text:'<OBJ_WLAN_AD_ID><Instance><ParaName>MACAddress</ParaName><ParaValue>02:00:00:00:00:06</ParaValue></Instance></OBJ_WLAN_AD_ID>'};
      if (path.includes('aclpolicy')) return {text:'<OBJ_WLANAP_ID>'+[1,5].map(i=>
        '<Instance><ParaName>_InstID</ParaName><ParaValue>DEV.WIFI.AP'+i+'</ParaValue><ParaName>ACLPolicy</ParaName><ParaValue>Ban</ParaValue></Instance>').join('')+'</OBJ_WLANAP_ID>'};
      const xml = secondary.rules.map(rule => '<Instance>' + Object.entries(rule).map(([k,v]) =>
        '<ParaName>'+k+'</ParaName><ParaValue>'+v+'</ParaValue>').join('') + '</Instance>').join('');
      return { text: '<OBJ_ACLCFG_ID>'+xml+'</OBJ_ACLCFG_ID>' };
    }
  `);
  patch('guestManager.js', source => source.replace('resolveMacForIp(ip) {', "resolveMacForIp(ip) { if (ip === '127.0.0.1') ip = '192.0.2.2';").replace('const execFileAsync = promisify(execFile);',
    "const execFileAsync = async () => ({ stdout: '192.0.2.2   02-00-00-00-00-02 dynamic' });"));
  const { db, initSchema, getSetting, setSetting } = await load('db.js');
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  initSchema();
  const { configureApproval, decideAccess, reconcileApproval, approvalEnabled } = await load('admission.js');
  const { primary } = await load('liveModem.js');
  const { secondary } = await load('universalModems.js');
  const guests = await load('guestManager.js');
  setSetting('router', { lan_ip: 'main.test', local_pc_ip: '192.0.2.3' });
  db.exec("INSERT INTO managed_nodes(name,host,driver,connected) VALUES ('ZTE','ext.test','zte',1)");
  const add = i => db.prepare('INSERT INTO devices(name,ip_address,mac_address) VALUES (?,?,?)')
    .run('test'+i, '192.0.2.'+i, '02:00:00:00:00:0'+i);
  [1,2,3].forEach(add);
  const device = id => db.prepare('SELECT * FROM devices WHERE id=?').get(id);
  const guest = device(2);
  const rule = () => getSetting('admission').rules[guest.mac_address];
  const verify = blocked => {
    for (const list of [primary.macFilters, primary.wlanMacFilters]) {
      assert.equal(list.length, blocked ? (list === primary.macFilters ? 1 : 2) : 0);
      assert.ok(list.every(r => r.mac === guest.mac_address));
    }
    assert.equal(secondary.rules.length, blocked ? 2 : 0);
    assert.ok(secondary.rules.every(r => r.MACAddress === guest.mac_address));
  };
  assert.equal(approvalEnabled(), false);
  await reconcileApproval();
  verify(false);
  await t.test('manual block, unblock and expired pause require confirmation and allow retries', async t => {
    const { createApiRouter } = await load('routes.js');
    const { expirePausedDevices } = await load('engine.js');
    const api = express().use(express.json()).use(createApiRouter()).listen(0, '127.0.0.1');
    t.after(() => api.close());
    await new Promise(resolve => api.once('listening', resolve));
    const patchDevice = async (body, status) => {
      const res = await fetch('http://127.0.0.1:' + api.address().port + '/devices/2', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const data = await res.json();
      assert.equal(res.status, status, data.error);
      assert.equal(data.hardwareApplied, status === 200);
    };
    secondary.partial = true;
    await patchDevice({ is_blocked: true }, 502);
    assert.equal(device(2).is_blocked, 0);
    secondary.partial = false;
    await patchDevice({ is_blocked: true }, 200);
    verify(true);
    primary.filtersRead = false;
    await patchDevice({ is_blocked: false }, 502);
    assert.equal(device(2).is_blocked, 1);
    primary.filtersRead = true;
    await patchDevice({ is_blocked: false }, 200);
    verify(false);
    primary.filtersRead = false;
    await patchDevice({ pause_minutes: 5 }, 502);
    assert.equal(device(2).pause_until, null);
    primary.filtersRead = true;
    await patchDevice({ pause_minutes: 5 }, 200);
    verify(true);
    const expiry = device(2).pause_until;
    let now = Date.parse(expiry) + 1;
    t.mock.method(Date, 'now', () => now);
    primary.filtersRead = false;
    await expirePausedDevices();
    assert.equal(device(2).pause_until, expiry);
    assert.equal(device(2).is_blocked, 1);
    const latest = () => db.prepare('SELECT action FROM audit_logs ORDER BY id DESC LIMIT 1').get().action;
    assert.equal(latest(), 'Auto-unblock pending');
    primary.filtersRead = true;
    await expirePausedDevices();
    assert.equal(device(2).is_blocked, 1);
    now += 31000;
    await expirePausedDevices();
    assert.equal(device(2).pause_until, null);
    assert.equal(device(2).is_blocked, 0);
    assert.match(latest(), /Auto-Unblocked/);
    verify(false);
  });
  assert.throws(() => configureApproval(true, []));
  await t.test('a newly detected dummy client is denied on both simulated access points until approved', async () => {
    const { recordStations } = await load('admission.js');
    const dummy = { mac: guest.mac_address, ip: guest.ip_address, host: 'ext.test' };
    const gateway = createServer((req, res) => {
      // Model only the filter tables written by the real drivers. No external traffic.
      const mac = req.headers['x-fixture-mac'];
      const denied = req.url === '/extender'
        ? secondary.rules.some(row => row.MACAddress === mac)
        : primary.macFilters.some(row => row.mac === mac);
      res.writeHead(denied ? 403 : 204).end();
    });
    await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
    const probe = async (mac, expected) => {
      for (const path of ['/gateway', '/extender']) {
        const response = await fetch('http://127.0.0.1:' + gateway.address().port + path,
          { headers: { 'x-fixture-mac': mac } });
        assert.equal(response.status, expected);
      }
    };
    try {
      configureApproval(true, [1]);
      recordStations([dummy]);
      assert.equal(rule().mode, 'pending');
      await reconcileApproval();
      assert.equal(rule().pending, false);
      verify(true);
      await probe(dummy.mac, 403);
      await probe(device(1).mac_address, 204);
      decideAccess(device(2), 'trusted');
      await reconcileApproval();
      verify(false);
      await probe(dummy.mac, 204);
    } finally {
      gateway.close();
      configureApproval(false);
      await reconcileApproval();
    }
  });
  configureApproval(true, [1]);
  assert.throws(() => decideAccess(device(3), 'blocked'));
  const existing = getSetting('admission');
  existing.rules[guest.mac_address] = {mode:'blocked',manual:true};
  setSetting('admission',existing);
  db.prepare('UPDATE devices SET is_blocked=1 WHERE id=2').run();
  decideAccess(device(2),'trusted');
  assert.equal(rule().pending,true);
  await reconcileApproval();
  verify(false);
  assert.equal(device(2).is_blocked,0);
  assert.equal(approvalEnabled(),true);
  decideAccess(device(2),'pending');
  const [pass] = await guests.createGuestPasses({ ssid: 'Test', duration_minutes: 1 });
  assert.equal(guests.autoBindWaitingGuestPasses(), 0);
  secondary.partial = true;
  await reconcileApproval();
  assert.deepEqual(rule().failed, ['ext.test']);
  assert.equal(rule().pending, true);
  secondary.partial = false;
  const retry = getSetting('admission');
  retry.rules[guest.mac_address].retryAt = 0;
  setSetting('admission', retry);
  await reconcileApproval();
  verify(true);
  await assert.rejects(guests.redeemGuestCodeByClient({ code:'bad', approvedDevice: guest }));
  await assert.rejects(guests.redeemGuestCodeByClient({ code:pass.code, clientIp:'192.0.2.20' }), /verify/);
  await guests.redeemGuestCodeByClient({ code:pass.code, clientIp:'::ffff:192.0.2.2' });
  assert.equal(rule().mode, 'temporary');
  await reconcileApproval();
  verify(false);
  add(4);
  await assert.rejects(guests.redeemGuestCodeByClient({ code:pass.code, approvedDevice: device(4) }), /another device/);
  db.prepare('UPDATE devices SET is_online=0 WHERE id=4').run();
  const actual = Date.now;
  try {
    Date.now = () => actual() + 61000;
    await reconcileApproval();
  } finally { Date.now = actual; }
  verify(true);
  assert.equal(guests.listGuestPasses()[0].status, 'expired');
  await assert.rejects(guests.redeemGuestCodeByClient({ code:pass.code, approvedDevice: device(2) }), /expired/);
  for (const invalid of [0, -1, 1.5, 43201, '60']) {
    assert.throws(() => decideAccess(device(2), 'temporary', invalid));
  }
  const duration = 2 * 1440 + 3 * 60 + 15;
  const start = actual();
  try {
    Date.now = () => start;
    decideAccess(device(2), 'temporary', duration);
    await reconcileApproval();
    verify(false);
    assert.equal(Date.parse(rule().until), start + duration * 60000);
    db.prepare('UPDATE devices SET is_online=0 WHERE id=2').run();
    Date.now = () => start + duration * 60000 - 1;
    await reconcileApproval();
    verify(false);
    Date.now = () => start + duration * 60000;
    await reconcileApproval();
    verify(true);
    assert.equal(rule().mode, 'pending');
    assert.equal(device(2).is_blocked, 1);
    assert.equal(getSetting('admission').rules[device(1).mac_address].mode, 'trusted');
    decideAccess(device(2), 'temporary', 43200);
    await reconcileApproval();
    verify(false);
  } finally {
    Date.now = actual;
    db.prepare('UPDATE devices SET is_online=1 WHERE id=2').run();
  }
  decideAccess(device(2), 'blocked');
  await reconcileApproval();
  verify(true);
  const [other] = await guests.createGuestPasses({ ssid: 'Test' });
  await assert.rejects(guests.redeemGuestCodeByClient({ code:other.code, approvedDevice: device(2) }), /cannot use/);
  decideAccess(device(2), 'trusted');
  await reconcileApproval();
  verify(false);
  decideAccess(device(2), 'pending');
  await reconcileApproval();
  verify(true);
  await guests.redeemGuestCodeByClient({ code:other.code, approvedDevice: device(2) });
  await reconcileApproval();
  verify(false);
  await guests.revokeGuestPassNow(other.id);
  await reconcileApproval();
  verify(true);
  configureApproval(false);
  await reconcileApproval();
  verify(false);

  await t.test('portal mode restricts internet only, verifies guest sessions and expires on both access points', async () => {
    const { portalSession } = await load('admission.js');
    const { portalApp } = await load('portal.js');
    const server = await new Promise(resolve => {
      const listener = express().listen(0, '127.0.0.1', () => resolve(listener));
    });
    const address = '127.0.0.1:' + server.address().port;
    const origin = 'https://' + address;
    server.listeners('request')[0].use(portalApp(origin));
    const request = (path, code) => fetch('http://' + address + path, code ? {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ code }),
    } : {});
    try {
      assert.deepEqual(await (await request('/capport')).json(), { captive: false });
      assert.equal((await request('/guest')).status, 404);
      configureApproval(true, [1], true);
      assert.deepEqual(portalSession(device(1)), { captive: false });
      assert.equal((await request('/api/bootstrap')).status, 404);
      const page = await (await request('/guest')).text();
      assert.match(page, /Sign in to Wi-Fi/);
      assert.doesNotThrow(() => new Function(page.split('<script>')[1].split('</script>')[0]));
      for (const host of ['main.test', 'ext.test']) {
        db.prepare('UPDATE devices SET node_host=? WHERE id=2').run(host);
        await reconcileApproval();
        assert.deepEqual(primary.macFilters.map(r => r.mac), [guest.mac_address]);
        assert.equal(primary.wlanMacFilters.length, 0);
        assert.equal(secondary.rules.length, 0);
        const response = await request('/capport');
        assert.match(response.headers.get('content-type'), /application\/captive\+json/);
        assert.deepEqual(await response.json(), { captive: true, 'user-portal-url': origin + '/guest' });
        assert.equal((await request('/api/public/guest-redeem','invalid')).status, 400);
        const [ticket] = await guests.createGuestPasses({ ssid: 'Test', duration_minutes: 1 });
        assert.equal((await request('/api/public/guest-redeem',ticket.code)).status, 200);
        assert.equal((await (await request('/capport')).json()).captive, true);
        await reconcileApproval();
        verify(false);
        const active = await (await request('/capport')).json();
        assert.equal(active.captive, false);
        assert.ok(active['seconds-remaining'] > 0 && active['seconds-remaining'] <= 60);
        try {
          Date.now = () => actual() + 61000;
          await reconcileApproval();
        } finally { Date.now = actual; }
        assert.equal((await (await request('/capport')).json()).captive, true);
        assert.equal(primary.macFilters.length, 1);
        assert.equal(primary.wlanMacFilters.length + secondary.rules.length, 0);
      }
      configureApproval(false);
      await reconcileApproval();
      verify(false);
    } finally {
      server.close();
    }
  });

  await t.test('station scans drain simultaneous arrivals, protect admins and honor superseding decisions', async () => {
    const { recordStations, approvalAlerts } = await load('admission.js');
    const { readHuaweiStations } = await load('liveModem.js');
    const { secondaryStationReaders } = await load('nodeManager.js');
    configureApproval(true, [1, 2]);
    const [h] = await readHuaweiStations();
    const [z] = await secondaryStationReaders()[0].read();
    recordStations([h, z, h, {mac:'02:00:00:00:00:07', ip:'192.0.2.3'}, {mac:'invalid'}]);
    const writes = [];
    await reconcileApproval(async (_, mac, deny) => {
      writes.push([mac, deny]);
      if (mac === h.mac && deny) {
        decideAccess(db.prepare('SELECT * FROM devices WHERE mac_address=?').get(mac), 'trusted');
        await reconcileApproval();
      }
      return {allApplied: mac !== z.mac, failed: mac === z.mac ? ['ext.test'] : []};
    });
    assert.deepEqual(writes, [[h.mac,true],[z.mac,true],[h.mac,false]]);
    const rules = getSetting('admission').rules;
    assert.equal(rules[h.mac].mode, 'trusted');
    assert.equal(rules[h.mac].pending, false);
    assert.deepEqual(rules[z.mac].failed, ['ext.test']);
    assert.equal(rules[z.mac].attempts, 1);
    assert.ok(rules[z.mac].retryAt <= Date.now() + 2000);
    assert.ok(rules[z.mac].requestId > 0);
    assert.deepEqual(approvalAlerts(),{count:1,latest:rules[z.mac].requestId});
    const history = () => db.prepare("SELECT action FROM audit_logs WHERE category='access' AND details LIKE ? ORDER BY id").all(z.mac+'%').map(row=>row.action);
    assert.deepEqual(history(),['New device awaiting approval','Block unconfirmed']);
    const retry = getSetting('admission');
    retry.rules[z.mac].retryAt = 0;
    setSetting('admission', retry);
    await reconcileApproval(async()=>({allApplied:true}));
    assert.equal(approvalAlerts().latest,rules[z.mac].requestId);
    assert.deepEqual(history(),['New device awaiting approval','Block unconfirmed','Block confirmed']);
  });

  await t.test('a trusted adapter stays visible in Approved when it becomes the protected controller', async () => {
    const { approvalView } = await load('admission.js');
    const router = getSetting('router');
    const adapter = db.prepare('SELECT * FROM devices WHERE id=1').get();
    try {
      setSetting('router', { ...router, local_pc_mac: adapter.mac_address });
      const view = approvalView([adapter], { socket: { remoteAddress: '127.0.0.1' } });
      assert.deepEqual(view.rules[adapter.id], { mode: 'protected', group: 'approved' });
      assert.throws(() => decideAccess(adapter, 'blocked'), /cannot be managed/);
    } finally {
      setSetting('router', router);
    }
  });

  await t.test('waiting, approved and manual blocks stay separate across short connections and failed changes', async () => {
    const {recordStations,approvalView} = await load('admission.js');
    const req={socket:{remoteAddress:'127.0.0.1'}};
    const view=()=>approvalView(db.prepare('SELECT * FROM devices').all(),req);
    const station={mac:'02:00:00:00:00:08',host:'main.test'};
    const apply=async()=>({allApplied:true});
    const saved=getSetting('admission');
    const existing=()=>db.prepare('SELECT * FROM devices WHERE mac_address=?').get(station.mac);
    assert.equal(view().rules[1].group,'approved');
    assert.equal(view().rules[3].group,null);
    assert.equal(view().rules[4].group,null);
    recordStations([station]);
    const id=existing().id;
    const rule=()=>view().rules[id];
    db.prepare('UPDATE devices SET is_online=0 WHERE id=?').run(id);
    assert.equal(rule().group,'waiting');
    await reconcileApproval(apply);
    assert.equal(existing().is_blocked,1);
    const requestId=rule().requestId;
    recordStations([station]);
    assert.equal(rule().pending,false);
    const state=getSetting('admission');
    state.rules[station.mac].confirmedAt=Date.now()-61000;
    setSetting('admission',state);
    recordStations([station]);
    assert.equal(rule().pending,true);
    assert.equal(rule().requestId,requestId);
    decideAccess(existing(),'temporary',5);
    await reconcileApproval(async()=>({allApplied:false,failed:['ext.test']}));
    assert.equal(rule().group,'waiting');
    assert.equal(rule().attempts,1);
    decideAccess(existing(),'temporary',10);
    await reconcileApproval(apply);
    assert.equal(rule().group,'approved');
    assert.equal(existing().is_blocked,0);
    decideAccess(existing(),'blocked');
    await reconcileApproval(apply);
    assert.equal(rule().group,'blocked');
    assert.equal(view().alerts.count,1);
    configureApproval(false);
    await reconcileApproval(apply);
    assert.equal(view().enabled,false);
    assert.ok(view().savedIds.includes(1));
    assert.equal(view().rules[1].group,null);
    assert.equal(rule().group,'blocked');
    setSetting('admission',saved);
    db.prepare('DELETE FROM devices WHERE id=?').run(id);
  });

  await t.test('timer blocks an offline guest without a telemetry tick', async () => {
    const { startApprovalScheduler } = await load('admission.js');
    const state = getSetting('admission');
    delete state.rules['02:00:00:00:00:06'];
    db.prepare('UPDATE devices SET is_online=0').run();
    state.rules[guest.mac_address] = { mode: 'temporary', until: new Date(Date.now() + 100).toISOString() };
    setSetting('admission', state);
    startApprovalScheduler();
    const deadline = Date.now() + 2000;
    while (!device(2).is_blocked && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(rule().mode, 'pending');
    assert.equal(rule().pending, false);
    assert.deepEqual(db.prepare("SELECT action FROM audit_logs WHERE category='access' ORDER BY id DESC LIMIT 2").all().map(row=>row.action),
      ['Block confirmed','Temporary access expired']);
    assert.equal(rule().requestId,undefined);
    verify(true);
  });
});
