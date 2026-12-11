import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, migrate } from '../server/db.mjs';
import { createDomain } from '../server/domain.mjs';

// Domain-level tests run against an in-memory database with a controllable clock.
async function fresh() {
  const handle = await openDatabase(':memory:');
  const clock = { now: Date.UTC(2026, 11, 1, 12, 0) }; // 01.12.2026 15:00 MSK
  const domain = createDomain({ db: handle.db, q: handle.q, all: handle.all, run: handle.run, now: () => clock.now });
  const user = (id, name, username = null) => {
    handle.run('INSERT OR IGNORE INTO users(id,username,first_name) VALUES(?,?,?)', id, username, name);
    return { id, name, username };
  };
  return { handle, domain, clock, user };
}

test('exclusions are stored once per pair and block the draw', async () => {
  const { handle, domain, user } = await fresh();
  for (const id of [1, 2, 3, 4]) user(id, String(id), `u${id}`);
  const game = domain.createGame(1, 'A', 'Игра');
  for (const id of [2, 3, 4]) domain.addMember(game.id, id, String(id));

  domain.addExclusion(game.id, 1, 2);
  domain.addExclusion(game.id, 1, 2); // idempotent
  const rows = handle.all('SELECT * FROM exclusions WHERE group_id=?', game.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].user_id, 1, 'stored with the smaller id first');
  assert.equal(rows[0].excluded_user_id, 2);

  // With four players a cycle avoiding the banned pair always exists
  // (with three it could not: 1 <-> 2 is then unavoidable).
  domain.draw(game.id, 1, {});
  const rowsAfter = handle.all('SELECT user_id, recipient_id FROM members WHERE group_id=?', game.id);
  const pairs = rowsAfter.map(row => `${row.user_id}:${row.recipient_id}`);
  assert.ok(!pairs.includes('1:2'), 'the banned pair does not gift each other');
  assert.ok(!pairs.includes('2:1'));
  assert.equal(new Set(rowsAfter.map(row => row.recipient_id)).size, 4, 'everyone receives exactly once');
  for (const row of rowsAfter) assert.notEqual(row.user_id, row.recipient_id);
});

test('impossible constraints fail cleanly and change nothing', async () => {
  const { handle, domain, user } = await fresh();
  user(1, 'A'); user(2, 'B');
  const game = domain.createGame(1, 'A', 'Пара');
  domain.addMember(game.id, 2, 'B');
  domain.addExclusion(game.id, 1, 2);

  assert.throws(() => domain.draw(game.id, 1, {}), /Ограничения несовместимы/);
  const after = domain.findGame(game.id);
  assert.equal(after.started, 0, 'the game is untouched');
  assert.equal(after.drawn_at, null);
  assert.deepEqual(
    handle.all('SELECT recipient_id FROM members WHERE group_id=?', game.id).map(row => row.recipient_id),
    [null, null],
  );
});

test('draw notifications escape user text', async () => {
  const { domain, user } = await fresh();
  user(1, 'A'); user(2, 'B');
  const game = domain.createGame(1, 'A', 'Опасный <b> & "название"');
  domain.addMember(game.id, 2, 'B');
  const sent = [];
  domain.draw(game.id, 1, { notify: (chatId, text) => { sent.push(text); return Promise.resolve(); } });
  assert.equal(sent.length, 2);
  for (const text of sent) {
    assert.ok(text.includes('&lt;b&gt;'), 'tag is escaped');
    assert.ok(text.includes('&amp;'), 'ampersand is escaped');
    assert.ok(!text.includes('<b>'), 'no raw tag survives');
  }
});

test('deadline parsing uses Europe/Moscow and rejects impossible dates', async () => {
  const { domain } = await fresh();
  assert.equal(domain.parseDeadline('31.12.2026 18:00'), Date.UTC(2026, 11, 31, 15, 0) / 1000);
  assert.equal(domain.formatDeadline(domain.parseDeadline('31.12.2026 18:00')), '31.12.2026 18:00');
  assert.equal(domain.formatDeadline(domain.parseDeadline('01.01.2027')), '01.01.2027 00:00');
  assert.throws(() => domain.parseDeadline('32.01.2027 10:00'), /не существует/);
  assert.throws(() => domain.parseDeadline('2027-01-01'), /Формат/);
  assert.throws(() => domain.parseDeadline('01.01.2027 25:00'), /не существует/);
});

test('deadline reminders are sent once per stage and never after the draw', async () => {
  const { handle, domain, clock, user } = await fresh();
  user(1, 'A'); user(2, 'B'); user(3, 'C');
  const game = domain.createGame(1, 'A', 'Напоминания');
  domain.addMember(game.id, 2, 'B');
  domain.addMember(game.id, 3, 'C');
  domain.updateDetails(game.id, 1, { deadline_at: Math.floor(clock.now / 1000) + 30 * 3600 });
  // Only B has a wish; A and C are missing it.
  domain.updateProfile(game.id, 2, { wish: 'Книга' });

  const sent = [];
  const notify = (chatId, text, keyboard, meta) => { sent.push({ chatId, meta }); return Promise.resolve(); };

  // 30 hours before the deadline: nothing is due yet.
  assert.equal(domain.runReminders(notify), 0);

  // 23 hours before: the 24-hour reminder goes to everyone without a wish.
  clock.now += 7 * 3600 * 1000;
  assert.equal(domain.runReminders(notify), 2);
  assert.deepEqual(sent.map(item => item.chatId).sort(), [1, 3]);
  assert.ok(sent.every(item => item.meta.label === 'reminder'));

  // Running again in the same stage sends nothing new.
  assert.equal(domain.runReminders(notify), 0);

  // 1 hour before: the 2-hour reminder is a new stage, sent once.
  clock.now += 22 * 3600 * 1000;
  assert.equal(domain.runReminders(notify), 2);
  assert.equal(domain.runReminders(notify), 0);
  assert.equal(handle.all('SELECT count(*) c FROM reminders')[0].c, 4);

  // A member filling the wish afterwards receives no further reminders.
  domain.updateProfile(game.id, 1, { wish: 'Шарф' });
  clock.now += 30 * 60 * 1000;
  assert.equal(domain.runReminders(notify), 0);
});

test('a drawn game never sends reminders, even with an open deadline', async () => {
  const { domain, clock, user } = await fresh();
  user(1, 'A'); user(2, 'B');
  const game = domain.createGame(1, 'A', 'Финиш');
  domain.addMember(game.id, 2, 'B');
  domain.updateDetails(game.id, 1, { deadline_at: Math.floor(clock.now / 1000) + 3600 });
  domain.draw(game.id, 1, {});
  const sent = [];
  assert.equal(domain.runReminders((chatId) => { sent.push(chatId); return Promise.resolve(); }), 0);
  assert.equal(sent.length, 0);
});

test('an existing database is migrated in place without losing data', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'santa-migrate-'));
  const path = join(dir, 'old.sqlite');
  // Old schema, exactly as the first release created it.
  const legacy = new DatabaseSync(path);
  legacy.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
    CREATE TABLE users(id INTEGER PRIMARY KEY, username TEXT, first_name TEXT NOT NULL);
    CREATE TABLE groups(id INTEGER PRIMARY KEY, name TEXT NOT NULL, owner_id INTEGER NOT NULL REFERENCES users(id), invite_token TEXT NOT NULL UNIQUE, started INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE members(group_id INTEGER NOT NULL REFERENCES groups(id), user_id INTEGER NOT NULL REFERENCES users(id), name TEXT NOT NULL, wish TEXT NOT NULL DEFAULT '', recipient_id INTEGER REFERENCES users(id), PRIMARY KEY(group_id,user_id));
    INSERT INTO users(id,username,first_name) VALUES(1,'a','Алиса');
    INSERT INTO groups(id,name,owner_id,invite_token,started) VALUES(1,'Старая игра',1,'tok',0);
    INSERT INTO members(group_id,user_id,name,wish) VALUES(1,1,'Алиса','Плед');`);
  legacy.close();

  const handle = await openDatabase(path);
  const columns = handle.all('PRAGMA table_info(groups)').map(column => column.name);
  for (const name of ['budget', 'deadline_at', 'drawn_at']) assert.ok(columns.includes(name), `groups.${name}`);
  assert.ok(handle.all("SELECT name FROM sqlite_master WHERE type='table'").some(row => row.name === 'exclusions'));
  assert.ok(handle.all("SELECT name FROM sqlite_master WHERE type='table'").some(row => row.name === 'reminders'));
  // Data survived and new columns have their defaults.
  const game = handle.q('SELECT * FROM groups WHERE id=1');
  assert.equal(game.name, 'Старая игра');
  assert.equal(game.budget, '');
  assert.equal(game.deadline_at, null);
  assert.equal(handle.q('SELECT wish FROM members WHERE group_id=1').wish, 'Плед');
  assert.ok(handle.all('PRAGMA table_info(members)').some(column => column.name === 'avatar'));
  assert.equal(handle.q('SELECT avatar FROM members WHERE group_id=1').avatar, null);
  // Re-running the migration is a no-op.
  migrate(handle.db);
  handle.close();
  await rm(dir, { recursive: true, force: true });
});

test('re-draw rotates every participant and respects the cooldown', async () => {
  const { handle, domain, clock, user } = await fresh();
  for (const id of [1, 2, 3, 4]) user(id, String(id));
  const game = domain.createGame(1, '1', 'Пересдача');
  for (const id of [2, 3, 4]) domain.addMember(game.id, id, String(id));
  domain.addExclusion(game.id, 1, 2);
  domain.draw(game.id, 1, {});

  assert.throws(() => domain.redraw(game.id, 1, {}), /через \d+ мин/);
  clock.now += 10 * 60 * 1000 + 1000;
  domain.redraw(game.id, 1, {});

  const rows = handle.all('SELECT user_id, recipient_id FROM members WHERE group_id=? ORDER BY user_id', game.id);
  assert.equal(new Set(rows.map(row => row.recipient_id)).size, rows.length, 'nobody receives twice');
  for (const row of rows) assert.notEqual(row.user_id, row.recipient_id, 'nobody gifts themselves');
  const pairs = rows.map(row => `${row.user_id}:${row.recipient_id}`);
  assert.ok(!pairs.includes('1:2') && !pairs.includes('2:1'), 'exclusion still holds');
});

test('leave and kick keep ownership and exclusions consistent', async () => {
  const { handle, domain, user } = await fresh();
  for (const id of [1, 2, 3]) user(id, String(id));
  const game = domain.createGame(1, '1', 'Состав');
  for (const id of [2, 3]) domain.addMember(game.id, id, String(id));
  domain.addExclusion(game.id, 1, 3);

  const result = domain.leave(game.id, 1);
  assert.equal(result.deleted, false);
  assert.equal(result.owner_id, 2, 'earliest remaining member owns the game');
  assert.equal(handle.all('SELECT count(*) c FROM exclusions')[0].c, 0, 'pair with the leaver is gone');

  domain.kick(game.id, 2, 3, {});
  assert.equal(handle.q('SELECT count(*) c FROM members WHERE group_id=?', game.id).c, 1);
  handle.run('INSERT INTO minigame_rounds(group_id,game,status,state,created_by,created_at) VALUES(?,?,?,?,?,?)',
    game.id, 'test', 'open', '{}', 2, 0);
  const roundId = handle.q('SELECT last_insert_rowid() AS id').id;
  handle.run('INSERT INTO minigame_players(round_id,user_id,score,data,joined_at) VALUES(?,?,?,?,?)',
    roundId, 2, 0, '{}', 0);
  const last = domain.leave(game.id, 2);
  assert.equal(last.deleted, true);
  assert.equal(handle.q('SELECT count(*) c FROM groups WHERE id=?', game.id).c, 0);
  assert.equal(handle.q('SELECT count(*) c FROM minigame_rounds WHERE group_id=?', game.id).c, 0,
    'rounds are removed with the game');
  assert.equal(handle.q('SELECT count(*) c FROM minigame_players WHERE round_id=?', roundId).c, 0);
});

test('notifications follow each recipient language, not the actor language', async () => {
  const { domain, user } = await fresh();
  for (const id of [1, 2]) user(id, String(id), `u${id}`);
  const game = domain.createGame(1, 'A', 'Игра');
  domain.addMember(game.id, 2, 'B');
  // The organiser stays Russian, the second member switches to English.
  domain.setLocale(2, 'en');

  const sent = [];
  const notify = (chatId, text) => { sent.push({ chatId, text }); return Promise.resolve(); };
  domain.draw(game.id, 1, { notify });
  const byUser = new Map(sent.map(message => [message.chatId, message.text]));
  assert.match(byUser.get(1), /Жеребьёвка в игре «Игра» состоялась/);
  assert.match(byUser.get(2), /The draw in «Игра» is complete!/);
  assert.match(byUser.get(2), /\/who/, 'both versions keep the command hint');

  // The same rule applies to deadline reminders. They only go to games that have
  // not been drawn yet, so this uses a second game on the domain's own clock.
  const pending = domain.createGame(1, 'A', 'Вторая игра');
  domain.addMember(pending.id, 2, 'B');
  domain.updateDetails(pending.id, 1, { deadline_at: Math.floor(domain.nowMs() / 1000) + 3600 });
  const reminderSent = [];
  const count = domain.runReminders((chatId, text) => { reminderSent.push({ chatId, text }); return Promise.resolve(); });
  assert.equal(count, 2);
  const reminders = new Map(reminderSent.map(message => [message.chatId, message.text]));
  assert.match(reminders.get(1), /до дедлайна \d+ ч/);
  assert.match(reminders.get(2), /closes in \d+ h/);

  // An unknown language falls back to Russian rather than failing.
  domain.setLocale(2, 'ru');
  assert.equal(domain.localeOf(2), 'ru');
  assert.equal(domain.localeOf(999), null, 'a missing user has no language');
});

test('an invitation becomes membership only after the invitee accepts', async () => {
  const { handle, domain, user } = await fresh();
  for (const id of [1, 2, 3]) user(id, `U${id}`, `u${id}`);
  const game = domain.createGame(1, 'A', 'Игра');

  domain.inviteMember(game.id, 1, 2);
  assert.equal(domain.memberOf(game.id, 2), undefined, 'invited is not a member yet');
  assert.deepEqual(domain.invitesFor(2).map(row => row.group_id), [game.id]);

  const accepted = domain.acceptInvite(game.id, 2, 'U2');
  assert.equal(accepted.joined, true);
  assert.ok(domain.memberOf(game.id, 2), 'accepting makes them a member');
  assert.deepEqual(domain.invitesFor(2), [], 'the invitation is consumed');

  // A consumed invitation cannot be accepted twice.
  assert.throws(() => domain.acceptInvite(game.id, 2, 'U2'), err => err.code === 'errors.inviteNotFound');
  // Declining a foreign invitation is a 404 as well.
  assert.throws(() => domain.declineInvite(game.id, 3), err => err.code === 'errors.inviteNotFound');
  assert.equal(handle.q('SELECT COUNT(*) AS n FROM members WHERE group_id=?', game.id).n, 2);
});

test('invitations are owner-only and refuse duplicates and strangers', async () => {
  const { domain, user } = await fresh();
  for (const id of [1, 2, 3]) user(id, `U${id}`, `u${id}`);
  const game = domain.createGame(1, 'A', 'Игра');
  domain.addMember(game.id, 3, 'U3');

  // Only the organiser may invite.
  assert.throws(() => domain.inviteMember(game.id, 3, 2), err => err.code === 'errors.ownerOnly');
  // Somebody who never opened the bot cannot be invited: Telegram would refuse.
  assert.throws(() => domain.inviteMember(game.id, 1, 999), err => err.code === 'errors.inviteeUnknown');
  // Inviting yourself is pointless and rejected.
  assert.throws(() => domain.inviteMember(game.id, 1, 1), err => err.code === 'errors.inviteSelf');
  // Existing members are not invited again.
  assert.throws(() => domain.inviteMember(game.id, 1, 3), err => err.code === 'errors.alreadyMember');

  // Inviting twice is idempotent rather than an error.
  domain.inviteMember(game.id, 1, 2);
  domain.inviteMember(game.id, 1, 2);
  assert.equal(domain.invitesFor(2).length, 1);

  // Withdrawing removes it.
  domain.withdrawInvite(game.id, 1, 2);
  assert.deepEqual(domain.invitesFor(2), []);
});

test('the draw cancels outstanding invitations and they cannot be accepted later', async () => {
  const { domain, user } = await fresh();
  for (const id of [1, 2, 3]) user(id, `U${id}`, `u${id}`);
  const game = domain.createGame(1, 'A', 'Игра');
  domain.addMember(game.id, 2, 'U2');
  domain.inviteMember(game.id, 1, 3);
  assert.equal(domain.invitesFor(3).length, 1);

  domain.draw(game.id, 1, {});
  assert.deepEqual(domain.invitesFor(3), [], 'the draw clears pending invitations');
  assert.throws(() => domain.acceptInvite(game.id, 3, 'U3'), err => err.code === 'errors.inviteNotFound');
  // And nobody can be invited into a started game.
  assert.throws(() => domain.inviteMember(game.id, 1, 3), err => err.code === 'errors.inviteAfterDraw');
});

test('leaving or being removed drops the invitations a member sent or received', async () => {
  const { domain, user } = await fresh();
  for (const id of [1, 2, 3, 4]) user(id, `U${id}`, `u${id}`);
  const game = domain.createGame(1, 'A', 'Игра');
  domain.addMember(game.id, 2, 'U2');
  domain.inviteMember(game.id, 1, 3);
  domain.inviteMember(game.id, 1, 4);

  domain.kick(game.id, 1, 2); // unrelated member: invitations survive
  assert.equal(domain.invitesFor(3).length, 1);
  domain.leave(game.id, 1); // the organiser leaves: their invitations go
  assert.deepEqual(domain.invitesFor(3), []);
  assert.deepEqual(domain.invitesFor(4), []);
});

test('a game can be bound to a chat and refuses a second, different chat', async () => {
  const { domain, user } = await fresh();
  user(1, 'U1', 'u1');
  const game = domain.createGame(1, 'A', 'Чат-игра');
  assert.equal(game.chat_id ?? null, null);

  domain.attachChat(game.id, -100500, 'Друзья');
  const bound = domain.findGame(game.id);
  assert.equal(Number(bound.chat_id), -100500);
  assert.equal(bound.chat_title, 'Друзья');
  assert.equal(Number(domain.gameForChat(-100500).id), game.id);
  assert.equal(domain.gameForChat(-999), undefined);

  // Binding again to the same chat is harmless, a different chat is an error.
  domain.attachChat(game.id, -100500, 'Друзья');
  assert.throws(() => domain.attachChat(game.id, -777, 'Другие'), err => err.code === 'errors.gameInOtherChat');
});

test('chat-bound games can verify who belongs to the chat', async () => {
  const { domain, user } = await fresh();
  for (const id of [1, 2]) user(id, `U${id}`, `u${id}`);
  const game = domain.createGame(1, 'A', 'Чат');
  domain.attachChat(game.id, -42, 'Чат');

  // Unknown membership (an empty list) is not treated as "nobody": Telegram does
  // not expose the member list, so the check must not block everybody.
  assert.equal(domain.assertChatMember(domain.findGame(game.id), 2, []), true);
  assert.equal(domain.assertChatMember(domain.findGame(game.id), 2, [1, 2]), true);
  assert.throws(
    () => domain.assertChatMember(domain.findGame(game.id), 2, [1]),
    err => err.code === 'errors.notInChat' && err.status === 403,
  );
  // A game without a chat imposes no such restriction.
  const free = domain.createGame(2, 'U2', 'Свободная');
  assert.equal(domain.assertChatMember(free, 2, [1]), true);
});

test('draw accepts independent exchanges when no single cycle is possible',async()=>{
 const {handle,domain,user}=await fresh();for(let i=1;i<=4;i++)user(i,String(i));
 const g=domain.createGame(1,'1','Парные обмены');for(let i=2;i<=4;i++)domain.addMember(g.id,i,String(i));
 for(const target of [3,4])domain.addExclusion(g.id,1,target);
 domain.draw(g.id,1,{});const members=handle.all('SELECT user_id,recipient_id FROM members WHERE group_id=? ORDER BY user_id',g.id);
 assert.deepEqual(members.map(m=>m.recipient_id),[2,1,4,3]);handle.close();
});

test('matching agrees with exhaustive feasibility for all four-person exclusion sets',async()=>{
 const {handle,domain}=await fresh(), ids=[1,2,3,4], pairs=[[1,2],[1,3],[1,4],[2,3],[2,4],[3,4]];
 const perms=arr=>arr.length?arr.flatMap((x,i)=>perms(arr.filter((_,j)=>i!==j)).map(rest=>[x,...rest])):[[]];
 const options=perms(ids);
 for(let mask=0;mask<64;mask++){
  const excluded=new Set();pairs.forEach(([a,b],i)=>{if(mask&(1<<i)){excluded.add(`${a},${b}`);excluded.add(`${b},${a}`);}});
  const exists=options.some(xs=>xs.every((recipient,i)=>recipient!==ids[i]&&!excluded.has(`${ids[i]},${recipient}`)));
  const assignment=domain.matching(ids,excluded);assert.equal(Boolean(assignment),exists,`mask ${mask}`);
  if(assignment){assert.equal(new Set(assignment.map(pair=>pair[1])).size,4);for(const [giver,recipient] of assignment){assert.notEqual(giver,recipient);assert.ok(!excluded.has(`${giver},${recipient}`));}}
 }
 handle.close();
});

test('pending counters use partial indexes and ignore completed history',async()=>{
 const {handle,domain,user}=await fresh();user(1,'one');user(2,'two');const game=domain.createGame(1,'one','Stats');domain.addMember(game.id,2,'two');
 const data=JSON.stringify({turn_id:2});
 for(let i=0;i<2000;i++)handle.run("INSERT INTO activities(group_id,kind,from_id,to_id,status,data,created_at) VALUES(?,'fight',1,2,'finished',?,?)",game.id,data,i);
 handle.run("INSERT INTO activities(group_id,kind,from_id,to_id,status,data,created_at) VALUES(?,'fight',1,2,'active',?,0)",game.id,data);
 assert.deepEqual(domain.groupView(game,2).activity_pending,{riddles:0,taunts:0,fights:1,total:1});
 const plan1=handle.all("EXPLAIN QUERY PLAN SELECT count(*) FROM activities WHERE group_id=? AND to_id=? AND kind='taunt' AND status='pending'",game.id,2).map(x=>x.detail).join(' ');
 const plan2=handle.all("EXPLAIN QUERY PLAN SELECT count(*) FROM activities WHERE group_id=? AND kind='fight' AND status='active' AND json_extract(data,'$.turn_id')=? AND (from_id=? OR to_id=?)",game.id,2,2,2).map(x=>x.detail).join(' ');
 assert.match(plan1,/activities_pending_recipient/);assert.match(plan2,/activities_active_turn/);handle.close();
});
