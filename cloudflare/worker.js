const validId = id => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
const reply = (value,status=200) => Response.json(value,{status,headers:{'Cache-Control':'no-store'}});

export default {
  async fetch(request,env) {
    const path = new URL(request.url).pathname;
    const sync = path==='/sync';
    const key = sync ? env.AGENT_TOKEN : env.ADMIN_TOKEN;
    if (!key || key.length<32 || env.AGENT_TOKEN===env.ADMIN_TOKEN || request.headers.get('Authorization')!=='Bearer '+key)
      return reply({error:'Unauthorized'},401);
    const db = env.DB;
    const now = Date.now();
    if (path==='/status' && request.method==='GET') {
      const row = await db.prepare('SELECT * FROM status WHERE id=1').first();
      return reply(row ? {updated:row.updated,...JSON.parse(row.payload)} : {updated:null});
    }
    if (request.method!=='POST' || !(sync || path==='/grant')) return reply({},404);
    const length=Number(request.headers.get('Content-Length'));
    if (!length || length>32768) return reply({},413);
    const data=await request.json().catch(()=>null);
    if (!data) return reply({},400);
    if (sync) {
      const {instance,trusted,queued,temporary,pending,huawei,zte}=data;
      if (!validId(instance) || !Array.isArray(pending) || pending.length>512 || !pending.every(validId) ||
          ![trusted,queued,temporary].every(n=>Number.isSafeInteger(n)&&n>=0)) return reply({},400);
      const payload=JSON.stringify({instance,trusted,queued,temporary,pending,huawei:!!huawei,zte:!!zte});
      const [, , grants]=await db.batch([
        db.prepare('INSERT OR REPLACE INTO status VALUES (1,?,?)').bind(now,payload),
        db.prepare('DELETE FROM grants WHERE until_ms<=?').bind(now),
        db.prepare('SELECT id,until_ms AS until FROM grants WHERE until_ms>?').bind(now)
      ]);
      return reply({grants:grants.results.filter(g=>pending.includes(g.id))});
    }
    const {id,minutes}=data;
    if (!validId(id) || !Number.isInteger(minutes) || minutes<1 || minutes>1440) return reply({},400);
    const row=await db.prepare('SELECT * FROM status WHERE id=1').first();
    if (!row || now-row.updated>120000 || !JSON.parse(row.payload).pending.includes(id)) return reply({},409);
    await db.prepare('INSERT OR IGNORE INTO grants VALUES (?,?)').bind(id,now+minutes*60000).run();
    return reply({queued:true},202);
  }
};
