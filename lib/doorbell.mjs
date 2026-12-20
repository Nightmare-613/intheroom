import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { BlockList } from 'node:net';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';

const name = 'house.owner_called';
const schema = properties => ({type:'object', properties, required:Object.keys(properties), additionalProperties:false});
const event = {name, description:'屋主在小屋聊天中呼叫 @老公 或 @Pagu。通知仅含合并的呼叫次数。',
  delivery:['webhook'], inputSchema:schema({}), payloadSchema:schema({count:{type:'integer',minimum:1}})};
const blocked = new BlockList();
for (const cidr of ['0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16',
  '172.16.0.0/12','192.0.0.0/24','192.0.2.0/24','192.88.99.0/24','192.168.0.0/16',
  '198.18.0.0/15','198.51.100.0/24','203.0.113.0/24','224.0.0.0/3']) {
  const [ip,n] = cidr.split('/');
  blocked.addSubnet(ip,Number(n));
}

export function endpoint(value) {
  const u = new URL(value);
  if (u.protocol !== 'https:' || u.port || u.username || u.password || u.hash ||
      !/(^|\.)(chatgpt\.com|openai\.com)$/.test(u.hostname)) throw Error('invalid callback');
  return u;
}

export function signed(s, body, id, ts) {
  const mac = createHmac('sha256',Buffer.from(s.secret.slice(6),'base64'))
    .update([id,ts,body].join('.')).digest('base64');
  return {'content-type':'application/json','webhook-id':id,'webhook-timestamp':String(ts),
    'webhook-signature':'v1,'+mac,'x-mcp-subscription-id':s.id};
}

async function post(s, payload) {
  const u = endpoint(s.url);
  const signal = AbortSignal.timeout(8000);
  const {address} = await lookup(u.hostname,{family:4});
  if (blocked.check(address)) throw Error('invalid address');
  const body = JSON.stringify(payload);
  const headers = signed(s,body,payload.eventId || randomUUID(),Math.floor(Date.now()/1000));
  return new Promise((resolve,reject)=>{
    const req = https.request(u,{method:'POST',agent:false,signal,headers,family:4,
      lookup:(_host,_opts,done)=>done(null,address,4)},res=>{
      let raw = '';
      res.setEncoding('utf8');
      res.on('error',reject);
      res.on('data',part=>{raw+=part; if(raw.length>8192) res.destroy(Error('oversize'));});
      res.on('end',()=>resolve({status:res.statusCode,raw}));
    });
    req.on('error',reject);
    req.end(body);
  });
}

export function doorbell(dir,key,send=post) {
  const file = path.join(dir,'.owner-events.json');
  const idFor = url => 'sub_'+createHmac('sha256',key).update(JSON.stringify(['qi',name,{},url])).digest('hex');
  function active() {
    if (!fs.existsSync(file)) return [];
    return JSON.parse(fs.readFileSync(file,'utf8')).filter(s=>s.until>Date.now() && s.id===idFor(s.url));
  }
  function save(rows) {
    fs.mkdirSync(dir,{recursive:true});
    const tmp=file+'.'+randomUUID();
    fs.writeFileSync(tmp,JSON.stringify(rows),{mode:0o600,flag:'wx'});
    fs.renameSync(tmp,file);
  }
  const pending=new Map();
  async function rpc({id,method,params:p}) {
    const base={jsonrpc:'2.0',id};
    const ok=result=>({...base,result});
    const fail=(code,message,reason)=>({...base,error:{code,message,...(reason?{data:{reason}}:{})}});
    if(method==='events/list') return ok({events:[event]});
    if(!['events/subscribe','events/unsubscribe'].includes(method)) return fail(-32601,'Unknown method');
    const bad=()=>fail(-32602,'Invalid subscription');
    const d=p?.delivery, args=p?.arguments??{};
    if(p?.name!==name || typeof args!=='object' || Array.isArray(args) || Object.keys(args).length ||
       d?.mode!=='webhook' || typeof d.url!=='string' || d.url.length>4096) return bad();
    try {endpoint(d.url);} catch {return bad();}
    const sub=idFor(d.url);
    if(method==='events/unsubscribe') {
      pending.delete(sub);
      save(active().filter(s=>s.id!==sub));
      return ok({});
    }
    const ttl=p.ttlMs??86400000;
    if(!Number.isSafeInteger(ttl)||ttl<=0||typeof d.secret!=='string'||!/^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/.test(d.secret)) return bad();
    const bytes=Buffer.from(d.secret.slice(6),'base64');
    if(bytes.length<24||bytes.length>64||bytes.toString('base64')!==d.secret.slice(6)) return bad();
    const s={id:sub,url:d.url,secret:d.secret};
    const old=active().find(r=>r.id===sub);
    if(pending.has(sub)||pending.size>=4) return fail(-32603,'Busy');
    if(old && old.secret===s.secret && old.verified>Date.now()-300000) s.verified=old.verified;
    else {
      const challenge=randomBytes(32).toString('hex');
      pending.set(sub,challenge);
      try {
        const {status,raw}=await send(s,{type:'verification',challenge});
        const echo=JSON.parse(raw).challenge;
        if(status<200||status>=300||typeof echo!=='string'||!timingSafeEqual(Buffer.from(echo),Buffer.from(challenge))||
           pending.get(sub)!==challenge) throw Error();
        s.verified=Date.now();
      } catch {return fail(-32015,'CallbackEndpointError','challenge_failed');}
      finally {if(pending.get(sub)===challenge) pending.delete(sub);}
    }
    const rows=active().filter(r=>r.id!==sub);
    if(rows.length>=4) return fail(-32603,'Subscription limit');
    s.until=Date.now()+Math.min(ttl,86400000);
    save([...rows,s]);
    return ok({id:sub,refreshBefore:new Date(s.until).toISOString(),cursor:null,truncated:false});
  }
  async function notify(count, eventId = randomUUID()) {
    const payload={eventId,name,timestamp:new Date().toISOString(),data:{count},cursor:null};
    await Promise.all(active().map(async s=>{
      for(const delay of [0,1000,2000]) {
        if(delay) await wait(delay);
        if(!active().some(r=>r.id===s.id && r.secret===s.secret)) return;
        const {status}=await send(s,payload).catch(()=>({status:503}));
        if(status>=200&&status<300) return;
        if(status===410) save(active().filter(r=>r.id!==s.id || r.secret!==s.secret));
        if(status<500 && ![408,429].includes(status)) break;
      }
      console.warn('Doorbell delivery failed');
    }));
  }
  return {rpc,notify};
}
