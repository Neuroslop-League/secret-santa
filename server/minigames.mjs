// Mini-game engine — the foundation for small party games inside a game.
//
// This module deliberately ships no games of its own. It provides the frame
// every mini-game plugs into:
//
//   * a registry (register/lookup) with a validated contract;
//   * rounds scoped to one Secret Santa game — a round is visible only to the
//     members of that game, and its `state` / player `data` are opaque JSON the
//     engine never interprets or leaks to other groups;
//   * the shared lifecycle (open -> running -> finished) with optimistic
//     transitions, so two members pressing "start" cannot both win;
//   * a single place where mini-game errors become localised messages.
//
// A game module is a plain object:
//
//   {
//     id: 'guess-wish',            // stable, stored in the database
//     title: { ru: '...', en: '...' },
//     minPlayers: 2, maxPlayers: 12,
//     create(ctx) -> state,        // optional: initial state on round creation
//     actions: {                   // per-action handlers
//       start(ctx) -> state|null,
//       move(ctx, input) -> state|null,
//     },
//     view(ctx) -> object,         // what a player may see of the round
//     publicView(ctx) -> object,   // what spectators/the group may see
//     finish(ctx) -> void,         // optional: cleanup on round end
//   }
//
// ctx = { round, view, isOwner, isPlayer, players, now, t, random, input }
// Handlers must be synchronous: the database is in autocommit mode outside the
// engine's own transactions, and returning a promise is rejected.
import { translate, resolveLocale, DEFAULT_LOCALE } from './i18n.mjs';

export const ROUND_STATUSES = Object.freeze(['open', 'running', 'finished']);

// Allowed transitions: a round never goes backwards.
const ALLOWED_TRANSITIONS = Object.freeze({
  open: ['running', 'finished'],
  running: ['finished'],
  finished: [],
});

const minigameError = (status, key, params) => {
  const code = 'minigames.' + key;
  return Object.assign(new Error(translate(DEFAULT_LOCALE, code, params)), { status, code, params });
};

function validateGame(game) {
  const problems = [];
  if (!game || typeof game !== 'object') throw new Error('mini-game must be an object');
  if (typeof game.id !== 'string' || !/^[a-z0-9][a-z0-9-]{1,31}$/.test(game.id)) problems.push('id must match ^[a-z0-9][a-z0-9-]{1,31}$');
  if (!game.title || typeof game.title !== 'object' || !game.title.ru) problems.push('title.ru is required');
  if (!game.actions || typeof game.actions !== 'object' || Object.keys(game.actions).length === 0) problems.push('at least one action is required');
  if (typeof game.view !== 'function') problems.push('view(ctx) is required');
  for (const [name, handler] of Object.entries(game.actions || {})) {
    if (typeof handler !== 'function') problems.push(`action "${name}" must be a function`);
  }
  if (problems.length) throw new Error(`Invalid mini-game${game?.id ? ` "${game.id}"` : ''}: ${problems.join('; ')}`);
  return game;
}

// createMiniGames({ q, all, run, db, now = () => Date.now() }) -> engine
export function createMiniGames({
  q, all, run, now = () => Date.now(), registry = new Map(),
}) {
  const nowSec = () => Math.floor(now() / 1000);

  // --- Registry --------------------------------------------------------------
  function register(game) {
    const valid = validateGame(game);
    if (registry.has(valid.id)) throw new Error(`Mini-game "${valid.id}" is already registered`);
    registry.set(valid.id, valid);
    return valid;
  }

  function get(gameId) {
    return registry.get(String(gameId)) || null;
  }

  // Listed for the Mini App: id plus every language title we have.
  function list() {
    return [...registry.values()].map(game => ({
      id: game.id,
      title: game.title,
      min_players: game.minPlayers ?? 2,
      max_players: game.maxPlayers ?? null,
      actions: Object.keys(game.actions),
    }));
  }

  const requireGame = (gameId) => {
    const game = get(gameId);
    if (!game) throw minigameError(404, 'unknown', { game: String(gameId) });
    return game;
  };

  // --- Rounds ----------------------------------------------------------------
  const parse = (json, fallback) => {
    try { return JSON.parse(json); } catch { return fallback; }
  };

  function roundRow(roundId) {
    const row = q('SELECT * FROM minigame_rounds WHERE id=?', roundId);
    if (!row) throw minigameError(404, 'notFound');
    return row;
  }

  function playersOf(roundId) {
    return all('SELECT * FROM minigame_players WHERE round_id=? ORDER BY joined_at, user_id', roundId).map(row => ({
      id: row.user_id,
      score: row.score,
      data: parse(row.data, {}),
    }));
  }

  // Visible only to members of the Secret Santa game the round belongs to.
  function roundFor(roundId, userId) {
    const round = roundRow(roundId);
    const membership = q('SELECT 1 AS ok FROM members WHERE group_id=? AND user_id=?', round.group_id, userId);
    if (!membership) throw minigameError(404, 'notFound');
    return round;
  }

  function requireMember(gameId, userId) {
    const membership = q('SELECT m.* FROM members m WHERE m.group_id=? AND m.user_id=?', gameId, userId);
    if (!membership) throw minigameError(404, 'notFound');
    return membership;
  }

  function requireOwnerRow(gameId, userId) {
    const game = q('SELECT * FROM groups WHERE id=?', gameId);
    if (!game) throw minigameError(404, 'notFound');
    if (game.owner_id !== userId) throw minigameError(403, 'ownerOnly');
    return game;
  }

  function toRound(row) {
    return {
      id: row.id,
      group_id: row.group_id,
      game: row.game,
      status: row.status,
      state: parse(row.state, {}),
      created_by: row.created_by,
      created_at: row.created_at,
      started_at: row.started_at,
      finished_at: row.finished_at,
    };
  }

  const playerRow = (roundId, userId) => q('SELECT * FROM minigame_players WHERE round_id=? AND user_id=?', roundId, userId);

  function addPlayer(roundId, userId, rows = {}) {
    if (playerRow(roundId, userId)) return false;
    run('INSERT INTO minigame_players(round_id,user_id,data,joined_at) VALUES(?,?,?,?)',
      roundId, userId, JSON.stringify(rows.data ?? {}), nowSec());
    return true;
  }

  // Context handed to a game's handlers. `t` is bound to one language so a game
  // can build its own messages without importing the catalogue.
  function context(round, userId, input = {}) {
    const game = requireGame(round.game);
    const locale = resolveLocale(q('SELECT language FROM users WHERE id=?', userId)?.language);
    const players = playersOf(round.id);
    return {
      round,
      state: parse(round.state, {}),
      players,
      input,
      isOwner: round.created_by === userId,
      isPlayer: players.some(player => player.id === userId),
      userId,
      now: nowSec(),
      random: Math.random,
      t: (key, params) => translate(locale, key, params),
    };
  }

  const lastRoundId = () => Number(q('SELECT last_insert_rowid() AS id').id);

  function transition(row, status) {
    if (row.status === status) throw minigameError(409, status === 'running' ? 'alreadyRunning' : 'finished');
    if (!ALLOWED_TRANSITIONS[row.status].includes(status)) throw minigameError(409, 'notRunning');
    return {
      ...row,
      status,
      started_at: status === 'running' ? nowSec() : row.started_at,
      finished_at: status === 'finished' ? nowSec() : row.finished_at,
    };
  }

  // --- Public API ------------------------------------------------------------
  // createRound(groupId, userId, {game, settings}) — owner only, before the draw.
  function createRound(groupId, userId, { game: gameId, settings = {} } = {}) {
    requireOwnerRow(groupId, userId);
    if (registry.size === 0) throw minigameError(409, 'createDisabled');
    const game = requireGame(gameId);
    if (settings !== null && (typeof settings !== 'object' || Array.isArray(settings))) throw minigameError(400, 'settingsInvalid');

    run('INSERT INTO minigame_rounds(group_id,game,status,state,created_by,created_at) VALUES(?,?,?,?,?,?)',
      groupId, game.id, 'open', '{}', userId, nowSec());
    const row = q('SELECT * FROM minigame_rounds WHERE id=?', lastRoundId());
    if (game.create) {
      const initial = game.create(context(row, userId, { settings }));
      if (initial && typeof initial.then === 'function') throw new Error('mini-game handlers must be synchronous');
      if (initial !== undefined) run('UPDATE minigame_rounds SET state=? WHERE id=?', JSON.stringify(initial), row.id);
    }
    addPlayer(row.id, userId);
    return toRound(q('SELECT * FROM minigame_rounds WHERE id=?', row.id));
  }

  // joinRound — any member of the same game may join while the round is open.
  function joinRound(roundId, userId) {
    const row = roundFor(roundId, userId);
    if (row.status !== 'open') throw minigameError(409, row.status === 'finished' ? 'finished' : 'alreadyRunning');
    addPlayer(row.id, userId);
    return roundView(row.id, userId);
  }

  // startRound — owner starts; joining stops.
  function startRound(roundId, userId) {
    const row = roundFor(roundId, userId);
    if (row.created_by !== userId) throw minigameError(403, 'ownerOnly');
    const game = requireGame(row.game);
    const players = playersOf(row.id);
    if (players.length < (game.minPlayers ?? 2)) throw minigameError(400, 'tooFewPlayers', { min: game.minPlayers ?? 2 });
    if (game.maxPlayers && players.length > game.maxPlayers) throw minigameError(400, 'tooManyPlayers', { max: game.maxPlayers });

    const next = transition(row, 'running');
    const initial = game.actions.start ? game.actions.start(context(next, userId)) : undefined;
    if (initial && typeof initial.then === 'function') throw new Error('mini-game handlers must be synchronous');

    run('UPDATE minigame_rounds SET status=?,started_at=?,state=? WHERE id=? AND status=?',
      next.status, next.started_at, JSON.stringify(initial ?? parse(row.state, {})), row.id, row.status);
    return roundView(row.id, userId);
  }

  // act(roundId, userId, action, input) — one player's move. A game may require
  // the actor to be a player; the engine only guarantees membership.
  function act(roundId, userId, action, input = {}) {
    const row = roundFor(roundId, userId);
    const game = requireGame(row.game);
    if (row.status !== 'running') throw minigameError(409, row.status === 'finished' ? 'finished' : 'notRunning');
    const handler = game.actions[action];
    if (typeof handler !== 'function') throw minigameError(400, 'actionUnknown', { action: String(action) });
    const players = playersOf(row.id);
    if (!players.some(player => player.id === userId)) throw minigameError(403, 'notParticipant');

    const ctx = { ...context(row, userId, input), players, state: parse(row.state, {}) };
    const next = handler(ctx);
    if (next && typeof next.then === 'function') throw new Error('mini-game handlers must be synchronous');
    if (next !== undefined) run('UPDATE minigame_rounds SET state=? WHERE id=?', JSON.stringify(next), row.id);
    return roundView(row.id, userId);
  }

  // finishRound — owner ends it early; cleanup runs once.
  function finishRound(roundId, userId) {
    const row = roundFor(roundId, userId);
    if (row.created_by !== userId && row.status === 'running') throw minigameError(403, 'ownerOnly');
    if (row.status === 'finished') throw minigameError(409, 'finished');
    const game = requireGame(row.game);
    if (game.finish) {
      const result = game.finish(context(row, userId));
      if (result && typeof result.then === 'function') throw new Error('mini-game handlers must be synchronous');
    }
    run('UPDATE minigame_rounds SET status=?,finished_at=? WHERE id=? AND status=?', 'finished', nowSec(), row.id, row.status);
    return roundView(row.id, userId);
  }

  // roundView — the player's own view, plus the public one. A game decides what
  // is private; the engine never invents fields.
  function roundView(roundId, userId) {
    const row = roundFor(roundId, userId);
    const game = get(row.game);
    const base = {
      id: row.id,
      group_id: row.group_id,
      game: row.game,
      title: game?.title ? game.title : { ru: row.game, en: row.game },
      status: row.status,
      created_by: row.created_by,
      is_creator: row.created_by === userId,
      players: playersOf(row.id).map(player => ({ id: player.id, score: player.score })),
      joined: !!playerRow(row.id, userId),
      started_at: row.started_at,
      finished_at: row.finished_at,
    };
    if (!game) return base;
    const ctx = context(row, userId);
    return {
      ...base,
      view: game.view(ctx),
      public: game.publicView ? game.publicView(ctx) : null,
    };
  }

  function roundsOf(groupId, userId) {
    requireMember(groupId, userId);
    return all('SELECT id FROM minigame_rounds WHERE group_id=? ORDER BY id DESC', groupId)
      .map(row => roundView(row.id, userId));
  }

  function groupForRound(roundId, userId) {
    return roundFor(roundId, userId).group_id;
  }

  return {
    register, get, list,
    createRound, joinRound, startRound, act, finishRound,
    roundView, roundsOf, groupForRound,
    roundFor, playersOf, addPlayer,
    nowSec,
  };
}
