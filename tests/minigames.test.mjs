import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../server/db.mjs';
import { createDomain } from '../server/domain.mjs';
import { createMiniGames } from '../server/minigames.mjs';

// A throwaway game used only by the tests: one player picks a secret number,
// everyone else guesses, the closest guess scores. It exists to prove the
// contract works, not to ship as a feature.
function guessingGame(overrides = {}) {
  return {
    id: 'guess-number',
    title: { ru: 'Угадай число', en: 'Guess the number' },
    minPlayers: 2,
    maxPlayers: 8,
    create: () => ({ secret: null }),
    actions: {
      pick(ctx) {
        if (!ctx.isOwner) throw Object.assign(new Error('owner only'), { status: 403 });
        return { ...ctx.state, secret: Number(ctx.input.secret ?? 5) };
      },
      guess(ctx) {
        const { secret } = ctx.state;
        if (secret === null) throw Object.assign(new Error('not ready'), { status: 409 });
        const distance = Math.abs(Number(ctx.input.value) - secret);
        if (distance === 0) {
          const me = ctx.players.find(player => player.id === ctx.userId);
          return { ...ctx.state, winner: ctx.userId, score: (me?.score ?? 0) + 1 };
        }
        return { ...ctx.state, last: distance };
      },
    },
    view: ctx => ({ secret: ctx.isOwner ? ctx.state.secret : undefined, last: ctx.state.last }),
    publicView: ctx => ({ players: ctx.players.length }),
    ...overrides,
  };
}

async function setup() {
  const database = await openDatabase(':memory:');
  const domain = createDomain({ ...database, now: () => 1_700_000_000_000 });
  const mini = createMiniGames({ ...database, now: () => 1_700_000_000_000 });
  for (const id of [1, 2, 3]) database.run('INSERT INTO users(id,first_name) VALUES(?,?)', id, `U${id}`);
  const game = domain.createGame(1, 'Алиса', 'Игра');
  domain.joinByToken(2, 'Боб', game.invite_token);
  domain.joinByToken(3, 'Катя', game.invite_token);
  return { ...database, domain, mini, gameId: game.id };
}

const code = err => err.code;

test('the registry validates a game contract and refuses duplicates', () => {
  const mini = createMiniGames({ q: () => ({}), all: () => [], run: () => ({}), now: () => 0 });
  assert.equal(mini.list().length, 0);
  assert.throws(() => mini.register({ id: 'Bad Id' }), /Invalid mini-game/);
  assert.throws(() => mini.register({ id: 'ok', title: { ru: 'x' }, actions: {}, view: () => ({}) }), /at least one action/);
  mini.register(guessingGame());
  assert.equal(mini.list()[0].id, 'guess-number');
  assert.deepEqual(mini.list()[0].title, { ru: 'Угадай число', en: 'Guess the number' });
  assert.throws(() => mini.register(guessingGame()), /already registered/);
});

test('rounds cannot be created while no mini-game is installed', async () => {
  const db = await setup();
  assert.throws(() => db.mini.createRound(db.gameId, 1, { game: 'guess-number' }), err => code(err) === 'minigames.createDisabled' && err.status === 409);
});

test('a round is created by the owner and only for members of that game', async () => {
  const db = await setup();
  db.mini.register(guessingGame());
  // Bob is a member but not the owner.
  assert.throws(() => db.mini.createRound(db.gameId, 2, { game: 'guess-number' }), err => err.status === 403);
  // A stranger in another group sees nothing at all.
  db.run('INSERT INTO users(id,first_name) VALUES(4,?)', 'Чужой');
  const foreign = Number(db.run('INSERT INTO groups(name,owner_id,invite_token) VALUES(?,?,?)', 'Чужая', 4, 'tok').lastInsertRowid);
  db.run('INSERT INTO members(group_id,user_id,name) VALUES(?,?,?)', foreign, 4, 'Чужой');
  const round = db.mini.createRound(db.gameId, 1, { game: 'guess-number' });
  assert.equal(round.status, 'open');
  assert.equal(db.mini.roundsOf(db.gameId, 1).length, 1);
  assert.equal(db.mini.roundsOf(foreign, 4).length, 0, 'rounds are local to their group');
  assert.throws(() => db.mini.roundView(round.id, 4), err => err.status === 404 && code(err) === 'minigames.notFound');
});

test('members join, the owner starts, and joining closes', async () => {
  const db = await setup();
  db.mini.register(guessingGame());
  const round = db.mini.createRound(db.gameId, 1, { game: 'guess-number' });
  const view = db.mini.joinRound(round.id, 2);
  assert.equal(view.joined, true);
  assert.equal(view.players.length, 2);

  assert.throws(() => db.mini.startRound(round.id, 2), err => err.status === 403);
  const started = db.mini.startRound(round.id, 1);
  assert.equal(started.status, 'running');
  assert.ok(started.started_at);
  assert.throws(() => db.mini.joinRound(round.id, 3), err => code(err) === 'minigames.alreadyRunning');
  assert.throws(() => db.mini.startRound(round.id, 1), err => code(err) === 'minigames.alreadyRunning');
});

test('actions run only while the round is running and only for players', async () => {
  const db = await setup();
  // A three-player minimum lets the tests watch the engine reject a short round.
  db.mini.register(guessingGame({ minPlayers: 3 }));
  const round = db.mini.createRound(db.gameId, 1, { game: 'guess-number' });
  db.mini.joinRound(round.id, 2);
  // Before the start no action is accepted, not even from a participant.
  assert.throws(() => db.mini.act(round.id, 1, 'guess', { value: 3 }), err => code(err) === 'minigames.notRunning');
  // Starting needs the advertised minimum number of players.
  assert.throws(() => db.mini.startRound(round.id, 1), err => code(err) === 'minigames.tooFewPlayers');
  db.mini.joinRound(round.id, 3);
  db.mini.startRound(round.id, 1);
  // Everyone in the group is a member, but only joined players may act.
  db.run('DELETE FROM minigame_players WHERE round_id=? AND user_id=?', round.id, 3);
  assert.throws(() => db.mini.act(round.id, 3, 'guess', { value: 3 }), err => code(err) === 'minigames.notParticipant');
  assert.throws(() => db.mini.act(round.id, 1, 'fly'), err => code(err) === 'minigames.actionUnknown');
  // A game's own error keeps its status.
  assert.throws(() => db.mini.act(round.id, 1, 'guess', { value: 5 }), err => err.status === 409);
  const picked = db.mini.roundView(round.id, 1);
  assert.equal(picked.view.secret, null);
  db.mini.act(round.id, 1, 'pick', { secret: 5 });
  const after = db.mini.act(round.id, 2, 'guess', { value: 6 });
  assert.equal(after.status, 'running');
  // The move reached the game and its result is visible to the guesser.
  assert.equal(db.mini.roundView(round.id, 2).view.last, 1);
});

test('the private view stays per player: the secret is only visible to the owner', async () => {
  const db = await setup();
  db.mini.register(guessingGame());
  const round = db.mini.createRound(db.gameId, 1, { game: 'guess-number' });
  db.mini.joinRound(round.id, 2);
  db.mini.startRound(round.id, 1);
  db.mini.act(round.id, 1, 'pick', { secret: 7 });
  assert.equal(db.mini.roundView(round.id, 1).view.secret, 7);
  assert.equal(db.mini.roundView(round.id, 2).view.secret, undefined);
  // Public data is identical for everybody and carries no private state.
  assert.deepEqual(db.mini.roundView(round.id, 2).public, { players: 2 });
});

test('finishing is one-way and cleanup runs once', async () => {
  const db = await setup();
  let finishes = 0;
  db.mini.register(guessingGame({ finish: () => { finishes += 1; } }));
  const round = db.mini.createRound(db.gameId, 1, { game: 'guess-number' });
  db.mini.joinRound(round.id, 2);
  db.mini.startRound(round.id, 1);
  assert.throws(() => db.mini.finishRound(round.id, 2), err => err.status === 403);
  const done = db.mini.finishRound(round.id, 1);
  assert.equal(done.status, 'finished');
  assert.ok(done.finished_at);
  assert.equal(finishes, 1);
  assert.throws(() => db.mini.finishRound(round.id, 1), err => code(err) === 'minigames.finished');
  assert.throws(() => db.mini.act(round.id, 1, 'pick', {}), err => code(err) === 'minigames.finished');
});

test('an unknown game id is rejected, and a round survives its game vanishing', async () => {
  const db = await setup();
  db.mini.register(guessingGame());
  assert.throws(() => db.mini.createRound(db.gameId, 1, { game: 'nope' }), err => code(err) === 'minigames.unknown');
  const round = db.mini.createRound(db.gameId, 1, { game: 'guess-number' });
  // Simulating a game removed from the build: the row remains readable.
  db.mini.get('guess-number');
  db.run('UPDATE minigame_rounds SET game=? WHERE id=?', 'gone', round.id);
  const view = db.mini.roundView(round.id, 1);
  assert.equal(view.game, 'gone');
  assert.deepEqual(view.title, { ru: 'gone', en: 'gone' });
  assert.equal(view.view, undefined);
});

test('players can carry private per-player data across rounds', async () => {
  const db = await setup();
  db.mini.register(guessingGame());
  const round = db.mini.createRound(db.gameId, 1, { game: 'guess-number' });
  db.mini.addPlayer(round.id, 2, { data: { colour: 'green' } });
  const players = db.mini.playersOf(round.id);
  assert.deepEqual(players.find(player => player.id === 2).data, { colour: 'green' });
  assert.equal(db.mini.addPlayer(round.id, 2), false, 'joining twice is idempotent');
});
