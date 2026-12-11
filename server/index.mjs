import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { resolve, extname, dirname, join } from 'node:path';
import { statSync, existsSync, openSync, closeSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createLogBuffer, createUpdateRequest, redact } from './admin.mjs';
import { openDatabase } from './db.mjs';
import { createDomain, escapeHtml } from './domain.mjs';
import { createCommands, botCommands } from './commands.mjs';
import { createMiniGames } from './minigames.mjs';
import { createChatbot, parseGroupCommand } from './groupchat.mjs';
import { translator, resolveLocale, translate, LOCALES } from './i18n.mjs';
import { startReminderTimer } from './reminders.mjs';
import { validAvatarJpeg } from './avatar.mjs';
import { createActivities } from './activities.mjs';
import { verifyChatMembership as checkChatMembership } from './chat-membership.mjs';

const token = process.env.BOT_TOKEN;
const appUrl = process.env.APP_URL?.replace(/\/$/, '');
const botUsername = process.env.BOT_USERNAME?.replace(/^@/, '');
const adminChatId = process.env.TELEGRAM_ADMIN_CHAT_ID || '';
if (!token || !appUrl || !botUsername) throw new Error('Set BOT_TOKEN, BOT_USERNAME and APP_URL');
if (!appUrl.startsWith('https://') && process.env.NODE_ENV === 'production') throw new Error('APP_URL must use HTTPS');

const dbPath = process.env.DATABASE_PATH || './data/santa.sqlite';
const dataDir = process.env.DATA_DIR || dirname(resolve(dbPath));
const logs = createLogBuffer();
for (const level of ['warn', 'error']) {
  const original = console[level].bind(console);
  console[level] = (...args) => { (level === 'error' ? logs.error(...args) : logs.add(...args)); original(redact(args.map(String).join(' '))); };
}
const adminIds = (process.env.TELEGRAM_ADMIN_IDS ?? adminChatId).split(',').map(id => id.trim()).filter(id => /^\d+$/.test(id));
const version = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
const requestUpdate = createUpdateRequest(dataDir);
const { db, q, all, run, close: closeDb } = await openDatabase(dbPath);
const domain = createDomain({ db, q, all, run });
const activities = createActivities({ db, q, all, run });
// The mini-game engine is wired up empty on purpose: games are registered here
// once they exist (see docs/ARCHITECTURE.md), and the API surface below already
// works for them.
const minigames = createMiniGames({ db, q, all, run });

// API errors carry a catalogue key so the response can be rendered in the
// caller's language; `message` is the default-language text kept for logs.
const error = (status, code, params) => Object.assign(
  new Error(translate('ru', code, params)),
  { status, code, params },
);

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

const verifyChatMembership = (game, userId) => checkChatMembership(game, userId, { memberOf: domain.memberOf, telegram, error });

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
    // Admin alerts are for the operator, so they stay in Russian.
    if (['draw', 'redraw', 'reminder', 'kick'].includes(meta.label)) alertAdmin('уведомление', err.message);
    throw err;
  });
}

// --- Telegram identity, shared by HTTP and the bot --------------------------
function upsertUser(user) {
  // The first language we see from Telegram becomes the user's default; an
  // explicit choice (/language or the Mini App switch) is never overwritten.
  // Nothing is stored when Telegram sends no language at all, so the request's
  // Accept-Language header can still decide.
  const detected = typeof user.language_code === 'string' && user.language_code
    ? resolveLocale(user.language_code)
    : null;
  run(
    'INSERT INTO users(id,username,first_name,language) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET username=excluded.username,first_name=excluded.first_name',
    user.id, typeof user.username === 'string' ? user.username : null,
    String(user.first_name || 'Участник').slice(0, 128),
    q('SELECT language FROM users WHERE id=?', user.id)?.language || detected,
  );
  return user;
}

function authenticate(raw) {
  if (!raw || raw.length > 8192) throw error(401, 'auth.notFromTelegram');
  const p = new URLSearchParams(raw);
  const hash = p.get('hash');
  if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) throw error(401, 'auth.invalidSignature');
  const entries = [...p.entries()];
  if (new Set(entries.map(([k]) => k)).size !== entries.length) throw error(401, 'auth.duplicateData');
  const check = entries.filter(([k]) => k !== 'hash').sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${k}=${v}`).join('\n');
  const key = createHmac('sha256', 'WebAppData').update(token).digest();
  const expected = createHmac('sha256', key).update(check).digest();
  if (!timingSafeEqual(expected, Buffer.from(hash, 'hex'))) throw error(401, 'auth.invalidSignature');
  const at = Number(p.get('auth_date'));
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(at) || at > now + 30 || now - at > 86400) throw error(401, 'auth.sessionExpired');
  let user;
  try { user = JSON.parse(p.get('user')); } catch { throw error(401, 'auth.invalidUser'); }
  if (!Number.isSafeInteger(user?.id) || user.id <= 0 || typeof user.first_name !== 'string') throw error(401, 'auth.invalidUser');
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
  if (typeof value !== 'string') throw error(400, 'api.invalidData');
  const s = value.trim();
  if ((required && !s) || s.length > max) throw error(400, 'api.length', { min: required ? 1 : 0, max });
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

// The caller's language, most explicit first: ?lang= from the Mini App, the
// language stored for the user, then the Accept-Language header.
function localeFor(req, user) {
  return resolveLocale(
    // An explicit request language always wins, e.g. a language glance link.
    new URL(req.url, 'http://localhost').searchParams.get('lang'),
    user ? domain.localeOf(user.id) : null,
    req.headers['accept-language'],
  );
}

async function handleApi(req, res, path) {
  const u = authenticate(req.headers['x-telegram-init-data']);
  const uid = u.id;
  res.locale = localeFor(req, u);
  if (req.method !== 'GET' && apiRateLimited(uid)) {
    res.setHeader('Retry-After', '60');
    throw error(429, 'api.rateLimited');
  }

  // Images are scoped to a game and served only to authenticated members.
  const avatarMatch = path.match(/^\/api\/groups\/(\d+)\/(?:me\/avatar|members\/(\d+)\/avatar)$/);
  if (avatarMatch) {
    const groupId = Number(avatarMatch[1]);
    try { domain.groupFor(groupId, uid); } catch { throw error(404, 'api.notFound'); }
    const memberId = avatarMatch[2] ? Number(avatarMatch[2]) : uid;
    if (avatarMatch[2] && req.method === 'GET') {
      const row = q('SELECT avatar FROM members WHERE group_id=? AND user_id=?', groupId, memberId);
      if (!row?.avatar) throw error(404, 'api.notFound');
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store', 'Content-Security-Policy': "default-src 'none'; sandbox" });
      return res.end(Buffer.from(row.avatar));
    }
    if (!avatarMatch[2] && req.method === 'DELETE') {
      run('UPDATE members SET avatar=NULL WHERE group_id=? AND user_id=?', groupId, uid);
      return json(res, 200, domain.groupView(domain.groupFor(groupId, uid), uid));
    }
    if (!avatarMatch[2] && req.method === 'POST') {
      if ((req.headers['content-type'] || '').toLowerCase().split(';')[0].trim() !== 'image/jpeg') throw error(415, 'api.avatarFormat');
      const bytes = await new Promise((resolveBody, rejectBody) => {
        const chunks = []; let size = 0, rejected = false;
        req.on('data', chunk => {
          if (rejected) return;
          size += chunk.length;
          if (size > 256 * 1024) {
            rejected = true;
            chunks.length = 0;
            rejectBody(error(413, 'api.payloadTooLarge'));
          } else chunks.push(chunk);
        });
        req.on('end', () => { if (!rejected) resolveBody(Buffer.concat(chunks, size)); });
        req.on('error', rejectBody);
      });
      if (!validAvatarJpeg(bytes)) throw error(400, 'api.avatarInvalid');
      try { domain.groupFor(groupId, uid); } catch { throw error(404, 'api.notFound'); }
      run('UPDATE members SET avatar=? WHERE group_id=? AND user_id=?', bytes, groupId, uid);
      return json(res, 200, domain.groupView(domain.groupFor(groupId, uid), uid));
    }
    throw error(405, 'api.unsupportedMethod');
  }

  let body = {};
  if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)) {
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 16384) throw error(413, 'api.payloadTooLarge');
    }
    try {
      body = JSON.parse(raw || '{}');
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    } catch { throw error(400, 'api.invalidJson'); }
  }
  // Domain and mini-game errors carry a status and a catalogue key; adapt both
  // for the client so the message always matches the caller's language.
  const wrap = fn => {
    try { return fn(); } catch (err) {
      if (err.code) throw error(err.status || 500, err.code, err.params);
      throw error(err.status || 500, 'errors.internal');
    }
  };
  const view = game => ({
    ...domain.groupView(game, uid),
    invite_url: `https://t.me/${botUsername}?startapp=${game.invite_token}`,
  });
  let out;

  const activitiesMatch = path.match(/^\/api\/groups\/(\d+)\/activities$/);
  if (activitiesMatch) {
    const id = Number(activitiesMatch[1]);
    if (req.method === 'GET') out = activities.view(id, uid, res.locale);
    else if (req.method === 'POST') out = activities.act(id, uid, body, res.locale);
    else throw error(405, 'api.unsupportedMethod');
  } else if (path === '/api/me' && req.method === 'GET') {
    out = {
      id: uid,
      username: u.username || null,
      first_name: u.first_name,
      language: domain.localeOf(uid) || resolveLocale(u.language_code),
      languages: LOCALES,
    };
  } else if (path === '/api/me/language' && req.method === 'PATCH') {
    const wanted = string(body.language, 8, true).toLowerCase();
    if (!LOCALES.includes(wanted)) throw error(400, 'api.invalidData');
    domain.setLocale(uid, wanted);
    out = { language: wanted };
  } else if (path === '/api/invites' && req.method === 'GET') {
    // Invitations addressed to me, wherever they were issued.
    out = {
      invites: domain.invitesFor(uid).map(row => ({
        game_id: row.group_id,
        name: row.group_name,
        organiser: row.inviter_name,
        organiser_username: row.inviter_username,
        started: !!row.group_started,
        created_at: row.created_at,
      })),
    };
  } else if (path === '/api/invites/accept' && req.method === 'POST') {
    if (!Number.isSafeInteger(body.game_id)) throw error(400, 'api.invalidData');
    if (!domain.pendingInvite(body.game_id, uid)) throw error(404, 'errors.inviteNotFound');
    await verifyChatMembership(domain.findGame(body.game_id), uid);
    const result = wrap(() => domain.acceptInvite(body.game_id, uid, u.first_name.slice(0, 80), { chatMembershipVerified: true }));
    out = view(domain.groupFor(result.game.id, uid));
  } else if (path === '/api/invites/decline' && req.method === 'POST') {
    if (!Number.isSafeInteger(body.game_id)) throw error(400, 'api.invalidData');
    wrap(() => domain.declineInvite(body.game_id, uid));
    out = { declined: true, game_id: body.game_id };
  } else if (path === '/api/minigames' && req.method === 'GET') {
    // What the Mini App can offer; empty until a game module is registered.
    out = { games: minigames.list() };
  } else if (path === '/api/groups' && req.method === 'GET') out = domain.gamesOf(uid).map(view);
  else if (path === '/api/groups' && req.method === 'POST') {
    out = view(wrap(() => domain.createGame(uid, u.first_name.slice(0, 80), string(body.name, 80, true))));
  } else if (path === '/api/groups/join' && req.method === 'POST') {
    const inviteToken = string(body.token, 64, true);
    const targetGame = q('SELECT * FROM groups WHERE invite_token=?', inviteToken);
    if (!targetGame) throw error(404, 'errors.invalidInvite');
    await verifyChatMembership(targetGame, uid);
    const { game } = wrap(() => domain.joinByToken(uid, u.first_name.slice(0, 80), inviteToken, { chatMembershipVerified: true }));
    out = view(domain.groupFor(game.id, uid));
  } else {
    const m = path.match(/^\/api\/groups\/(\d+)(?:\/(me|draw|redraw|leave|kick|details|remind|exclude|minigames|invite|invites))?(?:\/(\d+)(?:\/(join|start|finish|act))?)?$/);
    if (!m) throw error(404, 'api.notFound');
    const id = Number(m[1]);
    const game = wrap(() => domain.groupFor(id, uid));
    const action = m[2];
    const roundId = m[3] ? Number(m[3]) : null;
    const step = m[4];

    // --- Mini-game rounds: always scoped to this game and its members.
    if (action === 'minigames' && roundId !== null) {
      if (wrap(() => minigames.groupForRound(roundId, uid)) !== id) throw error(404, 'minigames.notFound');
      if (!step && req.method === 'GET') out = minigames.roundView(roundId, uid);
      else if (step === 'join' && req.method === 'POST') out = minigames.joinRound(roundId, uid);
      else if (step === 'start' && req.method === 'POST') out = minigames.startRound(roundId, uid);
      else if (step === 'finish' && req.method === 'POST') out = minigames.finishRound(roundId, uid);
      else if (step === 'act' && req.method === 'POST') {
        out = wrap(() => minigames.act(roundId, uid, string(body.action, 32, true), body.input ?? {}));
      } else throw error(405, 'api.unsupportedMethod');
      return json(res, 200, out);
    }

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
      if (!Number.isSafeInteger(body.user_id)) throw error(400, 'api.memberIdRequired');
      wrap(() => domain.kick(id, uid, body.user_id, { notify }));
      out = view(domain.groupFor(id, uid));
    } else if (action === 'exclude' && req.method === 'POST') {
      if (!Number.isSafeInteger(body.user_id)) throw error(400, 'api.memberIdRequired');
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
        if (game.owner_id !== uid) throw error(403, 'api.remindOwnerOnly');
        if (game.started) throw error(409, 'api.remindStarted');
      });
      const missing = domain.membersOf(id).filter(member => !member.wish.trim());
      for (const member of missing) {
        // Each member is reminded in their own language, not the organiser's.
        notify(member.id, translate(domain.localeOf(member.id) || res.locale, 'notifications.reminderApp', {
          name: escapeHtml(game.name),
        })).catch(() => {});
      }
      out = { ...view(domain.groupFor(id, uid)), reminded: missing.length };
    } else if (action === 'invites' && req.method === 'GET') {
      // Pending invitations for this game, with names to show in the app.
      wrap(() => { if (game.owner_id !== uid) throw error(403, 'errors.ownerOnly'); });
      out = {
        game_id: id,
        invites: domain.all(
          'SELECT i.invitee_id, u.first_name, u.username FROM invites i JOIN users u ON u.id=i.invitee_id WHERE i.group_id=? ORDER BY i.created_at',
          id,
        ).map(row => ({ user_id: row.invitee_id, name: row.first_name, username: row.username })),
      };
    } else if (action === 'invite' && req.method === 'POST') {
      // The organiser names a person; they join only after accepting.
      if (!Number.isSafeInteger(body.user_id)) throw error(400, 'api.memberIdRequired');
      wrap(() => domain.inviteMember(id, uid, body.user_id));
      out = view(domain.groupFor(id, uid));
    } else if (action === 'minigames' && req.method === 'GET') {
      // Rounds are local to this game and visible only to its members.
      out = { games: minigames.list(), rounds: minigames.roundsOf(id, uid) };
    } else if (action === 'minigames' && req.method === 'POST') {
      out = wrap(() => minigames.createRound(id, uid, {
        game: string(body.game, 32, true),
        settings: body.settings ?? {},
      }));
    } else throw error(405, 'api.unsupportedMethod');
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
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "frame-ancestors https://web.telegram.org https://*.telegram.org",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

// Files whose content never changes without a new name get a cache validator.
const cacheable = new Set(['.js', '.css', '.svg', '.png', '.webp']);

async function serveStatic(req, res, path) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw error(405, 'api.unsupportedMethod');
  const target = resolve(root, `.${decodeURIComponent(path === '/' ? '/index.html' : path)}`);
  if (target !== root && !target.startsWith(root + (process.platform === 'win32' ? '\\' : '/'))) throw error(404, 'api.notFound');
  const info = await stat(target).catch(() => null);
  if (!info || !info.isFile()) throw error(404, 'api.notFound');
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
// bot: 'ok' once getUpdates succeeds, 'error' when Telegram rejects the token,
// 'off' when polling is disabled. Without it a dead token looks like a healthy
// site and nobody notices that the bot never answers.
const health = {
  polling: process.env.BOT_POLLING !== 'false',
  lastPollAt: null,
  bot: process.env.BOT_POLLING !== 'false' ? 'unknown' : 'off',
  botError: null,
};

const server = createServer(async (req, res) => {
  // Language of the current request, filled in by handleApi after auth so the
  // catch-all below can answer in the same language as the successful calls.
  res.locale = undefined;
  try {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (path === '/healthz') {
      // Keeps answering {"status":"ok"} but now also reports runtime state.
      try { q('SELECT 1'); } catch { throw error(503, 'api.dbUnavailable'); }
      return json(res, 200, {
        status: 'ok',
        uptime: Math.floor((Date.now() - startedAt) / 1000),
        polling: health.polling,
        last_poll_at: health.lastPollAt,
        bot: health.bot,
        bot_error: health.botError,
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
    // Errors thrown before authentication still follow the request's language.
    const locale = res.locale || resolveLocale(req.headers['accept-language'], 'ru');
    const message = e.code ? translate(locale, e.code, e.params) : translate(locale, 'errors.internal');
    res.end(JSON.stringify({ error: message, ...(e.code ? { code: e.code } : {}) }));
  }
});

// The app sits behind nginx and needs nothing but loopback. HOST=0.0.0.0 is
// there for container images, where the proxy is on another interface.
const host = process.env.HOST || '127.0.0.1';
server.listen(Number(process.env.PORT || 3000), host, () => console.log(translate('en', 'server.starting')));

// --- Bot --------------------------------------------------------------------
const updateBusy = () => {
  if (existsSync(join(dataDir, '.update-request'))) return true;
  // Read-only access is enough to test the updater's exclusive flock.
  let fd;
  try {
    fd = openSync('/run/secret-santa.lock', 'r');
    return spawnSync('flock', ['-n', '3', 'true'], { stdio: ['ignore', 'ignore', 'ignore', fd] }).status !== 0;
  } catch (err) { return err.code !== 'ENOENT'; }
  finally { if (fd !== undefined) closeSync(fd); }
};
const commands = createCommands({
  domain, botUsername, notify, adminIds, requestUpdate, logs, version, verifyChatMembership,
  adminUpdate: process.env.BOT_ADMIN_UPDATE !== 'false',
  canRestart: () => !updateBusy(),
  restart: () => { if (!updateBusy()) process.exit(0); },
  status: () => ({
    polling: health.polling, last_poll_at: health.lastPollAt, bot: health.bot,
    bot_error: redact(health.botError || '—'),
    db_bytes: (() => { try { return statSync(dbPath).size; } catch { return 0; } })(),
    users: q('SELECT count(*) AS n FROM users').n,
    games: q('SELECT count(*) AS n FROM groups').n,
    members: q('SELECT count(*) AS n FROM members').n,
  }),
});
// Group chats get their own, deliberately narrow command layer.
const chatbot = createChatbot({
  domain,
  botUsername,
  notify,
  localeOf: from => resolveLocale(domain.localeOf(from.id), from.language_code),
  userOf: from => { const user = botUser(from); return { id: user.id, name: user.name }; },
});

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
  upsertUser({
    id: from.id,
    username: typeof from.username === 'string' ? from.username : null,
    first_name: from.first_name || 'Участник',
    language_code: from.language_code,
  });
  return { id: from.id, name: String(from.first_name || 'Участник').slice(0, 80), username: typeof from.username === 'string' ? from.username : null };
}

// The bot answers in the language stored for the user, falling back to the one
// Telegram reports for this profile.
const botLocale = from => resolveLocale(domain.localeOf(from.id), from.language_code);

async function sendResult(chatId, result) {
  if (!result) return;
  await notify(chatId, result.text, result.keyboard, { label: 'reply' });
  if (result.afterSend) result.afterSend();
}

async function handleUpdate(update) {
  if (update.callback_query) {
    const query = update.callback_query;
    if (!query.from) return;
    await telegram('answerCallbackQuery', { callback_query_id: query.id }).catch(() => {});
    if (botRateLimited(query.from.id)) {
      await notify(query.from.id, translate(botLocale(query.from), 'api.botRateLimited')).catch(() => {});
      return;
    }
    if (String(query.data || '').startsWith('gc:')) {
      const chat = query.message?.chat;
      if (chat?.type === 'group' || chat?.type === 'supergroup') {
        const result = await chatbot.handleCallback({ from: query.from, chat, data: query.data });
        if (result) await notify(chat.id, result.text, result.keyboard, { label: 'group' });
      }
      return;
    }
    const result = await commands.handleCallback(botUser(query.from), query.data);
    if (result) await sendResult(query.from.id, result);
    return;
  }
  const message = update.message;
  const from = message?.from;
  if (!from || typeof message.text !== 'string') return;
  const chat = message.chat || {};
  const inGroup = chat.type === 'group' || chat.type === 'supergroup';

  const isCommand = message.text.trimStart().startsWith('/');
  if (isCommand && botRateLimited(from.id)) {
    await notify(from.id, translate(botLocale(from), 'api.botCommandRateLimited')).catch(() => {});
    return;
  }

  // Group chats are supported, but only for the things that are safe in public:
  // creating a game, seeing who is in it, inviting and drawing. Recipients,
  // wishes and personal settings are answered in a private chat instead, so a
  // draw never reveals anybody's present to the whole group.
  if (inGroup) {
    const { command, args } = parseGroupCommand(message.text);
    const reply = await chatbot.handle({ command, args, from, chat, text: message.text });
    if (reply) await notify(chat.id, reply.text, reply.keyboard, { label: 'group' }).catch(() => {});
    return;
  }
  if (chat.type !== 'private') return;

  const result = await commands.handleText(botUser(from), message.text);
  if (result) await sendResult(from.id, result);
  else if (!isCommand) await notify(from.id, translate(botLocale(from), 'bot.notUnderstood')).catch(() => {});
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
      if (health.bot !== 'ok') {
        health.bot = 'ok';
        health.botError = null;
        console.log('Бот на связи: getUpdates отвечает Telegram.');
      }
      for (const update of payload.result) {
        offset = update.update_id + 1;
        await handleUpdate(update).catch(e => console.error('Update handling failed:', e.message));
      }
    } catch (e) {
      // A shutdown aborts the long poll on purpose; that is not an error.
      if (!polling || e.name === 'AbortError') break;
      health.bot = 'error';
      health.botError = e.message;
      // Telegram answers 404 Not Found for a token that does not exist and
      // 401 Unauthorized for a revoked one. Neither is fixed by retrying, so
      // both are reported once, with the exact command that replaces the token.
      if (/\b(401|404)\b|Unauthorized|Not Found/i.test(e.message)) {
        health.botError =
          'Telegram не принимает токен (404/401). Возьмите актуальный у @BotFather: ' +
          '/mybots → API Token, затем: sudo secret-santa-token';
        console.error(health.botError);
      } else if (/fetch failed|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONN/i.test(e.message)) {
        health.botError = 'Нет связи с api.telegram.org: ' + e.message;
        console.error(health.botError);
      } else {
        console.error('Telegram polling:', e.message);
      }
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}

if (polling) {
  // Telegram keeps one command menu per language; register both so the menu
  // matches the client's interface language instead of always being Russian.
  // A single transient timeout must not leave one language's menu stale until
  // the next restart, so retry a few times with a short backoff.
  const registerCommands = async (locale, attempts = 4) => {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        await telegram('setMyCommands', {
          commands: botCommands(locale),
          language_code: locale,
        });
        console.log(`Bot commands registered (${locale}): ${botCommands(locale).length}`);
        return;
      } catch (e) {
        if (attempt === attempts) {
          console.error(`setMyCommands (${locale}) failed:`, e.message);
          return;
        }
        await new Promise(resolve => setTimeout(resolve, attempt * 2000));
      }
    }
  };
  for (const locale of LOCALES) registerCommands(locale);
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
  console.log(translate('ru', 'server.shuttingDown', { signal }));
  // Hard limit: never hang systemd's stop timeout.
  const force = setTimeout(() => process.exit(1), 8000);
  force.unref();
  polling = false;
  if (pollAbort) pollAbort.abort();
  if (reminderTimer) clearInterval(reminderTimer);
  await new Promise(resolveClose => server.close(resolveClose));
  try { closeDb(); } catch (e) { console.error('db.close failed:', e.message); }
  console.log(translate('ru', 'server.stopped'));
  process.exit(0);
}
process.on('SIGTERM', () => { shutdown('SIGTERM').catch(() => process.exit(1)); });
process.on('SIGINT', () => { shutdown('SIGINT').catch(() => process.exit(1)); });
