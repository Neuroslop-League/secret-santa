import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../server/db.mjs';
import { createDomain } from '../server/domain.mjs';
import { createCommands } from '../server/commands.mjs';
import { verifyChatMembership } from '../server/chat-membership.mjs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';

const makeError = (status, code) => Object.assign(new Error(code), { status, code });
test('Telegram membership statuses are checked and failures deny access', async () => {
  const game = {id: 1, chat_id: -100};
  const options = { memberOf: () => false, telegram: async () => ({status: 'member'}), error: makeError };
  for (const status of ['creator', 'administrator', 'member']) assert.equal(await verifyChatMembership(game, 2, {...options, telegram: async () => ({status})}), true);
  assert.equal(await verifyChatMembership(game, 2, {...options, telegram: async () => ({status:'restricted', is_member:true})}), true);
  for (const member of [{status:'left'}, {status:'kicked'}, {status:'restricted',is_member:false}, null]) await assert.rejects(verifyChatMembership(game, 2, {...options, telegram: async () => member}), {status:403});
  await assert.rejects(verifyChatMembership(game, 2, {...options, telegram: async () => { throw Error('network'); }}), {status:503});
  assert.equal(await verifyChatMembership({id:2,chat_id:null}, 2, {...options, telegram: async () => { throw Error('unused'); }}), true);
});

test('HTTP joins and invitation acceptance use Telegram membership checks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'santa-chat-check-'));
  const dbPath = join(dir, 'test.sqlite'), shim = join(dir, 'shim.mjs'), token = '123:TEST', port = 23761;
  const h = await openDatabase(dbPath);
  for (const id of [1,2,3,4,5]) h.run('INSERT INTO users(id,first_name) VALUES(?,?)', id, `U${id}`);
  const domain = createDomain(h), game = domain.createGame(1, 'U1', 'chat');
  domain.attachChat(game.id, -100, 'chat'); domain.inviteMember(game.id, 1, 4); domain.inviteMember(game.id, 1, 5); h.close();
  await writeFile(shim, `globalThis.fetch=async (url,opts)=>{const u=JSON.parse(opts.body).user_id;if(u===3||u===5)throw Error('offline');return new Response(JSON.stringify({ok:true,result:{status:u===2?'member':'left'}}),{headers:{'content-type':'application/json'}})};`);
  const child = spawn(process.execPath, ['--import', pathToFileURL(shim).href, 'server/index.mjs'], {env:{...process.env,BOT_TOKEN:token,BOT_USERNAME:'test_bot',APP_URL:'https://example.com',BOT_POLLING:'false',PORT:String(port),DATABASE_PATH:dbPath},stdio:'ignore'});
  const auth = id => {const p=new URLSearchParams({auth_date:String(Math.floor(Date.now()/1000)),user:JSON.stringify({id,first_name:`U${id}`})});const check=[...p].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>`${k}=${v}`).join('\n');p.set('hash',createHmac('sha256',createHmac('sha256','WebAppData').update(token).digest()).update(check).digest('hex'));return p.toString();};
  const request = (id,path,body) => fetch(`http://127.0.0.1:${port}/api${path}`,{method:'POST',headers:{'X-Telegram-Init-Data':auth(id),'content-type':'application/json'},body:JSON.stringify(body)});
  try {
    let ready=false; for(let n=0;n<100;n++){try{await fetch(`http://127.0.0.1:${port}/healthz`);ready=true;break;}catch{await new Promise(r=>setTimeout(r,50));}} assert.ok(ready);
    assert.equal((await request(3,'/groups/join',{token:game.invite_token})).status,503);
    assert.equal((await request(4,'/groups/join',{token:game.invite_token})).status,403);
    assert.equal((await request(4,'/invites/accept',{game_id:game.id})).status,403);
    assert.equal((await request(5,'/invites/accept',{game_id:game.id})).status,503);
    assert.equal((await request(2,'/groups/join',{token:game.invite_token})).status,200);
  } finally { child.kill(); await new Promise(resolve=>child.once('exit',resolve)); await rm(dir,{recursive:true,force:true}); }
});

test('join and personal invite refuse unverified chat outsiders, including bot commands', async () => {
  const h = await openDatabase(':memory:');
  try {
    for (const id of [1,2,3,4]) h.run('INSERT INTO users(id,first_name) VALUES(?,?)', id, `U${id}`);
    const domain = createDomain(h), game = domain.createGame(1, 'U1', 'chat');
    domain.attachChat(game.id, -100, 'chat');
    assert.throws(() => domain.joinByToken(2, 'U2', game.invite_token), {code:'errors.notInChat'});
    domain.inviteMember(game.id, 1, 3);
    assert.throws(() => domain.acceptInvite(game.id, 3, 'U3'), {code:'errors.notInChat'});
    const verifier = async (_game,id) => { if (id !== 2) throw makeError(403, 'errors.notInChat'); return true; };
    const bot = createCommands({domain,botUsername:'bot',verifyChatMembership:verifier});
    const denied = await bot.handleText({id:4,name:'U4'}, `/join ${game.invite_token}`);
    assert.match(denied.text,/участники этого чата/i);
    assert.equal(domain.memberOf(game.id,4), undefined);
    const joined = await bot.handleText({id:2,name:'U2'}, `/join ${game.invite_token}`);
    assert.equal(joined.game, game.id);
    assert.ok(domain.memberOf(game.id,2));
    const deniedInvite = await bot.handleCallback({id:3,name:'U3'}, `ia:${game.id}`);
    assert.match(deniedInvite.text,/участники этого чата/i);
    assert.ok(domain.pendingInvite(game.id,3));
    const unavailable = createCommands({domain,botUsername:'bot'});
    const result = await unavailable.handleText({id:3,name:'U3'}, `/join ${game.invite_token}`);
    assert.match(result.text,/не удалось проверить/i);
    assert.equal(domain.memberOf(game.id,3), undefined);
  } finally { h.close(); }
});
