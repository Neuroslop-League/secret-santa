// Check Telegram at the point of joining. No answer is not proof of membership.
export async function verifyChatMembership(game, userId, { memberOf, telegram, error }) {
  if (!game?.chat_id || memberOf(game.id, userId)) return true;
  let member;
  try { member = await telegram('getChatMember', { chat_id: game.chat_id, user_id: userId }); }
  catch { throw error(503, 'errors.chatMembershipUnavailable'); }
  if (!member || !(['creator', 'administrator', 'member'].includes(member.status) || (member.status === 'restricted' && member.is_member === true))) throw error(403, 'errors.notInChat');
  return true;
}
