import { keeneticWorkerStatus, proxyKeeneticWorker } from "./keeneticWorkerGateway.mjs";
import vodyanyiCore from "./vodyanyi.js";

const {
  createVodyanyiService,
} = vodyanyiCore;

const TASK_INDEX_KEY = "ci_tasks:__index";
const TASK_KEY_PREFIX = "ci_task:";
const MAX_TASKS = 200;
const TASK_TTL_SECONDS = 60 * 60 * 24 * 7;

const tasks = new Map();
const vodyanyiState = new Map();

const CLASSIFICATIONS = new Set([
  "fact",
  "intent",
  "task",
  "event",
  "memory",
  "service_action",
  "device_action",
  "repo_action",
  "deploy_action",
  "human_action",
  "unknown",
]);

const ROUTES = {
  fact: { targetNode: "ci.memory.node", executionCenter: "memory" },
  memory: { targetNode: "ci.memory.node", executionCenter: "memory" },
  repo_action: { targetNode: "ci.repo.node", executionCenter: "repo" },
  service_action: { targetNode: "ci.service.node", executionCenter: "service" },
  device_action: { targetNode: "ci.device.node", executionCenter: "device" },
  deploy_action: { targetNode: "ci.device.node", executionCenter: "device" },
  human_action: { targetNode: "ci.human.node", executionCenter: "human" },
  intent: { targetNode: "ci.ai.node", executionCenter: "ai" },
  task: { targetNode: "ci.ai.node", executionCenter: "ai" },
  event: { targetNode: "ci.local.node", executionCenter: "local" },
  unknown: { targetNode: "ci.unknown.node", executionCenter: "local" },
};

const PERMISSION_LEVELS = {
  deploy_action: "L5_DEPLOY_OR_DEVICE_ACTION",
  device_action: "L5_DEPLOY_OR_DEVICE_ACTION",
  service_action: "L4_EXTERNAL_API_WRITE",
  repo_action: "L3_REPO_WRITE",
  human_action: "L2_LOCAL_WRITE",
  task: "L1_DRAFT",
};

const ELEVATED_PERMISSIONS = {
  L2_LOCAL_WRITE: {
    key: "localWrite",
    missing: "Missing explicit local workspace permission.",
    allowed: "Explicit local workspace permission granted.",
  },
  L3_REPO_WRITE: {
    key: "repoWrite",
    missing: "Missing explicit repository delegation.",
    allowed: "Explicit repository delegation granted.",
  },
  L4_EXTERNAL_API_WRITE: {
    key: "externalApiWrite",
    missing: "Missing explicit external service/API permission.",
    allowed: "Explicit external API permission granted.",
  },
  L5_DEPLOY_OR_DEVICE_ACTION: {
    key: "deployOrDeviceConfirm",
    missing: "Missing explicit deploy/device confirmation.",
    allowed: "Explicit deploy/device confirmation granted.",
  },
};

const SENSITIVE_CENTERS = new Set(["ai", "service", "repo", "device", "human"]);

function apiHeaders(extra = {}) {
  return {
    "access-control-allow-headers": "content-type, idempotency-key",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-origin": "*",
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
    ...extra,
  };
}

function json(value, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: apiHeaders(extraHeaders),
  });
}

function methodNotAllowed(allowed) {
  return json(
    { error: "Method not allowed" },
    405,
    { allow: allowed },
  );
}

async function readJson(request) {
  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (declaredLength > 65_536) {
    throw Object.assign(new Error("Request body is too large"), { status: 413 });
  }

  const raw = await request.text();
  if (raw.length > 65_536) {
    throw Object.assign(new Error("Request body is too large"), { status: 413 });
  }
  if (!raw) return {};

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("Request body must be valid JSON"), { status: 400 });
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw Object.assign(new Error("Request body must be a JSON object"), { status: 400 });
  }
  return parsed;
}

function signalText(payload) {
  const direct = payload.message || payload.text || payload.command || "";
  let serialized = "";
  try {
    serialized = JSON.stringify(payload);
  } catch {
    serialized = "";
  }
  return `${direct} ${serialized}`.toLowerCase();
}

function classify(payload) {
  const direct = String(payload.classification || payload.type || "").toLowerCase();
  if (CLASSIFICATIONS.has(direct)) return direct;

  const text = signalText(payload);
  if (/\b(deploy|deployment|release)\b|депло|розгорн|реліз/.test(text)) return "deploy_action";
  if (/\b(repo|repository|branch|commit|pull request|git push|github)\b|репозитор|гілк|коміт|пуш/.test(text)) return "repo_action";
  if (/\b(device|hardware|sensor|camera)\b|пристр|обладнан|сенсор|камер/.test(text)) return "device_action";
  if (/\b(service action|external api|call api|webhook post|supabase|vercel)\b|сервіс|вебхук|апі/.test(text)) return "service_action";
  if (/\b(human|approve|review)\b|людин|погоджен|схвал/.test(text)) return "human_action";
  if (/\b(remember|memory|recall)\b|пам['’]?ят|запам/.test(text)) return "memory";
  if (/\b(event|trigger|webhook)\b|поді|тригер/.test(text) || payload.event) return "event";
  if (/\b(task|todo|implement|build|run)\b|задач|завдан|реаліз|побуд|запуст/.test(text)) return "task";
  if (/\b(intent|want|need|goal|plan)\b|хочу|потріб|мета|план/.test(text)) return "intent";
  if (payload.fact === true || /\b(fact|status|state)\b|факт|статус|стан/.test(text)) return "fact";
  return "unknown";
}

function permissionFor(classification, payload) {
  const level = payload.permissionLevel || PERMISSION_LEVELS[classification] || "L0_READ";
  if (level === "L0_READ" || level === "L1_DRAFT") {
    return {
      level,
      allowed: true,
      decision: "ALLOWED: Low-risk permission level.",
    };
  }

  const requirement = ELEVATED_PERMISSIONS[level];
  if (!requirement) {
    return {
      level,
      allowed: false,
      decision: "BLOCKED: Unknown permission level.",
    };
  }

  const allowed = payload.permissions?.[requirement.key] === true;
  return {
    level,
    allowed,
    decision: `${allowed ? "ALLOWED" : "BLOCKED"}: ${allowed ? requirement.allowed : requirement.missing}`,
  };
}

function cacheTask(task) {
  const safeTask = redactCredentialFields(task);
  tasks.set(safeTask.id, safeTask);
  if (tasks.size <= MAX_TASKS) return safeTask;
  const oldest = [...tasks.values()]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(0, tasks.size - MAX_TASKS);
  for (const item of oldest) tasks.delete(item.id);
  return safeTask;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const CREDENTIAL_FIELD_NAME = /(?:password|passwd|passphrase|passcode|secret|token|credential|authorization|cookie|bearer|privatekey|apikey|accesskey|authtoken|authkey|sessionkey|refreshkey|clientkey|consumerkey|servicekey|serviceaccountkey|subscriptionkey|sharedkey|accountkey|signingkey|encryptionkey|sshkey|jwt)/i;

function isCredentialField(key) {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  return normalized === "auth" || normalized === "key" || CREDENTIAL_FIELD_NAME.test(normalized);
}

function redactCredentialFields(value, depth = 0) {
  if (depth > 64) return "[REDACTED:DEPTH_LIMIT]";
  if (Array.isArray(value)) {
    return value.map((item) => redactCredentialFields(item, depth + 1));
  }
  if (!value || typeof value !== "object") return value;

  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    isCredentialField(key) ? "[REDACTED]" : redactCredentialFields(item, depth + 1),
  ]));
}

async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function kvBinding(env) {
  const binding = env?.CI_MEMORY_KV;
  return binding && typeof binding.get === "function" && typeof binding.put === "function"
    ? binding
    : null;
}

function operationStoreBinding(env) {
  const binding = env?.CI_OPERATION_STORE;
  return binding
    && typeof binding.idFromName === "function"
    && typeof binding.get === "function"
    ? binding
    : null;
}

function operationStoreStub(env) {
  const binding = operationStoreBinding(env);
  return binding ? binding.get(binding.idFromName("ci-operation-ledger")) : null;
}

function storageUnavailable(message, cause) {
  const error = new Error(message);
  error.status = 503;
  error.code = "OPERATION_STORAGE_UNAVAILABLE";
  if (cause) error.cause = cause;
  return error;
}

function vodyanyiStore(env) {
  const kv = env?.CI_VODYANYI_KV || kvBinding(env);
  if (kv) {
    return {
      async get(key) {
        return kv.get(key, { type: "json" });
      },
      async put(key, value) {
        await kv.put(key, JSON.stringify(value));
      },
    };
  }

  return {
    async get(key) {
      const raw = vodyanyiState.get(key);
      return raw ? JSON.parse(raw) : null;
    },
    async put(key, value) {
      vodyanyiState.set(key, JSON.stringify(value));
    },
  };
}

function createWorkerVodyanyi(env) {
  return createVodyanyiService({
    env,
    fetchImpl: globalThis.fetch,
    store: vodyanyiStore(env),
  });
}

function hasVodyanyiDurableObject(env) {
  return Boolean(
    env?.VODYANYI_STATE
    && typeof env.VODYANYI_STATE.idFromName === "function"
    && typeof env.VODYANYI_STATE.get === "function"
  );
}

function vodyanyiDurableStore(ctx) {
  return {
    async get(key) {
      return (await ctx.storage.get(key)) || null;
    },
    async put(key, value) {
      await ctx.storage.put(key, value);
    },
  };
}

export class VodyanyiState {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const pathname = new URL(request.url).pathname;
      const service = createVodyanyiService({
        env: this.env,
        fetchImpl: globalThis.fetch,
        store: vodyanyiDurableStore(this.ctx),
      });

      if (pathname === "/ci/vodyanyi/status") {
        if (request.method !== "GET") return methodNotAllowed("GET, OPTIONS");
        const result = await service.status();
        return json({ ...result, storage: "durable-object" });
      }

      if (pathname === "/ci/vodyanyi/signal") {
        if (request.method !== "POST") return methodNotAllowed("POST, OPTIONS");
        const payload = await readJson(request);
        const result = await service.handle(payload, {
          triggerSecret: request.headers.get("x-ci-vodyanyi-token") || "",
          actor: request.headers.get("x-ci-operator-id") || "registered-operator",
          source: payload.source || "ci.vodyanyi.worker",
        });
        return json({ ...result, storage: "durable-object" }, result.httpStatus || (result.ok ? 200 : 400));
      }

      return json({ error: "Vodyanyi route not found" }, 404);
    });
  }
}

async function readIndex(kv) {
  const raw = await kv.get(TASK_INDEX_KEY, { type: "json" });
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function persistTask(task, env) {
  const safeTask = redactCredentialFields(task);
  const kv = kvBinding(env);
  if (!kv) {
    cacheTask(safeTask);
    return false;
  }

  try {
    await kv.put(`${TASK_KEY_PREFIX}${safeTask.id}`, JSON.stringify(safeTask), {
      expirationTtl: TASK_TTL_SECONDS,
    });
    const current = await readIndex(kv);
    const next = [safeTask.id, ...current.filter((id) => id !== safeTask.id)].slice(0, MAX_TASKS);
    await kv.put(TASK_INDEX_KEY, JSON.stringify(next));
    cacheTask(safeTask);
    return true;
  } catch (error) {
    console.warn("Ci task persistence failed", error instanceof Error ? error.message : String(error));
    return false;
  }
}

async function loadTask(id, env) {
  const cached = tasks.get(id);
  if (cached) return cached;

  const operationStore = operationStoreStub(env);
  if (operationStore) {
    try {
      const response = await operationStore.fetch(
        new Request(`https://ci-operation-store/operations/${encodeURIComponent(id)}`),
      );
      if (response.status === 200) {
        const { task } = await response.json();
        if (task && typeof task === "object") {
          return cacheTask(task);
        }
        throw new Error("Operation store returned an invalid task.");
      }
      if (response.status !== 404) {
        throw new Error(`Operation store returned HTTP ${response.status}.`);
      }
    } catch (error) {
      console.warn("Ci operation read failed", error instanceof Error ? error.message : String(error));
      throw storageUnavailable("Operation storage is unavailable.", error);
    }
  }

  const kv = kvBinding(env);
  if (!kv) return null;
  try {
    const task = await kv.get(`${TASK_KEY_PREFIX}${id}`, { type: "json" });
    if (task && typeof task === "object") {
      const restored = {
        ...task,
        operationId: task.operationId || task.operation_id || task.id,
        operation_id: task.operation_id || task.operationId || task.id,
      };
      const safeTask = cacheTask(restored);
      if (JSON.stringify(safeTask) !== JSON.stringify(task)) {
        await kv.put(`${TASK_KEY_PREFIX}${id}`, JSON.stringify(safeTask), {
          expirationTtl: TASK_TTL_SECONDS,
        });
      }
      return safeTask;
    }
  } catch (error) {
    console.warn("Ci task read failed", error instanceof Error ? error.message : String(error));
    throw storageUnavailable("Operation storage is unavailable.", error);
  }
  return null;
}

async function recentTasks(env, limit = 50) {
  const bounded = Math.min(Math.max(1, Number(limit) || 50), MAX_TASKS);
  const byId = new Map([...tasks.values()].map((task) => [task.id, task]));
  const operationStore = operationStoreStub(env);
  if (operationStore) {
    try {
      const response = await operationStore.fetch(
        new Request(`https://ci-operation-store/operations?limit=${bounded}`),
      );
      if (!response.ok) throw new Error(`Operation store returned HTTP ${response.status}.`);
      const body = await response.json();
      for (const task of body.tasks || []) {
        if (task && typeof task === "object") {
          const safeTask = cacheTask(task);
          byId.set(safeTask.id, safeTask);
        }
      }
      return [...byId.values()]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, bounded);
    } catch (error) {
      console.warn("Ci operation index read failed", error instanceof Error ? error.message : String(error));
      throw storageUnavailable("Operation storage is unavailable.", error);
    }
  }

  const kv = kvBinding(env);

  if (kv) {
    try {
      const ids = (await readIndex(kv)).slice(0, bounded);
      const remote = await Promise.all(ids.map((id) => loadTask(id, env)));
      for (const task of remote.filter(Boolean)) byId.set(task.id, task);
    } catch (error) {
      console.warn("Ci task index read failed", error instanceof Error ? error.message : String(error));
      throw storageUnavailable("Operation storage is unavailable.", error);
    }
  }

  return [...byId.values()]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, bounded);
}

function execute(payload, source, operation = {}) {
  const timestamp = new Date().toISOString();
  const classification = classify(payload);
  const route = ROUTES[classification] || ROUTES.unknown;
  const permission = permissionFor(classification, payload);
  const sensitive = SENSITIVE_CENTERS.has(route.executionCenter);
  const completed = permission.allowed && !sensitive;

  let result;
  let verification;
  let nextSuggestedAction;

  if (!permission.allowed) {
    result = { outcome: "blocked", message: "Execution prevented by permission gate." };
    verification = { status: "blocked", method: "manual_confirmation_required" };
    nextSuggestedAction = "Provide the required explicit permission and create a new task.";
  } else if (sensitive) {
    result = {
      outcome: "stub",
      message: `Execution center '${route.executionCenter}' is connected as a safe stub; no external write was performed.`,
    };
    verification = { status: "blocked", method: "safe_stub" };
    nextSuggestedAction = "Delegate execution to an authorized service and verify its result.";
  } else {
    result = {
      outcome: "ok",
      message: route.executionCenter === "memory"
        ? "Signal classified and recorded by the memory route."
        : "Signal classified and handled by the local route.",
    };
    verification = { status: "verified", method: "direct_result" };
    nextSuggestedAction = "Send the next signal.";
  }

  const id = operation.operationId || crypto.randomUUID();
  const evidence = {
    id: `evidence-${id}`,
    operation_id: id,
    recorded_at: timestamp,
    result,
    verification,
  };

  return {
    id,
    operationId: id,
    operation_id: id,
    idempotencyRequestHash: operation.requestHash || null,
    createdAt: timestamp,
    updatedAt: timestamp,
    source: payload.source || source,
    signalId: payload.signalId || null,
    type: payload.type || "signal",
    priority: payload.priority || "normal",
    status: completed ? "COMPLETED" : "BLOCKED",
    classification,
    targetNode: route.targetNode,
    executionCenter: route.executionCenter,
    executionCenters: [route.executionCenter],
    requestedAction: payload.requestedAction || payload.action || null,
    permissionLevel: permission.level,
    permissionDecision: permission.decision,
    approvalPolicy: payload.approvalPolicy || null,
    approvalState: sensitive ? "required" : null,
    checkpointId: null,
    payload,
    result,
    verification,
    evidence,
    completionPolicy: payload.completionPolicy || "all_verifiers",
    requiredVerifiers: payload.requiredVerifiers || ["result_outcome"],
    verificationResults: completed
      ? [{ verifierId: "result_outcome", status: "pass", timestamp, evidence: { outcome: "ok" } }]
      : [],
    verificationAttempt: completed ? 1 : 0,
    maxVerificationRetries: Number.isFinite(payload.maxVerificationRetries)
      ? payload.maxVerificationRetries
      : 2,
    incidentRecord: null,
    aggregationPolicy: payload.aggregationPolicy || "all_required",
    aggregationSummary: null,
    branches: [],
    error: null,
    nextSuggestedAction,
  };
}

export class CiOperationStore {
  constructor(ctx) {
    this.ctx = ctx;
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/operations") {
      const input = await readJson(request);
      if (
        typeof input.operationId !== "string"
        || !input.operationId
        || !input.payload
        || typeof input.payload !== "object"
        || Array.isArray(input.payload)
        || typeof input.source !== "string"
        || (input.requestHash !== null && typeof input.requestHash !== "string")
      ) {
        return json({ error: "Invalid operation reservation." }, 400);
      }

      const result = await this.ctx.storage.transaction(async (transaction) => {
        const key = `operation:${input.operationId}`;
        const existing = await transaction.get(key);
        const requestHash = input.requestHash || null;
        if (existing) {
          if (existing.requestHash !== requestHash) {
            return { status: 409, body: { error: "Idempotency-Key was already used with a different request." } };
          }
          const safeTask = redactCredentialFields(existing.task);
          if (JSON.stringify(safeTask) !== JSON.stringify(existing.task)) {
            await transaction.put(key, { ...existing, task: safeTask });
          }
          return { status: 200, body: { task: safeTask } };
        }

        const safePayload = redactCredentialFields(input.payload);
        const task = execute(safePayload, input.source, {
          operationId: input.operationId,
          requestHash,
        });
        const operation = { requestHash, task };
        const index = await transaction.get("operations:index") || [];
        await transaction.put(key, operation);
        await transaction.put(
          "operations:index",
          [input.operationId, ...index.filter((id) => id !== input.operationId)].slice(0, MAX_TASKS),
        );
        return { status: 201, body: { task } };
      });
      return json(result.body, result.status);
    }

    if (request.method === "GET" && url.pathname === "/operations") {
      const limit = Math.min(Math.max(1, Number(url.searchParams.get("limit")) || 50), MAX_TASKS);
      const result = await this.ctx.storage.transaction(async (transaction) => {
        const index = await transaction.get("operations:index") || [];
        const records = await Promise.all(index.slice(0, limit).map((id) => transaction.get(`operation:${id}`)));
        const safeTasks = [];
        for (const record of records.filter(Boolean)) {
          const safeTask = redactCredentialFields(record.task);
          if (JSON.stringify(safeTask) !== JSON.stringify(record.task)) {
            await transaction.put(`operation:${record.task.id}`, { ...record, task: safeTask });
          }
          safeTasks.push(safeTask);
        }
        return safeTasks;
      });
      result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return json({ tasks: result });
    }

    const match = url.pathname.match(/^\/operations\/([^/]+)$/);
    if (request.method === "GET" && match) {
      const operationId = decodeURIComponent(match[1]);
      const task = await this.ctx.storage.transaction(async (transaction) => {
        const key = `operation:${operationId}`;
        const record = await transaction.get(key);
        if (!record) return null;
        const safeTask = redactCredentialFields(record.task);
        if (JSON.stringify(safeTask) !== JSON.stringify(record.task)) {
          await transaction.put(key, { ...record, task: safeTask });
        }
        return safeTask;
      });
      return task
        ? json({ task })
        : json({ error: "Operation not found." }, 404);
    }

    return json({ error: "Operation store route not found." }, 404);
  }
}

async function createOperation(payload, source, request, env) {
  const idempotencyKey = request.headers.get("idempotency-key");
  if (idempotencyKey !== null && (!idempotencyKey.trim() || idempotencyKey.length > 255)) {
    return { error: "Idempotency-Key must contain 1 to 255 non-blank characters.", status: 400 };
  }

  const safePayload = redactCredentialFields(payload);
  const operationId = idempotencyKey
    ? `op-${(await sha256(idempotencyKey)).slice(0, 32)}`
    : crypto.randomUUID();
  const requestHash = idempotencyKey
    ? await sha256(canonicalJson({ source, payload: safePayload }))
    : null;
  const operationStore = operationStoreStub(env);

  if (operationStore) {
    try {
      const response = await operationStore.fetch(new Request("https://ci-operation-store/operations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ operationId, requestHash, source, payload: safePayload }),
      }));
      const body = await response.json();
      if (!response.ok) return { error: body.error || "Operation storage is unavailable.", status: response.status };
      if (!body.task || body.task.id !== operationId) {
        throw new Error("Operation store returned an invalid reservation result.");
      }
      return { task: cacheTask(body.task) };
    } catch (error) {
      console.warn("Ci operation write failed", error instanceof Error ? error.message : String(error));
      return { error: "Operation storage is unavailable.", status: 503 };
    }
  }

  if (idempotencyKey) {
    return { error: "Atomic idempotency storage is unavailable.", status: 503 };
  }

  const task = execute(safePayload, source, { operationId, requestHash });
  const durable = Boolean(kvBinding(env));
  const persisted = await persistTask(task, env);
  if (durable && !persisted) {
    return { error: "Operation could not be persisted.", status: 503 };
  }
  return { task };
}

function memoryRecord(task) {
  return {
    timestamp: task.updatedAt,
    taskId: task.id,
    operation_id: task.operation_id || task.id,
    evidence: task.evidence,
    signal: task.payload,
    classification: task.classification,
    node: task.targetNode,
    executionCenter: task.executionCenter,
    permissionDecision: task.permissionDecision,
    statusAfter: task.status,
    result: task.result,
    verification: task.verification,
    nextSuggestedAction: task.nextSuggestedAction,
  };
}

function detectContext(signal = {}) {
  const repoFields = [
    signal.repo,
    signal.repository,
    signal.repositoryName,
    signal.context?.repo,
    signal.context?.repository,
  ].filter(Boolean);
  return {
    source: signal.source || signal.origin || "unknown",
    detectedNode: repoFields.length > 0 ? "repo_context" : "generic_context",
  };
}

async function handleApi(request, env) {
  const url = new URL(request.url);
  const { pathname } = url;

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: apiHeaders() });
  }

  if (pathname === "/ci/status") {
    if (request.method !== "GET") return methodNotAllowed("GET, OPTIONS");
    const kv = kvBinding(env);
    const operationStore = operationStoreStub(env);
    let taskCount = tasks.size;
    if (operationStore) {
      try {
        const response = await operationStore.fetch(
          new Request(`https://ci-operation-store/operations?limit=${MAX_TASKS}`),
        );
        if (response.ok) {
          taskCount = Math.max(taskCount, (await response.json()).tasks.length);
        }
      } catch {
        // Keep health available when optional task-count storage is unavailable.
      }
    } else if (kv) {
      try {
        taskCount = Math.max(taskCount, (await readIndex(kv)).length);
      } catch {
        // The health response remains available if optional storage is temporarily unavailable.
      }
    }
    return json({
      status: "ok",
      runtime: "cloudflare-workers",
      workerActive: true,
      queueDepth: 0,
      activeTaskId: null,
      taskCount,
      storage: operationStore ? "durable-object" : kv ? "cloudflare-kv" : "isolate-memory",
      durableStorage: Boolean(operationStore || kv),
      knownModules: ["classifier", "router", "permission-gate", "verification", "vodyanyi", "keenetic-mcp"],
      timestamp: new Date().toISOString(),
    });
  }

  if (pathname === "/ci/keenetic/status") {
    if (request.method !== "GET") return methodNotAllowed("GET, OPTIONS");
    return json(keeneticWorkerStatus(env));
  }

  if (pathname === "/ci/vodyanyi/status") {
    if (request.method !== "GET") return methodNotAllowed("GET, OPTIONS");
    return json(await createWorkerVodyanyi(env).status());
  }

  if (pathname === "/ci/vodyanyi/signal") {
    if (request.method !== "POST") return methodNotAllowed("POST, OPTIONS");
    const payload = await readJson(request);
    const result = await createWorkerVodyanyi(env).handle(payload, {
      triggerSecret: request.headers.get("x-ci-vodyanyi-token") || "",
      actor: request.headers.get("x-ci-operator-id") || "registered-operator",
      source: payload.source || "ci.vodyanyi.worker",
    });
    return json(result, result.httpStatus || (result.ok ? 200 : 400));
  }

  if (pathname === "/ci/signal" || pathname === "/ci/task" || pathname === "/ci/command") {
    if (request.method !== "POST") return methodNotAllowed("POST, OPTIONS");
    const payload = await readJson(request);
    const source = pathname === "/ci/signal" ? "signal" : pathname === "/ci/task" ? "task" : "ci.command";
    const normalized = pathname === "/ci/command"
      ? { ...payload, type: "command", command: payload.command || null }
      : pathname === "/ci/task"
        ? { ...payload, type: payload.type || "task" }
        : { ...payload, type: payload.type || "signal" };
    const operation = await createOperation(normalized, source, request, env);
    if (operation.error) return json({ error: operation.error }, operation.status);
    return json({ task: operation.task }, pathname === "/ci/task" ? 201 : 202);
  }

  if (pathname === "/ci/tasks") {
    if (request.method !== "GET") return methodNotAllowed("GET, OPTIONS");
    const limit = Math.min(Math.max(1, Number(url.searchParams.get("limit")) || 50), MAX_TASKS);
    return json({ tasks: await recentTasks(env, limit) });
  }

  if (pathname === "/ci/memory") {
    if (request.method !== "GET") return methodNotAllowed("GET, OPTIONS");
    const limit = Math.min(Math.max(1, Number(url.searchParams.get("limit")) || 100), MAX_TASKS);
    const records = (await recentTasks(env, limit)).map(memoryRecord);
    return json({ records });
  }

  if (pathname === "/ci/monitor") {
    if (request.method !== "GET") return methodNotAllowed("GET, OPTIONS");
    return Response.redirect(new URL("/ci-monitor.html", request.url), 302);
  }

  const runMatch = pathname.match(/^\/ci\/task\/([^/]+)\/run$/);
  if (runMatch) {
    if (request.method !== "POST") return methodNotAllowed("POST, OPTIONS");
    const task = await loadTask(decodeURIComponent(runMatch[1]), env);
    if (!task) return json({ error: "Task not found" }, 404);
    return json({ task });
  }

  const taskMatch = pathname.match(/^\/ci\/task\/([^/]+)$/);
  if (taskMatch) {
    if (request.method !== "GET") return methodNotAllowed("GET, OPTIONS");
    const task = await loadTask(decodeURIComponent(taskMatch[1]), env);
    if (!task) return json({ error: "Task not found" }, 404);
    return json({ task });
  }

  if (pathname === "/ciopen/webhook") {
    if (request.method !== "POST") return methodNotAllowed("POST, OPTIONS");
    const payload = await readJson(request);
    const context = detectContext(payload);
    const operation = await createOperation({ ...payload, type: "webhook", context }, "ciopen.webhook", request, env);
    if (operation.error) return json({ error: operation.error }, operation.status);
    return json({ context, task: operation.task }, 202);
  }

  return json({ error: "Ci API route not found" }, 404);
}

async function proxyCigrafin(request, env) {
  const base = env?.CIGRAFIN_NODE_BASE_URL;
  if (!base) {
    return json({
      error: "Cigrafin routes require node-server routing",
      hint: "Set CIGRAFIN_NODE_BASE_URL so /cigrafin/* is forwarded to the Node server.",
    }, 503);
  }
  const upstreamUrl = new URL(new URL(request.url).pathname + new URL(request.url).search, base);
  const response = await fetch(upstreamUrl.toString(), request);
  return response;
}

export default {
  async fetch(request, env = {}) {
    const pathname = new URL(request.url).pathname;

    if (pathname.startsWith("/ci/vodyanyi/") && hasVodyanyiDurableObject(env)) {
      const id = env.VODYANYI_STATE.idFromName("HOME.WATER.VODYANYI");
      return env.VODYANYI_STATE.get(id).fetch(request);
    }

    if (pathname === "/mcp/keenetic" || pathname === "/mcp/keenetic/") {
      return proxyKeeneticWorker(request, env);
    }

    if (pathname === "/cigrafin" || pathname.startsWith("/cigrafin/")) {
      try {
        return await proxyCigrafin(request, env);
      } catch (error) {
        return json({ error: "Cigrafin proxy failed" }, 502);
      }
    }
    if (pathname.startsWith("/ci/") || pathname.startsWith("/ciopen/")) {
      try {
        return await handleApi(request, env);
      } catch (error) {
        const status = Number(error?.status) || 500;
        const storageError = error?.code === "OPERATION_STORAGE_UNAVAILABLE";
        const message = storageError ? "Operation storage is unavailable."
          : status >= 500 ? "Internal Worker error" : error.message;
        if (status >= 500) console.error("Ci Worker request failed", error);
        return json({
          error: message,
          ...(storageError ? { code: "operation_storage_unavailable" } : {}),
        }, status);
      }
    }

    if (env.ASSETS && typeof env.ASSETS.fetch === "function") {
      return env.ASSETS.fetch(request);
    }
    return new Response("Not found", { status: 404 });
  },
};
