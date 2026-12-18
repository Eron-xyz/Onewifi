import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFileSync, mkdtempSync, mkdirSync, copyFileSync, existsSync, rmSync } from 'node:fs';
import vm from 'node:vm';
import { build } from 'esbuild';
import worker from '../cloudflare/worker.js';
import { snapshotForPhone, sealTransfer } from '../server/androidTransfer.js';
import { openTransfer, reconcile, enforce, summary } from '../src/agent/policy.js';

const phone='192.168.9.77';
const visitor='02:AA:BB:CC:DD:FF';
const trusted=Array.from({length:20},(_,i)=>'02:00:01:00:00:'+String(i).padStart(2,'0'));
const nodes=[
  {driver:'huawei',host:'192.168.9.1',username:'admin',enc_password:'simulated-main'},
  {driver:'zte',host:'192.168.9.2',username:'admin',enc_password:'simulated-extender'},
];

function snapshot() {
  const admission={enabled:true,rules:Object.fromEntries(trusted.map(m=>[m,{mode:'trusted'}]))};
  const settings={admission,router:{lan_ip:nodes[0].host},modem_vaults:{}};
  return snapshotForPhone({
    getSetting:key=>settings[key],decryptLocalSecret:s=>s,
    db:{prepare:sql=>({all:()=>sql.includes('managed_nodes')?nodes:[]})}
  });
}
async function pair() {
  const {file,key}=sealTransfer(snapshot());
  return openTransfer(file,key);
}

test('encrypted handoff keeps 20 trusted identities, both logins and enabled approval',async()=>{
  const source=snapshot();
  const {file,key}=sealTransfer(source);
  assert.ok(!atob(file).includes('simulated'));
  const copy=await openTransfer(file,key);
  assert.equal(copy.approval.enabled,true);
  assert.deepEqual(copy.approval.rules,source.approval.rules);
  assert.deepEqual(copy.routers,source.routers);
  await assert.rejects(openTransfer(file,sealTransfer(source).key));
  for (const invalid of [{created:0},{approval:{enabled:false}},{approval:{enabled:true,rules:{}}}]) {
    const old=sealTransfer({...source,...invalid});
    await assert.rejects(openTransfer(old.file,old.key));
  }
});

test('offline policy protects phone and trusted clients, persists partial failures and expires timed grants',async()=>{
  let config=await pair();
  const inputs=[...trusted.map(mac=>({mac})),{mac:visitor},{mac:'02:AB:00:00:00:01',ip:phone},
    {mac:'02:AB:00:00:00:02',ip:nodes[1].host}];
  const calls=[];
  let disk;
  const save=()=>{disk=structuredClone(config);};
  const run=async(grants=[],failure=false)=>enforce(reconcile(config,inputs,phone,grants),async(driver,mac,deny)=>{
    assert.equal(mac,visitor);
    calls.push([driver,deny]);
    return !(failure && driver==='zte');
  },save);
  await run([],true);
  config=disk;
  assert.equal(summary(config).queued,1);
  assert.equal(reconcile(config,inputs,phone).length,0);
  config.approval.rules[visitor].retryAt = 0;
  await run();
  assert.deepEqual(calls,[['huawei',true],['zte',true],['zte',true]]);
  const grant={id:summary(config).pending[0].id,until:Date.now()+30000};
  await run([grant]);
  assert.equal(summary(config).temporary,1);
  assert.deepEqual(calls.slice(-2),[['huawei',false],['zte',false]]);
  config.approval.rules[visitor].until=new Date(0).toISOString();
  await run([grant]);
  assert.deepEqual(calls.slice(-2),[['huawei',true],['zte',true]]);
  assert.notEqual(summary(config).pending[0].id,grant.id);
  assert.equal(summary(config).trusted,20);
});

test('Cloudflare D1 simulation isolates admin and phone tokens and releases only a current pending ID',async()=>{
  const db=new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../cloudflare/schema.sql',import.meta.url),'utf8'));
  const env={AGENT_TOKEN:'a'.repeat(48),ADMIN_TOKEN:'b'.repeat(48),DB:{
    prepare(sql) {
      const stmt=db.prepare(sql);
      return {first:()=>stmt.get(),bind:(...values)=>({run:()=>stmt.run(...values),all:()=>stmt.all(...values)})};
    },
    batch:items=>items.map(item=>({results:item.all()})),
  }};
  const send=(path,token,data)=>{
    const body=JSON.stringify(data);
    return worker.fetch(new Request('https://example.invalid/'+path,{method:body?'POST':'GET',body,
      headers:{Authorization:'Bearer '+token,'Content-Length':String(body?.length || 0)}}),env);
  };
  const config=await pair();
  reconcile(config,[{mac:visitor}],phone);
  const view=summary(config);
  const id=view.pending[0].id;
  const status={...view,pending:[id],password:'never-store'};
  assert.equal((await send('sync','bad',status)).status,401);
  assert.equal((await send('sync',env.AGENT_TOKEN,status)).status,200);
  const output=await (await send('status',env.ADMIN_TOKEN)).text();
  assert.ok(!output.includes(visitor) && !output.includes('never-store'));
  assert.equal((await send('grant',env.AGENT_TOKEN,{id,minutes:5})).status,401);
  assert.equal((await send('grant',env.ADMIN_TOKEN,{id:crypto.randomUUID(),minutes:5})).status,409);
  assert.equal((await send('grant',env.ADMIN_TOKEN,{id,minutes:5})).status,202);
  const {grants}=await (await send('sync',env.AGENT_TOKEN,status)).json();
  assert.equal(grants.length,1);
  assert.equal(grants[0].id,id);
  db.close();
});

test('bundled background controller with simulated Huawei and ZTE, no PC or Cloudflare connectivity',async()=>{
  const config=await pair();
  config.worker='https://test.example.workers.dev';
  config.token='simulated-token';
  const hFilters=new Map(), zFilters=new Map();
  let state,grant='';
  const xml=(tag,rows)=>'<'+tag+'>'+rows.map(row=>'<Instance>'+Object.entries(row).map(([k,v])=>
    '<ParaName>'+k+'</ParaName><ParaValue>'+v+'</ParaValue>').join('')+'</Instance>').join('')+'</'+tag+'>';
  const cloud=[];
  const controller={
    save:()=>true,load:()=>JSON.stringify(config),ip:()=>phone,grantId:()=>grant,
    report:raw=>{state=JSON.parse(raw);},
    request(raw) {
      const {url,body,method}=JSON.parse(raw);
      const u=new URL(url);
      const params=new URLSearchParams(body);
      const tag=u.searchParams.get('_tag');
      let text='';
      if (u.protocol==='https:') { cloud.push(body); return ''; }
      if (u.hostname===nodes[0].host) {
        if (url.includes('GetRandCount')) text='sample-token';
        if (url.includes('GetLanUserDevInfo')) text="new USERDevice('a','192.168.9.3','"+trusted[0]+"','','','','Online')";
        if (u.pathname.endsWith('macfilter.asp')) {
          const wlan=u.pathname.includes('wlanmacfilter');
          text='function stMacFilter(domain,mac,ssid){}'+[...hFilters].filter(([k])=>wlan===(k!=='lan'))
            .map(([k,m])=>"new stMacFilter('"+k+"','"+m+"','"+k+"')").join(';');
        }
        if (u.pathname.includes('userdevinfo')) text='<input id="hwonttoken" value="demo">';
        if (u.pathname==='/addajax.cgi') hFilters.set(params.get('x.SSIDName')||'lan',params.get('x.SourceMACAddress'));
        if (u.pathname==='/delajax.cgi') hFilters.delete([...params.keys()][0]);
      } else if (u.hostname===nodes[1].host) {
        if (tag==='login_token') text='test';
        if (tag==='wlanAdvanced') text='_sessionTmpToken = "demo"';
        if (tag==='wlan_client_stat_lua.lua') text=xml('OBJ_WLAN_AD_ID',[{MACAddress:visitor}]);
        if (tag==='wlan_macfilterrule_lua.lua') {
          if (method==='POST') {
            if (params.get('IF_ACTION')==='Delete') zFilters.delete(params.get('_InstID'));
            else zFilters.set(params.get('Interface'),params.get('MACAddress'));
          }
          text=xml('OBJ_ACLCFG_ID',[...zFilters].map(([ap,mac])=>({_InstID:ap,Interface:ap,MACAddress:mac})));
        }
      } else throw Error('Unexpected target');
      return JSON.stringify({status:200,ok:true,body:text,setCookies:[],location:''});
    },
  };
  const bundle=await build({entryPoints:['src/agent/controller.js'],write:false,bundle:true,platform:'browser',format:'iife',target:'chrome100',minify:true});
  const window={Controller:controller};
  vm.runInNewContext(bundle.outputFiles[0].text,{window,crypto,URL,URLSearchParams,TextEncoder,TextDecoder,btoa,atob,console});
  await window.agentTick();
  assert.equal(state.huawei,true);
  assert.equal(state.zte,true);
  assert.equal(state.queued,0);
  assert.equal(state.cloud,'Offline');
  assert.equal(cloud.length,1);
  assert.ok(!cloud[0].includes('simulated') && !cloud[0].includes('02:'));
  assert.deepEqual([...hFilters.values()],[visitor,visitor,visitor]);
  assert.equal(zFilters.size,2);
  grant=state.pending[0].id;
  await window.agentTick();
  assert.equal(state.temporary,1);
  assert.equal(state.queued,0);
  assert.equal(hFilters.size+zFilters.size,0);
});

test('desktop handoff exports from an isolated vault once and guards controller ownership',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'onewifi-sim-'));
  try {
    const server=join(dir,'server');
    mkdirSync(server);
    for (const script of ['db.js','androidTransfer.js']) copyFileSync('server/'+script,join(server,script));
    const {initSchema,db,setSetting,encryptLocalSecret}=await import(pathToFileURL(join(server,'db.js')));
    const {approval}=snapshot();
    try {
      initSchema();
      setSetting('admission',approval);
      setSetting('router',{lan_ip:nodes[0].host});
      for (const n of nodes) db.prepare('INSERT INTO managed_nodes(name,host,driver,username,enc_password) VALUES (?,?,?,?,?)')
        .run(n.driver,n.host,n.driver,n.username,encryptLocalSecret(n.enc_password));
    } finally { db.close(); }
    const run=()=>spawnSync(process.execPath,[join(server,'androidTransfer.js')],{env:{...process.env,PORT:'59873'},encoding:'utf8'});
    const result=run();
    assert.equal(result.status,0,result.stderr);
    const config=await openTransfer(readFileSync(join(dir,'data','phone.owifi'),'utf8'),result.stdout.trim().split(' ').at(-1));
    assert.deepEqual(config.approval,approval);
    assert.equal(config.routers.zte.password,nodes[1].enc_password);
    assert.ok(existsSync(join(dir,'data','android-controller')));
    assert.notEqual(run().status,0);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('ZTE requires both saved policies, distinct names and both rules before reporting success',async()=>{
  const {setZteAccess}=await import('../server/zteAccess.js');
  const rules=[];
  const policies=[1,2,5].map(n=>({_InstID:'DEV.WIFI.AP'+n,ACLPolicy:n===2?'Allow':'Disabled'}));
  const read=async tag=>structuredClone(tag.includes('aclpolicy')?policies:rules);
  let applied=false;
  const post=async(tag,args)=>{
    if (tag.includes('aclpolicy')) {
      assert.equal(args._InstNum,'3');
      assert.equal(args.ACLPolicy_1,'Allow');
      if(applied) policies.forEach((p,i)=>p.ACLPolicy=args['ACLPolicy_'+i]);
    } else if(args.IF_ACTION==='Apply' && !rules.some(r=>r.Name===args.Name)) {
      rules.push({...args,_InstID:'rule'+rules.length});
    }
    return {ok:true};
  };
  assert.equal(await setZteAccess(visitor,true,read,post),false);
  assert.equal(new Set(rules.map(r=>r.Name)).size,2);
  applied=true;
  assert.equal(await setZteAccess(visitor,true,read,post),true);
  assert.equal(rules.length,2);
  assert.equal(await setZteAccess(visitor,false,read,post),false);
  policies[0].ACLPolicy='Allow';
  assert.equal(await setZteAccess(visitor,false,read,async()=>assert.fail('Must preserve an allowlist')),false);
  policies[0].ACLPolicy='Ban';
  rules.push({MACAddress:visitor,Interface:'DEV.WIFI.AP2',_InstID:'other'});
  assert.equal(await setZteAccess(visitor,false,read,async(tag,args)=>{
    assert.notEqual(args._InstID,'other');
    rules.splice(rules.findIndex(r=>r._InstID===args._InstID),1);
  }),true);
  assert.equal(rules.length,1);
  assert.equal(rules[0]._InstID,'other');
});
