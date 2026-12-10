import { createHmac, timingSafeEqual, randomBytes, randomInt } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { openDatabase } from './db.mjs';
import { createCommands } from './commands.mjs';

const token = process.env.BOT_TOKEN;
const appUrl = process.env.APP_URL?.replace(/\/$/, '');
const botUsername = process.env.BOT_USERNAME?.replace(/^@/, '');
if (!token || !appUrl || !botUsername) throw new Error('Set BOT_TOKEN, BOT_USERNAME and APP_URL');
if (!appUrl.startsWith('https://') && process.env.NODE_ENV === 'production') throw new Error('APP_URL must use HTTPS');
const dbPath = process.env.DATABASE_PATH || './data/santa.sqlite';
const { db, q, all, run } = await openDatabase(dbPath);
const error = (status, message) => Object.assign(new Error(message), { status });
function authenticate(raw) {
  if (!raw || raw.length > 8192) throw error(401, 'Откройте приложение через Telegram');
  const p = new URLSearchParams(raw); const hash = p.get('hash');
  if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) throw error(401, 'Неверная подпись Telegram');
  const entries = [...p.entries()];
  if (new Set(entries.map(([k]) => k)).size !== entries.length) throw error(401, 'Неверные данные Telegram');
  const check = entries.filter(([k]) => k !== 'hash').sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([k,v]) => `${k}=${v}`).join('\n');
  const key = createHmac('sha256', 'WebAppData').update(token).digest();
  const expected = createHmac('sha256', key).update(check).digest();
  if (!timingSafeEqual(expected, Buffer.from(hash, 'hex'))) throw error(401, 'Неверная подпись Telegram');
  const at = Number(p.get('auth_date')); const now = Math.floor(Date.now()/1000);
  if (!Number.isSafeInteger(at) || at > now + 30 || now - at > 86400) throw error(401, 'Сессия истекла, откройте приложение заново');
  let user; try { user = JSON.parse(p.get('user')); } catch { throw error(401, 'Неверные данные пользователя'); }
  if (!Number.isSafeInteger(user?.id) || user.id <= 0 || typeof user.first_name !== 'string') throw error(401, 'Неверные данные пользователя');
  run('INSERT INTO users(id,username,first_name) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET username=excluded.username,first_name=excluded.first_name', user.id, typeof user.username === 'string' ? user.username : null, user.first_name.slice(0,128));
  return user;
}
function string(value, max, required = false) { if (typeof value !== 'string') throw error(400,'Некорректные данные'); const s=value.trim(); if ((required && !s) || s.length > max) throw error(400,`Допустимая длина: ${required ? '1' : '0'}–${max} символов`); return s; }
function groupFor(id, uid) { const g=q('SELECT g.* FROM groups g JOIN members m ON m.group_id=g.id WHERE g.id=? AND m.user_id=?',id,uid); if (!g) throw error(404,'Группа не найдена'); return g; }
function groupView(g, uid) {
 const members=all('SELECT u.id, u.username, m.name, m.wish FROM members m JOIN users u ON u.id=m.user_id WHERE m.group_id=? ORDER BY m.rowid',g.id);
 const mine=q('SELECT recipient_id FROM members WHERE group_id=? AND user_id=?',g.id,uid);
 const recipient=mine?.recipient_id ? members.find(m=>m.id===mine.recipient_id) : null;
 return { id:g.id, name:g.name, owner_id:g.owner_id, is_owner:g.owner_id===uid, started:!!g.started, invite_token:g.invite_token, invite_url:`https://t.me/${botUsername}?startapp=${g.invite_token}`, members:members.map(({id,username,name,wish})=>({id,username,name,wish})), recipient:recipient || null };
}
async function telegram(method, data) { const res=await fetch(`https://api.telegram.org/bot${token}/${method}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data),signal:AbortSignal.timeout(method === 'getUpdates' ? 35000 : 10000)}); const result=await res.json(); if(!result.ok) throw new Error(`Telegram ${method}: ${result.description}`); return result.result; }
async function handleApi(req,res,path) {
 const u=authenticate(req.headers['x-telegram-init-data']); const uid=u.id;
 let body={}; if (['POST','PATCH'].includes(req.method)) { let raw=''; for await (const chunk of req) { raw+=chunk; if (raw.length>16384) throw error(413,'Запрос слишком большой'); } try { body=JSON.parse(raw || '{}'); if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error(); } catch { throw error(400,'Некорректный JSON'); } }
 let out;
 if (path==='/api/me' && req.method==='GET') out={id:uid,username:u.username || null,first_name:u.first_name};
 else if(path==='/api/groups' && req.method==='GET') out=all('SELECT g.* FROM groups g JOIN members m ON m.group_id=g.id WHERE m.user_id=? ORDER BY g.id DESC',uid).map(g=>groupView(g,uid));
 else if(path==='/api/groups' && req.method==='POST') { const name=string(body.name,80,true), invite=randomBytes(24).toString('base64url'); db.exec('BEGIN IMMEDIATE'); try { const id=Number(run('INSERT INTO groups(name,owner_id,invite_token) VALUES(?,?,?)',name,uid,invite).lastInsertRowid); run('INSERT INTO members(group_id,user_id,name) VALUES(?,?,?)',id,uid,u.first_name.slice(0,80)); db.exec('COMMIT'); out=groupView(groupFor(id,uid),uid); } catch(e){ db.exec('ROLLBACK'); throw e; } }
 else if(path==='/api/groups/join' && req.method==='POST') { const inv=string(body.token,64,true); const g=q('SELECT * FROM groups WHERE invite_token=?',inv); if(!g) throw error(404,'Приглашение недействительно'); if(g.started && !q('SELECT 1 FROM members WHERE group_id=? AND user_id=?',g.id,uid)) throw error(409,'Игра уже началась'); run('INSERT OR IGNORE INTO members(group_id,user_id,name) VALUES(?,?,?)',g.id,uid,u.first_name.slice(0,80)); out=groupView(g,uid); }
 else { const m=path.match(/^\/api\/groups\/(\d+)(?:\/(me|draw))?$/); if(!m) throw error(404,'Не найдено'); const id=Number(m[1]); const g=groupFor(id,uid);
  if (!m[2] && req.method==='GET') out=groupView(g,uid);
  else if(m[2]==='me' && req.method==='PATCH') { const current=q('SELECT name,wish FROM members WHERE group_id=? AND user_id=?',id,uid); const name=body.name === undefined ? current.name : string(body.name,80,true); const wish=body.wish === undefined ? current.wish : string(body.wish,1000); run('UPDATE members SET name=?,wish=? WHERE group_id=? AND user_id=?',name,wish,id,uid); out=groupView(g,uid); }
  else if(m[2]==='draw' && req.method==='POST') { if(g.owner_id!==uid) throw error(403,'Только организатор может начать игру'); if(g.started) throw error(409,'Игра уже началась'); const ids=all('SELECT user_id FROM members WHERE group_id=?',id).map(x=>x.user_id); if(ids.length<2) throw error(400,'Нужно как минимум два участника');
   // A cryptographically shuffled cycle ensures each participant gives and receives exactly once.
   for(let i=ids.length-1;i>0;i--){ const j=randomInt(i+1); [ids[i],ids[j]]=[ids[j],ids[i]]; }
   db.exec('BEGIN IMMEDIATE'); try { const changed=run('UPDATE groups SET started=1 WHERE id=? AND started=0',id); if(changed.changes!==1) throw error(409,'Игра уже началась'); ids.forEach((x,i)=>run('UPDATE members SET recipient_id=? WHERE group_id=? AND user_id=?',ids[(i+1)%ids.length],id,x)); db.exec('COMMIT'); } catch(e){db.exec('ROLLBACK');throw e;}
   out=groupView(groupFor(id,uid),uid); for(const participant of ids) telegram('sendMessage',{chat_id:participant,text:`🎁 Жеребьёвка в группе «${g.name}» состоялась! Откройте приложение, чтобы узнать, кому вы дарите подарок.`,reply_markup:{inline_keyboard:[[{text:'Открыть приложение',url:`https://t.me/${botUsername}?startapp=group_${id}`}]]}}).catch(e=>console.error('Notification failed:',e.message));
  } else throw error(405,'Метод не поддерживается');
 }
 res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}); res.end(JSON.stringify(out));
}
const root=resolve(process.env.STATIC_DIR || './public');
const mime={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon','.webp':'image/webp'};
const server=createServer(async(req,res)=>{ try { const path=new URL(req.url,'http://localhost').pathname;
 // Liveness probe used by systemd/nginx/Docker health checks. It also verifies that SQLite answers.
 if(path==='/healthz') { q('SELECT 1'); res.writeHead(200,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}); return res.end('{"status":"ok"}'); }
 if(path.startsWith('/api/')) return await handleApi(req,res,path); if(req.method!=='GET') throw error(405,'Метод не поддерживается'); const target=resolve(root, `.${decodeURIComponent(path==='/'?'/index.html':path)}`); if(target!==root && !target.startsWith(root+ (process.platform==='win32'?'\\':'/'))) throw error(404,'Не найдено'); const file=await readFile(target); res.writeHead(200,{'Content-Type':mime[extname(target)] || 'application/octet-stream','X-Content-Type-Options':'nosniff'}); res.end(file); } catch(e){ const status=e.status || (e.code==='ENOENT'?404:500); if(status===500) console.error(e); if(!res.headersSent) res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}); res.end(JSON.stringify({error:status===500?'Внутренняя ошибка сервера':e.message})); } });
server.listen(Number(process.env.PORT || 3000),'0.0.0.0',()=>console.log('Secret Santa server started'));

// --- Telegram bot -----------------------------------------------------------
// The bot mirrors the Mini App: the same games, the same rules, the same data,
// but usable from any chat with slash commands. See server/commands.mjs.

// Outgoing notification helper shared with the command handlers.
function notify(chatId, text, keyboard) {
  const reply_markup = keyboard && keyboard.length ? { inline_keyboard: keyboard } : undefined;
  return telegram('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...(reply_markup ? { reply_markup } : {}) });
}

const commands = createCommands({ db, q, all, run, notify, botUsername });

// Menus shown by Telegram when the user types "/".
const BOT_COMMANDS = [
  ['new', 'Создать игру'],
  ['games', 'Мои игры'],
  ['game', 'Текущая игра'],
  ['open', 'Открыть игру'],
  ['join', 'Присоединиться по ссылке'],
  ['invite', 'Ссылка-приглашение'],
  ['wish', 'Пожелание к подарку'],
  ['name', 'Имя в игре'],
  ['draw', 'Провести жеребьёвку'],
  ['who', 'Кому я дарю'],
  ['cancel', 'Отменить действие'],
  ['help', 'Справка'],
].map(([command, description]) => ({ command, description }));

// A single user pressing buttons in a loop should not hammer the Bot API or
// the database. Limit covers commands and button presses alike.
const RATE_LIMIT = { max: Number(process.env.BOT_RATE_LIMIT || 20), windowMs: 60000 };
const rate = new Map();
function rateLimited(userId) {
  const now = Date.now();
  const entry = rate.get(userId);
  if (!entry || now - entry.start > RATE_LIMIT.windowMs) {
    rate.set(userId, { start: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > RATE_LIMIT.max;
}

// Telegram identity -> local user row (the Mini App does the same on first open).
function botUser(from) {
  const name = String(from.first_name || 'Участник').slice(0, 80);
  run('INSERT INTO users(id,username,first_name) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET username=excluded.username,first_name=excluded.first_name',
    from.id, typeof from.username === 'string' ? from.username : null, String(from.first_name || 'Участник').slice(0, 128));
  return { id: from.id, name, username: typeof from.username === 'string' ? from.username : null };
}

async function sendResult(chatId, result) {
  if (!result) return;
  const keyboard = result.keyboard && result.keyboard.length ? { inline_keyboard: result.keyboard } : undefined;
  await telegram('sendMessage', {
    chat_id: chatId, text: result.text, parse_mode: 'HTML', disable_web_page_preview: true,
    ...(keyboard ? { reply_markup: keyboard } : {}),
  });
}

async function handleUpdate(update) {
  if (update.callback_query) {
    const query = update.callback_query;
    if (!query.from) return;
    await telegram('answerCallbackQuery', { callback_query_id: query.id }).catch(() => {});
    if (rateLimited(query.from.id)) {
      await notify(query.from.id, 'Слишком много запросов подряд. Подождите минуту.').catch(() => {});
      return;
    }
    const result = commands.handleCallback(botUser(query.from), query.data);
    if (result) await sendResult(query.from.id, result);
    return;
  }
  const message = update.message;
  const from = message?.from;
  if (!from || typeof message.text !== 'string') return;
  // Games are personal: in groups and channels the bot stays silent so that a
  // recipient is never revealed to the whole chat.
  if (message.chat?.type !== 'private') return;
  const isCommand = message.text.trimStart().startsWith('/');
  if (isCommand && rateLimited(from.id)) {
    await notify(from.id, 'Слишком много команд подряд. Подождите минуту.').catch(() => {});
    return;
  }
  const user = botUser(from);
  const result = commands.handleText(user, message.text);
  if (result) {
    await sendResult(from.id, result);
  } else if (!isCommand) {
    // Unrecognised free text: point at the available commands instead of silence.
    await notify(from.id, 'Не понял сообщение. Список команд: /help').catch(() => {});
  }
}

async function poll() {
  let offset = 0;
  while (true) {
    try {
      const updates = await telegram('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] });
      for (const update of updates) {
        offset = update.update_id + 1;
        // One malformed update must not stop the bot for everyone else.
        await handleUpdate(update).catch(e => console.error('Update handling failed:', e.message));
      }
    } catch (e) {
      console.error('Telegram polling:', e.message);
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}

if (process.env.BOT_POLLING !== 'false') {
  telegram('setMyCommands', { commands: BOT_COMMANDS })
    .then(() => console.log(`Bot commands registered: ${BOT_COMMANDS.length}`))
    .catch(e => console.error('setMyCommands failed:', e.message));
  poll();
}
