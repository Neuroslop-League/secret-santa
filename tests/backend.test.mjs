import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The whole suite runs against one real server process with a throwaway database,
// so routing, authentication, headers and rate limiting are exercised end to end.
const dir = await mkdtemp(join(tmpdir(), 'santa-'));
const token = '123:TEST';
const port = 23579;
const child = spawn(process.execPath, ['server/index.mjs'], {
  env: {
    ...process.env,
    BOT_TOKEN: token,
    BOT_USERNAME: 'test_bot',
    APP_URL: 'https://example.com',
    BOT_POLLING: 'false',
    PORT: String(port),
    DATABASE_PATH: join(dir, 'test.sqlite'),
    // Keep the limiter reachable inside a single test file.
    API_RATE_LIMIT: '60',
  },
  stdio: 'pipe',
});
let logs = '';
child.stderr.on('data', x => logs += x);
child.stdout.on('data', x => logs += x);
after(async () => {
  child.kill();
  await new Promise(r => child.once('exit', r));
  await rm(dir, { recursive: true, force: true });
});

function auth(id, age = 0) {
  const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000) - age), user: JSON.stringify({ id, first_name: `User ${id}`, username: `user${id}` }) });
  const data = [...p].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${k}=${v}`).join('\n');
  const key = createHmac('sha256', 'WebAppData').update(token).digest();
  p.set('hash', createHmac('sha256', key).update(data).digest('hex'));
  return p.toString();
}
const base = `http://127.0.0.1:${port}`;
async function api(path, id, method = 'GET', data, raw, headers = {}) {
  const r = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'X-Telegram-Init-Data': raw ?? auth(id), 'content-type': 'application/json', ...headers },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  return [r.status, await r.json(), r];
}
for (let i = 0; i < 100; i++) {
  try { await fetch(`${base}/`); break; } catch {
    await new Promise(r => setTimeout(r, 50));
    if (i === 99) throw Error(logs);
  }
}

test('health endpoint keeps its shape and reports runtime state', async () => {
  const response = await fetch(`${base}/healthz`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.status, 'ok');
  // New, additive fields: existing monitors only read "status".
  assert.equal(typeof body.uptime, 'number');
  assert.ok(body.uptime >= 0);
  assert.equal(body.polling, false);
  assert.equal(body.last_poll_at, null);
  // A healthy site must not pretend the bot works: polling off says "off".
  assert.equal(body.bot, 'off');
  assert.equal(body.bot_error, null);
});

test('authentication, membership and private draw', async () => {
  assert.equal((await api('/me', 1, 'GET', undefined, 'invalid'))[0], 401);
  assert.equal((await api('/me', 1, 'GET', undefined, auth(1, 90000)))[0], 401);
  let [status, g] = await api('/groups', 1, 'POST', { name: 'Семья' });
  assert.equal(status, 200);
  const id = g.id;
  const invite = g.invite_token;
  assert.equal(g.invite_url, `https://t.me/test_bot?startapp=${invite}`);
  // New fields are present and default sensibly.
  assert.equal(g.budget, '');
  assert.equal(g.deadline_at, null);
  assert.equal(g.wishes_filled, 0);
  assert.deepEqual(g.exclusions, []);

  assert.equal((await api(`/groups/${id}`, 2))[0], 404);
  assert.equal((await api(`/groups/${id}/draw`, 1, 'POST', {}))[0], 400);
  for (const user of [2, 3]) assert.equal((await api('/groups/join', user, 'POST', { token: invite }))[0], 200);
  assert.equal((await api(`/groups/${id}/draw`, 2, 'POST', {}))[0], 403);
  assert.equal((await api(`/groups/${id}/me`, 2, 'PATCH', { name: 'Аня', wish: 'Книга' }))[0], 200);
  [status, g] = await api(`/groups/${id}/draw`, 1, 'POST', {});
  assert.equal(status, 200);
  assert.equal(g.started, true);
  const views = await Promise.all([1, 2, 3].map(async userId => (await api(`/groups/${g.id}`, userId))[1]));
  assert.equal(new Set(views.map(v => v.recipient.id)).size, 3);
  views.forEach((v, i) => {
    assert.notEqual(v.recipient.id, i + 1);
    assert.ok(!JSON.stringify(v.members).includes('recipient_id'));
  });
  assert.equal((await api(`/groups/${id}/draw`, 1, 'POST', {}))[0], 409);
  assert.equal((await api('/groups/join', 4, 'POST', { token: invite }))[0], 409);
});

test('one user can create multiple independent games', async () => {
  const [, first] = await api('/groups', 99001, 'POST', { name: 'Семья' });
  const [, second] = await api('/groups', 99001, 'POST', { name: 'Друзья' });
  assert.notEqual(first.id, second.id);
  const [status, games] = await api('/groups', 99001);
  assert.equal(status, 200);
  assert.deepEqual(new Set(games.map(game => game.name)), new Set(['Семья', 'Друзья']));
  await api(`/groups/${second.id}/me`, 99001, 'PATCH', { name: 'Другое имя' });
  const [, unchanged] = await api(`/groups/${first.id}`, 99001);
  assert.equal(unchanged.name, 'Семья');
  assert.notEqual(unchanged.members[0].name, 'Другое имя');
});

test('game details: budget and deadline are owner-only and validated', async () => {
  const [, g] = await api('/groups', 10, 'POST', { name: 'Офис' });
  assert.equal((await api(`/groups/${g.id}`, 11, 'PATCH', { budget: '500' }))[0], 404);
  await api('/groups/join', 11, 'POST', { token: g.invite_token });
  assert.equal((await api(`/groups/${g.id}`, 11, 'PATCH', { budget: '500' }))[0], 403);

  const [status, updated] = await api(`/groups/${g.id}`, 10, 'PATCH', { budget: '2000 ₽', deadline_at: 1893456000, name: 'Офис 2' });
  assert.equal(status, 200);
  assert.equal(updated.budget, '2000 ₽');
  assert.equal(updated.deadline_at, 1893456000);
  assert.equal(updated.name, 'Офис 2');
  // Validation failures are 400s and never partially applied.
  assert.equal((await api(`/groups/${g.id}`, 10, 'PATCH', { budget: 'x'.repeat(81) }))[0], 400);
  assert.equal((await api(`/groups/${g.id}`, 10, 'PATCH', { name: '   ' }))[0], 400);
  assert.equal((await api(`/groups/${g.id}`, 10, 'PATCH', { deadline_at: -5 }))[0], 400);
  const [, unchanged] = await api(`/groups/${g.id}`, 10);
  assert.equal(unchanged.budget, '2000 ₽');
});

test('wish progress and reminders for members without a wish', async () => {
  const [, g] = await api('/groups', 20, 'POST', { name: 'Прогресс' });
  await api('/groups/join', 21, 'POST', { token: g.invite_token });
  await api('/groups/join', 22, 'POST', { token: g.invite_token });
  await api(`/groups/${g.id}/me`, 20, 'PATCH', { wish: 'Плед' });
  const [, view] = await api(`/groups/${g.id}`, 20);
  assert.equal(view.wishes_filled, 1);
  assert.equal(view.members.length, 3);

  assert.equal((await api(`/groups/${g.id}/remind`, 21, 'POST', {}))[0], 403);
  const [status, reminded] = await api(`/groups/${g.id}/remind`, 20, 'POST', {});
  assert.equal(status, 200);
  assert.equal(reminded.reminded, 2); // only the two without a wish
});

test('exclusions block a pair and impossible constraints leave the game untouched', async () => {
  const [, g] = await api('/groups', 30, 'POST', { name: 'Пары' });
  await api('/groups/join', 31, 'POST', { token: g.invite_token });
  // Non-owners cannot change exclusions.
  assert.equal((await api(`/groups/${g.id}/exclude`, 31, 'POST', { user_id: 30 }))[0], 403);
  const [status, withPair] = await api(`/groups/${g.id}/exclude`, 30, 'POST', { user_id: 31 });
  assert.equal(status, 200);
  assert.deepEqual(withPair.exclusions, [{ user_id: 30, excluded_user_id: 31 }]);

  // Two players with a mutual ban make any cycle impossible.
  const [drawStatus, drawBody] = await api(`/groups/${g.id}/draw`, 30, 'POST', {});
  assert.equal(drawStatus, 409);
  assert.match(drawBody.error, /Ограничения несовместимы/);
  const [, after] = await api(`/groups/${g.id}`, 30);
  assert.equal(after.started, false, 'no partial draw happened');
  assert.ok(after.members.every(member => member.recipient === undefined));

  // Removing the ban makes the draw possible again.
  await api(`/groups/${g.id}/exclude`, 30, 'POST', { user_id: 31, remove: true });
  const [okStatus] = await api(`/groups/${g.id}/draw`, 30, 'POST', {});
  assert.equal(okStatus, 200);
});

test('leave: ownership hand-over, last member deletes the game, closed after draw', async () => {
  const [, g] = await api('/groups', 40, 'POST', { name: 'Уход' });
  await api('/groups/join', 41, 'POST', { token: g.invite_token });
  await api('/groups/join', 42, 'POST', { token: g.invite_token });

  // The owner leaves: the earliest remaining member inherits the game.
  const [status, afterOwner] = await api(`/groups/${g.id}/leave`, 40, 'POST', {});
  assert.equal(status, 200);
  assert.equal(afterOwner.owner_id, 41);
  assert.equal(afterOwner.members.length, 2);
  assert.equal((await api(`/groups/${g.id}`, 40))[0], 404);

  // Everyone else leaves: the game disappears instead of lingering ownerless.
  assert.equal((await api(`/groups/${g.id}/leave`, 41, 'POST', {}))[0], 200);
  const [lastStatus, lastBody] = await api(`/groups/${g.id}/leave`, 42, 'POST', {});
  assert.equal(lastStatus, 200);
  assert.equal(lastBody.deleted, true);
  assert.equal((await api(`/groups/${g.id}`, 42))[0], 404);

  // After the draw leaving is refused.
  const [, drawn] = await api('/groups', 50, 'POST', { name: 'Закрытая' });
  await api('/groups/join', 51, 'POST', { token: drawn.invite_token });
  await api(`/groups/${drawn.id}/draw`, 50, 'POST', {});
  const [closed] = await api(`/groups/${drawn.id}/leave`, 51, 'POST', {});
  assert.equal(closed, 409);
});

test('kick: owner only, not self, not after the draw', async () => {
  const [, g] = await api('/groups', 60, 'POST', { name: 'Изгнание' });
  await api('/groups/join', 61, 'POST', { token: g.invite_token });
  await api('/groups/join', 62, 'POST', { token: g.invite_token });

  assert.equal((await api(`/groups/${g.id}/kick`, 61, 'POST', { user_id: 62 }))[0], 403);
  assert.equal((await api(`/groups/${g.id}/kick`, 60, 'POST', { user_id: 60 }))[0], 400);
  assert.equal((await api(`/groups/${g.id}/kick`, 60, 'POST', { user_id: 999 }))[0], 404);
  const [status, view] = await api(`/groups/${g.id}/kick`, 60, 'POST', { user_id: 62 });
  assert.equal(status, 200);
  assert.deepEqual(view.members.map(member => member.id).sort(), [60, 61]);
  assert.equal((await api(`/groups/${g.id}`, 62))[0], 404);

  await api(`/groups/${g.id}/draw`, 60, 'POST', {});
  assert.equal((await api(`/groups/${g.id}/kick`, 60, 'POST', { user_id: 61 }))[0], 409);
});

test('redraw: owner only, throttled, keeps everybody gift-giving', async () => {
  const [, g] = await api('/groups', 70, 'POST', { name: 'Пересдача' });
  for (const user of [71, 72, 73]) await api('/groups/join', user, 'POST', { token: g.invite_token });
  assert.equal((await api(`/groups/${g.id}/redraw`, 70, 'POST', {}))[0], 409, 'cannot redraw before the draw');
  await api(`/groups/${g.id}/draw`, 70, 'POST', {});
  assert.equal((await api(`/groups/${g.id}/redraw`, 71, 'POST', {}))[0], 403);
  const [first, body] = await api(`/groups/${g.id}/redraw`, 70, 'POST', {});
  assert.equal(first, 429, 'cooldown applies right after the draw');
  assert.match(body.error, /через \d+ мин/);

  const views = await Promise.all([70, 71, 72, 73].map(async userId => (await api(`/groups/${g.id}`, userId))[1]));
  assert.equal(new Set(views.map(v => v.recipient.id)).size, 4);
  views.forEach((view, index) => assert.notEqual(view.recipient.id, 70 + index));
});

test('static files send security headers, cache validators and 304', async () => {
  const home = await fetch(`${base}/`);
  assert.equal(home.status, 200);
  const csp = home.headers.get('content-security-policy');
  assert.match(csp, /script-src 'self' https:\/\/telegram\.org/);
  assert.match(csp, /style-src 'self' 'unsafe-inline'/);
  assert.equal(home.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');

  const script = await fetch(`${base}/app.js`);
  assert.equal(script.status, 200);
  const etag = script.headers.get('etag');
  assert.ok(etag, 'static assets carry an ETag');
  assert.ok(script.headers.get('last-modified'));
  const cached = await fetch(`${base}/app.js`, { headers: { 'if-none-match': etag } });
  assert.equal(cached.status, 304);
  const byDate = await fetch(`${base}/app.js`, { headers: { 'if-modified-since': script.headers.get('last-modified') } });
  assert.equal(byDate.status, 304);
  assert.equal((await fetch(`${base}/../server/index.mjs`)).status, 404);
});

test('mutating API requests are rate limited with Retry-After', async () => {
  // Read requests stay unlimited, so a monitoring loop is never blocked.
  for (let i = 0; i < 70; i += 1) {
    const [status] = await api('/groups', 90);
    assert.equal(status, 200);
  }
  let limited = null;
  for (let i = 0; i < 70; i += 1) {
    const [status, body, response] = await api('/groups', 90, 'POST', { name: `Игра ${i}` });
    if (status === 429) { limited = { body, response }; break; }
    assert.equal(status, 200);
  }
  assert.ok(limited, 'the 61st mutation is rejected');
  assert.equal(limited.response.headers.get('retry-after'), '60');
  assert.match(limited.body.error, /Слишком много запросов/);
});

test('the API answers in the caller language and remembers the choice', async () => {
  // A detected English profile is stored on first contact.
  const english = auth(60);
  const [status, me] = await api('/me', 60, 'GET', undefined, english);
  assert.equal(status, 200);
  assert.deepEqual(me.languages, ['ru', 'en']);
  assert.equal(me.language, 'ru', 'a profile without language data defaults to Russian');

  let [patched] = await api('/me/language', 60, 'PATCH', { language: 'en' });
  assert.equal(patched, 200);
  // Errors and successful payloads follow the stored language.
  const [, missing] = await api('/groups/999', 60);
  assert.equal(missing.error, 'Game not found');
  assert.equal(missing.code, 'errors.groupNotFound');
  await api('/me/language', 60, 'PATCH', { language: 'ru' });
  const [, back] = await api('/groups/999', 60);
  assert.equal(back.error, 'Группа не найдена');

  // ?lang= overrides the profile for one request only.
  const r = await fetch(`${base}/api/groups/999?lang=en`, { headers: { 'X-Telegram-Init-Data': auth(60) } });
  assert.equal((await r.json()).error, 'Game not found');
  const r2 = await fetch(`${base}/api/groups/999`, { headers: { 'X-Telegram-Init-Data': auth(60) } });
  assert.equal((await r2.json()).error, 'Группа не найдена');

  // An unsupported language and an unauthenticated call are rejected in kind.
  const [badStatus, bad] = await api('/me/language', 60, 'PATCH', { language: 'de' });
  assert.equal(badStatus, 400);
  const [anon] = await api('/me', 60, 'GET', undefined, 'garbage');
  assert.equal(anon, 401);

  // For a user with no stored language, Accept-Language decides.
  const r3 = await fetch(`${base}/api/groups/999`, {
    headers: { 'X-Telegram-Init-Data': auth(61), 'Accept-Language': 'de-DE,en;q=0.8' },
  });
  assert.equal((await r3.json()).error, 'Game not found');
  // Without a usable header the default language is used.
  const r4 = await fetch(`${base}/api/groups/999`, {
    headers: { 'X-Telegram-Init-Data': auth(62), 'Accept-Language': 'de-DE' },
  });
  assert.equal((await r4.json()).error, 'Группа не найдена');
});

test('mini-games are exposed per game and stay empty while none is installed', async () => {
  const [, created] = await api('/groups', 70, 'POST', { name: 'Party' });
  const id = created.id;

  const [listStatus, list] = await api('/minigames', 70);
  assert.equal(listStatus, 200);
  assert.deepEqual(list, { games: [] });

  const [sectionsStatus, sections] = await api(`/groups/${id}/minigames`, 70);
  assert.equal(sectionsStatus, 200);
  assert.deepEqual(sections, { games: [], rounds: [] });

  // Creating a round explains that the engine has no games yet.
  // The user's stored language wins over the header, so ask as an English user.
  await api('/me/language', 70, 'PATCH', { language: 'en' });
  const [createStatus, create] = await api(`/groups/${id}/minigames`, 70, 'POST', { game: 'guess-number' });
  assert.equal(createStatus, 409);
  assert.equal(create.code, 'minigames.createDisabled');
  assert.match(create.error, /no mini-game is installed/);

  // Rounds are scoped to the game: a stranger cannot even list them.
  const [outsiderStatus] = await api(`/groups/${id}/minigames`, 71);
  assert.equal(outsiderStatus, 404);
  // Unknown round ids are a 404, not a crash.
  const [unknownStatus, unknown] = await api(`/groups/${id}/minigames/999`, 70);
  assert.equal(unknownStatus, 404);
  assert.equal(unknown.code, 'minigames.notFound');
  const [wrongStep] = await api(`/groups/${id}/minigames/999/fly`, 70, 'POST', {});
  assert.equal(wrongStep, 404);
});

test('invitations go through the API, and accepting joins the game', async () => {
  // Fresh ids: the rate-limit test above exhausts user 90's mutation budget.
  const [, created] = await api('/groups', 120, 'POST', { name: 'Invites' });
  const id = created.id;
  // The invitee must be known to the bot: create their user row via /api/me.
  await api('/me', 121);

  // A non-member gets "not found" rather than "forbidden": the API never
  // confirms that a game exists to somebody outside it.
  await api('/me', 124);
  const [denied] = await api(`/groups/${id}/invite`, 124, 'POST', { user_id: 122 });
  assert.equal(denied, 404);

  // An unknown id cannot be invited: Telegram would not deliver the message.
  const [unknown, unknownBody] = await api(`/groups/${id}/invite`, 120, 'POST', { user_id: 999999 });
  assert.equal(unknown, 404);
  assert.equal(unknownBody.code, 'errors.inviteeUnknown');

  const [invited] = await api(`/groups/${id}/invite`, 120, 'POST', { user_id: 121 });
  assert.equal(invited, 200);

  // The invitee sees it and joins with one call.
  const [listStatus, list] = await api('/invites', 121);
  assert.equal(listStatus, 200);
  assert.equal(list.invites.length, 1);
  assert.equal(list.invites[0].game_id, id);
  assert.equal(list.invites[0].name, 'Invites');
  assert.equal(list.invites[0].organiser, 'User 120');

  const [accepted, joined] = await api('/invites/accept', 121, 'POST', { game_id: id });
  assert.equal(accepted, 200);
  assert.ok(joined.members.some(member => member.id === 121), 'now a member');
  assert.equal(joined.is_owner, false);

  // The invitation is consumed: accepting again is a 404.
  const [twice, twiceBody] = await api('/invites/accept', 121, 'POST', { game_id: id });
  assert.equal(twice, 404);
  assert.equal(twiceBody.code, 'errors.inviteNotFound');
});

test('declining and listing pending invitations works through the API', async () => {
  const [, created] = await api('/groups', 130, 'POST', { name: 'Decline me' });
  const id = created.id;
  await api('/me', 131);
  await api(`/groups/${id}/invite`, 130, 'POST', { user_id: 131 });

  const [pendingStatus, pending] = await api(`/groups/${id}/invites`, 130);
  assert.equal(pendingStatus, 200);
  assert.deepEqual(pending.invites.map(row => row.user_id), [131]);

  // A non-member cannot read the pending list at all.
  const [forbidden] = await api(`/groups/${id}/invites`, 131);
  assert.equal(forbidden, 404);

  const [declined] = await api('/invites/decline', 131, 'POST', { game_id: id });
  assert.equal(declined, 200);
  const [afterStatus, after] = await api(`/groups/${id}/invites`, 130);
  assert.equal(afterStatus, 200);
  assert.deepEqual(after.invites, []);
  // And the person is still not a member.
  const [gameStatus] = await api(`/groups/${id}`, 131);
  assert.equal(gameStatus, 404);
});

test('avatars are scoped to a game, bounded and removable', async () => {
  const [, group] = await api('/groups', 8801, 'POST', { name: 'Avatars' });
  await api('/groups/join', 8802, 'POST', { token: group.invite_token });
  const path = `/api/groups/${group.id}/me/avatar`;
  const image = Buffer.from('ffd8ffc0000b080001000101011100ffda0008010100003f0001ffd9', 'hex');
  const request = (user, method, bytes, type = 'image/jpeg') => fetch(base + path, { method, headers: { 'X-Telegram-Init-Data': auth(user), 'content-type': type }, body: bytes });
  assert.equal((await request(8803, 'POST', image)).status, 404);
  assert.equal((await request(8801, 'POST', image, 'image/svg+xml')).status, 415);
  assert.equal((await request(8801, 'POST', Buffer.from('<svg></svg>'))).status, 400);
  assert.equal((await request(8801, 'POST', Buffer.alloc(256 * 1024 + 1))).status, 413);
  assert.equal((await api(`/groups/${group.id}/draw`, 8801, 'POST', {}))[0], 200);
  const uploaded = await request(8801, 'POST', image);
  assert.equal(uploaded.status, 200);
  const uploadedView = await uploaded.json();
  assert.equal(uploadedView.recipient.id, 8802);
  assert.ok(uploadedView.members.every(member => !('recipient_id' in member)));
  assert.ok(!('recipient_id' in uploadedView.recipient));
  const [, view] = await api(`/groups/${group.id}`, 8802);
  assert.equal(view.members.find(m => m.id === 8801).has_avatar, true);
  const url = `${base}/api/groups/${group.id}/members/8801/avatar`;
  assert.equal((await fetch(url, { headers: { 'X-Telegram-Init-Data': auth(8803) } })).status, 404);
  const photo = await fetch(url, { headers: { 'X-Telegram-Init-Data': auth(8802) } });
  assert.equal(photo.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await photo.arrayBuffer()), image);
  const deleted = await request(8801, 'DELETE');
  assert.equal(deleted.status, 200);
  const deletedView = await deleted.json();
  assert.equal(deletedView.recipient.id, 8802);
  assert.ok(deletedView.members.every(member => !('recipient_id' in member)));
  assert.ok(!('recipient_id' in deletedView.recipient));
  assert.equal((await fetch(url, { headers: { 'X-Telegram-Init-Data': auth(8802) } })).status, 404);
});

test('group API exposes only the caller’s pending mini-game actions', async () => {
 const [, group] = await api('/groups', 9501, 'POST', { name: 'Pending' });
 await api('/groups/join', 9502, 'POST', { token: group.invite_token });
 const route=`/groups/${group.id}/activities`;
 assert.equal((await api(route,9501,'POST',{action:'taunt_create',to_id:9502}))[0],200);
 const [,sender]=await api(`/groups/${group.id}`,9501);
 const [,receiver]=await api(`/groups/${group.id}`,9502);
 assert.equal(sender.activity_pending.total,0);
 assert.deepEqual(receiver.activity_pending,{riddles:0,taunts:1,fights:0,total:1});
 const [,groups]=await api('/groups',9502);
 assert.equal(groups.find(x=>x.id===group.id).activity_pending.taunts,1);
 assert.equal((await api(`/groups/${group.id}`,9503))[0],404);
 const [,state]=await api(route,9502);
 await api(route,9502,'POST',{action:'taunt_decline',id:state.taunts[0].id});
 const [,updated]=await api(`/groups/${group.id}`,9502);
 assert.equal(updated.activity_pending.total,0);

});
