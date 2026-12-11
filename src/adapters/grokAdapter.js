'use strict';

const { BaseAdapter } = require('./baseAdapter');

const ENDPOINT = 'https://api.x.ai/v1/responses';
const MAX_RESPONSE_BYTES = 32768;

async function boundedJson(response) {
  if (!response.body || typeof response.body.getReader !== 'function') throw new Error('invalid response');
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_RESPONSE_BYTES) throw new Error('response too large');
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    reader.releaseLock();
  }
}

class GrokAdapter extends BaseAdapter {
  constructor({ fetchImpl = globalThis.fetch } = {}) {
    super('grok');
    this.fetchImpl = fetchImpl;
  }

  async observe(unit = {}) {
    return { status: unit.configured ? 'configured' : 'unconfigured', evidence: { provider: 'xai', verified: false }, version: this.version };
  }

  async verify() {
    return { verified: false, checks: [], version: this.version };
  }

  async plan() {
    return { actions: [{ action: 'handshake', description: 'Send a bounded synthetic challenge after explicit authorization.' }], version: this.version };
  }

  // This method is deliberately not an execution entry point. The contact service
  // owns authorization and the durable reservation before it invokes dispatch.
  async apply() {
    return { applied: false, result: null, error: 'Use the authorized Grok contact service.', version: this.version };
  }

  async dispatch({ key, model, nonce, timeoutMs, maxOutputTokens }) {
    const controller = new AbortController();
    let timer;
    try {
      return await Promise.race([
        (async () => {
          const response = await this.fetchImpl(ENDPOINT, {
            method: 'POST',
            redirect: 'error',
            headers: { authorization: ['Bearer', key].join(' '), 'content-type': 'application/json' },
            body: JSON.stringify({
              model,
              input: [{ role: 'user', content: `Reply with exactly this string and nothing else: ${nonce}` }],
              store: false,
              max_output_tokens: maxOutputTokens,
            }),
            signal: controller.signal,
          });
          if (!response.ok) return null;
          const data = await boundedJson(response);
          if (typeof data?.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,200}$/.test(data.id) ||
              data.id.includes(key)) return null;
          const receipt = { verified: false, providerResponseId: data.id };
          if (data.status !== 'completed' || !Array.isArray(data.output) || data.output.length > 16 ||
              data.output.some(item => !item || !['reasoning', 'message'].includes(item.type))) return receipt;
          const messages = data.output.filter(item => item.type === 'message');
          if (messages.length !== 1) return receipt;
          const message = messages[0];
          if (!message || message.type !== 'message' || message.role !== 'assistant' ||
              !Array.isArray(message.content) || message.content.length !== 1 ||
              message.content[0]?.type !== 'output_text' || message.content[0]?.text !== nonce) return receipt;
          return { verified: true, providerResponseId: data.id, output: nonce };
        })(),
        new Promise((resolve) => {
          timer = setTimeout(() => { controller.abort(); resolve(null); }, timeoutMs);
        }),
      ]);
    } catch {
      // Neither provider response bodies nor exceptions are safe to log or expose.
      return null;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
}

module.exports = { GrokAdapter };
