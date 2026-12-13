const fs = require('fs');
const path = require('path');

function defaultMemoryPath() {
  return process.env.VERCEL
    ? path.resolve('/tmp/ci-contact-kernel/ci-memory.jsonl')
    : path.resolve(process.cwd(), 'data/ci-memory.jsonl');
}

class MemoryStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.bufferLimit = 2000;
    this.buffer = [];
    this.snapshots = new Map();
    this.nativeReceipts = new Map();
    this.failure = null;
    try {
      this.ensureStorage();
      this.identity = fs.statSync(this.filePath);
      this.loadBuffer();
    } catch (error) {
      this.fail(error);
    }
  }

  ensureStorage() {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(this.filePath)) {
      let fd;
      try {
        fd = fs.openSync(this.filePath, 'wx');
      } catch (error) {
        // Another initializer may have created the journal after existsSync.
        // Accept only an existing regular file; never truncate or replace it.
        if (error.code !== 'EEXIST' || !fs.statSync(this.filePath).isFile()) throw error;
      }
      if (fd !== undefined) {
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      }
      if (process.platform !== 'win32') {
        const dirFd = fs.openSync(dir, 'r');
        try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
      }
    }
  }

  fail(error) {
    if (!this.failure) {
      this.failure = new Error('Ci journal is unavailable; reconciliation required.', { cause: error });
      this.failure.code = 'CI_PERSISTENCE_UNAVAILABLE';
    }
    throw this.failure;
  }

  assertHealthy() {
    if (this.failure) throw this.failure;
  }

  remember(record) {
    if (record.kind === 'ci.native-contact.receipt/v1') {
      const receipt = record.receipt;
      if (!receipt || typeof receipt.candidate?.id !== 'string' || !receipt.taskId || !receipt.signalId || !receipt.clientHash) throw new Error('Invalid native contact receipt');
      const old = this.nativeReceipts.get(receipt.candidate.id);
      if (old && JSON.stringify(old) !== JSON.stringify(receipt)) throw new Error('Conflicting native contact receipt');
      this.nativeReceipts.set(receipt.candidate.id, receipt);
      return; // Private operational receipts are not exposed via generic memory queries.
    }
    if (record.taskSnapshot) {
      if (!record.taskId || record.taskSnapshot.id !== record.taskId) {
        throw new Error('Invalid task snapshot identity');
      }
      this.snapshots.set(record.taskId, record.taskSnapshot);
    }
    this.buffer.push(record);
    if (this.buffer.length > this.bufferLimit) this.buffer.shift();
  }

  loadBuffer() {
    const raw = fs.readFileSync(this.filePath, 'utf8');
    if (raw && !raw.endsWith('\n')) throw new Error('Incomplete journal tail');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      const record = JSON.parse(line);
      if (!record || typeof record !== 'object' || Array.isArray(record)) {
        throw new Error('Invalid journal record');
      }
      this.remember(record);
    }
  }

  append(record) {
    this.assertHealthy();
    try {
      const line = JSON.stringify(record) + '\n';
      const snapshot = JSON.parse(line);
      if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) ||
          (snapshot.taskSnapshot && (!snapshot.taskId || snapshot.taskSnapshot.id !== snapshot.taskId))) {
        throw new Error('Invalid journal record');
      }
      // Synchronous durable boundary preserves the existing API.
      const fd = fs.openSync(this.filePath, fs.constants.O_WRONLY | fs.constants.O_APPEND);
      try {
        const current = fs.fstatSync(fd);
        if (current.dev !== this.identity.dev || current.ino !== this.identity.ino) {
          throw new Error('Journal identity changed');
        }
        fs.writeFileSync(fd, line, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      this.remember(snapshot);
    } catch (error) {
      this.fail(error);
    }
  }

  recent(limit = 50) {
    return this.buffer.slice(-Math.max(1, Number(limit) || 50)).reverse();
  }

  all() {
    return this.buffer.slice();
  }

  nativeContactReceipt(id) {
    this.assertHealthy();
    const receipt = this.nativeReceipts.get(id);
    return receipt ? JSON.parse(JSON.stringify(receipt)) : null;
  }

  latestTaskSnapshots() {
    this.assertHealthy();
    return Array.from(this.snapshots.values());
  }

  async flush() {
    this.assertHealthy();
  }
}

module.exports = { MemoryStore, defaultMemoryPath };
