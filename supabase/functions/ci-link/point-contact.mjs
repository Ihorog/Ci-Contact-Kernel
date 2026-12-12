import { execute } from "../_shared/ci-task.mjs";

const operationId = /^ci-op-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function reply(status, body) {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

// execute() classifies a signal without I/O. The only mutation for these
// tasks is the transaction below. External executors keep their own gates.
export async function pointContact(body, owner, transition) {
  if (!owner) return reply(401, { error: "sign_in_required" });
  if (!operationId.test(body.operationId)) return reply(400, { error: "invalid_operation_id" });
  const mode = body.mode;
  let intent = null;
  let candidate = null;
  if (mode === "point.contact") {
    intent = body.point?.intent;
    if (typeof intent !== "string" || !intent.trim() || intent.length > 2048) {
      return reply(400, { error: "intent_required" });
    }
    candidate = execute({ message: intent, signalId: body.operationId, source: "ci-point" }, "signal");
    if (candidate.approvalState === "required") {
      candidate.status = "WAITING_APPROVAL";
    } else if (candidate.status === "COMPLETED") {
      // Only an explicit memory write is fulfilled by this durable transaction.
      if (candidate.classification === "memory" && /^(remember\b|запам[’']?ятай\s)/iu.test(intent.trim())) {
        candidate.result.message = "Запис збережено.";
        candidate.verification.method = "owner_record";
      } else {
        candidate.status = "BLOCKED";
        candidate.result = { outcome: "blocked", message: "No verified executor result." };
        candidate.verification = { status: "unverified", method: "classification_only" };
        candidate.verificationResults = [];
        candidate.verificationAttempt = 0;
        candidate.nextSuggestedAction = "Await an authorized executor.";
      }
    }
  } else if (mode !== "point.read" && mode !== "point.approve") {
    return reply(400, { error: "invalid_mode" });
  }
  try {
    const result = await transition({
      p_owner: owner, p_operation: body.operationId, p_mode: mode,
      p_intent: intent, p_task: candidate,
    });
    if (result.error) return reply(result.status, { error: result.error });
    return reply(200, { operationId: body.operationId, core: { task: result.task } });
  } catch {
    return reply(503, { error: "point_store_unavailable" });
  }
}
