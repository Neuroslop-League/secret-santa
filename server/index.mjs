import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { openDatabase } from './db.mjs';
import { createDomain, escapeHtml } from './domain.mjs';
import { createCommands, BOT_COMMANDS } from './commands.mjs';
import { startReminderTimer } from './reminders.mjs';

const token = process.env.BOT_TOKEN;
const appUrl = process.env.APP_URL?.replace(/\/$/, '');
const botUsername = process.env.BOT_USERNAME?.replace(/^@/, '');
const adminChatId = process.env.TELEGRAM_ADMIN_CHAT_ID || '';
if (!token || !appUrl || !botUsername) throw new Error('Set BOT_TOKEN, BOT_USERNAME and APP_URL');
if (!appUrl.startsWith('https://') && process.env.NODE_ENV === 'production') throw new Error('APP_URL must use HTTPS');

const dbPath = process.env.DATABASE_PATH || './data/santa.sqlite';
const { db, q, all, run, close: closeDb } = await openDatabase(dbPath);
const domain = createDomain({ db, q, all, run });

const error = (status, message) => Object.assign(new Error(message), { status });

// --- Telegram ---------------------------------------------------------------
async function telegram(method, data) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(method === 'getUpdates' ? 35000 : 10000),
  });
  const result = await res.json();
  if (!result.ok) throw new Error(`Telegram ${method}: ${result.description}`);
  return result.result;
}

// Admin alerts are best effort, throttled per topic and never contain secrets.
const alertState = new Map();
function alertAdmin(topic, text) {
  if (!adminChatId) return;
  const now = Date.now();
  const last = alertState.get(topic) || 0;
  if (now - last < 60000) return; // at most one alert per minute per topic
  alertState.set(topic, now);
  telegram('sendMessage', {
    chat_id: adminChatId,
    text: `⚠️ Secret Santa (${topic}):\n${text}`.slice(0, 3900),
    disable_web_page_preview: true,
  }).catch(() => {});
}

// Outgoing notification helper. A failed draw notification is surfaced to the
// admin with an anti-flood window.
function notify(chatId, text, keyboard, meta = {}) {
  return telegram('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    ...(keyboard && keyboard.length ? { reply_markup: { inline_keyboard: keyboard } } : {}),
  }).catch((err) => {
    console.error('Notification failed:', err.message);
    // Only failures that matter for the game reach the admin.
    if (['draw', 'redraw', 'reminder', 'kick'].includes(meta.label)) alertAdmin('уведомление', err.message);
    throw err;
  });
}

// --- Telegram identity, shared by HTTP and the bot --------------------------
function upsertUser(user) {
  run(
    'INSERT INTO users(id,username,first_name) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET username=excluded.username,first_name=excluded.first_name',
    user.id, typeof user.username === 'string' ? user.username : null, String(user.first_name || 'Участник').slice(0, 128),
  );
  return user;
}

function authenticate(raw) {
  if (!raw || raw.length > 8192) throw error(401, 'Откройте приложение через Telegram');
  const p = new URLSearchParams(raw);
  const hash = p.get('hash');
  if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) throw error(401, 'Неверная подпись Telegram');
  const entries = [...p.entries()];
  if (new Set(entries.map(([k]) => k)).size !== entries.length) throw error(401, 'Неверные данные Telegram');
  const check = entries.filter(([k]) => k !== 'hash').sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${k}=${v}`).join('\n');
  const key = createHmac('sha256', 'WebAppData').update(token).digest();
  const expected = createHmac('sha256', key).update(check).digest();
  if (!timingSafeEqual(expected, Buffer.from(hash, 'hex'))) throw error(401, 'Неверная подпись Telegram');
  const at = Number(p.get('auth_date'));
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(at) || at > now + 30 || now - at > 86400) throw error(401, 'Сессия истекла, откройте приложение заново');
  let user;
  try { user = JSON.parse(p.get('user')); } catch { throw error(401, 'Неверные данные пользователя'); }
  if (!Number.isSafeInteger(user?.id) || user.id <= 0 || typeof user.first_name !== 'string') throw error(401, 'Неверные данные пользователя');
  return upsertUser(user);
}

// --- API rate limiting ------------------------------------------------------
// Mutating requests are limited per user; reads are cheap and stay unlimited.
const API_LIMIT = { max: Number(process.env.API_RATE_LIMIT || 60), windowMs: 60000 };
const apiHits = new Map();
function apiRateLimited(userId) {
  const now = Date.now();
  const entry = apiHits.get(userId);
  if (!entry || now - entry.start > API_LIMIT.windowMs) {
    apiHits.set(userId, { start: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > API_LIMIT.max;
}

function string(value, max, required = false) {
  if (typeof value !== 'string') throw error(400, 'Некорректные данные');
  const s = value.trim();
  if ((required && !s) || s.length > max) throw error(400, `Допустимая длина: ${required ? '1' : '0'}–${max} символов`);
  return s;
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(JSON.stringify(body));
}

async function handleApi(req, res, path) {
  const u = authenticate(req.headers['x-telegram-init-data']);
  const uid = u.id;
  if (req.method !== 'GET' && apiRateLimited(uid)) {
    res.setHeader('Retry-After', '60');
    throw error(429, 'Слишком много запросов, попробуйте через минуту');
  }

  let body = {};
  if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)) {
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 16384) throw error(413, 'Запрос слишком большой');
    }
    try {
      body = JSON.parse(raw || '{}');
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    } catch { throw error(400, 'Некорректный JSON'); }
  }
  // Domain errors carry a status already; adapt the message for the client.
  const wrap = fn => {
    try { return fn(); } catch (err) { throw error(err.status || 500, err.message); }
  };
  const view = game => domain.groupView(game, uid);
  let out;

  if (path === '/api/me' && req.method === 'GET') out = { id: uid, username: u.username || null, first_name: u.first_name };
  else if (path === '/api/groups' && req.method === 'GET') out = domain.gamesOf(uid).map(view);
  else if (path === '/api/groups' && req.method === 'POST') {
    out = view(wrap(() => domain.createGame(uid, u.first_name.slice(0, 80), string(body.name, 80, true))));
  } else if (path === '/api/groups/join' && req.method === 'POST') {
    const { game } = wrap(() => domain.joinByToken(uid, u.first_name.slice(0, 80), string(body.token, 64, true)));
    out = view(domain.groupFor(game.id, uid));
  } else {
    const m = path.match(/^\/api\/groups\/(\d+)(?:\/(me|draw|redraw|leave|kick|details|remind|exclude))?$/);
    if (!m) throw error(404, 'Не найдено');
    const id = Number(m[1]);
    const game = wrap(() => domain.groupFor(id, uid));
    const action = m[2];

    if (!action && req.method === 'GET') out = view(game);
    else if (!action && req.method === 'PATCH') {
      out = view(wrap(() => domain.updateDetails(id, uid, {
        ...(body.name === undefined ? {} : { name: string(body.name, 80, true) }),
        ...(body.budget === undefined ? {} : { budget: string(body.budget, 80) }),
        ...(body.deadline_at === undefined ? {} : { deadline_at: body.deadline_at === null ? null : body.deadline_at }),
      })));
    } else if (action === 'me' && req.method === 'PATCH') {
      out = view(wrap(() => domain.updateProfile(id, uid, {
        ...(body.name === undefined ? {} : { name: string(body.name, 80, true) }),
        ...(body.wish === undefined ? {} : { wish: string(body.wish, 1000) }),
      })));
    } else if (action === 'draw' && req.method === 'POST') {
      wrap(() => domain.draw(id, uid, { notify }));
      out = view(domain.groupFor(id, uid));
    } else if (action === 'redraw' && req.method === 'POST') {
      wrap(() => domain.redraw(id, uid, { notify }));
      out = view(domain.groupFor(id, uid));
    } else if (action === 'leave' && req.method === 'POST') {
      const result = wrap(() => domain.leave(id, uid));
      // The last member closes the game: report it without a group body.
      out = result.deleted ? { deleted: true, id } : view(result.game);
    } else if (action === 'kick' && req.method === 'POST') {
      if (!Number.isSafeInteger(body.user_id)) throw error(400, 'Нужен user_id участника');
      wrap(() => domain.kick(id, uid, body.user_id, { notify }));
      out = view(domain.groupFor(id, uid));
    } else if (action === 'exclude' && req.method === 'POST') {
      if (!Number.isSafeInteger(body.user_id)) throw error(400, 'Нужен user_id участника');
      wrap(() => (body.remove ? domain.removeExclusion(id, uid, body.user_id) : domain.addExclusion(id, uid, body.user_id)));
      out = view(domain.groupFor(id, uid));
    } else if (action === 'details' && req.method === 'PATCH') {
      out = view(wrap(() => domain.updateDetails(id, uid, {
        ...(body.name === undefined ? {} : { name: string(body.name, 80, true) }),
        ...(body.budget === undefined ? {} : { budget: string(body.budget, 80) }),
        ...(body.deadline_at === undefined ? {} : { deadline_at: body.deadline_at }),
      })));
    } else if (action === 'remind' && req.method === 'POST') {
      // Owner nags only the members who have not filled a wish yet.
      wrap(() => {
        if (game.owner_id !== uid) throw error(403, 'Напоминать может только организатор');
        if (game.started) throw error(409, 'Игра уже началась');
      });
      const missing = domain.membersOf(id).filter(member => !member.wish.trim());
      for (const member of missing) {
        notify(member.id, `🔔 Напоминание из игры «${escapeHtml(game.name)}»: заполните пожелание к подарку.\n\nЭто можно сделать в приложении или командой /wish`).catch(() => {});
      }
      out = { ...view(domain.groupFor(id, uid)), reminded: missing.length };
    } else throw error(405, 'Метод не поддерживается');
  }
  json(res, 200, out);
}

// --- Static files -----------------------------------------------------------
const root = resolve(process.env.STATIC_DIR || './public');
const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.webp': 'image/webp', '.json': 'application/json; charset=utf-8',
};

// The Mini App loads telegram-web-app.js from telegram.org and uses a few
// inline style attributes, so the policy allows exactly that and nothing else.
const CSP = [
  "default-src 'self'",
  "script-src 'self' https://telegram.org",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors https://web.telegram.org https://*.telegram.org",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

// Files whose content never changes without a new name get a cache validator.
const cacheable = new Set(['.js', '.css', '.svg', '.png', '.webp']);

async function serveStatic(req, res, path) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw error(405, 'Метод не поддерживается');
  const target = resolve(root, `.${decodeURIComponent(path === '/' ? '/index.html' : path)}`);
  if (target !== root && !target.startsWith(root + (process.platform === 'win32' ? '\\' : '/'))) throw error(404, 'Не найдено');
  const info = await stat(target).catch(() => null);
  if (!info || !info.isFile()) throw error(404, 'Не найдено');
  const type = mime[extname(target)] || 'application/octet-stream';
  const etag = `"${createHash('sha1').update(`${info.size}-${info.mtimeMs}`).digest('hex').slice(0, 16)}"`;
  const headers = {
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': CSP,
    'Last-Modified': new Date(info.mtimeMs).toUTCString(),
    ETag: etag,
  };
  if (cacheable.has(extname(target))) headers['Cache-Control'] = 'public, max-age=300, must-revalidate';
  else headers['Cache-Control'] = 'no-cache';
  const fresh = req.headers['if-none-match'] === etag
    || (req.headers['if-modified-since'] && Date.parse(req.headers['if-modified-since']) >= Math.floor(info.mtimeMs / 1000) * 1000);
  if (fresh) {
    res.writeHead(304, headers);
    return res.end();
  }
  const file = await readFile(target);
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : file);
}

// --- Liveness ---------------------------------------------------------------
const startedAt = Date.now();
const health = { polling: process.env.BOT_POLLING !== 'false', lastPollAt: null };

const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (path === '/healthz') {
      // Keeps answering {"status":"ok"} but now also reports runtime state.
      try { q('SELECT 1'); } catch { throw error(503, 'База данных недоступна'); }
      return json(res, 200, {
        status: 'ok',
        uptime: Math.floor((Date.now() - startedAt) / 1000),
        polling: health.polling,
        last_poll_at: health.lastPollAt,
      });
    }
    if (path.startsWith('/api/')) return await handleApi(req, res, path);
    return await serveStatic(req, res, path);
  } catch (e) {
    const status = e.status || (e.code === 'ENOENT' ? 404 : 500);
    if (status >= 500) {
      console.error(e);
      alertAdmin('ошибка 500', `${req.method} ${req.url}\n${e.message}`);
    }
    if (!res.headersSent) {
      const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
      if (status === 429) headers['Retry-After'] = '60';
      res.writeHead(status, headers);
    }
    res.end(JSON.stringify({ error: status === 500 ? 'Внутренняя ошибка сервера' : e.message }));
  }
});

server.listen(Number(process.env.PORT || 3000), '0.0.0.0', () => console.log('Secret Santa server started'));

// --- Bot --------------------------------------------------------------------
const commands = createCommands({ domain, botUsername, notify });

// Bot rate limit (commands and button presses alike).
const BOT_LIMIT = { max: Number(process.env.BOT_RATE_LIMIT || 20), windowMs: 60000 };
const botHits = new Map();
function botRateLimited(userId) {
  const now = Date.now();
  const entry = botHits.get(userId);
  if (!entry || now - entry.start > BOT_LIMIT.windowMs) {
    botHits.set(userId, { start: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > BOT_LIMIT.max;
}

function botUser(from) {
  upsertUser({ id: from.id, username: typeof from.username === 'string' ? from.username : null, first_name: from.first_name || 'Участник' });
  return { id: from.id, name: String(from.first_name || 'Участник').slice(0, 80), username: typeof from.username === 'string' ? from.username : null };
}

async function sendResult(chatId, result) {
  if (!result) return;
  await notify(chatId, result.text, result.keyboard, { label: 'reply' });
}

async function handleUpdate(update) {
  if (update.callback_query) {
    const query = update.callback_query;
    if (!query.from) return;
    await telegram('answerCallbackQuery', { callback_query_id: query.id }).catch(() => {});
    if (botRateLimited(query.from.id)) {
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
  if (isCommand && botRateLimited(from.id)) {
    await notify(from.id, 'Слишком много команд подряд. Подождите минуту.').catch(() => {});
    return;
  }
  const result = commands.handleText(botUser(from), message.text);
  if (result) await sendResult(from.id, result);
  else if (!isCommand) await notify(from.id, 'Не понял сообщение. Список команд: /help').catch(() => {});
}

let polling = process.env.BOT_POLLING !== 'false';
let pollAbort = null;
let shuttingDown = false;

async function poll() {
  let offset = 0;
  while (polling) {
    pollAbort = new AbortController();
    try {
      health.lastPollAt = new Date().toISOString();
      const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ offset, timeout: 25, allowed_updates: ['message', 'callback_query'] }),
        signal: pollAbort.signal,
      });
      const payload = await res.json();
      if (!payload.ok) throw new Error(`Telegram getUpdates: ${payload.description}`);
      for (const update of payload.result) {
        offset = update.update_id + 1;
        await handleUpdate(update).catch(e => console.error('Update handling failed:', e.message));
      }
    } catch (e) {
      // A shutdown aborts the long poll on purpose; that is not an error.
      if (!polling || e.name === 'AbortError') break;
      console.error('Telegram polling:', e.message);
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}

if (polling) {
  telegram('setMyCommands', { commands: BOT_COMMANDS })
    .then(() => console.log(`Bot commands registered: ${BOT_COMMANDS.length}`))
    .catch(e => console.error('setMyCommands failed:', e.message));
  poll();
}

// Deadline reminders: the timer is part of the process, so one instance sends
// them exactly once (marks are stored in SQLite).
const reminderTimer = polling
  ? startReminderTimer({ domain, notify, intervalMs: Number(process.env.REMINDER_INTERVAL_MS || 60000) })
  : null;

// --- Graceful shutdown ------------------------------------------------------
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Получен ${signal}, останавливаюсь...`);
  // Hard limit: never hang systemd's stop timeout.
  const force = setTimeout(() => process.exit(1), 8000);
  force.unref();
  polling = false;
  if (pollAbort) pollAbort.abort();
  if (reminderTimer) clearInterval(reminderTimer);
  await new Promise(resolveClose => server.close(resolveClose));
  try { closeDb(); } catch (e) { console.error('db.close failed:', e.message); }
  console.log('Остановлено.');
  process.exit(0);
}
process.on('SIGTERM', () => { shutdown('SIGTERM').catch(() => process.exit(1)); });
process.on('SIGINT', () => { shutdown('SIGINT').catch(() => process.exit(1)); });
