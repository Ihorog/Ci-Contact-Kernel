import assert from "node:assert/strict";
import test from "node:test";

import worker, { CiOperationStore } from "../src/worker.mjs";

function makeKv() {
  const values = new Map();
  return {
    _values: values,
    async get(key, options = {}) {
      const value = values.get(key);
      if (value === undefined) return null;
      return options.type === "json" ? JSON.parse(value) : value;
    },
    async put(key, value) {
      values.set(key, value);
    },
  };
}

function makeDurableStorage() {
  let values = new Map();
  let writeChain = Promise.resolve();
  return {
    transaction(callback) {
      const current = writeChain.then(async () => {
        const working = new Map(values);
        const transaction = {
          async get(key) { return working.get(key); },
          async put(key, value) { working.set(key, structuredClone(value)); },
          async delete(key) { working.delete(key); },
        };
        const result = await callback(transaction);
        values = working;
        return result;
      });
      writeChain = current.then(() => undefined, () => undefined);
      return current;
    },
    snapshot() { return [...values.entries()]; },
  };
}

function makeOperationStore({ fetchError = null } = {}) {
  const objects = new Map();
  return {
    idFromName(name) { return name; },
    get(id) {
      if (!objects.has(id)) {
        const storage = makeDurableStorage();
        const instance = new CiOperationStore({ storage });
        objects.set(id, { fetch: (request) => instance.fetch(request), storage });
      }
      const stub = objects.get(id);
      return {
        async fetch(request) {
          if (fetchError) throw fetchError;
          return stub.fetch(request);
        },
      };
    },
    snapshot() {
      return [...objects.values()].flatMap(({ storage }) => storage.snapshot());
    },
  };
}

function makeEnv() {
  return {
    CI_MEMORY_KV: makeKv(),
    CI_OPERATION_STORE: makeOperationStore(),
    ASSETS: {
      async fetch() {
        return new Response("asset", { status: 200 });
      },
    },
  };
}

test("GET /ci/status reports the Cloudflare runtime", async () => {
  const response = await worker.fetch(new Request("https://example.test/ci/status"), makeEnv());
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.status, "ok");
  assert.equal(body.runtime, "cloudflare-workers");
  assert.equal(body.storage, "durable-object");
});

test("POST /ci/signal classifies and persists a Ukrainian status signal", async () => {
  const env = makeEnv();
  const response = await worker.fetch(new Request("https://example.test/ci/signal", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "Перевір стан Домівки", source: "test" }),
  }), env);
  const created = await response.json();

  assert.equal(response.status, 202);
  assert.equal(created.task.status, "COMPLETED");
  assert.equal(created.task.classification, "fact");
  assert.equal(created.task.targetNode, "ci.memory.node");
  assert.equal(created.task.verification.status, "verified");

  const fetchedResponse = await worker.fetch(
    new Request(`https://example.test/ci/task/${created.task.id}`),
    env,
  );
  const fetched = await fetchedResponse.json();
  assert.equal(fetchedResponse.status, 200);
  assert.equal(fetched.task.id, created.task.id);
});

test("operation evidence reloads and concurrent isolates replay the same durable result", async () => {
  const env = makeEnv();
  const request = () => new Request("https://example.test/ci/signal", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": "persistent-operation-1",
    },
    body: JSON.stringify({ message: "Перевір стан Домівки", source: "test" }),
  });
  const restartedWorker = (await import(`../src/worker.mjs?restart=${Date.now()}`)).default;
  const [createdResponse, concurrentResponse] = await Promise.all([
    worker.fetch(request(), env),
    restartedWorker.fetch(request(), env),
  ]);
  const created = await createdResponse.json();
  const concurrent = await concurrentResponse.json();
  assert.equal(createdResponse.status, 202);
  assert.equal(concurrentResponse.status, 202);
  assert.deepEqual(concurrent.task, created.task);
  assert.equal(created.task.operation_id, created.task.id);
  assert.equal(created.task.operationId, created.task.id);
  assert.equal(created.task.evidence.operation_id, created.task.id);
  assert.equal(created.task.evidence.verification.status, "verified");

  // A fresh module instance models another Worker runtime sharing the DO namespace.
  const fetchedResponse = await restartedWorker.fetch(
    new Request(`https://example.test/ci/task/${created.task.operation_id}`),
    env,
  );
  const fetched = await fetchedResponse.json();
  assert.equal(fetchedResponse.status, 200);
  assert.equal(fetched.task.operation_id, created.task.id);
  assert.deepEqual(fetched.task.evidence, created.task.evidence);
  assert.deepEqual(fetched.task.result, created.task.result);
  assert.deepEqual(fetched.task.verification, created.task.verification);

  const memoryResponse = await restartedWorker.fetch(
    new Request("https://example.test/ci/memory"),
    env,
  );
  const memory = await memoryResponse.json();
  const persistedRecord = memory.records.find((record) => record.taskId === created.task.id);
  assert.ok(persistedRecord);
  assert.equal(persistedRecord.evidence.operation_id, created.task.id);

  const replayResponse = await restartedWorker.fetch(request(), env);
  const replay = await replayResponse.json();
  assert.equal(replayResponse.status, 202);
  assert.deepEqual(replay.task, created.task);

  const conflictResponse = await restartedWorker.fetch(new Request("https://example.test/ci/signal", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": "persistent-operation-1",
    },
    body: JSON.stringify({ message: "different operation", source: "test" }),
  }), env);
  assert.equal(conflictResponse.status, 409);
});

test("nested credential fields are redacted before durable storage and replay", async () => {
  const env = makeEnv();
  const payload = {
    message: "record local state",
    account: {
      client_secret: "fixture-secret-sentinel",
      nested: [{ Authorization: "fixture-auth-sentinel" }],
    },
    settings: {
      apiKey: "fixture-api-key-sentinel",
      private_key: "fixture-private-key-sentinel",
      safeValue: "preserved",
    },
  };
  const makeRequest = (body) => new Request("https://example.test/ci/signal", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": "nested-credential-redaction",
    },
    body: JSON.stringify(body),
  });

  const createdResponse = await worker.fetch(makeRequest(payload), env);
  const created = await createdResponse.json();
  assert.equal(createdResponse.status, 202);
  assert.deepEqual(created.task.payload.account, {
    client_secret: "[REDACTED]",
    nested: [{ Authorization: "[REDACTED]" }],
  });
  assert.deepEqual(created.task.payload.settings, {
    apiKey: "[REDACTED]",
    private_key: "[REDACTED]",
    safeValue: "preserved",
  });

  const restartedWorker = (await import(`../src/worker.mjs?redaction=${Date.now()}`)).default;
  const fetchedResponse = await restartedWorker.fetch(
    new Request(`https://example.test/ci/task/${created.task.operation_id}`),
    env,
  );
  const fetched = await fetchedResponse.json();
  const memoryResponse = await restartedWorker.fetch(
    new Request("https://example.test/ci/memory"),
    env,
  );
  const memory = await memoryResponse.json();
  const serialized = JSON.stringify({ created, fetched, memory });
  const durableSerialized = JSON.stringify(env.CI_OPERATION_STORE.snapshot());
  for (const sentinel of [
    "fixture-secret-sentinel",
    "fixture-auth-sentinel",
    "fixture-api-key-sentinel",
    "fixture-private-key-sentinel",
  ]) {
    assert.equal(serialized.includes(sentinel), false);
    assert.equal(durableSerialized.includes(sentinel), false);
  }
  assert.deepEqual(fetched.task, created.task);
  assert.equal(memory.records[0].signal.settings.safeValue, "preserved");

  const replayResponse = await restartedWorker.fetch(makeRequest(payload), env);
  const replay = await replayResponse.json();
  assert.deepEqual(replay.task, created.task);

  const changedSecret = structuredClone(payload);
  changedSecret.account.client_secret = "different-fixture-secret";
  const secretOnlyReplayResponse = await restartedWorker.fetch(makeRequest(changedSecret), env);
  const secretOnlyReplay = await secretOnlyReplayResponse.json();
  assert.equal(secretOnlyReplayResponse.status, 202);
  assert.deepEqual(secretOnlyReplay.task, created.task);

  const changedRequest = structuredClone(payload);
  changedRequest.message = "different non-secret operation";
  const conflictResponse = await restartedWorker.fetch(makeRequest(changedRequest), env);
  assert.equal(conflictResponse.status, 409);

  const kvEnv = makeEnv();
  delete kvEnv.CI_OPERATION_STORE;
  const legacyResponse = await worker.fetch(new Request("https://example.test/ci/signal", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  }), kvEnv);
  const legacyCreated = await legacyResponse.json();
  assert.equal(legacyResponse.status, 202);
  const persistedValues = [...kvEnv.CI_MEMORY_KV._values.values()].join("\n");
  assert.equal(persistedValues.includes("fixture-secret-sentinel"), false);
  assert.equal(persistedValues.includes("fixture-auth-sentinel"), false);
  assert.equal(persistedValues.includes("fixture-api-key-sentinel"), false);
  assert.equal(persistedValues.includes("fixture-private-key-sentinel"), false);
  assert.equal(legacyCreated.task.payload.account.client_secret, "[REDACTED]");

  const kvRestartedWorker = (await import(`../src/worker.mjs?kv-redaction=${Date.now()}`)).default;
  const [kvTaskResponse, kvMemoryResponse] = await Promise.all([
    kvRestartedWorker.fetch(
      new Request(`https://example.test/ci/task/${legacyCreated.task.operation_id}`),
      kvEnv,
    ),
    kvRestartedWorker.fetch(new Request("https://example.test/ci/memory"), kvEnv),
  ]);
  const kvTask = await kvTaskResponse.json();
  const kvMemory = await kvMemoryResponse.json();
  assert.equal(kvTask.task.payload.settings.apiKey, "[REDACTED]");
  assert.equal(kvMemory.records[0].signal.account.client_secret, "[REDACTED]");
  assert.equal(JSON.stringify({ kvTask, kvMemory }).includes("fixture-secret-sentinel"), false);
});

test("operation creation fails closed when the atomic Durable Object store is unavailable", async () => {
  const env = makeEnv();
  env.CI_OPERATION_STORE = makeOperationStore({ fetchError: new Error("DO unavailable") });
  const response = await worker.fetch(new Request("https://example.test/ci/signal", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": "persistence-must-succeed",
    },
    body: JSON.stringify({ message: "Check local state" }),
  }), env);

  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.error, "Operation storage is unavailable.");
});

test("KV read failures remain errors rather than becoming task misses", async () => {
  const env = makeEnv();
  delete env.CI_OPERATION_STORE;
  env.CI_MEMORY_KV = {
    async get() { throw new Error("KV unavailable"); },
    async put() {},
  };
  const restartedWorker = (await import(`../src/worker.mjs?read-error=${Date.now()}`)).default;
  const response = await restartedWorker.fetch(
    new Request("https://example.test/ci/task/not-present"),
    env,
  );

  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.error, "Operation storage is unavailable.");
  assert.equal(body.code, "operation_storage_unavailable");

  const keyedResponse = await restartedWorker.fetch(new Request("https://example.test/ci/signal", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": "must-use-atomic-store",
    },
    body: JSON.stringify({ message: "Check local state" }),
  }), env);
  assert.equal(keyedResponse.status, 503);
  assert.equal((await keyedResponse.json()).error, "Atomic idempotency storage is unavailable.");
});

test("elevated deployment signals are blocked without explicit permission", async () => {
  const response = await worker.fetch(new Request("https://example.test/ci/signal", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "Зроби deploy production" }),
  }), makeEnv());
  const body = await response.json();

  assert.equal(response.status, 202);
  assert.equal(body.task.classification, "deploy_action");
  assert.equal(body.task.status, "BLOCKED");
  assert.match(body.task.permissionDecision, /^BLOCKED:/);
});

test("non-API requests fall through to static assets", async () => {
  const response = await worker.fetch(new Request("https://example.test/"), makeEnv());
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "asset");
});

test("invalid JSON is rejected", async () => {
  const response = await worker.fetch(new Request("https://example.test/ci/signal", {
    method: "POST",
    body: "{invalid",
  }), makeEnv());
  const body = await response.json();
  assert.equal(response.status, 400);
  assert.equal(body.error, "Request body must be valid JSON");
});

test("GET /ci/vodyanyi/status exposes the registered water coordinate", async () => {
  const response = await worker.fetch(
    new Request("https://example.test/ci/vodyanyi/status"),
    makeEnv(),
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.coordinate, "HOME.WATER.VODYANYI");
  assert.equal(body.name, "Водяний");
  assert.equal(body.readiness.readyForOneClick, false);
});

test("Cloudflare route maps two clicks to condition agreement without an external write", async () => {
  const env = { ...makeEnv(), VODYANYI_TRIGGER_SECRET: "test-one-click-secret" };
  const response = await worker.fetch(new Request("https://example.test/ci/vodyanyi/signal", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-ci-vodyanyi-token": "test-one-click-secret",
    },
    body: JSON.stringify({ marker: "крапля", clicks: 2, source: "ui.drop" }),
  }), env);
  const body = await response.json();

  assert.equal(response.status, 202);
  assert.equal(body.outcome, "WAITING_CONDITIONS");
  assert.equal(body.coordinate, "HOME.WATER.VODYANYI");
});
