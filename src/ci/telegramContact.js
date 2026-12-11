'use strict';
const { createHash, timingSafeEqual } = require('node:crypto');
const digest = value => createHash('sha256').update(value).digest();
const id = value => Number.isSafeInteger(value) && value !== 0 ? String(value) : null;

// Transport-only admission. No HTTP route, external calls or persistence here.
// Caller must use an authenticated, durable, private operation store and reserve
// idempotencyKey atomically before dispatch. Never use the public /ci/signal.
function admitTelegram({ secret, bindings, botId }, header, update) {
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
  if (!bindings.some(b => b && b.chatId === id(m.chat.id) && b.userId === id(m.from.id))) return ignored;
  const text = m.chat.type === 'private' ? m.text.trim() :
    (/^\/ci(?:@Cimeika_bot)?(?:\s|$)/i.test(m.text) ? m.text.replace(/^\/ci(?:@Cimeika_bot)?(?:\s|$)/i, '').trim() : '');
  if (!text) return ignored;
  return { status: 200, code: 'candidate', envelope: {
    source: 'telegram', idempotencyKey: `telegram:${botId}:${update.update_id}`,
    intent: text, returnAddress: { chatId: id(m.chat.id), messageId: m.message_id,
      ...(Number.isSafeInteger(m.message_thread_id) && m.message_thread_id > 0 ? { threadId: m.message_thread_id } : {}) }
  } };
}
module.exports = { admitTelegram };
