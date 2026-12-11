import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../server/db.mjs';
import { createDomain } from '../server/domain.mjs';
import { createCommands, botCommands } from '../server/commands.mjs';

// Commands are exercised without Telegram: notifications are recorded, users are
// created directly, and the clock is real.
const dir = await mkdtemp(join(tmpdir(), 'santa-cmd-'));
const handle = await openDatabase(join(dir, 'test.sqlite'));
const { db, q, all, run } = handle;
let clock = Date.now();
const domain = createDomain({ db, q, all, run, now: () => clock });

after(async () => {
  handle.close();
  await rm(dir, { recursive: true, force: true });
});

const sent = [];
const notify = (chatId, text, keyboard, meta = {}) => {
  sent.push({ chatId, text, keyboard, meta });
  return Promise.resolve();
};

const bot = createCommands({ domain, botUsername: 'test_bot', notify });

const users = new Map();
function actor(id, name, username) {
  run('INSERT INTO users(id,username,first_name) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET username=excluded.username', id, username ?? null, name);
  const user = { id, name, username: username ?? null };
  users.set(id, user);
  return user;
}
const alice = actor(11, 'Алиса', 'alice');
const bob = actor(22, 'Боб', 'bob');
const carol = actor(33, 'Кэрол', null);
const dave = actor(44, 'Дэйв', 'dave');
const say = (user, text) => bot.handleText(user, text);
const press = (user, data) => bot.handleCallback(user, data);
const game = id => q('SELECT * FROM groups WHERE id=?', id);
const lastNotification = () => sent[sent.length - 1];

test('start and help describe the available flow', () => {
  const start = say(alice, '/start');
  assert.match(start.text, /Тайного Санту/);
  assert.equal(start.keyboard[0][0].callback_data, 'menu:create');
  assert.match(say(alice, '/help').text, /главном меню/);
  assert.match(say(alice, '/bogus').text, /Неизвестная команда/);
  assert.equal(say(alice, 'просто сообщение'), null);
});

test('create a game from a free-text answer to /new, with HTML-safe echo', () => {
  assert.match(say(alice, '/new').text, /Как назовём игру/);
  const created = say(alice, 'Новый год <b>2027</b>');
  assert.match(created.text, /создана/);
  assert.ok(!created.text.includes('<b>2027</b>'), 'user input is escaped');
  assert.match(created.text, /&lt;b&gt;2027/);
  assert.equal(created.keyboard[0][0].url, 'https://t.me/test_bot?startapp=group_1');
  const list = say(alice, '/games');
  assert.match(list.text, /текущая/);
  assert.equal(list.keyboard[0][0].callback_data, 'g:1');
});

test('cancel aborts the pending step', () => {
  say(alice, '/new');
  assert.match(say(alice, '/cancel').text, /отменено/);
  assert.equal(say(alice, 'это не название'), null);
  assert.equal(all('SELECT count(*) c FROM groups')[0].c, 1);
});

test('invite link, joining twice, and a bad token', () => {
  const invite = say(alice, '/invite');
  const token = invite.text.match(/startapp=([A-Za-z0-9_-]+)/)[1];
  assert.match(say(bob, `/join https://t.me/test_bot?startapp=${token}`).text, /присоединились/);
  assert.match(say(bob, `/join ${token}`).text, /уже в этой игре/);
  assert.equal(say(bob, '/join мусор').text, 'Приглашение недействительно. Проверьте ссылку.');
});

test('wishes: set, show, clear, limit; game card shows budget, deadline and progress', () => {
  assert.match(say(bob, '/wish').text, /Пожелание пока не задано/);
  assert.match(say(bob, '/wish Люблю чай и книги').text, /Пожелание сохранено/);
  assert.match(say(bob, '/wish').text, /Люблю чай и книги/);
  assert.match(say(bob, '/wish ' + 'я'.repeat(1001)).text, /не больше 1000/);
  assert.match(say(bob, '/wish -').text, /очищено/);
  assert.match(say(carol, '/wish').text, /нет игр/);

  say(alice, '/budget 2000 ₽');
  say(alice, '/deadline 31.12.2026 18:00');
  say(alice, '/wish Плед');
  const card = say(alice, '/game');
  assert.match(card.text, /Бюджет<\/b>: 2000 ₽/);
  assert.match(card.text, /Дедлайн<\/b>: 31\.12\.2026 18:00 МСК/);
  assert.match(card.text, /Пожелания<\/b>: 1 из 2/);
  assert.ok(card.keyboard.some(row => row[0].callback_data === 'game:1:exclude'), 'owner sees the exclusions button');
});

test('budget and deadline: owner only, validated, Moscow time', () => {
  assert.match(say(bob, '/budget 300').text, /только организатору/);
  assert.match(say(bob, '/deadline 01.01.2027 10:00').text, /только организатору/);
  assert.match(say(alice, '/budget').text, /Бюджет игры: 2000 ₽/);
  assert.match(say(alice, '/deadline').text, /Дедлайн: 31\.12\.2026 18:00 МСК/);
  assert.match(say(alice, '/deadline 32.13.2026 10:00').text, /не существует/);
  assert.match(say(alice, '/deadline завтра').text, /Формат/);
  assert.match(say(alice, '/budget ' + 'x'.repeat(81)).text, /не больше 80/);
  // 31.12.2026 18:00 MSK == 15:00 UTC.
  assert.equal(game(1).deadline_at, Date.UTC(2026, 11, 31, 15, 0) / 1000);
  say(alice, '/deadline -');
  assert.equal(game(1).deadline_at, null);
});

test('remind notifies only members without a wish', () => {
  say(alice, '/budget 1000');
  sent.length = 0;
  const result = say(alice, '/remind');
  assert.match(result.text, /1 из 2/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chatId, bob.id);
  // Bob fills the wish: nothing left to remind about.
  say(bob, '/wish Кружка');
  assert.match(say(alice, '/remind').text, /у всех участников/i);
  assert.match(say(bob, '/remind').text, /только организатору/);
});

test('name can be changed inside a game', () => {
  assert.match(say(bob, '/name').text, /«Боб»/);
  assert.match(say(bob, '/name Борис').text, /Борис/);
  assert.equal(q('SELECT name FROM members WHERE group_id=1 AND user_id=22').name, 'Борис');
});

test('draw notifications escape the game name', () => {
  // A title with Telegram-HTML metacharacters must not break sendMessage.
  say(alice, '/new');
  say(alice, 'Злые <b>символы</b> & "кавычки"');
  const gameId = all('SELECT id FROM groups ORDER BY id DESC')[0].id;
  const pair = actor(55, 'Ева', 'eva');
  say(pair, `/join ${game( gameId ).invite_token}`);
  sent.length = 0;
  const drawn = say(alice, '/draw');
  assert.match(drawn.text, /Статус: игра началась/);
  assert.equal(sent.length, 2, 'both participants get a notification');
  for (const message of sent) {
    assert.ok(message.text.includes('&lt;b&gt;символы&lt;/b&gt;'), 'name is escaped');
    assert.ok(!message.text.includes('<b>символы</b>'), 'no raw tags injected');
    assert.ok(message.text.includes('&amp;'), 'ampersand is escaped');
  }
});

test('draw requires the owner and at least two participants', () => {
  // Back to the first game: later tests created newer ones.
  say(alice, '/open 1');
  say(bob, '/open 1');
  assert.match(say(bob, '/draw').text, /только организатору/);
  assert.match(say(carol, '/draw').text, /нет игр/);
  sent.length = 0;
  assert.match(say(alice, '/draw').text, /Статус: игра началась/);
  assert.equal(sent.length, 2);
  const who = say(bob, '/who');
  assert.match(who.text, /Вы дарите подарок/);
});

test('a drawn game rejects joins and repeated draws', () => {
  say(alice, '/open 1');
  const token = game(1).invite_token;
  assert.match(say(carol, `/join ${token}`).text, /уже началась/);
  assert.match(say(alice, '/draw').text, /уже проведена/);
  assert.match(say(alice, '/invite').text, /уже началась/);
});

test('redraw asks for confirmation, then requires the cooldown', () => {
  say(alice, '/open 1');
  // The first draw just happened, so the button is visible but the cooldown applies.
  assert.match(say(alice, '/redraw').text, /через 10 мин/);
  clock += 10 * 60 * 1000;
  const ask = say(alice, '/redraw');
  assert.match(ask.text, /Перемешать/);
  assert.equal(ask.keyboard[0][0].callback_data, 'rd:1');
  // Confirmation buttons appear on the card for the owner.
  assert.ok(say(alice, '/game').keyboard.some(row => row[0].callback_data === 'game:1:redraw'));
  sent.length = 0;
  assert.match(press(alice, 'rd:1').text, /Статус: игра началась/);
  assert.equal(sent.length, 2, 'everybody is told about the new draw');
  assert.match(lastNotification().text, /перемешана заново/);

  // Within the cooldown a second re-draw is refused without touching the game.
  clock += 60 * 1000;
  assert.match(say(alice, '/redraw').text, /через 9 мин/);
  clock += 10 * 60 * 1000;
  assert.match(say(alice, '/redraw').text, /Перемешать/);
});

test('leave: confirmation button, ownership hand-over, last member deletes', () => {
  say(alice, '/new');
  say(alice, 'Уходим');
  const id = all('SELECT id FROM groups ORDER BY id DESC')[0].id;
  say(bob, `/join ${game(id).invite_token}`);
  say(dave, `/join ${game(id).invite_token}`);

  const ask = say(alice, '/leave');
  assert.match(ask.text, /права перейдут/);
  assert.equal(ask.keyboard[0][0].callback_data, `lv:${id}`);
  assert.match(press(alice, 'no').text, /ничего не меняю/);

  say(alice, '/leave');
  const left = press(alice, `lv:${id}`);
  assert.match(left.text, /покинули/);
  assert.match(left.text, /Организатором стал Боб/);
  assert.equal(game(id).owner_id, bob.id);

  say(bob, '/leave');
  press(bob, `lv:${id}`);
  say(dave, '/leave');
  const last = press(dave, `lv:${id}`);
  assert.match(last.text, /удалена/);
  assert.equal(game(id), undefined);
});

test('leave is refused after the draw', () => {
  // Game 1 was drawn, so the leave button comes back as a domain error.
  say(alice, '/open 1');
  say(alice, '/leave');
  const answer = press(alice, 'lv:1');
  assert.match(answer.text, /покинуть её нельзя|уже началась/);
  assert.equal(memberOfSafe(1, alice.id), true);
});

function memberOfSafe(gameId, userId) {
  return Boolean(q('SELECT 1 FROM members WHERE group_id=? AND user_id=?', gameId, userId));
}

test('/language switches one user without touching anybody else', () => {
  const erin = actor(55, 'Erin', 'erin');
  const frank = actor(66, 'Frank', 'frank');
  // No argument: an explanation plus one button per language.
  const picker = say(erin, '/language');
  assert.match(picker.text, /Язык: \/ru · \/en/);
  assert.deepEqual(picker.keyboard[0].map(button => button.callback_data), ['lang:ru', 'lang:en']);
  assert.match(press(erin, 'lang:en').text, /English/);
  assert.equal(q('SELECT language FROM users WHERE id=?', erin.id).language, 'en');
  // Users who never chose a language have no stored value and fall back to the
  // default when translated, so nobody else's setting changes.
  assert.equal(q('SELECT language FROM users WHERE id=?', frank.id).language, null, 'others are untouched');
  // Back to Russian, now through the argument form.
  assert.match(say(erin, '/language ru').text, /Русский/);
  assert.equal(q('SELECT language FROM users WHERE id=?', erin.id).language, 'ru');
  // The picker advertises /ru and /en, so the shortcuts must work too.
  assert.match(say(erin, '/en').text, /English/);
  assert.equal(q('SELECT language FROM users WHERE id=?', erin.id).language, 'en');
  assert.match(say(erin, '/ru').text, /Русский/);
  assert.equal(q('SELECT language FROM users WHERE id=?', erin.id).language, 'ru');
});

test('the command menu lists /language in both locales', () => {
  for (const locale of ['ru', 'en']) {
    const entry = botCommands(locale).find(command => command.command === 'language');
    assert.ok(entry, `missing /language in the ${locale} menu`);
    assert.ok(entry.description, `empty /language description in ${locale}`);
  }
});

test('an English user gets English replies and English notifications', () => {
  const grace = actor(77, 'Grace', 'grace');
  const heidi = actor(88, 'Heidi', 'heidi');
  say(grace, '/language en');
  say(heidi, '/language en');
  assert.match(say(grace, '/help').text, /main menu/);

  const created = say(grace, '/new');
  assert.match(created.text, /What shall we call the game/);
  const made = say(grace, 'Winter party');
  assert.match(made.text, /Game «Winter party» created/);
  const gameId = made.game;

  assert.match(say(heidi, `/join ${game(gameId).invite_token}`).text, /You joined «Winter party»/);
  assert.match(say(grace, '/game').text, /Budget<\/b>: not set/);
  assert.match(say(heidi, '/budget 1000').text, /Only the organiser/);
  assert.match(say(grace, '/deadline 32.13.2026 10:00').text, /That date does not exist/);
  assert.match(say(grace, '/bogus').text, /Unknown command: \/bogus/);

  sent.length = 0;
  say(grace, '/draw');
  assert.equal(sent.length, 2);
  for (const message of sent) assert.match(message.text, /The draw in «Winter party» is complete!/);
  assert.match(say(heidi, '/who').text, /You are gifting/);
  assert.match(say(heidi, '/wish Люблю чай').text, /Wish saved/);
});

test('a mixed-language game notifies each member in their own language', () => {
  // The draw is created by an English owner with one Russian member.
  const ivan = actor(99, 'Ivan', null);
  const created = say(ivan, '/new');
  assert.match(created.text, /Как назовём игру/);
  const made = say(ivan, 'Новый год');
  const owner = actor(101, 'Olga', 'olga');
  say(owner, `/join ${game(made.game).invite_token}`);
  say(owner, '/language en');
  say(ivan, `/join ${game(made.game).invite_token}`);

  sent.length = 0;
  say(ivan, '/draw');
  const byChat = new Map(sent.map(message => [message.chatId, message.text]));
  assert.match(byChat.get(ivan.id), /Жеребьёвка в игре/);
  assert.match(byChat.get(owner.id), /The draw in/);
  assert.match(byChat.get(ivan.id), /Новый год/);
  assert.match(byChat.get(owner.id), /Новый год/, 'the game name is quoted, not translated');
});

test('/add invites a known person, who joins only after Accept', () => {
  const olga = actor(201, 'Olga', 'olga');
  const petr = actor(202, 'Petr', 'petr');
  say(olga, '/new');
  const made = say(olga, 'Офис');
  const gameId = made.game;

  // Unknown @username: explain instead of failing silently.
  assert.match(say(olga, '/add @nobody').text, /Не нашёл такого человека/);
  // The invitee gets a personal message with Accept / Decline.
  sent.length = 0;
  assert.match(say(olga, '/add @petr').text, /Приглашение отправлено/);
  const invitation = sent.find(message => message.chatId === petr.id);
  assert.ok(invitation, 'the invitee is notified');
  assert.match(invitation.text, /Вас приглашают в игру «Офис»/);
  assert.deepEqual(invitation.keyboard[0].map(button => button.callback_data), [`ia:${gameId}`, `id:${gameId}`]);
  assert.equal(memberOfSafe(gameId, petr.id), false, 'still not a member');

  // The organiser can see who is pending.
  assert.match(say(olga, '/invites').text, /Petr/);

  const joined = press(petr, `ia:${gameId}`);
  assert.match(joined.text, /Вы присоединились к игре «Офис»/);
  assert.equal(memberOfSafe(gameId, petr.id), true);
  // A second press is harmless and explains itself.
  assert.match(press(petr, `ia:${gameId}`).text, /больше недействительно/);
});

test('an invitation can be declined, and only the organiser may invite', () => {
  const rita = actor(203, 'Rita', 'rita');
  const sem = actor(204, 'Sem', 'sem');
  const third = actor(205, 'Third', 'third');
  say(rita, '/new');
  const made = say(rita, 'Двор');
  const gameId = made.game;

  say(rita, `/add @sem`);
  assert.equal(press(sem, `id:${gameId}`).text, 'Приглашение в игру «Двор» отклонено.');
  assert.equal(memberOfSafe(gameId, sem.id), false);
  assert.deepEqual(all('SELECT * FROM invites WHERE group_id=?', gameId), []);

  // A non-owner cannot invite anybody.
  say(third, `/join ${game(gameId).invite_token}`);
  assert.match(say(third, '/add @sem').text, /только организатор/);
  // /add is refused after the draw as well.
  say(rita, '/add @sem');
  press(sem, `ia:${gameId}`);
  say(rita, '/draw');
  assert.match(say(rita, '/add @third').text, /уже началась/);
});

test('button menus navigate, create and join games with confirmations', () => {
  const owner = actor(12001, 'Menu owner');
  const guest = actor(12002, 'Menu guest');
  const buttons = result => result.keyboard.flat().map(b => b.callback_data);
  assert.deepEqual(botCommands('en').map(x => x.command), ['start', 'menu', 'help', 'language']);
  assert.ok(buttons(say(owner, '/menu')).includes('menu:create'));
  assert.ok(!buttons(say(owner, '/start')).includes('adm:main'));
  assert.ok(buttons(press(owner, 'menu:create')).includes('menu:main'));
  const card = say(owner, 'Button game');
  const id = q('SELECT id FROM groups WHERE name=?', 'Button game').id;
  assert.ok(buttons(card).includes(`game:${id}:draw`));
  assert.ok(buttons(press(owner, 'menu:games')).includes(`g:${id}`));
  assert.ok(buttons(press(owner, `g:${id}`)).includes('menu:main'));
  assert.ok(buttons(press(owner, 'menu:main')).includes('menu:games'));
  press(guest, 'menu:join');
  const joined = say(guest, `https://t.me/test_bot?startapp=${game(id).invite_token}`);
  assert.ok(buttons(joined).includes(`game:${id}:leave`));
  assert.match(press(owner, `game:${id}:drawconfirm`).text, /Доступ/);
  assert.equal(game(id).started, 0);
  assert.ok(buttons(press(owner, `game:${id}:draw`)).includes(`game:${id}:drawconfirm`));
  assert.equal(game(id).started, 0);
  assert.ok(buttons(press(guest, `game:${id}:leave`)).includes(`lv:${id}`));
  assert.ok(domain.memberOf(id, guest.id));
  press(guest, `lv:${id}`);
  assert.equal(domain.memberOf(id, guest.id), undefined);
  press(guest, 'menu:join');
  say(guest, game(id).invite_token);
  assert.match(press(guest, `game:${id}:draw`).text, /Доступ/);
  press(owner, `game:${id}:draw`);
  press(owner, `game:${id}:drawconfirm`);
  assert.equal(game(id).started, 1);
  for (const row of press(owner, `g:${id}`).keyboard) {
    for (const item of row) assert.ok(Buffer.byteLength(item.callback_data || '') <= 64);
  }
});

test('admin access, status, update throttling, restart and logs', async () => {
  const { createLogBuffer, createUpdateRequest } = await import('../server/admin.mjs');
  const { existsSync, readFileSync, unlinkSync } = await import('node:fs');
  const admin = actor(13001, 'Admin');
  const outsider = actor(13002, 'Outsider');
  let tick = 1000;
  const requestUpdate = createUpdateRequest(dir, () => tick);
  const logs = createLogBuffer();
  logs.add('123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk initData=secret Authorization:BearerSecret ' + 'x'.repeat(400));
  assert.ok(logs.list()[0].length <= 300);
  assert.ok(!logs.list()[0].includes('ABCDEFGHIJKLMNOPQRSTUVWXYZ'));
  assert.ok(!logs.list()[0].includes('BearerSecret'));
  let restarts = 0;
  const b = createCommands({ domain, adminIds: [admin.id], version: '9.8.7', logs, requestUpdate, restart: () => { restarts++; }, status: () => ({ bot: 'ok', polling: true }) });
  const pressAdmin = data => b.handleCallback(admin, data);
  assert.match(b.handleCallback(outsider, 'adm:status').text, /Доступ/);
  assert.ok(!b.handleText(outsider, '/start').keyboard.flat().some(x => x.callback_data === 'adm:main'));
  assert.match(pressAdmin('adm:status').text, /9\.8\.7[\s\S]*Время работы:[\s\S]*bot: ok/);
  pressAdmin('adm:update');
  assert.match(pressAdmin('adm:confirm-update').text, /запрошено/);
  assert.ok(existsSync(join(dir, '.update-request')));
  assert.equal(readFileSync(join(dir, '.update-request'), 'utf8'), String(admin.id));
  unlinkSync(join(dir, '.update-request'));
  pressAdmin('adm:update');
  assert.match(pressAdmin('adm:confirm-update').text, /слишком частый/);
  pressAdmin('adm:restart');
  const result = pressAdmin('adm:confirm-restart');
  result.afterSend();
  assert.equal(restarts, 1);
  assert.ok(!pressAdmin('adm:confirm-restart').afterSend);
  assert.match(pressAdmin('adm:logs').text, /redacted/);
  for (let i = 0; i < 210; i++) logs.add('entry ' + i);
  assert.equal(logs.list().length, 200);
  pressAdmin('adm:clear');
  assert.equal(logs.list().length, 0);
});
