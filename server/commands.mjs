// Telegram slash commands — the same game flow as the Mini App, but usable from
// any chat without opening it.
//
// All game logic lives in server/domain.mjs; this module only turns messages
// into domain calls and domain state into Russian replies. Conversation state
// (which game you are editing, whether a text answer is expected) is kept in
// memory: after a deployment restart every command still works from scratch.
import { escapeHtml, identity, REDRAW_COOLDOWN_MS } from './domain.mjs';

const MAX_GROUPS_IN_LIST = 20;
// Telegram's own length limits: a message is at most 4096 characters.
const MAX_MESSAGE = 3900;

export const BOT_COMMANDS = [
  ['new', 'Создать игру'],
  ['games', 'Мои игры'],
  ['game', 'Текущая игра'],
  ['open', 'Открыть игру'],
  ['join', 'Присоединиться по ссылке'],
  ['invite', 'Ссылка-приглашение'],
  ['wish', 'Пожелание к подарку'],
  ['name', 'Имя в игре'],
  ['budget', 'Бюджет игры'],
  ['deadline', 'Дедлайн игры'],
  ['draw', 'Провести жеребьёвку'],
  ['redraw', 'Перемешать заново'],
  ['who', 'Кому я дарю'],
  ['leave', 'Покинуть игру'],
  ['kick', 'Исключить участника'],
  ['exclude', 'Запретить пару'],
  ['remind', 'Напомнить о пожеланиях'],
  ['cancel', 'Отменить действие'],
  ['help', 'Справка'],
].map(([command, description]) => ({ command, description }));

export const HELP_TEXT = [
  '🎄 <b>Тайный Санта — команды</b>',
  '',
  '<b>Игры</b>',
  '/new — создать игру',
  '/games — мои игры',
  '/join &lt;ссылка или код&gt; — присоединиться',
  '',
  '<b>Внутри игры</b>',
  '/game — текущая игра: участники, бюджет, дедлайн',
  '/open — открыть выбранную игру',
  '/wish &lt;текст&gt; — пожелание к подарку',
  '/wish — показать, /wish - — очистить',
  '/name &lt;имя&gt; — имя в игре',
  '/invite — ссылка-приглашение',
  '/leave — покинуть игру (до жеребьёвки)',
  '',
  '<b>Для организатора</b>',
  '/budget &lt;текст&gt; — бюджет подарка',
  '/deadline &lt;ДД.ММ.ГГГГ ЧЧ:ММ&gt; — дедлайн (МСК)',
  '/remind — напомнить тем, кто без пожелания',
  '/exclude &lt;@user&gt; — не дарить друг другу',
  '/kick &lt;номер|@username|id&gt; — исключить участника',
  '/draw — провести жеребьёвку',
  '/redraw — перемешать заново (не чаще раза в 10 минут)',
  '',
  '/who — кому я дарю',
  '/cancel — отменить текущее действие',
  '/help — эта справка',
].join('\n');

function truncate(text, limit = MAX_MESSAGE) {
  return text.length <= limit ? text : text.slice(0, limit - 1) + '…';
}

// Result of a command: text plus optional inline keyboard.
const reply = (text, keyboard) => ({ text: truncate(text), keyboard });

export function createCommands({ domain, botUsername, notify = () => Promise.resolve() }) {
  const {
    q,
    findGame, memberOf, membersOf, gamesOf,
    createGame, joinByToken, updateProfile,
    leave, kick, resolveMember,
    updateDetails, draw: domainDraw, redraw: domainRedraw,
    addExclusion, removeExclusion, exclusionNames,
    formatDeadline, parseDeadline,
  } = domain;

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

  // Errors from the domain already carry a human message in Russian. Commands
  // may add a friendlier hint for the cases users actually hit.
  const fail = (err, hints = {}) => reply(escapeHtml(hints[err.status] || err.message || 'Что-то пошло не так'));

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
    if (!game) return { error: 'У вас пока нет игр. Создайте: /new — или присоединитесь по ссылке: /join.' };
    setState(userId, { gameId: game.id });
    return { game };
  }

  function detailsLines(game, members) {
    const lines = [];
    const filled = members.filter(member => member.wish.trim()).length;
    lines.push(`<b>Бюджет</b>: ${game.budget ? escapeHtml(game.budget) : 'не задан'}`);
    lines.push(`<b>Дедлайн</b>: ${game.deadline_at ? escapeHtml(formatDeadline(game.deadline_at)) + ' МСК' : 'не задан'}`);
    if (!game.started) lines.push(`<b>Пожелания</b>: ${filled} из ${members.length}`);
    return lines;
  }

  function gameCard(game, userId) {
    const members = membersOf(game.id);
    const mine = members.find(member => member.id === userId);
    const lines = [
      `🎁 <b>${escapeHtml(game.name)}</b>`,
      game.started ? 'Статус: игра началась' : 'Статус: собираем участников',
      '',
      ...detailsLines(game, members),
      '',
      `<b>Участники (${members.length})</b>`,
    ];
    for (const member of members) {
      const badges = [];
      if (member.id === game.owner_id) badges.push('организатор');
      if (member.id === userId) badges.push('вы');
      const wishMark = member.wish ? ' ✎' : '';
      lines.push(`• ${escapeHtml(member.name)}${wishMark}${badges.length ? ' — ' + badges.join(', ') : ''}`);
    }
    if (mine && mine.wish) lines.push('', '<b>Ваше пожелание</b>', escapeHtml(mine.wish));
    if (game.started) {
      const recipient = mine?.recipient_id ? members.find(member => member.id === mine.recipient_id) : null;
      lines.push('');
      if (recipient) {
        lines.push(`<b>Вы дарите</b>: ${escapeHtml(recipient.name)} (${escapeHtml(identity(recipient))})`);
        lines.push(recipient.wish ? `Пожелание: ${escapeHtml(recipient.wish)}` : 'Пожелание: пока нет');
      } else {
        lines.push('Ваш получатель не найден. Проверьте игру в приложении.');
      }
    } else {
      lines.push('', 'Пожелание к подарку: /wish &lt;текст&gt;');
      lines.push(game.owner_id === userId
        ? 'Когда все соберутся: /draw'
        : 'Ждём, когда организатор проведёт жеребьёвку.');
    }
    const keyboard = [...openButton('Открыть в приложении', 'group_' + game.id)];
    if (game.owner_id === userId && !game.started) {
      keyboard.push([{ text: 'Напомнить о пожеланиях', callback_data: 'r:' + game.id }]);
      keyboard.push([{ text: 'Ограничения пар', callback_data: 'x:' + game.id }]);
    }
    if (game.owner_id === userId && game.started) {
      keyboard.push([{ text: '🔄 Перемешать заново', callback_data: 'rd:' + game.id }]);
    }
    return reply(lines.join('\n'), keyboard);
  }

  function gamesList(userId) {
    const games = gamesOf(userId).slice(0, MAX_GROUPS_IN_LIST);
    if (games.length === 0) {
      return reply('Пока нет игр.\n\nСоздайте новую: /new\nИли присоединитесь по ссылке: /join &lt;ссылка&gt;');
    }
    const lines = ['<b>Ваши игры</b>', ''];
    const activeId = currentGame(userId)?.id;
    games.forEach((game, index) => {
      const selected = activeId === game.id ? ' ← текущая' : '';
      const status = game.started ? 'жеребьёвка проведена' : 'собираем участников';
      lines.push(`${index + 1}. ${escapeHtml(game.name)} — ${status}${selected}`);
    });
    lines.push('', 'Выберите игру, чтобы работать с ней: /open &lt;номер&gt;');
    const keyboard = games.slice(0, 10).map((game, index) => ([
      { text: String(index + 1) + '. ' + game.name.slice(0, 20), callback_data: 'g:' + game.id },
    ]));
    return reply(lines.join('\n'), keyboard.length ? keyboard : undefined);
  }

  function ownerRequired(game, userId) {
    if (game.owner_id !== userId) throw Object.assign(new Error('Действие доступно только организатору'), { status: 403 });
  }

  // Shared by /draw, /redraw and their confirmation buttons.
  function runDraw(userId) {
    const { game, error } = requireGame(userId);
    if (error) return reply(error);
    try {
      domainDraw(game.id, userId, { notify: domainNotify });
    } catch (err) {
      return fail(err, { 409: game.started ? 'Жеребьёвка в этой игре уже проведена.' : undefined });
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
      return {
        text: [
          '🎄 <b>Добро пожаловать в Тайного Санту!</b>',
          '',
          'Здесь можно вести игры прямо в чате или открыть красивое мини-приложение.',
          '',
          '<b>С чего начать</b>',
          '/new — создать игру',
          '/join &lt;ссылка&gt; — присоединиться к чужой игре',
          '/games — все ваши игры',
          '',
          'Полный список команд: /help',
        ].join('\n'),
        keyboard: openButton('Открыть приложение', ''),
      };
    },

    help() {
      return { text: HELP_TEXT };
    },

    new(userId) {
      setState(userId, { awaiting: 'new' });
      return { text: 'Как назовём игру? Отправьте название одним сообщением (до 80 символов).\n\nОтмена: /cancel' };
    },

    games(userId) {
      return gamesList(userId);
    },

    open(userId, user, args) {
      if (args[0] && /^group_\d+$/.test(args[0])) args = [args[0].slice(6)];
      const games = gamesOf(userId);
      if (games.length === 0) return { text: 'Пока нет игр. Создайте: /new' };
      if (!args[0]) {
        setState(userId, { gameId: games[0].id });
        return gameCard(games[0], userId);
      }
      const wanted = args[0].trim();
      const game = (/^\d+$/.test(wanted) && games.find(item => item.id === Number(wanted)))
        || games.find((item, index) => String(index + 1) === wanted)
        || games.find(item => item.name.trim().toLowerCase() === wanted.toLowerCase());
      if (!game) return { text: `Игра «${escapeHtml(wanted)}» не найдена. Список: /games` };
      setState(userId, { gameId: game.id });
      return gameCard(game, userId);
    },

    game(userId) {
      const { game, error } = requireGame(userId);
      return error ? reply(error) : gameCard(game, userId);
    },

    join(userId, user, args) {
      const raw = args.join(' ').trim();
      if (!raw) return { text: 'Пришлите ссылку-приглашение или код:\n/join https://t.me/бот?startapp=КОД' };
      let token = raw;
      const match = raw.match(/(?:startapp|start)=([A-Za-z0-9_-]+)/);
      if (match) token = match[1];
      token = token.split(/\s+/)[0].slice(0, 64);
      let result;
      try {
        result = joinByToken(userId, user.name, token);
      } catch (err) {
        return fail(err, { 404: 'Приглашение недействительно. Проверьте ссылку.' });
      }
      setState(userId, { gameId: result.game.id });
      const head = result.joined
        ? `Вы присоединились к игре «${escapeHtml(result.game.name)}».`
        : 'Вы уже в этой игре.';
      return {
        text: [
          head,
          '',
          result.game.started
            ? 'Игра уже началась — ваш получатель: /who'
            : (result.game.owner_id === userId ? 'Вы организатор. Когда все соберутся: /draw' : 'Ждём организатора. Пожелание: /wish'),
          '',
          'Пожелание к подарку: /wish',
        ].join('\n'),
        keyboard: openButton('Открыть в приложении', 'group_' + result.game.id),
      };
    },

    invite(userId) {
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      if (game.started) return { text: 'Игра уже началась, новые участники не нужны.' };
      return {
        text: [
          `Приглашение в игру «${escapeHtml(game.name)}»:`,
          '',
          `https://t.me/${botUsername}?startapp=${game.invite_token}`,
          '',
          'Отправьте ссылку друзьям — она открывает приложение и добавляет в игру.',
          'Или перешлите текст: /join ' + game.invite_token,
        ].join('\n'),
      };
    },

    wish(userId, user, args) {
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      const mine = memberOf(game.id, userId);
      if (!mine) return { text: 'Вы не участник этой игры.' };
      if (args.length === 0) {
        return {
          text: mine.wish
            ? `Ваше пожелание в игре «${escapeHtml(game.name)}»:\n\n${escapeHtml(mine.wish)}\n\nИзменить: /wish новый текст\nОчистить: /wish -`
            : 'Пожелание пока не задано. Отправьте: /wish люблю чай и книги',
        };
      }
      const text = args.join(' ').trim();
      if (['-', 'clear', 'очистить', 'удалить'].includes(text.toLowerCase())) {
        updateProfile(game.id, userId, { wish: '' });
        return { text: 'Пожелание очищено.' };
      }
      try { updateProfile(game.id, userId, { wish: text }); } catch (err) { return fail(err); }
      return { text: `Пожелание сохранено: ${escapeHtml(text)}` };
    },

    name(userId, user, args) {
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      const mine = memberOf(game.id, userId);
      if (!mine) return { text: 'Вы не участник этой игры.' };
      const text = args.join(' ').trim();
      if (!text) return { text: `Сейчас вас зовут «${escapeHtml(mine.name)}».\nИзменить: /name новое имя` };
      try { updateProfile(game.id, userId, { name: text }); } catch (err) { return fail(err); }
      return { text: `В игре «${escapeHtml(game.name)}» вас теперь зовут «${escapeHtml(text)}».` };
    },

    budget(userId, user, args) {
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      if (args.length === 0) {
        return { text: game.budget ? `Бюджет игры: ${escapeHtml(game.budget)}` : 'Бюджет не задан. Установить: /budget 2000 ₽' };
      }
      try {
        ownerRequired(game, userId);
        updateDetails(game.id, userId, { budget: args.join(' ') });
      } catch (err) { return fail(err); }
      return { text: `Бюджет игры: ${escapeHtml(args.join(' ').trim())}` };
    },

    deadline(userId, user, args) {
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      if (args.length === 0) {
        return {
          text: game.deadline_at
            ? `Дедлайн: ${escapeHtml(formatDeadline(game.deadline_at))} МСК\nИзменить: /deadline ДД.ММ.ГГГГ ЧЧ:ММ\nСнять: /deadline -`
            : 'Дедлайн не задан. Указать: /deadline 31.12.2026 18:00 (время московское)',
        };
      }
      const raw = args.join(' ').trim();
      if (raw === '-') {
        try { ownerRequired(game, userId); updateDetails(game.id, userId, { deadline_at: null }); } catch (err) { return fail(err); }
        return { text: 'Дедлайн снят.' };
      }
      let deadline;
      try { deadline = parseDeadline(raw); } catch (err) { return fail(err); }
      try { ownerRequired(game, userId); updateDetails(game.id, userId, { deadline_at: deadline }); } catch (err) { return fail(err); }
      return { text: `Дедлайн: ${escapeHtml(formatDeadline(deadline))} МСК. Напомню участникам за 24 часа и за 2 часа.` };
    },

    remind(userId) {
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      try { ownerRequired(game, userId); } catch (err) { return fail(err); }
      if (game.started) return { text: 'Игра уже началась — напоминать не о чем.' };
      const missing = membersOf(game.id).filter(member => !member.wish.trim());
      if (missing.length === 0) return { text: 'У всех участников уже есть пожелания.' };
      for (const member of missing) {
        domainNotify(member.id,
          `🔔 Напоминание из игры «${escapeHtml(game.name)}»: заполните пожелание к подарку.\n\nЭто можно сделать здесь: /wish или в приложении.`,
          openButton('Открыть в приложении', 'group_' + game.id)).catch(() => {});
      }
      return { text: `Напоминание отправлено: ${missing.length} из ${membersOf(game.id).length}.` };
    },

    exclude(userId, user, args) {
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      try { ownerRequired(game, userId); } catch (err) { return fail(err); }
      const pairs = exclusionNames(game.id);
      if (args.length === 0) {
        if (pairs.length === 0) {
          return { text: 'Ограничений нет.\n\nДобавить: /exclude @user — эта пара не будет дарить друг другу.\nСнять: /exclude - @user' };
        }
        return {
          text: [
            '<b>Ограничения пар</b>',
            ...pairs.map(({ a, b }) => `• ${escapeHtml(a.name)} ⇄ ${escapeHtml(b.name)}`),
            '',
            'Добавить: /exclude @user, снять: /exclude - @user',
          ].join('\n'),
        };
      }
      const removing = args[0] === '-' || args[0].toLowerCase() === 'remove';
      const targetArg = removing ? args.slice(1).join(' ') : args.join(' ');
      const target = resolveMember(game.id, targetArg);
      if (!target) return { text: `Участник «${escapeHtml(targetArg)}» не найден. Список: /game` };
      try {
        if (removing) removeExclusion(game.id, userId, target.id);
        else addExclusion(game.id, userId, target.id);
      } catch (err) { return fail(err); }
      return {
        text: removing
          ? `Ограничение снято: ${escapeHtml(target.name)}.`
          : `Готово: вы и ${escapeHtml(target.name)} не дарите друг другу.`,
      };
    },

    kick(userId, user, args) {
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      const raw = args.join(' ').trim();
      const memberList = membersOf(game.id);
      const numbered = memberList.map((member, index) => `${index + 1}. ${escapeHtml(member.name)}${member.username ? ' (@' + escapeHtml(member.username) + ')' : ''}`);
      if (!raw) {
        return {
          text: [
            'Кого исключить? Укажите номер, @username или Telegram ID:',
            '',
            ...numbered,
            '',
            'Пример: /kick 2',
          ].join('\n'),
        };
      }
      const target = resolveMember(game.id, raw);
      if (!target) return { text: `Участник «${escapeHtml(raw)}» не найден.\n\n${numbered.join('\n')}` };
      if (target.id === userId) return { text: 'Себя исключить нельзя. Чтобы выйти из игры: /leave' };
      try { kick(game.id, userId, target.id, { notify: domainNotify }); } catch (err) { return fail(err); }
      return { text: `Участник ${escapeHtml(target.name)} исключён из игры.` };
    },

    leave(userId) {
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      const others = membersOf(game.id).filter(member => member.id !== userId);
      // Confirmation keeps an accidental /leave from losing the game.
      setState(userId, { pending: { action: 'leave', gameId: game.id } });
      return {
        text: others.length === 0
          ? `Вы последний участник игры «${escapeHtml(game.name)}» — она будет удалена.`
          : `Покинуть игру «${escapeHtml(game.name)}»?${game.owner_id === userId ? '\nВы организатор: права перейдут следующему участнику.' : ''}`,
        keyboard: [[
          { text: 'Да, покинуть', callback_data: 'lv:' + game.id },
          { text: 'Остаться', callback_data: 'no' },
        ]],
      };
    },

    draw(userId) {
      return runDraw(userId);
    },

    redraw(userId) {
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      try { ownerRequired(game, userId); } catch (err) { return fail(err); }
      if (!game.started) return { text: 'Жеребьёвка ещё не проведена. Начать: /draw' };
      // Measure against the game clock, which is what the domain throttles on.
      const drawnAt = (game.drawn_at ?? 0) * 1000;
      const leftMs = REDRAW_COOLDOWN_MS - (domain.nowMs() - drawnAt);
      if (drawnAt && leftMs > 0) {
        // Cooldown counts from the last draw, including the very first one.
        return { text: `Повторная жеребьёвка возможна через ${Math.ceil(leftMs / 60000)} мин.` };
      }
      setState(userId, { pending: { action: 'redraw', gameId: game.id } });
      return {
        text: `Перемешать участников игры «${escapeHtml(game.name)}» заново?\nВсе получат новое уведомление.`,
        keyboard: [[
          { text: 'Да, перемешать заново', callback_data: 'rd:' + game.id },
          { text: 'Отмена', callback_data: 'no' },
        ]],
      };
    },

    who(userId) {
      const { game, error } = requireGame(userId);
      if (error) return reply(error);
      if (!game.started) {
        return { text: 'Жеребьёвка ещё не проведена. ' + (game.owner_id === userId ? 'Начать: /draw' : 'Подождите организатора.') };
      }
      const mine = memberOf(game.id, userId);
      const recipient = mine?.recipient_id
        ? q('SELECT u.id, u.username, m.name, m.wish FROM members m JOIN users u ON u.id=m.user_id WHERE m.group_id=? AND m.user_id=?', game.id, mine.recipient_id)
        : null;
      if (!recipient) return { text: 'Получатель ещё не назначен. Проверьте игру: /game' };
      return {
        text: [
          `<b>Вы дарите подарок</b> в игре «${escapeHtml(game.name)}»:`,
          '',
          `${escapeHtml(recipient.name)} (${escapeHtml(identity(recipient))})`,
          '',
          '<b>Пожелание</b>',
          recipient.wish ? escapeHtml(recipient.wish) : 'Пока нет пожеланий.',
        ].join('\n'),
        keyboard: openButton('Открыть в приложении', 'group_' + game.id),
      };
    },

    cancel(userId) {
      const had = getState(userId).awaiting || getState(userId).pending;
      clearState(userId, 'awaiting', 'pending');
      return { text: had ? 'Действие отменено.' : 'Нечего отменять.' };
    },
  };

  const ALWAYS_ALLOWED = new Set(['cancel', 'help', 'start']);

  function handleText(user, text) {
    const trimmed = String(text || '').trim();
    if (!trimmed) return null;
    const isCommand = trimmed.startsWith('/');

    if (!isCommand) {
      const { awaiting } = getState(user.id);
      if (awaiting === 'new') {
        clearState(user.id, 'awaiting');
        try { return created(user.id, user, trimmed); } catch (err) { return fail(err); }
      }
      return null;
    }

    const [head, ...rest] = trimmed.slice(1).split(/\s+/);
    const [command] = head.split('@');
    if (!ALWAYS_ALLOWED.has(command)) clearState(user.id, 'awaiting');
    const handler = handlers[command];
    if (!handler) return { text: `Неизвестная команда: /${command}\n\nСправка: /help` };
    return handler(user.id, user, rest);
  }

  function created(userId, user, name) {
    const game = createGame(userId, user.name, name);
    setState(userId, { gameId: game.id });
    return {
      text: [
        `Игра «${escapeHtml(game.name)}» создана.`,
        '',
        'Дальше:',
        '/invite — позвать участников',
        '/wish — рассказать о пожеланиях',
        '/budget 2000 ₽ — задать бюджет',
        '/deadline 31.12.2026 18:00 — задать дедлайн',
        '/draw — провести жеребьёвку (когда соберутся все)',
      ].join('\n'),
      keyboard: openButton('Открыть в приложении', 'group_' + game.id),
      game: game.id,
    };
  }

  // Inline buttons: game selection, confirmations, reminders, exclusions.
  function handleCallback(user, data) {
    const payload = String(data || '');
    if (payload === 'no') return { text: 'Хорошо, ничего не меняю.' };
    let match = /^g:(\d+)$/.exec(payload);
    if (match) {
      const game = findGame(Number(match[1]));
      if (!game || !memberOf(game.id, user.id)) return { text: 'Игра не найдена.' };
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
          return { text: 'Вы вышли из игры. Игра удалена — в ней не осталось участников.' };
        }
        const handOver = result.owner_id && result.owner_id !== user.id;
        const newOwner = handOver ? membersOf(result.game.id).find(member => member.id === result.owner_id) : null;
        return {
          text: [
            `Вы покинули игру «${escapeHtml(result.game.name)}».`,
            newOwner ? `Организатором стал ${escapeHtml(newOwner.name)}.` : '',
          ].filter(Boolean).join(''),
        };
      } catch (err) { return fail(err); }
    }
    match = /^rd:(\d+)$/.exec(payload);
    if (match) {
      const game = findGame(Number(match[1]));
      if (!game) return { text: 'Игра не найдена.' };
      clearState(user.id, 'pending');
      try {
        domainRedraw(game.id, user.id, { notify: domainNotify });
      } catch (err) { return fail(err); }
      return gameCard(findGame(game.id), user.id);
    }
    match = /^r:(\d+)$/.exec(payload);
    if (match) return handlers.remind(user.id);
    match = /^x:(\d+)$/.exec(payload);
    if (match) return handlers.exclude(user.id, user, []);
    return null;
  }

  return {
    handleText,
    handleCallback,
    help: HELP_TEXT,
    commands: Object.keys(handlers),
  };
}
