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

function signalText(payload) {
  const direct = payload.message || payload.text || payload.command || "";
  let serialized = "";
  try {
    // Ci Link sets source from the caller's channel. Keep it on the task
    // for attribution, but classify the intent and context independently.
    if (typeof payload.source === "string" && payload.source.startsWith("ci.link:") && direct) {
      const { source, ...signal } = payload;
      serialized = JSON.stringify(signal);
    } else {
      serialized = JSON.stringify(payload);
    }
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

export function execute(payload, source) {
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

  return {
    id: crypto.randomUUID(),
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
