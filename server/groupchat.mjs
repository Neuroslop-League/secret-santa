// Group-chat behaviour for the bot.
//
// The bot used to answer in private chats only. Groups are now supported, but
// with a strict rule: nothing that belongs to one person may appear in a group.
// Recipients, wishes, budgets and personal settings are answered in the private
// chat or in the Mini App; a group only ever sees the game name, its member
// names and its status.
//
// Keeping this in its own module makes the rule testable without Telegram: the
// tests call chatCommand() directly and assert that no secret leaks.
import { translate, resolveLocale } from './i18n.mjs';
import { escapeHtml } from './domain.mjs';

// Commands answered in a group. Everything else is redirected to the private
// chat, which is also where /wish, /who, /name, /budget and /deadline live.
export const GROUP_ALLOWED = new Set([
  'start', 'help', 'new', 'game', 'invite', 'add', 'invites', 'draw', 'redraw', 'cancel',
]);

// "/new@my_bot Название" -> { command: 'new', args: ['Название'] }.
export function parseGroupCommand(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed.startsWith('/')) return { command: '', args: [] };
  const [head, ...args] = trimmed.slice(1).split(/\s+/);
  return { command: head.split('@')[0].toLowerCase(), args };
}

// A compact card that is safe to post in a group: names and status, never a
// recipient and never a wish. Exported so the tests can assert exactly that.
export function chatGameCard(game, members, viewerId, lang) {
  const t = (key, params) => translate(lang, key, params);
  const lines = [
    `🎁 <b>${escapeHtml(game.name)}</b>`,
    game.started ? t('bot.chatStatusStarted') : t('bot.chatStatusOpen'),
    '',
    t('bot.chatMembers', { count: members.length, names: members.map(member => escapeHtml(member.name)).join(', ') }),
    '',
    t('bot.chatPrivacyHint'),
  ];
  const keyboard = game.owner_id === viewerId && !game.started
    ? [[{ text: t('bot.commands.draw'), callback_data: `gc:draw:${game.id}` }]]
    : [];
  return { text: lines.join('\n'), keyboard };
}

function groupError(err, lang) {
  const key = err?.code;
  if (key && String(key).startsWith('errors.')) return translate(lang, key, err.params);
  return translate(lang, 'bot.somethingWrong');
}

const resolveChatInvitee = (q, raw) => {
  const wanted = String(raw || '').trim();
  if (wanted.startsWith('@')) return q('SELECT * FROM users WHERE lower(username)=lower(?)', wanted.slice(1));
  if (/^\d+$/.test(wanted)) return q('SELECT * FROM users WHERE id=?', Number(wanted));
  return null;
};

// createChatbot({ domain, botUsername, notify, localeOf, userOf })
//   localeOf(from) -> the language of the sender
//   userOf(from)   -> { id, name } (upserts the profile like the private flow)
export function createChatbot({ domain, botUsername, notify = () => Promise.resolve(), localeOf, userOf }) {
  // handle({ command, args, from, chat, text }) -> { text, keyboard } | null
  async function handle({ command, args = [], from, chat, text }) {
    const lang = resolveLocale(localeOf(from));
    const t = (key, params) => translate(lang, key, params);
    if (!command) return null;

    if (command === 'help') {
      return {
        text: [
          t('bot.chatHelp'),
          '',
          '/new &lt;название&gt; — ' + t('bot.commands.new'),
          '/game — ' + t('bot.commands.game'),
          '/invite — ' + t('bot.commands.invite'),
          '/add &lt;@username&gt; — ' + t('bot.commands.invite'),
          '/invites — ' + t('bot.commands.invite'),
          '',
          t('bot.chatPrivacyHint'),
        ].join('\n'),
      };
    }

    if (command === 'start') {
      const game = domain.gameForChat(chat.id);
      return game ? chatGameCard(game, domain.membersOf(game.id), from.id, lang) : { text: t('bot.chatNoGame') };
    }

    // Anything not on the whitelist is answered with a pointer, not with data.
    if (!GROUP_ALLOWED.has(command)) return { text: t('bot.chatDmOnly', { bot: botUsername }) };

    if (command === 'new') {
      const name = args.join(' ').trim();
      if (!name) return { text: t('bot.newPrompt') };
      // One game per chat, so /new never leaves the chat with two of them.
      const existing = domain.gameForChat(chat.id);
      if (existing) return { text: t('bot.chatGameExists', { name: escapeHtml(existing.name) }) };
      const owner = userOf(from);
      const game = domain.createGame(owner.id, owner.name, name);
      domain.attachChat(game.id, chat.id, chat.title);
      return { text: [t('bot.chatGameCreated', { name: escapeHtml(game.name) }), '', t('bot.chatGameHint')].join('\n') };
    }

    const game = domain.gameForChat(chat.id);
    if (!game) return { text: t('bot.chatNoGame') };
    if (command === 'cancel') return { text: t('bot.nothingToCancel') };
    if (command === 'game') return chatGameCard(game, domain.membersOf(game.id), from.id, lang);

    if (command === 'invite') {
      return {
        text: [
          t('bot.inviteTitle', { name: escapeHtml(game.name) }),
          '',
          `https://t.me/${botUsername}?startapp=${game.invite_token}`,
          '',
          t('bot.chatJoinLink'),
        ].join('\n'),
      };
    }

    // The owner-only commands. Refusing loudly is better than staying silent.
    if (game.owner_id !== from.id) return { text: t('bot.inviteOwnerOnly') };

    if (command === 'invites') {
      const rows = domain.all('SELECT u.first_name FROM invites i JOIN users u ON u.id=i.invitee_id WHERE i.group_id=?', game.id);
      if (rows.length === 0) return { text: t('bot.invitesEmpty') };
      return { text: [t('bot.invitesTitle'), ...rows.map(row => `• ${escapeHtml(row.first_name)}`)].join('\n') };
    }

    if (command === 'add') {
      const raw = args.join(' ').trim();
      if (!raw) return { text: t('bot.invitePrompt', { name: escapeHtml(game.name) }) };
      const target = resolveChatInvitee(domain.q, raw);
      if (!target) return { text: t('bot.inviteNotKnown', { bot: botUsername }) };
      try {
        domain.inviteMember(game.id, from.id, target.id);
      } catch (err) { return { text: groupError(err, lang) }; }
      // The invitation is personal and must not appear in the group: it goes to
      // the invitee's own chat with the bot.
      const inviteeLang = resolveLocale(domain.localeOf(target.id));
      notify(target.id,
        translate(inviteeLang, 'bot.invitedBy', { name: escapeHtml(game.name) }) + '\n\n'
          + translate(inviteeLang, 'bot.invitedByHint', { organiser: escapeHtml(from.first_name || '') }),
        [[
          { text: translate(inviteeLang, 'bot.acceptButton'), callback_data: `ia:${game.id}` },
          { text: translate(inviteeLang, 'bot.declineButton'), callback_data: `id:${game.id}` },
        ]]).catch(() => {});
      return { text: t('bot.inviteSent', { name: escapeHtml(target.first_name || ('@' + target.username)) }) };
    }

    if (command === 'draw' || command === 'redraw') {
      // /draw never reshuffles an existing draw; /redraw is the explicit way.
      if (game.started && command === 'draw') return { text: t('bot.chatDrawAlready') };
      try {
        if (command === 'redraw') domain.redraw(game.id, from.id, { notify });
        else domain.draw(game.id, from.id, { notify });
      } catch (err) { return { text: groupError(err, lang) }; }
      return { text: t('bot.chatDrawDone') };
    }

    return null;
  }

  async function handleCallback({ from, chat, data }) {
    const match = /^gc:draw:(\d+)$/.exec(String(data || ''));
    if (!match || !from || !chat || !['group', 'supergroup'].includes(chat.type)) return null;
    const lang = resolveLocale(localeOf(from));
    const game = domain.gameForChat(chat.id);
    // Never let an old or copied button start a different game's draw.
    if (!game || String(game.id) !== match[1]) return { text: translate(lang, 'bot.chatNoGame') };
    return handle({ command: 'draw', from, chat });
  }

  return { handle, handleCallback };
}
