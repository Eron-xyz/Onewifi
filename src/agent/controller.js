import { agentDrivers } from '../nativeModem';
import { enforce, reconcile, summary } from './policy';

const bridge = window.Controller;
let saved = bridge.load();
const config = JSON.parse(saved);
const request = async options => JSON.parse(bridge.request(JSON.stringify(options)));
const drivers = agentDrivers(request,config.routers);
const persist = () => {
  const value = JSON.stringify(config);
  if (saved === value) return;
  if (!bridge.save(value)) throw Error('Storage unavailable');
  saved = value;
};
let busy = false;
let cloud = 'Local only';
let nextSync = 0;

async function sync(online) {
  if (!config.worker || Date.now()<nextSync) return [];
  nextSync = Date.now()+30000;
  try {
    const view = summary(config);
    const result = await request({
      url:config.worker+'/sync',method:'POST',
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+config.token},
      body:JSON.stringify({...view,...online,pending:view.pending.map(p=>p.id)}),
    });
    if (!result.ok) throw Error();
    const {grants} = JSON.parse(result.body);
    if (!Array.isArray(grants)) throw Error();
    cloud='Synced';
    return grants.filter(g=>g && typeof g.id==='string');
  } catch {
    cloud='Offline';
    return [];
  }
}

window.agentTick = async () => {
  if (busy) return;
  busy = true;
  const online = {huawei:false,zte:false};
  try {
    const clients=[];
    await Promise.all(['huawei','zte'].map(async driver => {
      try {
        clients.push(...await drivers.scan(driver));
        online[driver]=true;
      } catch { online[driver]=false; }
    }));
    const ip=bridge.ip();
    const local=bridge.grantId();
    const grants=local ? [{id:local,until:Date.now()+3600000}] : [];
    const jobs=reconcile(config,clients,ip,grants);
    const apply=async (driver,mac,deny)=>online[driver] && drivers.apply(driver,mac,deny);
    await enforce(jobs,apply,persist);
    const remote = await sync(online);
    if (remote.length) await enforce(reconcile(config,clients,ip,remote),apply,persist);
    bridge.report(JSON.stringify({...summary(config),...online,cloud,updated:Date.now()}),local);
  } catch {
    bridge.report(JSON.stringify({issue:'Unable to save agent state. Check phone storage.'}),'');
  } finally { busy=false; }
};
