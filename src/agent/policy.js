const macOf = value => String(value || '').toUpperCase().replaceAll('-', ':');
const valid = mac => /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac) && mac !== '00:00:00:00:00:00' && !(parseInt(mac,16)&1);
const id = () => crypto.randomUUID();

export async function openTransfer(file, key) {
  const decode = value => Uint8Array.from(atob(value.trim()), c=>c.charCodeAt(0));
  const bytes = decode(file);
  const secret = await crypto.subtle.importKey('raw',decode(key),'AES-GCM',false,['decrypt']);
  const data = await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes.slice(0,12)},secret,bytes.slice(12));
  const config = JSON.parse(new TextDecoder().decode(data));
  const age = Date.now() - config.created;
  if (config.version !== 1 || !Number.isFinite(age) || age < -60000 || age > 1800000 ||
      config.approval.enabled !== true || config.approval.portal || !Array.isArray(config.protect)) throw Error('Invalid or expired export.');
  for (const r of [config.routers.huawei,config.routers.zte]) {
    if (!/^(192\.168|10\.\d{1,3}|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}$/.test(r.host) ||
        new URL('http://'+r.host).hostname !== r.host || !r.password) throw Error('Invalid router.');
  }
  const rules = config.approval.rules;
  for (const [mac,r] of Object.entries(rules)) {
    if (!valid(mac) || r.pending || !['trusted','pending','blocked','temporary'].includes(r.mode)) throw Error('Invalid approval rule.');
    if (r.mode === 'pending') r.id = id();
    delete r.todo;
  }
  if (!Object.values(rules).some(r=>r.mode==='trusted')) throw Error('No trusted devices.');
  config.instance = id();
  return config;
}

export function reconcile(config, clients, localIp, grants=[], now=Date.now()) {
  const {rules} = config.approval;
  const protectedIps = [localIp,config.routers.huawei.host,config.routers.zte.host];
  const exclude = new Set(config.protect.map(macOf));
  const online = new Set();
  for (const client of clients) {
    const mac = macOf(client.mac);
    if (!valid(mac)) continue;
    if (protectedIps.includes(client.ip)) exclude.add(mac);
    online.add(mac);
  }
  for (const mac of online) {
    if (!exclude.has(mac) && !rules[mac]) rules[mac] = {mode:'pending',id:id(),todo:['huawei','zte']};
  }
  const jobs = [];
  for (const [mac,r] of Object.entries(rules)) {
    if (exclude.has(mac) || r.mode==='trusted' || r.mode==='blocked') continue;
    if (r.mode==='temporary' && !(Date.parse(r.until)>now)) {
      rules[mac] = {mode:'pending',id:id(),todo:['huawei','zte']};
    } else if (r.mode==='pending') {
      const grant = grants.find(g=>g.id===r.id && Number.isSafeInteger(g.until) && g.until>now && g.until<=now+86400000);
      if (grant) rules[mac] = {mode:'temporary',until:new Date(grant.until).toISOString(),todo:['huawei','zte']};
      else if (!r.todo?.length && online.has(mac) && now-(r.checked || 0)>120000) r.todo=['huawei','zte'];
    }
    const current = rules[mac];
    if (current.todo?.length && !(current.retryAt > now)) jobs.push({mac,rule:current,deny:current.mode==='pending'});
  }
  return jobs.sort((a,b)=>Number(b.deny)-Number(a.deny));
}

export async function enforce(jobs, apply, persist) {
  persist();
  for (const {mac,rule,deny} of jobs) {
    if (!deny && !(Date.parse(rule.until)>Date.now())) continue;
    const drivers = [...rule.todo];
    const results = await Promise.all(drivers.map(driver => apply(driver,mac,deny).catch(()=>false)));
    rule.todo = drivers.filter((_,index)=>!results[index]);
    if (rule.todo.length) {
      rule.attempts = Math.min((rule.attempts || 0) + 1, 5);
      rule.retryAt = Date.now() + Math.min(30000, 2000 * 2 ** (rule.attempts - 1));
    } else {
      rule.checked = Date.now();
      delete rule.retryAt;
      delete rule.attempts;
    }
    persist();
  }
}

export function summary(config) {
  const entries=Object.entries(config.approval.rules);
  return {
    instance:config.instance,
    trusted:entries.filter(([,r])=>r.mode==='trusted').length,
    queued:entries.filter(([,r])=>r.todo?.length).length,
    temporary:entries.filter(([,r])=>r.mode==='temporary').length,
    pending:entries.filter(([,r])=>r.mode==='pending').map(([mac,r])=>({id:r.id, name:config.names[mac] || mac, mac})),
  };
}
