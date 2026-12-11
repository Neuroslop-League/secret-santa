// Telegram slash commands — the same game flow as the Mini App, but usable from
// any chat without opening it.
//
// All game logic lives in server/domain.mjs; this module only turns messages
// into domain calls and domain state into replies. Every reply goes through the
// locale catalogue, so one user can work in Russian while another uses English.
// Conversation state (which game you are editing, whether a text answer is
// expected) is kept in memory: after a restart every command still works.
import { escapeHtml, identity, REDRAW_COOLDOWN_MS } from './domain.mjs';
import { translator, translate, resolveLocale, LOCALES } from './i18n.mjs';

const MAX_GROUPS_IN_LIST = 20;
// Telegram's own length limits: a message is at most 4096 characters.
const MAX_MESSAGE = 3900;

// The command list Telegram shows in its menu. Descriptions are localised per
// language, so register the one that matches the interface language.
const COMMAND_IDS = ['new', 'games', 'game', 'open', 'join', 'invite', 'wish', 'name', 'budget',
  'deadline', 'draw', 'redraw', 'who', 'leave', 'kick', 'exclude', 'remind', 'language', 'cancel', 'help'];

// Menu descriptions for one language: [{command, description}].
export function botCommands(locale) {
  const t = translator(locale);
  return COMMAND_IDS.map(command => ({ command, description: t('bot.commands.' + command) }));
}

// Help text for one language (already safe for parse_mode HTML).
export function helpText(locale) {
  return translator(locale)('bot.help').join('\n');
}

// #deprecated — Russian help, kept for older imports.
export const HELP_TEXT = helpText('ru');

function truncate(text, limit = MAX_MESSAGE) {
  return text.length <= limit ? text : text.slice(0, limit - 1) + '…';
}

// Result of a command: text plus optional inline keyboard.
const reply = (text, keyboard) => ({ text: truncate(text), keyboard });

export function createCommands({ domain, botUsername, notify = () => Promise.resolve() }) {
  const {
    q, all,
    findGame, memberOf, membersOf, gamesOf,
    createGame, joinByToken, updateProfile,
    leave, kick, resolveMember,
    updateDetails, draw: domainDraw, redraw: domainRedraw,
    addExclusion, removeExclusion, exclusionNames,
    formatDeadline, parseDeadline, localeOf, setLocale,
    inviteMember, withdrawInvite, invitesFor, acceptInvite, declineInvite,
    gameForChat, gamesForChat, attachChat,
  } = domain;

  // The language of the person being answered. Explicit choice first, then the
  // Telegram profile, then the default.
  const langOf = userId => resolveLocale(localeOf(userId), getState(userId).lang);
  const tr = userId => translator(langOf(userId));
  const localizeError = (err, userId) => {
    const t = tr(userId);
    return err.code && String(err.code).startsWith('errors.') ? t(err.code, err.params) : (err.message || t('bot.somethingWrong'));
  };

  // userId -> { gameId, awaiting, pending }
  const state = new Map();
  const getState = id => state.get(id) || {};
  const setState = (id, patch) => {
    const next = { ...getState(id), ...patch };
    for (const key of ['gameId', 'awaiting', 'pending']) if (next[key] === undefined) delete next[key];
    state.set(id, next);
    return next;
  };
  const clearState = (id, ...keys) => {
    const next = { ...getState(id) };
    for (const key of keys) delete next[key];
    state.set(id, next);
  };

  const appUrl = param => `https://t.me/${botUsername}?startapp=${param}`;
  const openButton = (label, param) => (botUsername ? [[{ text: label, url: appUrl(param) }]] : []);

  // Errors arrive with a catalogue key; hints replace the wording for the cases
  // users actually hit, already translated by the caller.
  const failFor = userId => (err, hints = {}) => reply(escapeHtml(hints[err.status] || localizeError(err, userId)));

  // Translator for somebody else (the invitee), so an invitation arrives in
  // their language rather than the organiser's.
  const t2 = userId => translator(langOf(userId));

  // Accept/Decline buttons for one invitation.
  const inviteKeyboard = (userId, gameId) => [[
    { text: t2(userId)('bot.acceptButton'), callback_data: `ia:${gameId}` },
    { text: t2(userId)('bot.declineButton'), callback_data: `id:${gameId}` },
  ]];

  // Resolve an /add argument: @username, a numeric Telegram id, or a forwarded
  // message the adapter already turned into { id, username }.
  function resolveInvitee(raw) {
    const wanted = String(raw || '').trim();
    if (!wanted) return null;
    const byUsername = wanted.startsWith('@')
      ? q('SELECT id, username, first_name FROM users WHERE lower(username)=lower(?)', wanted.slice(1))
      : null;
    if (byUsername) return { ...byUsername, name: byUsername.first_name };
    if (/^\d+$/.test(wanted)) {
      const byId = q('SELECT id, username, first_name FROM users WHERE id=?', Number(wanted));
      if (byId) return { ...byId, name: byId.first_name };
    }
    return null;
  }

  // Every reply is built from the catalogue in the reader's language.
  function currentGame(userId) {
    const selected = getState(userId).gameId;
    if (selected !== undefined) {
      const game = findGame(selected);
      if (game && memberOf(game.id, userId)) return game;
      clearState(userId, 'gameId');
    }
    return gamesOf(userId)[0] || null;
  }

  function requireGame(userId) {
    const game = currentGame(userId);
    if (!game) return { error: tr(userId)('bot.noGames') };
    setState(userId, { gameId: game.id });
    return { game };
  }

  function detailsLines(game, members, t) {
    const lines = [];
    const filled = members.filter(member => member.wish.trim()).length;
    lines.push(t('bot.gameBudget', { value: game.budget ? escapeHtml(game.budget) : t('common.notSet') }));
    lines.push(t('bot.gameDeadline', { value: game.deadline_at ? escapeHtml(formatDeadline(game.deadline_at)) + ' МСК' : t('common.notSet') }));
    if (!game.started) lines.push(t('bot.gameWishes', { filled, total: members.length }));
    return lines;
  }

  function gameCard(game, userId) {
    const t = tr(userId);
    const members = membersOf(game.id);
    const mine = members.find(member => member.id === userId);
    const lines = [
      `🎁 <b>${escapeHtml(game.name)}</b>`,
      game.started ? t('bot.gameStatusStarted') : t('bot.gameStatusOpen'),
      '',
      ...detailsLines(game, members, t),
      '',
      t('bot.membersTitle', { count: members.length }),
    ];
    for (const member of members) {
      const badges = [];
      if (member.id === game.owner_id) badges.push(t('bot.badgeOwner'));
      if (member.id === userId) badges.push(t('bot.badgeYou'));
      const wishMark = member.wish ? ' ✎' : '';
      lines.push(`• ${escapeHtml(member.name)}${wishMark}${badges.length ? ' — ' + badges.join(', ') : ''}`);
    }
    if (mine && mine.wish) lines.push('', t('bot.myWish'), escapeHtml(mine.wish));
    if (game.started) {
      const recipient = mine?.recipient_id ? members.find(member => member.id === mine.recipient_id) : null;
      lines.push('');
      if (recipient) {
        lines.push(t('bot.youGift', { name: escapeHtml(recipient.name), identity: escapeHtml(identity(recipient)) }));
        lines.push(t('bot.wishLabel', { wish: recipient.wish ? escapeHtml(recipient.wish) : t('bot.wishEmpty') }));
      } else {
        lines.push(t('bot.recipientMissing'));
      }
    } else {
      lines.push('', t('bot.wishHint'));
      lines.push(game.owner_id === userId ? t('bot.ownerNext') : t('bot.waitingOwner'));
    }
    const keyboard = [...openButton(t('bot.buttons.openApp'), 'group_' + game.id)];
    if (game.owner_id === userId && !game.started) {
      keyboard.push([{ text: t('bot.buttons.remind'), callback_data: 'r:' + game.id }]);
      keyboard.push([{ text: t('bot.buttons.exclusions'), callback_data: 'x:' + game.id }]);
    }
    if (game.owner_id === userId && game.started) {
      keyboard.push([{ text: t('bot.buttons.redraw'), callback_data: 'rd:' + game.id }]);
    }
    return reply(lines.join('\n'), keyboard);
  }

  function gamesList(userId) {
    const t = tr(userId);
    const games = gamesOf(userId).slice(0, MAX_GROUPS_IN_LIST);
    if (games.length === 0) return reply(t('bot.noGamesList'));
    const lines = [t('bot.listTitle'), ''];
    const activeId = currentGame(userId)?.id;
    games.forEach((game, index) => {
      const selected = activeId === game.id ? t('bot.listCurrent') : '';
      const status = game.started ? t('bot.listStatusStarted') : t('bot.listStatusOpen');
      lines.push(`${index + 1}. ${escapeHtml(game.name)} — ${status}${selected}`);
    });
    lines.push('', t('bot.listHint'));
    const keyboard = games.slice(0, 10).map((game, index) => ([
      { text: String(index + 1) + '. ' + game.name.slice(0, 20), callback_data: 'g:' + game.id },
    ]));
    return reply(lines.join('\n'), keyboard.length ? keyboard : undefined);
  }

  function ownerRequired(game, userId) {
    if (game.owner_id !== userId) throw Object.assign(new Error(translate('errors.ownerOnly')), { status: 403, code: 'errors.ownerOnly' });
  }

  // Shared by /draw, /redraw and their confirmation buttons.
  function runDraw(userId) {
    const { game, error } = requireGame(userId);
    if (error) return reply(error);
    try {
      domainDraw(game.id, userId, { notify: domainNotify });
    } catch (err) {
      return failFor(userId)(err, { 409: game.started ? tr(userId)('bot.drawAlreadyDone') : undefined });
    }
    return gameCard(findGame(game.id), userId);
  }

  // Outgoing messages (notifications to members) go through the caller's helper.
  const domainNotify = notify;

  // --- Handlers --------------------------------------------------------------
  const handlers = {
    start(userId, user, args) {
      if (args[0] && /^group_\d+$/.test(args[0])) return handlers.open(userId, user, [args[0].slice(6)]);
      if (args[0]) return handlers.join(userId, user, args);
      const t = tr(userId);
      return {
        text: t('bot.welcome').join('\n'),
        keyboard: openButton(t('bot.buttons.openMiniApp'), ''),
      };
    },

    help(userId) {
      return { text: helpText(langOf(userId)) };
    },

    new(userId) {
      setState(userId, { awaiting: 'new' });
      return { text: tr(userId)('bot.newPrompt') };
    },

    games(userId) {
      return gamesList(userId);
    },

    open(userId, user, args) {
      if (args[0] && /^group_\d+$/.test(args[0])) args = [args[0].slice(6)];
      const t = tr(userId);
      const games = gamesOf(userId);
      if (games.length === 0) return { text: t('bot.noGamesCreate') };
      if (!args[0]) {
        setState(userId, { gameId: games[0].id });
        return gameCard(games[0], userId);
      }
      const wanted = args[0].trim();
      const game = (/^\d+$/.test(wanted) && games.find(item => item.id === Number(wanted)))
        || games.find((item, index) => String(index + 1) === wanted)
        || games.find(item => item.name.trim().toLowerCase() === wanted.toLowerCase());
      if (!game) return { text: t('bot.gameNotFound', { name: escapeHtml(wanted) }) };
      setState(userId, { gameId: game.id });
      return gameCard(game, userId);
    },

    game(userId) {
      const { game, error } = requireGame(userId);
      return error ? reply(error) : gameCard(game, userId);
    },

    join(userId, user, args) {
      const t = tr(userId);
      const raw = args.join(' ').trim();
      if (!raw) return { text: t('bot.joinPrompt') };
      let token = raw;
      const match = raw.match(/(?:startapp|start)=([A-Za-z0-9_-]+)/);
      if (match) token = match[1];
      token = token.split(/\s+/)[0].slice(0, 64);
      let result;
      try {
        result = joinByToken(userId, user.name, token);
      } catch (err) {
        return failFor(userId)(err, { 404: t('bot.joinInvalid') });
      }
      setState(userId, { gameId: result.game.id });
      const head = result.joined
        ? t('bot.joined', { name: escapeHtml(result.game.name) })
        : t('bot.alreadyJoined');
      return {
        text: [
          head,
          '',
          result.game.started
            ? t('bot.joinedStarted')
            : (result.game.owner_id === userId ? t('bot.joinedOwner') : t('bot.joinedWaiting')),
          '',
          t('bot.wishHint'),
        ].join('\n'),
        keyboard: openButton(t('bot.buttons.openApp'), 'group_' + result.game.id),
      };
    },

    invite(userId) {
      const t = tr(userId);
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      if (game.started) return { text: t('bot.inviteStarted') };
      return {
        text: [
          t('bot.inviteTitle', { name: escapeHtml(game.name) }),
          '',
          t('bot.inviteLink', { bot: botUsername, token: game.invite_token }),
          '',
          t('bot.inviteBody'),
          t('bot.inviteAlt', { token: game.invite_token }),
        ].join('\n'),
      };
    },

    // /add — the organiser names somebody instead of sending a link. The person
    // becomes a member only after pressing Accept in their own chat with the bot.
    add(userId, user, args) {
      const t = tr(userId);
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      if (game.owner_id !== userId) return { text: t('bot.inviteOwnerOnly') };
      if (game.started) return { text: t('bot.inviteStarted') };
      const raw = args.join(' ').trim();
      if (!raw) {
        return {
          text: t('bot.invitePrompt', { name: escapeHtml(game.name) }),
          keyboard: [[{ text: t('bot.invitesButton'), callback_data: 'iv:' + game.id }]],
        };
      }
      const target = resolveInvitee(raw);
      if (!target) return { text: t('bot.inviteNotKnown', { bot: botUsername }) };
      try {
        inviteMember(game.id, userId, target.id);
      } catch (err) { return failFor(userId)(err); }
      // Tell the invitee; if Telegram refuses (never opened the bot), say so.
      const invite = {
        text: [
          t2(target.id)('bot.invitedBy', { name: escapeHtml(game.name) }),
          '',
          t2(target.id)('bot.invitedByHint', { organiser: escapeHtml(user.name) }),
        ].join('\n'),
        keyboard: inviteKeyboard(target.id, game.id),
      };
      domainNotify(target.id, invite.text, invite.keyboard).catch(() => {});
      return { text: t('bot.inviteSent', { name: escapeHtml(target.name || ('@' + target.username)) }) };
    },

    // /invites — the organiser sees and withdraws outstanding invitations.
    invites(userId) {
      const t = tr(userId);
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      if (game.owner_id !== userId) return { text: t('bot.inviteOwnerOnly') };
      const rows = all("SELECT i.invitee_id, u.first_name FROM invites i JOIN users u ON u.id=i.invitee_id WHERE i.group_id=? ORDER BY i.created_at", game.id);
      if (rows.length === 0) return { text: [t('bot.invitesTitle'), '', t('bot.invitesEmpty'), t('bot.invitesHint')].join('\n') };
      return {
        text: [
          t('bot.invitesTitle'),
          ...rows.map(row => `• ${escapeHtml(row.first_name)}`),
          '',
          t('bot.invitesHint'),
        ].join('\n'),
        keyboard: [[{ text: t('bot.addButton'), callback_data: 'ad:' + game.id }]],
      };
    },

    // /accept and /decline also work from a forwarded invitation.
    accept(userId, user, args) {
      const t = tr(userId);
      const gameId = Number(args[0]);
      const pending = invitesFor(userId);
      const target = gameId ? pending.find(row => row.group_id === gameId) : pending[0];
      if (!target) return { text: t('bot.inviteGone') };
      try {
        const result = acceptInvite(target.group_id, userId, user.name);
        setState(userId, { gameId: result.game.id });
        return { text: t('bot.inviteAccepted', { name: escapeHtml(result.game.name) }), keyboard: openButton(t('bot.buttons.openApp'), 'group_' + result.game.id) };
      } catch (err) { return failFor(userId)(err); }
    },

    decline(userId, user, args) {
      const t = tr(userId);
      const gameId = Number(args[0]);
      const pending = invitesFor(userId);
      const target = gameId ? pending.find(row => row.group_id === gameId) : pending[0];
      if (!target) return { text: t('bot.inviteGone') };
      try {
        declineInvite(target.group_id, userId);
      } catch (err) { return failFor(userId)(err); }
      return { text: t('bot.inviteDeclined', { name: escapeHtml(target.group_name) }) };
    },

    wish(userId, user, args) {
      const t = tr(userId);
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      const mine = memberOf(game.id, userId);
      if (!mine) return { text: t('bot.notInGame') };
      if (args.length === 0) {
        return {
          text: mine.wish
            ? t('bot.wishCurrent', { name: escapeHtml(game.name), wish: escapeHtml(mine.wish) })
            : t('bot.wishUnset'),
        };
      }
      const text = args.join(' ').trim();
      if (['-', 'clear', 'очистить', 'удалить'].includes(text.toLowerCase())) {
        updateProfile(game.id, userId, { wish: '' });
        return { text: t('bot.wishCleared') };
      }
      try { updateProfile(game.id, userId, { wish: text }); } catch (err) { return failFor(userId)(err); }
      return { text: t('bot.wishSaved', { wish: escapeHtml(text) }) };
    },

    name(userId, user, args) {
      const t = tr(userId);
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      const mine = memberOf(game.id, userId);
      if (!mine) return { text: t('bot.notInGame') };
      const text = args.join(' ').trim();
      if (!text) return { text: t('bot.nameCurrent', { name: escapeHtml(mine.name) }) };
      try { updateProfile(game.id, userId, { name: text }); } catch (err) { return failFor(userId)(err); }
      return { text: t('bot.nameSaved', { name: escapeHtml(game.name), you: escapeHtml(text) }) };
    },

    budget(userId, user, args) {
      const t = tr(userId);
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      if (args.length === 0) {
        return { text: game.budget ? t('bot.budgetCurrent', { value: escapeHtml(game.budget) }) : t('bot.budgetUnset') };
      }
      try {
        ownerRequired(game, userId);
        updateDetails(game.id, userId, { budget: args.join(' ') });
      } catch (err) { return failFor(userId)(err); }
      return { text: t('bot.budgetCurrent', { value: escapeHtml(args.join(' ').trim()) }) };
    },

    deadline(userId, user, args) {
      const t = tr(userId);
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      if (args.length === 0) {
        return {
          text: game.deadline_at
            ? t('bot.deadlineCurrent', { value: escapeHtml(formatDeadline(game.deadline_at)) })
            : t('bot.deadlineUnset'),
        };
      }
      const raw = args.join(' ').trim();
      if (raw === '-') {
        try { ownerRequired(game, userId); updateDetails(game.id, userId, { deadline_at: null }); } catch (err) { return failFor(userId)(err); }
        return { text: t('bot.deadlineCleared') };
      }
      let deadline;
      try { deadline = parseDeadline(raw); } catch (err) { return failFor(userId)(err); }
      try { ownerRequired(game, userId); updateDetails(game.id, userId, { deadline_at: deadline }); } catch (err) { return failFor(userId)(err); }
      return { text: t('bot.deadlineSaved', { value: escapeHtml(formatDeadline(deadline)) }) };
    },

    remind(userId) {
      const t = tr(userId);
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      try { ownerRequired(game, userId); } catch (err) { return failFor(userId)(err); }
      if (game.started) return { text: t('bot.remindStarted') };
      const missing = membersOf(game.id).filter(member => !member.wish.trim());
      if (missing.length === 0) return { text: t('bot.remindNothing') };
      for (const member of missing) {
        const text = translate(localeOf(member.id), 'notifications.reminderMissingWish', { name: escapeHtml(game.name) });
        domainNotify(member.id, text, openButton(t('bot.buttons.openApp'), 'group_' + game.id)).catch(() => {});
      }
      return { text: t('bot.remindSent', { sent: missing.length, total: membersOf(game.id).length }) };
    },

    exclude(userId, user, args) {
      const t = tr(userId);
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      try { ownerRequired(game, userId); } catch (err) { return failFor(userId)(err); }
      const pairs = exclusionNames(game.id);
      if (args.length === 0) {
        if (pairs.length === 0) return { text: t('bot.exclusionsNone') };
        return {
          text: [
            t('bot.exclusionsTitle'),
            ...pairs.map(({ a, b }) => `• ${escapeHtml(a.name)} ⇄ ${escapeHtml(b.name)}`),
            '',
            t('bot.exclusionsHint'),
          ].join('\n'),
        };
      }
      const removing = args[0] === '-' || args[0].toLowerCase() === 'remove';
      const targetArg = removing ? args.slice(1).join(' ') : args.join(' ');
      const target = resolveMember(game.id, targetArg);
      if (!target) return { text: t('bot.memberNotFoundArg', { name: escapeHtml(targetArg) }) };
      try {
        if (removing) removeExclusion(game.id, userId, target.id);
        else addExclusion(game.id, userId, target.id);
      } catch (err) { return failFor(userId)(err); }
      return {
        text: removing
          ? t('bot.exclusionRemoved', { name: escapeHtml(target.name) })
          : t('bot.exclusionAdded', { name: escapeHtml(target.name) }),
      };
    },

    kick(userId, user, args) {
      const t = tr(userId);
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      const raw = args.join(' ').trim();
      const memberList = membersOf(game.id);
      const numbered = memberList.map((member, index) => `${index + 1}. ${escapeHtml(member.name)}${member.username ? ' (@' + escapeHtml(member.username) + ')' : ''}`);
      if (!raw) {
        return {
          text: [
            t('bot.kickPrompt'),
            '',
            ...numbered,
            '',
            t('bot.kickExample'),
          ].join('\n'),
        };
      }
      const target = resolveMember(game.id, raw);
      if (!target) return { text: t('bot.memberNotFoundList', { name: escapeHtml(raw), list: numbered.join('\n') }) };
      if (target.id === userId) return { text: t('bot.kickSelf') };
      try { kick(game.id, userId, target.id, { notify: domainNotify }); } catch (err) { return failFor(userId)(err); }
      return { text: t('bot.kickDone', { name: escapeHtml(target.name) }) };
    },

    leave(userId) {
      const t = tr(userId);
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      const others = membersOf(game.id).filter(member => member.id !== userId);
      // Confirmation keeps an accidental /leave from losing the game.
      setState(userId, { pending: { action: 'leave', gameId: game.id } });
      return {
        text: others.length === 0
          ? t('bot.leaveLast', { name: escapeHtml(game.name) })
          : t('bot.leaveConfirm', { name: escapeHtml(game.name) }) + (game.owner_id === userId ? t('bot.leaveOwnerHint') : ''),
        keyboard: [[
          { text: t('bot.buttons.leaveYes'), callback_data: 'lv:' + game.id },
          { text: t('bot.buttons.stay'), callback_data: 'no' },
        ]],
      };
    },

    draw(userId) {
      return runDraw(userId);
    },

    redraw(userId) {
      const t = tr(userId);
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      try { ownerRequired(game, userId); } catch (err) { return failFor(userId)(err); }
      if (!game.started) return { text: t('bot.redrawNotDrawn') };
      // Measure against the game clock, which is what the domain throttles on.
      const drawnAt = (game.drawn_at ?? 0) * 1000;
      const leftMs = REDRAW_COOLDOWN_MS - (domain.nowMs() - drawnAt);
      if (drawnAt && leftMs > 0) {
        return { text: t('bot.redrawCooldown', { minutes: Math.ceil(leftMs / 60000) }) };
      }
      setState(userId, { pending: { action: 'redraw', gameId: game.id } });
      return {
        text: t('bot.redrawConfirm', { name: escapeHtml(game.name) }),
        keyboard: [[
          { text: t('bot.buttons.redrawYes'), callback_data: 'rd:' + game.id },
          { text: t('common.cancel'), callback_data: 'no' },
        ]],
      };
    },

    who(userId) {
      const t = tr(userId);
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      if (!game.started) {
        return { text: t('bot.whoNotDrawn') + (game.owner_id === userId ? t('bot.whoNotDrawnOwner') : t('bot.whoNotDrawnWaiting')) };
      }
      const mine = memberOf(game.id, userId);
      const recipient = mine?.recipient_id
        ? q('SELECT u.id, u.username, m.name, m.wish FROM members m JOIN users u ON u.id=m.user_id WHERE m.group_id=? AND m.user_id=?', game.id, mine.recipient_id)
        : null;
      if (!recipient) return { text: t('bot.whoMissing') };
      return {
        text: [
          t('bot.whoTitle', { name: escapeHtml(game.name) }),
          '',
          `${escapeHtml(recipient.name)} (${escapeHtml(identity(recipient))})`,
          '',
          t('bot.whoWish'),
          recipient.wish ? escapeHtml(recipient.wish) : t('bot.whoNoWish'),
        ].join('\n'),
        keyboard: openButton(t('bot.buttons.openApp'), 'group_' + game.id),
      };
    },

    // /language — the only command that works before joining any game.
    language(userId, user, args) {
      const wanted = String(args[0] || '').toLowerCase();
      const chosen = LOCALES.includes(wanted) ? wanted : null;
      if (!chosen) {
        const t = tr(userId);
        return {
          text: t('common.language') + ': ' + LOCALES.map(code => `/${code}`).join(' · '),
          keyboard: [[
            { text: t('common.languageRu'), callback_data: 'lang:ru' },
            { text: t('common.languageEn'), callback_data: 'lang:en' },
          ]],
        };
      }
      setLocale(userId, chosen);
      setState(userId, { lang: undefined });
      return { text: translator(chosen)('common.language') + ' — ' + translator(chosen)('locale.name') };
    },

    cancel(userId) {
      const had = getState(userId).awaiting || getState(userId).pending;
      clearState(userId, 'awaiting', 'pending');
      const t = tr(userId);
      return { text: had ? t('bot.cancelled') : t('bot.nothingToCancel') };
    },
  };

  const ALWAYS_ALLOWED = new Set(['cancel', 'help', 'start', 'language']);

  function handleText(user, text) {
    const trimmed = String(text || '').trim();
    if (!trimmed) return null;
    const isCommand = trimmed.startsWith('/');

    if (!isCommand) {
      const { awaiting } = getState(user.id);
      if (awaiting === 'new') {
        clearState(user.id, 'awaiting');
        try { return created(user.id, user, trimmed); } catch (err) { return failFor(user.id)(err); }
      }
      return null;
    }

    const [head, ...rest] = trimmed.slice(1).split(/\s+/);
    let [command] = head.split('@');
    // The language picker advertises "/ru · /en"; accept them as shortcuts for
    // "/language ru" and "/language en".
    if (LOCALES.includes(command)) {
      rest.unshift(command);
      command = 'language';
    }
    if (!ALWAYS_ALLOWED.has(command)) clearState(user.id, 'awaiting');
    const handler = handlers[command];
    if (!handler) return { text: tr(user.id)('bot.unknownCommand', { command }) };
    return handler(user.id, user, rest);
  }

  function created(userId, user, name) {
    const t = tr(userId);
    const game = createGame(userId, user.name, name);
    setState(userId, { gameId: game.id });
    return {
      text: [t('bot.gameCreated', { name: escapeHtml(game.name) }), ...t('bot.gameCreatedNext')].join('\n'),
      keyboard: openButton(t('bot.buttons.openApp'), 'group_' + game.id),
      game: game.id,
    };
  }

  // Inline buttons: game selection, confirmations, reminders, exclusions.
  function handleCallback(user, data) {
    const t = tr(user.id);
    const payload = String(data || '');
    if (payload === 'no') return { text: t('bot.nothingChanged') };
    let match = /^lang:(ru|en)$/.exec(payload);
    if (match) {
      setLocale(user.id, match[1]);
      return { text: translator(match[1])('common.language') + ' — ' + translator(match[1])('locale.name') };
    }
    match = /^g:(\d+)$/.exec(payload);
    if (match) {
      const game = findGame(Number(match[1]));
      if (!game || !memberOf(game.id, user.id)) return { text: t('bot.gameMissing') };
      setState(user.id, { gameId: game.id });
      return gameCard(game, user.id);
    }
    match = /^lv:(\d+)$/.exec(payload);
    if (match) {
      const gameId = Number(match[1]);
      clearState(user.id, 'pending');
      try {
        const result = leave(gameId, user.id);
        if (result.deleted) {
          clearState(user.id, 'gameId');
          return { text: t('bot.leftAndDeleted') };
        }
        const handOver = result.owner_id && result.owner_id !== user.id;
        const newOwner = handOver ? membersOf(result.game.id).find(member => member.id === result.owner_id) : null;
        return {
          text: [
            t('bot.leftGame', { name: escapeHtml(result.game.name) }),
            newOwner ? t('bot.newOwner', { name: escapeHtml(newOwner.name) }) : '',
          ].filter(Boolean).join('\n'),
        };
      } catch (err) { return failFor(user.id)(err); }
    }
    match = /^rd:(\d+)$/.exec(payload);
    if (match) {
      const game = findGame(Number(match[1]));
      if (!game) return { text: t('bot.gameMissing') };
      clearState(user.id, 'pending');
      try {
        domainRedraw(game.id, user.id, { notify: domainNotify });
      } catch (err) { return failFor(user.id)(err); }
      return gameCard(findGame(game.id), user.id);
    }
    match = /^iv:(\d+)$/.exec(payload);
    if (match) return handlers.invites(user.id);
    match = /^ad:(\d+)$/.exec(payload);
    if (match) return handlers.add(user.id, user, []);
    match = /^ia:(\d+)$/.exec(payload);
    if (match) return handlers.accept(user.id, user, [match[1]]);
    match = /^id:(\d+)$/.exec(payload);
    if (match) return handlers.decline(user.id, user, [match[1]]);
    match = /^r:(\d+)$/.exec(payload);
    if (match) return handlers.remind(user.id);
    match = /^x:(\d+)$/.exec(payload);
    if (match) return handlers.exclude(user.id, user, []);
    return null;
  }

  return {
    handleText,
    handleCallback,
    help: locale => helpText(locale),
    commands: Object.keys(handlers),
  };
}
