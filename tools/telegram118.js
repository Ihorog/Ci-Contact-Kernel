'use strict';
// Synthetic contact only. One private local journal, no HTTP registration,
// public runtime, worker, provider credentials or network fallback.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { CiOrchestrator } = require('../src/ciOrchestrator');
const { recordVerifierResult, evaluatePolicy } = require('../src/completionContract');
const { TASK_STATUS: S, VERIFIER_STATUS, PERMISSION_LEVELS } = require('../src/constants');
const { admitTelegram } = require('../src/ci/telegramContact');
const { requestGpt } = require('../src/ci/gptContact');

function seal(key, operationId, turn) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(operationId));
  const data = Buffer.concat([cipher.update(JSON.stringify(turn)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

function unseal(key, identity, value) {
  const bytes = Buffer.from(value, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(identity));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]));
}

function privateRuntime(directory) {
  const memoryFilePath = path.join(directory, 'contact.jsonl');
  const stat = fs.lstatSync(memoryFilePath);
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || stat.mode & 0o077)
    throw new Error('Unsafe journal');
  return new CiOrchestrator({ memoryFilePath, isolated: true });
}

function matchesReceipt(receipt, request, botId) {
  const m = receipt?.result;
  return receipt?.ok === true && Number.isSafeInteger(m?.message_id) && m.message_id > 0 &&
    m.from?.is_bot === true && String(m.from.id) === String(botId) &&
    String(m.chat?.id) === request.chat_id && m.message_thread_id === request.message_thread_id &&
    m.reply_to_message?.message_id === request.reply_parameters.message_id && m.text === request.text;
}

function isolatedContact({ directory, key, config, reserveSpend, mockGpt, mockTelegram }) {
  if (!Buffer.isBuffer(key) || key.length !== 32 ||
      ![reserveSpend, mockGpt, mockTelegram].every(fn => typeof fn === 'function'))
    throw new Error('Private key and mock transports required');

  const refKey = crypto.hkdfSync('sha256', key, '', 'telegram-reply', 32);
  // Serialize each instance. Exclusive directory also guards independent openers.
  // A stale lock after a crash requires reconciliation, never an automatic retry.
  let pending = Promise.resolve();
  return function receive(header, update) {
    const input = structuredClone(update);
    const attempt = pending.then(async () => {
      const lock = path.join(directory, 'writer.lock');
      let locked = false;
      function acquire() {
        const stat = fs.lstatSync(directory);
        if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077)
          throw new Error('Unsafe directory');
        fs.mkdirSync(lock, { mode: 0o700 });
        locked = true;
        return privateRuntime(directory);
      }
      try {
        return await handle(header, input, acquire);
      } finally {
        if (locked) fs.rmdirSync(lock);
      }
    });
    pending = attempt.catch(() => ({ status: 503, code: 'reconcile' }));
    return pending;
  };

  async function handle(header, update, acquire) {
    const m = update?.message;
    const replyRef = messageId => crypto.createHmac('sha256', refKey)
      .update(JSON.stringify([String(config.botId), m.chat.id, m.message_thread_id,
        m.from.id, messageId])).digest('hex');
    let ci, parent;
    const admission = admitTelegram({ ...config, ownsReply(messageId) {
      ci = acquire();
      const ref = replyRef(messageId);
      parent = [...ci.tasks.values()].find(t => t.status === S.COMPLETED &&
        t.result?.replyRef === ref && t.verification.status === 'verified');
      return !!parent;
    } }, header, update);
    if (!admission.envelope) return admission;
    if (!['group', 'supergroup'].includes(m.chat.type) || m.chat.id >= 0)
      return { status: 200, code: 'ignored' };

    const { idempotencyKey, intent, returnAddress } = admission.envelope;
    ci ??= acquire();
    if (ci.idempotency.has(idempotencyKey)) return { status: 200, code: 'duplicate' };
    let context = null;
    if (parent) {
      const previous = unseal(key, parent.id, parent.result.turn);
      if (previous.replyRef !== replyRef(m.reply_to_message.message_id))
        throw new Error('Mismatched reply');
      context = { user: unseal(key, parent.idempotencyKey, parent.payload.signal).intent,
        assistant: previous.assistant };
    }
    const format = text => context ? JSON.stringify({ previous: context, current: text }) : text;
    if (format(intent).length > 4096) return { status: 413, code: 'context_limit' };

    // The transport key selects one Ci UUID. Only that UUID authorizes dispatch.
    const task = ci.createTask({ idempotencyKey, type: 'intent',
      signal: seal(key, idempotencyKey, { senderId: m.from.id, intent, returnAddress }),
      permissionLevel: PERMISSION_LEVELS.L1_DRAFT, parentId: parent?.id ?? null,
      requiredVerifiers: ['gpt', 'telegram'], maxVerificationRetries: 0
    }, 'telegram.mock', false);
    const operationId = task.id;
    function finish(status, patch = {}) {
      ci.transition(task, status, patch);
      return { status: 200, code: status, operationId };
    }
    if (task.status !== S.WAITING_PERMISSION || !task.permissionDecision.startsWith('ALLOWED:') ||
        task.targetNode !== 'ci.ai.node') return finish(S.BLOCKED);
    const signal = unseal(key, task.idempotencyKey, task.payload.signal);
    const address = signal.returnAddress;
    const input = format(signal.intent);
    // Under the writer lock, persist the grant and its exact route before dispatch.
    // A restart after this boundary requires reconciliation, even without a receipt.
    let dispatched = false;
    const gpt = await requestGpt({ operation: { id: operationId, intent: input },
      model: 'mock', apiKey: 'synthetic',
      async reserveSpend(grant) {
        if (task.status !== S.WAITING_PERMISSION || grant.operationId !== operationId ||
            grant.model !== 'mock' || grant.maxOutputTokens !== 512 || grant.input !== input)
          return { authorized: false };
        const decision = await reserveSpend(Object.freeze(grant));
        if (decision?.authorized !== true || decision.operationId !== operationId)
          return { authorized: false };
        const route = seal(key, operationId, { senderId: signal.senderId, returnAddress: address,
          idempotencyKey, parentId: task.payload.parentId });
        ci.transition(task, S.RUNNING, { reservation: { operationId, route,
          model: grant.model, maxOutputTokens: grant.maxOutputTokens, maxCalls: 1 } });
        return { authorized: true, operationId };
      },
      fetchImpl(url, options) {
        if (dispatched || task.status !== S.RUNNING || task.reservation?.operationId !== operationId)
          throw new Error('Dispatch unavailable');
        dispatched = true;
        return mockGpt(operationId, url, options);
      } });
    if (gpt.state === 'BLOCKED') return finish(S.BLOCKED);
    if (gpt.state !== 'RESULT_RECEIVED' || gpt.operationId !== operationId ||
        !gpt.responseId || gpt.text.length > 4096) return finish(S.UNKNOWN);
    recordVerifierResult(task, 'gpt', VERIFIER_STATUS.PASS, { operationId });
    ci.transition(task, S.VERIFYING);

    const request = Object.freeze({ chat_id: address.chatId, text: gpt.text,
      ...(address.threadId ? { message_thread_id: address.threadId } : {}),
      reply_parameters: Object.freeze({ message_id: address.messageId, allow_sending_without_reply: false }) });
    let receipt;
    try { receipt = await mockTelegram(operationId, request); }
    catch { return finish(S.UNKNOWN); }
    if (!matchesReceipt(receipt, request, config.botId)) return finish(S.UNKNOWN);
    const ref = replyRef(receipt.result.message_id);
    if ([...ci.tasks.values()].some(t => t.result?.replyRef === ref)) return finish(S.UNKNOWN);
    recordVerifierResult(task, 'telegram', VERIFIER_STATUS.PASS, { operationId, replyRef: ref });
    if (!evaluatePolicy(task).passed) return finish(S.VERIFICATION_FAILED);
    return finish(S.COMPLETED, {
      verification: { status: 'verified', method: 'mock_receipt' },
      result: { replyRef: ref, turn: seal(key, operationId, { replyRef: ref, assistant: gpt.text }) }
    });
  }
}

module.exports = { isolatedContact };
