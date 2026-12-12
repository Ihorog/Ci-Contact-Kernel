'use strict';
const { createHash, timingSafeEqual } = require('node:crypto');
const digest = value => createHash('sha256').update(value).digest();
const id = value => Number.isSafeInteger(value) && value !== 0 ? String(value) : null;

// Transport-only admission. No HTTP route, external calls or persistence here.
// Caller must use an authenticated, durable, private operation store and reserve
// idempotencyKey atomically before dispatch. Never use the public /ci/signal.
function admitTelegram({ secret, bindings, botId, ownsReply }, header, update) {
  if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{32,256}$/.test(secret) ||
      !Array.isArray(bindings) || !bindings.length || !/^[1-9][0-9]*$/.test(String(botId)))
    return { status: 503, code: 'not_configured' };
  if (typeof header !== 'string' || header.length > 256 || !timingSafeEqual(digest(secret), digest(header)))
    return { status: 401, code: 'unauthorized' };
  if (!update || !Number.isSafeInteger(update.update_id) || update.update_id < 0)
    return { status: 400, code: 'invalid_update' };
  const m = update.message;
  const ignored = { status: 200, code: 'ignored' };
  if (!m || !['private', 'group', 'supergroup'].includes(m.chat?.type) ||
      m.from?.is_bot !== false || m.sender_chat || !id(m.chat.id) || !id(m.from.id) ||
      !Number.isSafeInteger(m.message_id) || m.message_id <= 0 ||
      typeof m.text !== 'string' || m.text.length > 4096) return ignored;
  if (!bindings.some(b => b && b.chatId === id(m.chat.id) && b.userId === id(m.from.id) &&
      (!Object.hasOwn(b, 'threadId') || (m.message_thread_id !== undefined &&
        (b.threadId === m.message_thread_id || b.threadId === id(m.message_thread_id)))))) return ignored;
  if (m.message_thread_id !== undefined &&
      (!Number.isSafeInteger(m.message_thread_id) || m.message_thread_id <= 0)) return ignored;
  const command = /^\/ci(?:@Cimeika_bot)?(?:\s|$)/i;
  let text = m.text.trim();
  if (m.chat.type !== 'private') {
    if (command.test(m.text)) text = m.text.replace(command, '').trim();
    else {
      const r = m.reply_to_message;
      if (!text || text.startsWith('/') || r?.from?.is_bot !== true ||
          id(r.from.id) !== String(botId) || r.sender_chat ||
          r.chat?.id !== m.chat.id || r.message_thread_id !== m.message_thread_id ||
          !Number.isSafeInteger(r.message_id) || r.message_id <= 0 ||
          typeof ownsReply !== 'function' || ownsReply(r.message_id) !== true) return ignored;
    }
  }
  if (!text) return ignored;
  return { status: 200, code: 'candidate', envelope: {
    source: 'telegram', idempotencyKey: `telegram:${botId}:${update.update_id}`,
    intent: text, returnAddress: { chatId: id(m.chat.id), messageId: m.message_id,
      ...(Number.isSafeInteger(m.message_thread_id) && m.message_thread_id > 0 ? { threadId: m.message_thread_id } : {}) }
  } };
}
module.exports = { admitTelegram };
