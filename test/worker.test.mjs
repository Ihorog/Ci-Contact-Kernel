import assert from "node:assert/strict";
import test from "node:test";

import worker from "../src/worker.mjs";

function makeKv() {
  const values = new Map();
  return {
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

function makeEnv() {
  return {
    CI_MEMORY_KV: makeKv(),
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
  assert.equal(body.storage, "cloudflare-kv");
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

test("Ci Point receipt retries reuse the original persisted task", async () => {
  const signalId = "ci-op-" + crypto.randomUUID();
  const env = makeEnv();
  const send = (hash) => worker.fetch(new Request("https://example.test/ci/signal", {
    method: "POST", headers: { "content-type": "application/json", "Idempotency-Key": signalId },
    body: JSON.stringify({ signalId, source: "ci-point", type: "event", evidenceHash: hash.repeat(64) }),
  }), env);
  const first = await (await send("a")).json();
  assert.equal(first.task.id, "receipt-" + signalId);
  assert.deepEqual(await (await send("a")).json(), first);
  assert.equal((await send("b")).status, 409);
});
