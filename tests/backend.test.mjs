import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir=await mkdtemp(join(tmpdir(),'santa-'));
const token='123:TEST'; const port=23579;
const child=spawn(process.execPath,['server/index.mjs'],{env:{...process.env,BOT_TOKEN:token,BOT_USERNAME:'test_bot',APP_URL:'https://example.com',BOT_POLLING:'false',PORT:String(port),DATABASE_PATH:join(dir,'test.sqlite')},stdio:'pipe'});
let logs=''; child.stderr.on('data',x=>logs+=x); child.stdout.on('data',x=>logs+=x);
after(async()=>{child.kill(); await new Promise(r=>child.once('exit',r)); await rm(dir,{recursive:true,force:true});});
function auth(id, age=0){ const p=new URLSearchParams({auth_date:String(Math.floor(Date.now()/1000)-age),user:JSON.stringify({id,first_name:`User ${id}`,username:`user${id}`})}); const data=[...p].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>`${k}=${v}`).join('\n'); const key=createHmac('sha256','WebAppData').update(token).digest(); p.set('hash',createHmac('sha256',key).update(data).digest('hex')); return p.toString(); }
async function api(path, id, method='GET', data, raw){const r=await fetch(`http://127.0.0.1:${port}/api${path}`,{method,headers:{'X-Telegram-Init-Data':raw??auth(id),'content-type':'application/json'},body:data===undefined?undefined:JSON.stringify(data)});return [r.status,await r.json()];}
for(let i=0;i<100;i++){try{await fetch(`http://127.0.0.1:${port}/`);break;}catch{await new Promise(r=>setTimeout(r,50));if(i===99)throw Error(logs);}}
test('health endpoint answers without authentication',async()=>{
 const response=await fetch(`http://127.0.0.1:${port}/healthz`);
 assert.equal(response.status,200);
 assert.deepEqual(await response.json(),{status:'ok'});
});
test('authentication, membership and private draw',async()=>{
 assert.equal((await api('/me',1,'GET',undefined,'invalid'))[0],401);
 assert.equal((await api('/me',1,'GET',undefined,auth(1,90000)))[0],401);
 let [status,g]=await api('/groups',1,'POST',{name:'Семья'}); assert.equal(status,200); const id=g.id, invite=g.invite_token;
 assert.equal((await api(`/groups/${id}`,2))[0],404);
 assert.equal((await api(`/groups/${id}/draw`,1,'POST',{}))[0],400);
 for(const user of [2,3]) assert.equal((await api('/groups/join',user,'POST',{token:invite}))[0],200);
 assert.equal((await api(`/groups/${id}/draw`,2,'POST',{}))[0],403);
 assert.equal((await api(`/groups/${id}/me`,2,'PATCH',{name:'Аня',wish:'Книга'}))[0],200);
 [status,g]=await api(`/groups/${id}/draw`,1,'POST',{}); assert.equal(status,200); assert.equal(g.started,true);
 const views=await Promise.all([1,2,3].map(async id=>(await api(`/groups/${g.id}`,id))[1]));
 assert.equal(new Set(views.map(v=>v.recipient.id)).size,3);
 views.forEach((v,i)=>{ assert.notEqual(v.recipient.id,i+1); assert.ok(!JSON.stringify(v.members).includes('recipient_id')); });
 assert.equal((await api(`/groups/${id}/draw`,1,'POST',{}))[0],409);
 assert.equal((await api('/groups/join',4,'POST',{token:invite}))[0],409);
});
