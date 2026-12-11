import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../server/db.mjs';
import { createDomain } from '../server/domain.mjs';
import { createChatbot, parseGroupCommand, GROUP_ALLOWED } from '../server/groupchat.mjs';

// Groups are exercised without Telegram, like the private flow. The point of
// these tests is the privacy rule: in a group the bot shows names and status,
// never a recipient and never a wish.
const dir = await mkdtemp(join(tmpdir(), 'santa-group-'));
const handle = await openDatabase(join(dir, 'test.sqlite'));
const { db, q, all, run } = handle;
const clock = Date.now();
const domain = createDomain({ db, q, all, run, now: () => clock });

after(async () => {
  handle.close();
  await rm(dir, { recursive: true, force: true });
});

const sent = [];
const notify = (chatId, text, keyboard) => {
  sent.push({ chatId, text, keyboard });
  return Promise.resolve();
};

const users = new Map();
function actor(id, name, username) {
  run('INSERT INTO users(id,username,first_name) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET username=excluded.username', id, username ?? null, name);
  const user = { id, name, username: username ?? null };
  users.set(id, user);
  return user;
}

const bot = createChatbot({
  domain,
  botUsername: 'test_bot',
  notify,
  localeOf: from => users.get(from.id)?.language ?? null,
  userOf: from => users.get(from.id),
});

let chatSeq = -100500;
const newChat = title => ({ id: (chatSeq -= 1), title });
const send = (from, text, chat) => {
  const { command, args } = parseGroupCommand(text);
  return bot.handle({ command, args, from, chat, text });
};

const owner = actor(1011, 'Алиса', 'alice');
const guest = actor(1022, 'Боб', 'bob');
const outsider = actor(1033, 'Ева', 'eve');

const CHAT = newChat('Друзья');
// Everything that mentions privacy is stripped before checking for leaks: the
// hint itself uses the words "recipient" and "wishes".
const cardBody = text => text.split('\n').filter(line => !/Получатель и пожелания/.test(line)).join('\n');

test('the command parser strips the bot suffix groups append', () => {
  assert.deepEqual(parseGroupCommand('/new@test_bot Друзья'), { command: 'new', args: ['Друзья'] });
  assert.deepEqual(parseGroupCommand('/game'), { command: 'game', args: [] });
  assert.deepEqual(parseGroupCommand('привет'), { command: '', args: [] });
  assert.deepEqual(parseGroupCommand(''), { command: '', args: [] });
});

test('a game is created in a group and bound to that chat', async () => {
  const reply = await send(owner, '/new <b>Друзья</b>', CHAT);
  assert.match(reply.text, /Друзья/);
  assert.ok(!reply.text.includes('<b>Друзья</b>'), 'the name is escaped');

  const game = domain.gameForChat(CHAT.id);
  assert.ok(game, 'the game is bound to the chat');
  assert.equal(game.chat_title, 'Друзья');
  assert.equal(game.owner_id, owner.id);
});

test('a chat never gets a second game', async () => {
  const chat = newChat('Один к одному');
  await send(owner, '/new Первая', chat);
  const second = await send(owner, '/new Вторая', chat);
  assert.match(second.text, /уже идёт игра/);
  // Only one game is bound to the chat.
  assert.equal(domain.all('SELECT id FROM groups WHERE chat_id=?', chat.id).length, 1);

  // And the domain refuses to bind a second game to the same chat.
  const free = domain.createGame(owner.id, owner.name, 'Свободная');
  assert.throws(() => domain.attachChat(free.id, chat.id, 'Один к одному'), err => err.code === 'errors.chatBusy');
});

test('the group card shows names and status but never a wish or a budget', async () => {
  const game = domain.gameForChat(CHAT.id);
  domain.addMember(game.id, guest.id, guest.name);
  domain.updateProfile(game.id, guest.id, { wish: 'Секретный подарок' });
  domain.updateDetails(game.id, owner.id, { budget: '5000 ₽' });

  const card = await send(owner, '/game', CHAT);
  assert.ok(card.text.includes('Друзья'), 'the game name is shown');
  assert.ok(card.text.includes('Боб'), 'member names are shown');
  assert.match(card.text, /Собираем участников/);

  const body = cardBody(card.text);
  for (const secret of ['Секретный подарок', '5000', '₽']) {
    assert.ok(!body.includes(secret), `the group card leaks ${secret}`);
  }
  assert.ok(/пожелания не показываются/.test(card.text), 'the card explains the rule');
});

test('a drawn game keeps every recipient out of the group', async () => {
  const chat = newChat('После жеребьёвки');
  await send(owner, '/new Тайна', chat);
  const game = domain.gameForChat(chat.id);
  domain.addMember(game.id, guest.id, guest.name);
  domain.addMember(game.id, outsider.id, outsider.name);
  domain.updateProfile(game.id, guest.id, { wish: 'Плед' });
  domain.draw(game.id, owner.id, { notify: () => Promise.resolve() });

  const card = await send(owner, '/game', chat);
  assert.match(card.text, /Жеребьёвка проведена/);
  // Only "who gives to whom" is secret, so the card must not spell out any pair.
  // The card legitimately lists every name, so a leak would be a pair: an arrow
  // or a sentence that says who gives to whom.
  assert.ok(!/[→➜➡]/.test(card.text), 'no pair arrow in the group card');
  assert.ok(!/дарит|получает|gives to|receives from/i.test(cardBody(card.text)), 'no pair sentence either');
  // A wish is still personal.
  assert.ok(!cardBody(card.text).includes('Плед'));
});

test('commands that expose personal data are redirected to the private chat', async () => {
  for (const command of ['/wish', '/who', '/name', '/budget', '/deadline']) {
    const reply = await send(owner, command, CHAT);
    assert.match(reply.text, /личн/i, `${command} should be redirected`);
    assert.ok(reply.text.includes('@test_bot'), 'the pointer names the bot');
  }
  assert.ok(GROUP_ALLOWED.has('game'));
  assert.ok(!GROUP_ALLOWED.has('wish'));
  assert.ok(!GROUP_ALLOWED.has('who'));
});

test('only the organiser may invite, and the invitation is sent privately', async () => {
  const reply = await send(owner, '/invite', CHAT);
  assert.match(reply.text, /t\.me\/test_bot\?startapp=/, 'the join link is posted in the group');
  assert.ok(!reply.text.includes('Секретный подарок'));

  // A plain member cannot invite, and a refusal notifies nobody.
  domain.addMember(domain.gameForChat(CHAT.id).id, guest.id, guest.name);
  sent.length = 0;
  const refused = await send(guest, '/add @eve', CHAT);
  assert.match(refused.text, /организатор/i);
  assert.equal(sent.length, 0);

  // An unknown handle is explained instead of being silently dropped.
  assert.match((await send(owner, '/add @nobody', CHAT)).text, /не знаю|Не наш/i);
});

test('in a fresh chat an invitation reaches only the invitee, never the group', async () => {
  const chat = newChat('Приглашения');
  await send(owner, '/new Приглашения', chat);
  const game = domain.gameForChat(chat.id);
  sent.length = 0;

  const ok = await send(owner, '/add @eve', chat);
  assert.match(ok.text, /приглаш/i);
  assert.equal(sent.length, 1, 'exactly one message is sent');
  assert.equal(sent[0].chatId, outsider.id, 'it goes to the invitee privately');
  assert.deepEqual(sent[0].keyboard[0].map(button => button.callback_data), [`ia:${game.id}`, `id:${game.id}`]);
  assert.ok(!sent.some(message => message.chatId === chat.id), 'the group is not notified');

  // The organiser can list who is pending.
  assert.match((await send(owner, '/invites', chat)).text, /Ева/);
});

test('the draw in a group announces the result without naming any pair', async () => {
  const chat = newChat('Жеребьёвка');
  await send(owner, '/new Розыгрыш', chat);
  const game = domain.gameForChat(chat.id);
  domain.addMember(game.id, guest.id, guest.name);
  domain.addMember(game.id, outsider.id, outsider.name);

  const reply = await send(owner, '/draw', chat);
  assert.match(reply.text, /Жеребьёвка проведена/);
  assert.match(reply.text, /личных сообщениях|приложении/);
  const body = cardBody(reply.text);
  for (const name of ['Алиса', 'Боб', 'Ева']) {
    assert.ok(!body.includes(name), `the draw reply names ${name}`);
  }
  assert.ok(domain.gameForChat(chat.id).started, 'the game is drawn');

  // A second /draw does not reshuffle silently.
  const second = await send(owner, '/draw', chat);
  assert.match(second.text, /уже проведена/);
});

test('a missing game and unknown commands are answered without data', async () => {
  const empty = newChat('Пустой');
  assert.match((await send(owner, '/game', empty)).text, /пока нет игры/);
  assert.match((await send(owner, '/kick @bob', empty)).text, /личн/i);
  assert.equal(await bot.handle({ command: '', args: [], from: owner, chat: empty }), null);
});

test('group redraw uses redraw, respects cooldown and never starts a fresh game', async () => {
  const chat = newChat('Повторная жеребьёвка');
  await send(owner, '/new Перемешивание', chat);
  const game = domain.gameForChat(chat.id);
  domain.addMember(game.id, guest.id, guest.name);
  domain.addMember(game.id, outsider.id, outsider.name);
  const premature = await send(owner, '/redraw', chat);
  assert.ok(premature.text);
  assert.equal(domain.gameForChat(chat.id).started, 0, 'redraw cannot start a game');
  await send(owner, '/draw', chat);
  const before = domain.gameForChat(chat.id).drawn_at;
  const limited = await send(owner, '/redraw', chat);
  assert.ok(limited.text);
  assert.equal(domain.gameForChat(chat.id).drawn_at, before, 'cooldown prevents a redraw');
  run('UPDATE groups SET drawn_at=? WHERE id=?', Math.floor(clock / 1000) - 3600, game.id);
  sent.length = 0;
  const result = await send(owner, '/redraw', chat);
  assert.match(result.text, /Жеребьёвка проведена/);
  assert.equal(domain.gameForChat(chat.id).drawn_at, Math.floor(clock / 1000));
  assert.deepEqual(sent.map(message => message.chatId).sort((a,b) => a-b), [owner.id, guest.id, outsider.id].sort((a,b) => a-b));
  assert.ok(!sent.some(message => message.chatId === chat.id));
});

test('group draw button checks game binding and owner before drawing', async () => {
  const chat = { ...newChat('Кнопка жеребьёвки'), type: 'supergroup' };
  await send(owner, '/new Кнопка', chat);
  const game = domain.gameForChat(chat.id);
  domain.addMember(game.id, guest.id, guest.name);
  const card = await send(owner, '/game', chat);
  const data = card.keyboard[0][0].callback_data;
  assert.equal(data, `gc:draw:${game.id}`);
  const denied = await bot.handleCallback({from:guest, chat, data});
  assert.match(denied.text, /организатор/i);
  assert.equal(domain.gameForChat(chat.id).started, 0);
  const other = { ...newChat('Другая группа'), type: 'group' };
  await send(owner, '/new Другая', other);
  const mismatch = await bot.handleCallback({from:owner, chat:other, data});
  assert.ok(mismatch.text);
  assert.equal(domain.gameForChat(other.id).started, 0);
  assert.equal(await bot.handleCallback({from:owner,chat:{id:owner.id,type:'private'},data}), null);
  const started = await bot.handleCallback({from:owner, chat, data});
  assert.match(started.text, /Жеребьёвка проведена/);
  assert.equal(domain.gameForChat(chat.id).started, 1);
  const repeated = await bot.handleCallback({from:owner, chat, data});
  assert.match(repeated.text, /уже проведена/);
});
