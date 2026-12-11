// Game domain — one implementation shared by the HTTP API and the bot.
//
// Everything that mutates a game lives here: membership, wishes, the draw with
// exclusions, re-draws, deadlines, reminders. The API and the slash commands are
// thin adapters, so both interfaces obey exactly the same rules.
import { randomBytes, randomInt } from 'node:crypto';
import { translate, resolveLocale, normalizeLocale, DEFAULT_LOCALE } from './i18n.mjs';

export const MAX_NAME = 80;
export const MAX_WISH = 1000;
export const MAX_BUDGET = 80;

// Re-draw throttling and reminder lead times.
export const REDRAW_COOLDOWN_MS = 10 * 60 * 1000;
export const REMINDER_HOURS = [24, 2];
export const MOSCOW_OFFSET_MINUTES = 180; // Europe/Moscow has no DST.

// The bot and the API must never render user text into HTML unescaped.
export const escapeHtml = value => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

export const identity = person => (person?.username ? '@' + person.username : 'ID: ' + person?.id);

// domainError keeps the HTTP status, a message in the default language and a
// stable catalogue key, so every adapter can render the error in the reader's
// own language. An English reader never sees a Russian string.
const domainError = (status, key, params) => {
  const code = 'errors.' + key;
  return Object.assign(new Error(translate(DEFAULT_LOCALE, code, params)), { status, code, params });
};

export function createDomain({ db, q, all, run, now = () => Date.now() }) {
  const nowSec = () => Math.floor(now() / 1000);

  // --- Lookups ---------------------------------------------------------------
  const findGame = id => q('SELECT * FROM groups WHERE id=?', id);
  const memberOf = (gameId, userId) => q('SELECT * FROM members WHERE group_id=? AND user_id=?', gameId, userId);

  function membersOf(gameId) {
    return all(
      'SELECT u.id, u.username, m.name, m.wish, m.recipient_id, (m.avatar IS NOT NULL) AS has_avatar FROM members m JOIN users u ON u.id=m.user_id WHERE m.group_id=? ORDER BY m.rowid',
      gameId,
    );
  }

  function gamesOf(userId) {
    return all(
      'SELECT g.* FROM groups g JOIN members m ON m.group_id=g.id WHERE m.user_id=? ORDER BY g.id DESC',
      userId,
    );
  }

  function groupFor(id, userId) {
    const game = q('SELECT g.* FROM groups g JOIN members m ON m.group_id=g.id WHERE g.id=? AND m.user_id=?', id, userId);
    if (!game) throw domainError(404, 'groupNotFound');
    return game;
  }

  // A user's private view of a game: everyone's name and wish, but only their
  // own recipient.
  function groupView(game, userId) {
    const members = membersOf(game.id);
    const mine = members.find(member => member.id === userId);
    const recipient = mine?.recipient_id ? members.find(member => member.id === mine.recipient_id) || null : null;
    const exclusions = all('SELECT user_id, excluded_user_id FROM exclusions WHERE group_id=?', game.id);
    // Count only actions this member can take now; never expose another
    // participant's pending work in this personalised group view.
    const pending = q(`SELECT
      COALESCE(SUM(CASE WHEN kind='riddle' AND status='pending' AND to_id=? THEN 1 ELSE 0 END),0) AS riddles,
      COALESCE(SUM(CASE WHEN kind='taunt' AND status='pending' AND to_id=? THEN 1 ELSE 0 END),0) AS taunts,
      COALESCE(SUM(CASE WHEN kind='fight' AND ((status='pending' AND to_id=?) OR
        (status='active' AND json_extract(data,'$.turn_id')=?)) THEN 1 ELSE 0 END),0) AS fights
      FROM activities WHERE group_id=? AND (from_id=? OR to_id=?)`,
      userId, userId, userId, userId, game.id, userId, userId);
    const activity_pending = { ...pending, total: pending.riddles + pending.taunts + pending.fights };
    return {
      id: game.id,
      name: game.name,
      owner_id: game.owner_id,
      is_owner: game.owner_id === userId,
      started: !!game.started,
      invite_token: game.invite_token,
      budget: game.budget || '',
      deadline_at: game.deadline_at ?? null,
      drawn_at: game.drawn_at ?? null,
      wishes_filled: members.filter(member => member.wish).length,
      activity_pending,
      members: members.map(({ id, username, name, wish, has_avatar }) => ({ id, username, name, wish, has_avatar: !!has_avatar })),
      exclusions: exclusions.map(({ user_id, excluded_user_id }) => ({ user_id, excluded_user_id })),
      // The recipient is rebuilt field by field: echoing the member row would
      // leak `recipient_id` (and the whole draw) back to its owner.
      recipient: recipient
        ? { id: recipient.id, username: recipient.username, name: recipient.name, wish: recipient.wish, has_avatar: !!recipient.has_avatar }
        : null,
      chat_id: game.chat_id ?? null,
      chat_title: game.chat_title ?? null,
      pending_invites: all('SELECT invitee_id, inviter_id FROM invites WHERE group_id=?', game.id)
        .map(({ invitee_id, inviter_id }) => ({ invitee_id, inviter_id })),
    };
  }

  // --- Notifications ---------------------------------------------------------
  // Sends are fire-and-forget for the game result, but they are handed to the
  // caller immediately (not queued on a later tick) so a draw that returns has
  // already scheduled its messages. Failures never undo a committed draw.
  function emit(sender, chatId, text, keyboard, meta = {}) {
    try {
      const result = sender?.(chatId, text, keyboard, meta);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch { /* a broken notifier must not break the game */ }
  }

  // A recipient's language comes from their own Telegram profile, so one draw
  // can notify a Russian and an English member in their own words. An unset
  // value stays null so callers can fall back to something else first.
  const localeOf = userId => normalizeLocale(q('SELECT language FROM users WHERE id=?', userId)?.language);

  function setLocale(userId, locale) {
    const chosen = resolveLocale(locale);
    run('UPDATE users SET language=? WHERE id=?', chosen, userId);
    return chosen;
  }

  // text may be a string or (locale) => string.
  function notifyMembers(ids, text, keyboard, meta) {
    for (const memberId of ids) {
      const body = typeof text === 'function' ? text(localeOf(memberId)) : text;
      emit(meta?.notify, memberId, body, keyboard, meta);
    }
  }

  // --- Membership ------------------------------------------------------------
  function addMember(gameId, userId, displayName) {
    run('INSERT OR IGNORE INTO members(group_id,user_id,name) VALUES(?,?,?)', gameId, userId, String(displayName).slice(0, MAX_NAME));
  }

  // leaveMembership — a member leaves before the draw.
  // The earliest remaining member inherits ownership; the last one closes the game.
  function leave(gameId, userId) {
    const game = findGame(gameId);
    if (!game) throw domainError(404, 'groupNotFound');
    if (!memberOf(gameId, userId)) throw domainError(404, 'notMember');
    if (game.started) throw domainError(409, 'leaveStarted');

    const remaining = all('SELECT user_id FROM members WHERE group_id=? AND user_id<>? ORDER BY rowid', gameId, userId)
      .map(row => row.user_id);
    db.exec('BEGIN IMMEDIATE');
    try {
      run('DELETE FROM exclusions WHERE group_id=? AND (user_id=? OR excluded_user_id=?)', gameId, userId, userId);
      run('DELETE FROM reminders WHERE group_id=? AND user_id=?', gameId, userId);
      run('DELETE FROM invites WHERE group_id=? AND (inviter_id=? OR invitee_id=?)', gameId, userId, userId);
      run('DELETE FROM members WHERE group_id=? AND user_id=?', gameId, userId);
      if (remaining.length === 0) {
        run('DELETE FROM minigame_players WHERE round_id IN (SELECT id FROM minigame_rounds WHERE group_id=?)', gameId);
        run('DELETE FROM minigame_rounds WHERE group_id=?', gameId);
        run('DELETE FROM invites WHERE group_id=?', gameId);
        run('DELETE FROM reminders WHERE group_id=?', gameId);
        run('DELETE FROM groups WHERE id=?', gameId);
        db.exec('COMMIT');
        return { deleted: true, owner_id: null, game: null };
      }
      if (game.owner_id === userId) {
        run('UPDATE groups SET owner_id=? WHERE id=?', remaining[0], gameId);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return { deleted: false, owner_id: findGame(gameId).owner_id, game: findGame(gameId) };
  }

  // Resolve a /kick argument: list position, @username, numeric id or display name.
  function resolveMember(gameId, token) {
    const members = membersOf(gameId);
    const wanted = String(token || '').trim();
    if (!wanted) return null;
    const byUsername = wanted.startsWith('@')
      ? members.find(member => member.username && member.username.toLowerCase() === wanted.slice(1).toLowerCase())
      : null;
    return byUsername
      || (/^\d+$/.test(wanted) ? members[Number(wanted) - 1] : null)
      || members.find(member => String(member.id) === wanted)
      || members.find(member => member.name.toLowerCase() === wanted.toLowerCase())
      || null;
  }

  function kick(gameId, actorId, targetUserId, meta = {}) {
    const game = findGame(gameId);
    if (!game) throw domainError(404, 'groupNotFound');
    if (game.owner_id !== actorId) throw domainError(403, 'kickOwnerOnly');
    if (game.started) throw domainError(409, 'kickStarted');
    const target = memberOf(gameId, targetUserId);
    if (!target) throw domainError(404, 'memberNotFound');
    if (Number(targetUserId) === Number(actorId)) throw domainError(400, 'kickSelf');

    db.exec('BEGIN IMMEDIATE');
    try {
      run('DELETE FROM exclusions WHERE group_id=? AND (user_id=? OR excluded_user_id=?)', gameId, targetUserId, targetUserId);
      run('DELETE FROM invites WHERE group_id=? AND invitee_id=?', gameId, targetUserId);
      run('DELETE FROM members WHERE group_id=? AND user_id=?', gameId, targetUserId);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    emit(meta.notify, targetUserId,
      translate(localeOf(targetUserId), 'notifications.kicked', { name: escapeHtml(game.name) }),
      undefined, { ...meta, label: 'kick' });
    return { game: findGame(gameId), member: target };
  }

  // --- Game settings ---------------------------------------------------------
  function requireOwner(game, userId) {
    if (game.owner_id !== userId) throw domainError(403, 'ownerOnly');
  }

  function updateDetails(gameId, userId, patch) {
    const game = findGame(gameId);
    if (!game) throw domainError(404, 'groupNotFound');
    requireOwner(game, userId);
    const name = patch.name === undefined ? game.name : patch.name;
    const budget = patch.budget === undefined ? (game.budget || '') : patch.budget;
    const deadline = patch.deadline_at === undefined ? (game.deadline_at ?? null) : patch.deadline_at;
    if (typeof name !== 'string' || !name.trim()) throw domainError(400, 'emptyName');
    if (name.trim().length > MAX_NAME) throw domainError(400, 'nameTooLong', { max: MAX_NAME });
    if (typeof budget !== 'string' || budget.trim().length > MAX_BUDGET) throw domainError(400, 'budgetTooLong', { max: MAX_BUDGET });
    if (deadline !== null && (!Number.isSafeInteger(deadline) || deadline < 0)) throw domainError(400, 'invalidDeadline');
    run('UPDATE groups SET name=?, budget=?, deadline_at=? WHERE id=?', name.trim(), budget.trim(), deadline, gameId);
    return findGame(gameId);
  }

  // --- Draw ------------------------------------------------------------------
  // A random permutation of the players is checked against the exclusion pairs.
  // Two strategies are tried with a bounded budget, so an impossible constraint
  // set fails fast and leaves the game untouched:
  //   1. rejection sampling — many independent shuffles;
  //   2. a Hamiltonian cycle search over the allowed "giver -> receiver" edges,
  //      which finds a solution whenever one exists (small groups only).
  function cycleIsValid(order, excluded) {
    // A two-player game is a single mutual pair, so a banned pair makes any
    // assignment impossible — the walk below would "pass" by visiting itself.
    // Keys are written "giver:receiver" with a comma, mirroring excludedPairs().
    if (order.length < 3) return !excluded.has(`${order[0]},${order[1]}`);
    for (let i = 0; i < order.length; i += 1) {
      if (excluded.has(`${order[i]},${order[(i + 1) % order.length]}`)) return false;
    }
    return true;
  }

  function shuffledCycle(ids, excluded, attempts = 2000) {
    if (ids.length < 2) return null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const order = [...ids];
      for (let i = order.length - 1; i > 0; i -= 1) {
        const j = randomInt(i + 1);
        [order[i], order[j]] = [order[j], order[i]];
      }
      if (cycleIsValid(order, excluded)) return order;
    }
    return hamiltonianCycle(ids, excluded);
  }

  // Depth-first search for a single cycle through every player where no banned
  // pair is adjacent. The search starts from each player in turn and is capped.
  function hamiltonianCycle(ids, excluded) {
    if (ids.length < 3) return null;
    const allowed = (from, to) => from !== to && !excluded.has(`${from},${to}`);
    const path = [];
    const used = new Set();
    let steps = 0;
    // `start` is fixed for one search; `last` closes the loop back to it.
    const search = (from) => {
      if (steps > 200000) return false;
      if (path.length === ids.length) return allowed(from, path[0]);
      for (const next of ids) {
        steps += 1;
        if (used.has(next) || !allowed(from, next)) continue;
        used.add(next);
        path.push(next);
        if (search(next)) return true;
        path.pop();
        used.delete(next);
      }
      return false;
    };
    for (const start of ids) {
      path.length = 0;
      used.clear();
      path.push(start);
      used.add(start);
      if (search(start)) return [...path];
    }
    return null;
  }

  // Keys are "giver,receiver" — see cycleIsValid().
  function excludedPairs(gameId) {
    const pairs = new Set();
    for (const { user_id: a, excluded_user_id: b } of all('SELECT user_id, excluded_user_id FROM exclusions WHERE group_id=?', gameId)) {
      pairs.add(`${a},${b}`);
      pairs.add(`${b},${a}`);
    }
    return pairs;
  }

  function assignCycle(gameId, ids) {
    ids.forEach((memberId, index) => {
      run('UPDATE members SET recipient_id=? WHERE group_id=? AND user_id=?', ids[(index + 1) % ids.length], gameId, memberId);
    });
  }

  function draw(gameId, actorId, meta = {}) {
    const game = findGame(gameId);
    if (!game) throw domainError(404, 'groupNotFound');
    requireOwner(game, actorId);
    if (game.started) throw domainError(409, 'alreadyStarted');
    const ids = all('SELECT user_id FROM members WHERE group_id=? ORDER BY rowid', gameId).map(row => row.user_id);
    if (ids.length < 2) throw domainError(400, 'tooFewMembers');
    const order = shuffledCycle(ids, excludedPairs(gameId));
    if (!order) throw domainError(409, 'exclusionsIncompatible');

    db.exec('BEGIN IMMEDIATE');
    try {
      const changed = run('UPDATE groups SET started=1, drawn_at=? WHERE id=? AND started=0', nowSec(), gameId);
      if (changed.changes !== 1) throw domainError(409, 'alreadyStarted');
      // Outstanding invitations die with the draw: there is no place left for a
      // new member, and a stale Accept button must not look promising.
      run('DELETE FROM invites WHERE group_id=?', gameId);
      assignCycle(gameId, order);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    const text = locale => translate(locale, 'notifications.drawn', { name: escapeHtml(game.name) });
    notifyMembers(ids, text, undefined, { ...meta, label: 'draw' });
    return { game: findGame(gameId), participants: ids };
  }

  // A re-draw keeps the same exclusion rules, rotates everybody and is limited
  // to once per cooldown so that members cannot reroll until they like it.
  function redraw(gameId, actorId, meta = {}) {
    const game = findGame(gameId);
    if (!game) throw domainError(404, 'groupNotFound');
    requireOwner(game, actorId);
    if (!game.started) throw domainError(409, 'drawNotDone');
    const drawnAt = (game.drawn_at ?? 0) * 1000;
    const waitMs = REDRAW_COOLDOWN_MS - (now() - drawnAt);
    if (drawnAt && waitMs > 0) {
      const minutes = Math.ceil(waitMs / 60000);
      throw domainError(429, 'redrawCooldown', { minutes });
    }
    const ids = all('SELECT user_id FROM members WHERE group_id=? ORDER BY rowid', gameId).map(row => row.user_id);
    const order = shuffledCycle(ids, excludedPairs(gameId));
    if (!order) throw domainError(409, 'exclusionsIncompatible');

    db.exec('BEGIN IMMEDIATE');
    try {
      run('UPDATE groups SET drawn_at=? WHERE id=?', nowSec(), gameId);
      run('UPDATE members SET recipient_id=NULL WHERE group_id=?', gameId);
      assignCycle(gameId, order);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    const text = locale => translate(locale, 'notifications.redrawn', { name: escapeHtml(game.name) });
    notifyMembers(ids, text, undefined, { ...meta, label: 'redraw' });
    return { game: findGame(gameId), participants: ids };
  }

  // --- Exclusions ------------------------------------------------------------
  function addExclusion(gameId, actorId, targetUserId) {
    const game = findGame(gameId);
    if (!game) throw domainError(404, 'groupNotFound');
    requireOwner(game, actorId);
    if (game.started) throw domainError(409, 'exclusionsLocked');
    if (!memberOf(gameId, targetUserId)) throw domainError(404, 'memberNotFound');
    if (Number(targetUserId) === Number(actorId)) throw domainError(400, 'selfExclusion');
    const [a, b] = [Math.min(actorId, targetUserId), Math.max(actorId, targetUserId)];
    run('INSERT OR IGNORE INTO exclusions(group_id,user_id,excluded_user_id) VALUES(?,?,?)', gameId, a, b);
    return findGame(gameId);
  }

  function removeExclusion(gameId, actorId, targetUserId) {
    const game = findGame(gameId);
    if (!game) throw domainError(404, 'groupNotFound');
    requireOwner(game, actorId);
    if (game.started) throw domainError(409, 'exclusionsLocked');
    const [a, b] = [Math.min(actorId, targetUserId), Math.max(actorId, targetUserId)];
    run('DELETE FROM exclusions WHERE group_id=? AND user_id=? AND excluded_user_id=?', gameId, a, b);
    return findGame(gameId);
  }

  function exclusionNames(gameId) {
    const members = new Map(membersOf(gameId).map(member => [member.id, member]));
    return all('SELECT user_id, excluded_user_id FROM exclusions WHERE group_id=?', gameId).map(({ user_id: a, excluded_user_id: b }) => ({
      a: members.get(a) || { id: a, name: String(a), username: null },
      b: members.get(b) || { id: b, name: String(b), username: null },
    }));
  }

  // --- Reminders -------------------------------------------------------------
  // Who still has no wish, and whether a reminder was already sent for this
  // deadline stage. Returns the ids that should be messaged.
  function pendingReminders(gameId, at = nowSec()) {
    const game = findGame(gameId);
    if (!game || game.started || !game.deadline_at) return [];
    const leftMs = (game.deadline_at - at) * 1000;
    const due = REMINDER_HOURS.filter(hours => leftMs <= hours * 3600 * 1000 && leftMs > 0);
    if (due.length === 0) return [];
    const kind = `deadline-${Math.min(...due)}`;
    const missing = all(
      "SELECT m.user_id FROM members m WHERE m.group_id=? AND TRIM(m.wish)='' AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.group_id=m.group_id AND r.user_id=m.user_id AND r.kind=?)",
      gameId, kind,
    ).map(row => row.user_id);
    return missing.map(userId => ({ userId, kind }));
  }

  function markReminder(gameId, userId, kind) {
    run('INSERT OR IGNORE INTO reminders(group_id,user_id,kind,sent_at) VALUES(?,?,?,?)', gameId, userId, kind, nowSec());
  }

  // runReminders(notify) — called by the timer; returns how many were sent.
  function runReminders(notify) {
    const games = all('SELECT * FROM groups WHERE started=0 AND deadline_at IS NOT NULL');
    let sent = 0;
    for (const game of games) {
      const pending = pendingReminders(game.id);
      for (const { userId, kind } of pending) {
        const hours = kind.endsWith('24') ? 24 : 2;
        const text = translate(localeOf(userId), 'notifications.deadlineSoon', { name: escapeHtml(game.name), hours });
        emit(notify, userId, text, undefined, { label: 'reminder' });
        markReminder(game.id, userId, kind);
        sent += 1;
      }
    }
    return sent;
  }

  // --- Deadline formatting ---------------------------------------------------
  // "23.12.2026 18:00" in Europe/Moscow, regardless of the server's timezone.
  function formatDeadline(unixSeconds) {
    if (!unixSeconds) return null;
    const date = new Date((unixSeconds + MOSCOW_OFFSET_MINUTES * 60) * 1000);
    const pad = value => String(value).padStart(2, '0');
    return `${pad(date.getUTCDate())}.${pad(date.getUTCMonth() + 1)}.${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
  }

  // parseDeadline("23.12.2026 18:00") -> unix seconds (Europe/Moscow).
  function parseDeadline(input) {
    const match = String(input || '').trim().match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s+(\d{1,2}):(\d{2}))?$/);
    if (!match) throw domainError(400, 'deadlineFormat');
    const [, day, month, year, hour = '0', minute = '0'] = match;
    const asUtc = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute));
    const date = new Date(asUtc);
    // Reject rolled-over values such as 32.13.2026.
    if (date.getUTCDate() !== Number(day) || date.getUTCMonth() !== Number(month) - 1
      || Number(hour) > 23 || Number(minute) > 59) {
      throw domainError(400, 'deadlineInvalid');
    }
    return Math.floor(asUtc / 1000) - MOSCOW_OFFSET_MINUTES * 60;
  }

  // --- Creation / joining ----------------------------------------------------
  function createGame(userId, displayName, name) {
    const clean = String(name || '').trim();
    if (!clean) throw domainError(400, 'emptyName');
    if (clean.length > MAX_NAME) throw domainError(400, 'nameTooLong', { max: MAX_NAME });
    const invite = randomBytes(18).toString('base64url');
    db.exec('BEGIN IMMEDIATE');
    let gameId;
    try {
      gameId = Number(run('INSERT INTO groups(name,owner_id,invite_token) VALUES(?,?,?)', clean, userId, invite).lastInsertRowid);
      addMember(gameId, userId, displayName);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return findGame(gameId);
  }

  // --- Invitations (adding people to a game, with their consent) --------------
  // An organiser may name somebody directly instead of sending a link. The named
  // person becomes a member only after accepting; until then the invitation sits
  // in the invites table and can be withdrawn or refused.
  function inviteMember(gameId, inviterId, inviteeId) {
    const game = findGame(gameId);
    if (!game) throw domainError(404, 'groupNotFound');
    requireOwner(game, inviterId);
    if (game.started) throw domainError(409, 'inviteAfterDraw');
    if (Number(inviteeId) === Number(inviterId)) throw domainError(400, 'inviteSelf');
    // The invitee must have used the bot at least once: Telegram does not let a
    // bot message somebody who has never opened it.
    const known = q('SELECT id FROM users WHERE id=?', inviteeId);
    if (!known) throw domainError(404, 'inviteeUnknown');
    if (memberOf(gameId, inviteeId)) throw domainError(409, 'alreadyMember');
    run('INSERT INTO invites(group_id,inviter_id,invitee_id,created_at) VALUES(?,?,?,?) ON CONFLICT(group_id,invitee_id) DO UPDATE SET inviter_id=excluded.inviter_id, created_at=excluded.created_at',
      gameId, inviterId, inviteeId, nowSec());
    return findGame(gameId);
  }

  function withdrawInvite(gameId, inviterId, inviteeId) {
    const game = findGame(gameId);
    if (!game) throw domainError(404, 'groupNotFound');
    requireOwner(game, inviterId);
    run('DELETE FROM invites WHERE group_id=? AND invitee_id=?', gameId, inviteeId);
    return findGame(gameId);
  }

  // What is pending for one person, newest first: the bot shows these as a list
  // of "Accept / Decline" buttons.
  function invitesFor(userId) {
    return all(
      `SELECT i.group_id, i.inviter_id, i.created_at, g.name AS group_name, g.started AS group_started,
              g.chat_id, u.first_name AS inviter_name, u.username AS inviter_username
       FROM invites i
       JOIN groups g ON g.id = i.group_id
       JOIN users u ON u.id = i.inviter_id
       WHERE i.invitee_id = ?
       ORDER BY i.created_at DESC, i.group_id DESC`,
      userId,
    );
  }

  function pendingInvite(gameId, userId) {
    return q('SELECT * FROM invites WHERE group_id=? AND invitee_id=?', gameId, userId);
  }

  // acceptInvite — the invitee's own action. The game may have started or lost
  // the invitation meanwhile, and both are reported instead of silently working.
  function acceptInvite(gameId, userId, displayName) {
    const game = findGame(gameId);
    if (!game) throw domainError(404, 'groupNotFound');
    const invite = pendingInvite(gameId, userId);
    if (!invite) throw domainError(404, 'inviteNotFound');
    if (game.started) throw domainError(409, 'alreadyStarted');
    if (memberOf(gameId, userId)) {
      run('DELETE FROM invites WHERE group_id=? AND invitee_id=?', gameId, userId);
      return { game, joined: false };
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      addMember(gameId, userId, displayName);
      run('DELETE FROM invites WHERE group_id=? AND invitee_id=?', gameId, userId);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return { game: findGame(gameId), joined: true };
  }

  function declineInvite(gameId, userId) {
    const invite = pendingInvite(gameId, userId);
    if (!invite) throw domainError(404, 'inviteNotFound');
    run('DELETE FROM invites WHERE group_id=? AND invitee_id=?', gameId, userId);
    return { game: findGame(gameId) };
  }

  // Refusing an offer must also silence any stale button: a decline leaves no
  // trace, so pressing Accept afterwards simply reports a missing invitation.

  // --- Chat-bound games ------------------------------------------------------
  // A game started in a Telegram group is tied to that chat; its members are
  // people of that chat, which keeps recipients from leaking outside it.
  function attachChat(gameId, chatId, chatTitle) {
    const game = findGame(gameId);
    if (!game) throw domainError(404, 'groupNotFound');
    // A chat holds at most one game: two of them would make "the game of this
    // chat" ambiguous, and a draw would target the wrong one.
    const taken = gameForChat(chatId);
    if (taken && taken.id !== game.id) throw domainError(409, 'chatBusy', { name: taken.name });
    if (game.chat_id === null || game.chat_id === undefined) {
      run('UPDATE groups SET chat_id=?, chat_title=? WHERE id=?', Number(chatId), String(chatTitle || '').slice(0, 128), gameId);
    } else if (Number(game.chat_id) !== Number(chatId)) {
      throw domainError(409, 'gameInOtherChat');
    }
    return findGame(gameId);
  }

  function gameForChat(chatId) {
    return q('SELECT * FROM groups WHERE chat_id=? ORDER BY id DESC LIMIT 1', Number(chatId));
  }

  function gamesForChat(chatId) {
    return all('SELECT * FROM groups WHERE chat_id=? ORDER BY id DESC', Number(chatId));
  }

  // A chat-bound game only accepts people who are actually in that chat. The
  // caller passes the ids it can observe (Telegram does not list members), so an
  // empty list is treated as "not verified" rather than "reject everybody".
  function assertChatMember(game, userId, knownChatMembers = null) {
    if (!game.chat_id) return true;
    if (!Array.isArray(knownChatMembers) || knownChatMembers.length === 0) return true;
    if (!knownChatMembers.map(Number).includes(Number(userId))) throw domainError(403, 'notInChat');
    return true;
  }

  function joinByToken(userId, displayName, token) {
    const game = q('SELECT * FROM groups WHERE invite_token=?', String(token || '').slice(0, 64));
    if (!game) throw domainError(404, 'invalidInvite');
    const existing = memberOf(game.id, userId);
    if (game.started && !existing) throw domainError(409, 'alreadyStarted');
    if (!existing) addMember(game.id, userId, displayName);
    return { game, joined: !existing };
  }

  function updateProfile(gameId, userId, patch) {
    const game = findGame(gameId);
    if (!game) throw domainError(404, 'groupNotFound');
    const current = memberOf(gameId, userId);
    if (!current) throw domainError(404, 'notMember');
    const name = patch.name === undefined ? current.name : String(patch.name).trim();
    const wish = patch.wish === undefined ? current.wish : String(patch.wish).trim();
    if (!name) throw domainError(400, 'nameEmpty');
    if (name.length > MAX_NAME) throw domainError(400, 'nameLength', { max: MAX_NAME });
    if (wish.length > MAX_WISH) throw domainError(400, 'wishTooLong', { max: MAX_WISH });
    run('UPDATE members SET name=?,wish=? WHERE group_id=? AND user_id=?', name, wish, gameId, userId);
    return findGame(gameId);
  }

  return {
    // Raw statement helpers are exposed for the rare read the adapters need.
    q, all,
    findGame, memberOf, membersOf, gamesOf, groupFor, groupView,
    createGame, joinByToken, updateProfile, addMember,
    inviteMember, withdrawInvite, invitesFor, pendingInvite, acceptInvite, declineInvite,
    attachChat, gameForChat, gamesForChat, assertChatMember,
    leave, kick, resolveMember,
    updateDetails, requireOwner,
    draw, redraw, shuffledCycle,
    addExclusion, removeExclusion, exclusionNames,
    pendingReminders, markReminder, runReminders,
    formatDeadline, parseDeadline, nowSec,
    localeOf, setLocale,
    // Clock accessor for adapters that must reason about throttling themselves.
    nowMs: () => now(),
  };
}
