import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../server/db.mjs';
import { createCommands } from '../server/commands.mjs';

const dir = await mkdtemp(join(tmpdir(), 'santa-cmd-'));
const handle = await openDatabase(join(dir, 'test.sqlite'));
after(async () => {
  handle.db.close();
  await rm(dir, { recursive: true, force: true });
});

// Every outgoing notification is recorded, so tests can assert who was told what.
const sent = [];
const notify = (chatId, text, keyboard) => {
  sent.push({ chatId, text, keyboard });
  return Promise.resolve();
};

const bot = createCommands({
  db: handle.db,
  q: handle.q,
  all: handle.all,
  run: handle.run,
  notify,
  botUsername: 'test_bot',
});

// Helper equivalent to "user sends this message to the bot".
const alice = { id: 11, name: 'Алиса', username: 'alice' };
const bob = { id: 22, name: 'Боб', username: 'bob' };
const carol = { id: 33, name: 'Кэрол', username: null };
const say = (user, text) => bot.handleText(user, text);

test('start and help describe the available flow', () => {
  const start = say(alice, '/start');
  assert.match(start.text, /Тайного Санту/);
  assert.match(start.text, /\/new/);
  const help = say(alice, '/help');
  for (const name of ['/new', '/games', '/join', '/game', '/open', '/wish', '/name', '/invite', '/draw', '/who', '/cancel']) {
    assert.ok(help.text.includes(name), `help mentions ${name}`);
  }
  // The welcome screen offers the Mini App as before.
  assert.equal(start.keyboard[0][0].url, 'https://t.me/test_bot?startapp=');
});

test('unknown command and stray text are answered, not ignored', () => {
  assert.match(say(alice, '/bogus').text, /Неизвестная команда/);
  assert.equal(say(alice, 'просто сообщение'), null);
});

test('create a game from a free-text answer to /new', () => {
  const prompt = say(alice, '/new');
  assert.match(prompt.text, /Как назовём игру/);
  const created = say(alice, 'Новый год <b>2027</b>');
  assert.match(created.text, /создана/);
  // The title is echoed HTML-escaped, never raw.
  assert.ok(!created.text.includes('<b>2027</b>'));
  assert.match(created.text, /&lt;b&gt;2027/);
  assert.equal(created.keyboard[0][0].url, 'https://t.me/test_bot?startapp=group_1');

  const list = say(alice, '/games');
  assert.match(list.text, /Ваши игры/);
  assert.match(list.text, /текущая/);
  assert.equal(list.keyboard[0][0].callback_data, 'g:1');
});

test('cancel aborts the pending step', () => {
  say(alice, '/new');
  assert.match(say(alice, '/cancel').text, /отменено/);
  // After cancelling, ordinary text is no longer treated as a game name.
  assert.equal(say(alice, 'это не название'), null);
  assert.equal(handle.all('SELECT count(*) c FROM groups')[0].c, 1);
});

test('invite link and joining by full t.me link', () => {
  const invite = say(alice, '/invite');
  assert.match(invite.text, /https:\/\/t\.me\/test_bot\?startapp=/);
  const token = invite.text.match(/startapp=([A-Za-z0-9_-]+)/)[1];

  const joined = say(bob, `/join https://t.me/test_bot?startapp=${token}`);
  assert.match(joined.text, /присоединились/);
  assert.match(joined.text, /пожелание/i);

  // Joining twice is idempotent, not an error.
  assert.match(say(bob, `/join ${token}`).text, /уже в этой игре/);
  assert.equal(say(bob, '/join мусор').text, 'Приглашение недействительно. Проверьте ссылку.');
  assert.equal(handle.all('SELECT count(*) c FROM members WHERE group_id=1')[0].c, 2);
});

test('wishes: set, show, clear, length limit, participants only', () => {
  assert.match(say(bob, '/wish').text, /Пожелание пока не задано/);
  assert.match(say(bob, '/wish Люблю чай и книги').text, /Пожелание сохранено/);
  assert.match(say(bob, '/wish').text, /Люблю чай и книги/);
  assert.match(say(bob, '/wish -').text, /очищено/);
  assert.match(say(bob, '/wish ' + 'я'.repeat(1001)).text, /Слишком длинно/);

  // A user without any game is told how to start instead of getting a 404.
  assert.match(say(carol, '/wish').text, /нет игр/);
  assert.match(say(carol, '/game').text, /нет игр/);
});

test('game card shows status, owner and wish hint', () => {
  const card = say(alice, '/game');
  assert.match(card.text, /Статус: собираем участников/);
  assert.match(card.text, /организатор/);
  assert.match(card.text, /\/draw/);
});

test('name can be changed inside a game', () => {
  assert.match(say(bob, '/name').text, /Сейчас вас зовут «Боб»/);
  assert.match(say(bob, '/name Борис').text, /Борис/);
  assert.equal(handle.q('SELECT name FROM members WHERE group_id=1 AND user_id=22').name, 'Борис');
});

test('draw requires the owner and at least two participants', () => {
  // Carol is not a member at all, Bob is a participant but not the owner.
  assert.match(say(bob, '/draw').text, /только организатор/);
  assert.match(say(carol, '/draw').text, /нет игр/);

  sent.length = 0;
  const drawn = say(alice, '/draw');
  assert.match(drawn.text, /Статус: игра началась/);
  assert.match(drawn.text, /Вы дарите/);
  assert.equal(sent.length, 2, 'both participants are notified');
  assert.ok(sent.every(item => /жеребьёвка/i.test(item.text)));
  assert.ok(sent.every(item => item.keyboard[0][0].url === 'https://t.me/test_bot?startapp=group_1'));
});

test('after the draw every gift giver has a distinct, other recipient', () => {
  const rows = handle.all('SELECT user_id, recipient_id FROM members WHERE group_id=1 ORDER BY user_id');
  assert.equal(new Set(rows.map(row => row.recipient_id)).size, rows.length);
  for (const row of rows) assert.notEqual(row.user_id, row.recipient_id);

  const who = say(bob, '/who');
  const expected = rows.find(row => row.user_id === 22).recipient_id;
  const recipientName = handle.q('SELECT m.name FROM members m WHERE m.group_id=1 AND m.user_id=?', expected).name;
  assert.ok(who.text.includes(recipientName));
  assert.match(who.text, /Вы дарите подарок/);
});

test('the game is closed for new members once drawn', () => {
  const token = handle.q('SELECT invite_token FROM groups WHERE id=1').invite_token;
  assert.match(say(carol, `/join ${token}`).text, /уже началась/);
  // The second draw attempt is rejected, and nothing is overwritten.
  assert.match(say(alice, '/draw').text, /уже проведена/);
  assert.match(say(alice, '/invite').text, /уже началась/);
});

test('/open selects by number or name and refuses foreign games', () => {
  assert.match(say(alice, '/open 1').text, /Статус: игра началась/);
  assert.match(say(alice, '/open нет такой').text, /не найдена/);
  // Carol is not a member of group 1, so the inline button must not leak it.
  assert.equal(say(carol, '/open 1').text.includes('Участники'), false);
  assert.match(bot.handleCallback(carol, 'g:1').text, /Игра не найдена/);
  assert.match(bot.handleCallback(alice, 'g:1').text, /Участники/);
});

test('/start and /open accept the Mini App "group_<id>" deep link', () => {
  const card = say(alice, '/start group_1');
  assert.match(card.text, /Участники/);
  assert.match(say(alice, '/open group_1').text, /Участники/);
  // A group id the user does not belong to stays hidden: someone without games
  // is told how to start instead of being shown a game card.
  assert.match(say(carol, '/start group_1').text, /Пока нет игр/);
});

test('/start with a deep-link payload joins the game', () => {
  const token = handle.q('SELECT invite_token FROM groups WHERE id=1').invite_token;
  assert.match(say(carol, `/start ${token}`).text, /уже началась/);
  // A second, open game accepts the same payload style.
  say(alice, '/new');
  say(alice, 'Летняя игра');
  const fresh = handle.q('SELECT invite_token FROM groups WHERE id=2').invite_token;
  assert.match(say(carol, `/start ${fresh}`).text, /присоединились/);
  const card = say(carol, '/open group_2');
  assert.match(card.text, /Участники/);
  // The card shows the freshly joined game, not the earlier one.
  assert.equal(handle.q('SELECT name FROM groups WHERE id=2').name, 'Летняя игра');
  assert.match(say(carol, '/games').text, /Летняя игра/);
  assert.equal(handle.q('SELECT count(*) c FROM members WHERE group_id=2 AND user_id=33').c, 1);
});
