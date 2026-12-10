// Telegram slash commands — the same game flow as the Mini App, but usable from
// any chat without opening it.
//
// Conversation state (which game you are editing, whether you are waiting for a
// wish) is kept in memory: during a deployment restart nobody may be halfway
// through a flow, and every command still works from scratch afterwards. Game
// data itself always lives in SQLite.
import { randomBytes, randomInt } from 'node:crypto';

const MAX_NAME = 80;
const MAX_WISH = 1000;
const MAX_GROUPS_IN_LIST = 20;

// Telegram's own length limits: a message is at most 4096 characters.
const MAX_MESSAGE = 3900;

export const HELP_TEXT = [
  '🎄 <b>Тайный Санта — команды</b>',
  '',
  '<b>Игры</b>',
  '/new — создать игру',
  '/games — мои игры',
  '/join &lt;ссылка или код&gt; — присоединиться',
  '',
  '<b>Внутри игры</b>',
  '/game — текущая игра: участники и статус',
  '/open — открыть выбранную игру',
  '/wish &lt;текст&gt; — пожелание к подарку',
  '/wish — очистить пожелание',
  '/name &lt;имя&gt; — имя в игре',
  '/invite — ссылка-приглашение',
  '/draw — провести жеребьёвку (организатор)',
  '/who — кому я дарю',
  '',
  '/cancel — отменить текущее действие',
  '/help — эта справка',
].join('\n');

// Buttons that open Mini App deep links (game_<id> / invite token) are added by
// the caller, which knows the bot username and public URL.
const escapeHtml = value => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

const identity = person => person.username ? '@' + person.username : 'ID: ' + person.id;

function truncate(text, limit = MAX_MESSAGE) {
  return text.length <= limit ? text : text.slice(0, limit - 1) + '…';
}

// Result of a command: text plus optional inline keyboard.
const reply = (text, keyboard) => ({ text: truncate(text), keyboard });

export function createCommands({ db, q, all, run, notify, botUsername }) {
  // userId -> { gameId, awaiting }
  const state = new Map();
  const getState = id => state.get(id) || {};
  const setState = (id, patch) => {
    const next = { ...getState(id), ...patch };
    if (next.gameId === undefined) delete next.gameId;
    if (next.awaiting === undefined) delete next.awaiting;
    state.set(id, next);
    return next;
  };
  const clearState = (id, ...keys) => {
    const next = { ...getState(id) };
    for (const key of keys) delete next[key];
    state.set(id, next);
  };

  const inviteUrl = token => `https://t.me/${botUsername}?startapp=${token}`;
  const appUrl = param => `https://t.me/${botUsername}?startapp=${param}`;

  // The Mini App is the primary interface; every screen offers a way back to it.
  const openButton = (label, param) => (botUsername ? [[{ text: label, url: appUrl(param) }]] : []);

  function upsertUser(chat, fullName) {
    const id = chat.id;
    const username = typeof chat.username === 'string' ? chat.username : null;
    const firstName = String(fullName || chat.first_name || 'Участник').slice(0, 128);
    run(
      'INSERT INTO users(id,username,first_name) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET username=excluded.username,first_name=excluded.first_name',
      id, username, firstName,
    );
    return q('SELECT * FROM users WHERE id=?', id);
  }

  const memberOf = (gameId, userId) => q('SELECT * FROM members WHERE group_id=? AND user_id=?', gameId, userId);
  const findGame = gameId => q('SELECT * FROM groups WHERE id=?', gameId);
  const gamesOf = userId => all(
    'SELECT g.* FROM groups g JOIN members m ON m.group_id=g.id WHERE m.user_id=? ORDER BY g.id DESC',
    userId,
  );

  // Resolve "the game this user is talking about": the selected one, otherwise
  // the newest game the user belongs to.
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

  // A compact, copy-pasteable game card.
  function gameCard(game, userId) {
    const members = all(
      'SELECT u.id, u.username, m.name, m.wish, m.recipient_id FROM members m JOIN users u ON u.id=m.user_id WHERE m.group_id=? ORDER BY m.rowid',
      game.id,
    );
    const mine = members.find(m => m.id === userId);
    const lines = [
      `🎁 <b>${escapeHtml(game.name)}</b>`,
      game.started ? 'Статус: игра началась' : 'Статус: собираем участников',
      '',
      `<b>Участники (${members.length})</b>`,
    ];
    for (const member of members) {
      const badges = [];
      if (member.id === game.owner_id) badges.push('организатор');
      if (member.id === userId) badges.push('вы');
      const card = member.wish ? ' ✎' : '';
      lines.push(`• ${escapeHtml(member.name)}${card}${badges.length ? ' — ' + badges.join(', ') : ''}`);
    }
    if (mine && mine.wish) {
      lines.push('', `<b>Ваше пожелание</b>`, escapeHtml(mine.wish));
    }
    if (game.started) {
      const recipient = mine?.recipient_id ? members.find(m => m.id === mine.recipient_id) : null;
      lines.push('');
      if (recipient) {
        lines.push(`<b>Вы дарите</b>: ${escapeHtml(recipient.name)} (${escapeHtml(identity(recipient))})`);
        lines.push(recipient.wish ? `Пожелание: ${escapeHtml(recipient.wish)}` : 'Пожелание: пока нет');
      } else {
        // Someone can join between draw attempts only by being in the group, so
        // this case is rare — but never print an empty "you gift" line.
        lines.push('Ваш получатель не найден. Проверьте игру в приложении.');
      }
    } else {
      lines.push('', 'Не забудьте заполнить пожелание: /wish &lt;текст&gt;');
      lines.push(game.owner_id === userId
        ? 'Когда все соберутся: /draw'
        : 'Ждём, когда организатор проведёт жеребьёвку.');
    }
    const keyboard = openButton('Открыть в приложении', 'group_' + game.id);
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

  function requireOwner(game, userId) {
    if (game.owner_id !== userId) {
      return 'Жеребьёвку проводит только организатор игры.';
    }
    return null;
  }

  function draw(userId) {
    const { game, error } = requireGame(userId);
    if (error) return { text: error };
    const denied = requireOwner(game, userId);
    if (denied) return { text: denied };
    if (game.started) return { text: 'Жеребьёвка в этой игре уже проведена.' };
    const ids = all('SELECT user_id FROM members WHERE group_id=?', game.id).map(row => row.user_id);
    if (ids.length < 2) return { text: 'Нужно как минимум два участника. Позовите друзей: /invite' };

    // Same cryptographically shuffled cycle as the Mini App's draw endpoint.
    for (let i = ids.length - 1; i > 0; i -= 1) {
      const j = randomInt(i + 1);
      [ids[i], ids[j]] = [ids[j], ids[i]];
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const changed = run('UPDATE groups SET started=1 WHERE id=? AND started=0', game.id);
      if (changed.changes !== 1) {
        db.exec('ROLLBACK');
        return { text: 'Жеребьёвка уже проведена.' };
      }
      ids.forEach((memberId, index) => {
        run(
          'UPDATE members SET recipient_id=? WHERE group_id=? AND user_id=?',
          ids[(index + 1) % ids.length], game.id, memberId,
        );
      });
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    const drawn = findGame(game.id);
    // Notify everyone in the background; a failed message must not undo the draw.
    for (const memberId of ids) {
      notify(memberId, [
        `🎁 Жеребьёвка в игре «${game.name}» состоялась!`,
        'Узнать получателя: /who',
      ].join('\n'), openButton('Открыть в приложении', 'group_' + game.id)).catch(() => {});
    }
    return gameCard(drawn, userId);
  }

  // --- Free-text steps -------------------------------------------------------
  function awaitingWish(userId) {
    setState(userId, { awaiting: 'wish' });
    return { text: 'Отправьте одним сообщением пожелание к подарку (до 1000 символов).\n\nОтмена: /cancel' };
  }

  // --- Command implementations ----------------------------------------------
  const handlers = {
    start(userId, user, args) {
      // Deep links arrive as "/start <payload>" even in chats (t.me/bot?start=…).
      // The Mini App uses the same start_param, so both forms are understood.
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

    new(userId, user) {
      // The next message becomes the game name; any command cancels it.
      setState(userId, { awaiting: 'new' });
      return {
        text: 'Как назовём игру? Отправьте название одним сообщением (до 80 символов).\n\nОтмена: /cancel',
      };
    },

    games(userId) {
      return gamesList(userId);
    },

    open(userId, user, args) {
      // Accept "group_5" as well, so a link copied from the Mini App works.
      if (args[0] && /^group_\d+$/.test(args[0])) args = [args[0].slice(6)];
      const games = gamesOf(userId);
      if (games.length === 0) return { text: 'Пока нет игр. Создайте: /new' };
      if (!args[0]) {
        // "/open" without an argument selects the newest game and shows it.
        setState(userId, { gameId: games[0].id });
        return gameCard(games[0], userId);
      }
      const wanted = args[0].trim();
      // Resolution order: exact game id (deep links, buttons), then the number
      // from /games, then the title. Id first keeps "group_5" unambiguous even
      // when the list is ordered differently.
      const game = /^\d+$/.test(wanted) && games.find(item => item.id === Number(wanted))
        || games.find((item, index) => String(index + 1) === wanted)
        || games.find(item => item.name.trim().toLowerCase() === wanted.toLowerCase());
      if (!game) return { text: `Игра «${escapeHtml(wanted)}» не найдена. Список: /games` };
      setState(userId, { gameId: game.id });
      return gameCard(game, userId);
    },

    game(userId) {
      const { game, error } = requireGame(userId);
      if (error) return { text: error };
      return gameCard(game, userId);
    },

    join(userId, user, args) {
      const raw = args.join(' ').trim();
      if (!raw) return { text: 'Пришлите ссылку-приглашение или код:\n/join https://t.me/бот?startapp=КОД' };
      // Accept a full t.me link, a bare token, or "startapp=<token>".
      let token = raw;
      const match = raw.match(/(?:startapp|start)=([A-Za-z0-9_-]+)/);
      if (match) token = match[1];
      token = token.split(/\s+/)[0].slice(0, 64);
      const game = q('SELECT * FROM groups WHERE invite_token=?', token);
      if (!game) return { text: 'Приглашение недействительно. Проверьте ссылку.' };
      if (game.started && !memberOf(game.id, userId)) return { text: 'Эта игра уже началась — присоединиться нельзя.' };
      const existing = memberOf(game.id, userId);
      if (!existing) {
        run('INSERT INTO members(group_id,user_id,name) VALUES(?,?,?)', game.id, userId, user.name.slice(0, MAX_NAME));
      }
      setState(userId, { gameId: game.id });
      const head = existing ? 'Вы уже в этой игре.' : `Вы присоединились к игре «${escapeHtml(game.name)}».`;
      return {
        text: [
          head,
          '',
          game.started
            ? 'Игра уже началась — ваш получатель: /who'
            : (game.owner_id === userId ? 'Вы организатор. Когда все соберутся: /draw' : 'Ждём организатора. Пожелание: /wish'),
          '',
          'Пожелание к подарку: /wish',
        ].join('\n'),
        keyboard: openButton('Открыть в приложении', 'group_' + game.id),
      };
    },

    invite(userId) {
      const { game, error } = requireGame(userId);
      if (error) return { text: error };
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
      if (args.length === 0) {
        // "/wish" — show the current wish; "/wish -" or "/wish clear" clears it.
        const { game, error } = requireGame(userId);
        if (error) return { text: error };
        const mine = memberOf(game.id, userId);
        if (!mine) return { text: 'Вы не участник этой игры.' };
        return {
          text: mine.wish
            ? `Ваше пожелание в игре «${escapeHtml(game.name)}»:\n\n${escapeHtml(mine.wish)}\n\nИзменить: /wish новый текст\nОчистить: /wish -`
            : 'Пожелание пока не задано. Отправьте: /wish люблю чай и книги',
        };
      }
      const { game, error } = requireGame(userId);
      if (error) return { text: error };
      const mine = memberOf(game.id, userId);
      if (!mine) return { text: 'Вы не участник этой игры.' };
      const text = args.join(' ').trim();
      if (['-', 'clear', 'очистить', 'удалить'].includes(text.toLowerCase())) {
        run('UPDATE members SET wish=? WHERE group_id=? AND user_id=?', '', game.id, userId);
        return { text: 'Пожелание очищено.' };
      }
      if (text.length > MAX_WISH) return { text: `Слишком длинно: ${text.length} из ${MAX_WISH} символов.` };
      run('UPDATE members SET wish=? WHERE group_id=? AND user_id=?', text, game.id, userId);
      return { text: `Пожелание сохранено: ${escapeHtml(text)}` };
    },

    name(userId, user, args) {
      const { game, error } = requireGame(userId);
      if (error) return { text: error };
      const mine = memberOf(game.id, userId);
      if (!mine) return { text: 'Вы не участник этой игры.' };
      const text = args.join(' ').trim();
      if (!text) return { text: `Сейчас вас зовут «${escapeHtml(mine.name)}».\nИзменить: /name новое имя` };
      if (text.length > MAX_NAME) return { text: `Слишком длинно: ${text.length} из ${MAX_NAME} символов.` };
      run('UPDATE members SET name=? WHERE group_id=? AND user_id=?', text, game.id, userId);
      return { text: `В игре «${escapeHtml(game.name)}» вас теперь зовут «${escapeHtml(text)}».` };
    },

    draw(userId) {
      return draw(userId);
    },

    who(userId) {
      const { game, error } = requireGame(userId);
      if (error) return { text: error };
      if (!game.started) {
        return { text: 'Жеребьёвка ещё не проведена. ' + (game.owner_id === userId ? 'Начать: /draw' : 'Подождите организатора.') };
      }
      const mine = memberOf(game.id, userId);
      const recipient = mine?.recipient_id ? q('SELECT u.id, u.username, m.name, m.wish FROM members m JOIN users u ON u.id=m.user_id WHERE m.group_id=? AND m.user_id=?', game.id, mine.recipient_id) : null;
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
      const had = getState(userId).awaiting;
      clearState(userId, 'awaiting');
      return { text: had ? 'Действие отменено.' : 'Нечего отменять.' };
    },
  };

  // Commands that are meaningful in the middle of another step as well.
  const ALWAYS_ALLOWED = new Set(['cancel', 'help', 'start']);

  // Commands may run before the Mini App ever saw this user, so make sure the
  // foreign keys behind groups/members always resolve. Idempotent by design.
  function ensureUser(user) {
    run(
      'INSERT INTO users(id,username,first_name) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET username=excluded.username,first_name=excluded.first_name',
      user.id, user.username ?? null, String(user.name || 'Участник').slice(0, 128),
    );
  }

  // handleText(user, text) -> { text, keyboard } | null
  // `user` is { id, name, username } resolved by the caller. Returning null
  // means "not handled here", which lets the caller decide what to do next.
  function handleText(user, text) {
    const trimmed = String(text || '').trim();
    if (!trimmed) return null;
    ensureUser(user);
    const isCommand = trimmed.startsWith('/');

    if (!isCommand) {
      const { awaiting } = getState(user.id);
      if (awaiting === 'new') {
        clearState(user.id, 'awaiting');
        return create(user.id, user, trimmed);
      }
      if (awaiting === 'wish') {
        clearState(user.id, 'awaiting');
        return handlers.wish(user.id, user, [trimmed]);
      }
      return null;
    }

    // "/wish@some_bot аргумент" — strip the bot mention.
    const [head, ...rest] = trimmed.slice(1).split(/\s+/);
    const [command] = head.split('@');
    if (!ALWAYS_ALLOWED.has(command)) clearState(user.id, 'awaiting');
    const handler = handlers[command];
    if (!handler) {
      return { text: `Неизвестная команда: /${command}\n\nСправка: /help` };
    }
    return handler(user.id, user, rest);
  }

  function create(userId, user, name) {
    const clean = String(name).trim();
    if (!clean) return { text: 'Название не может быть пустым. Отправьте текст: /new' };
    if (clean.length > MAX_NAME) return { text: `Слишком длинное название: ${clean.length} из ${MAX_NAME} символов.` };
    // 18 random bytes -> 24 base64url characters, same shape as the API's tokens.
    const invite = randomBytes(18).toString('base64url');
    db.exec('BEGIN IMMEDIATE');
    let gameId;
    try {
      gameId = Number(run('INSERT INTO groups(name,owner_id,invite_token) VALUES(?,?,?)', clean, userId, invite).lastInsertRowid);
      run('INSERT INTO members(group_id,user_id,name) VALUES(?,?,?)', gameId, userId, user.name.slice(0, MAX_NAME));
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    setState(userId, { gameId });
    const game = findGame(gameId);
    return {
      text: [
        `Игра «${escapeHtml(clean)}» создана.`,
        '',
        'Дальше:',
        `/invite — позвать участников`,
        `/wish — рассказать о пожеланиях`,
        `/draw — провести жеребьёвку (когда соберутся все)`,
      ].join('\n'),
      keyboard: openButton('Открыть в приложении', 'group_' + gameId),
      game: game.id,
    };
  }

  // Callback buttons carry "g:<id>" — selecting a game from the list.
  function handleCallback(user, data) {
    ensureUser(user);
    const match = /^g:(\d+)$/.exec(String(data || ''));
    if (!match) return null;
    const game = findGame(Number(match[1]));
    if (!game || !memberOf(game.id, user.id)) return { text: 'Игра не найдена.' };
    setState(user.id, { gameId: game.id });
    return gameCard(game, user.id);
  }

  return {
    handleText,
    handleCallback,
    help: HELP_TEXT,
    commands: Object.keys(handlers),
  };
}
