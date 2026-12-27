import assert from "node:assert/strict";
import test from "node:test";
import { execute, createTaskExecutor } from "../supabase/functions/_shared/ci-task.mjs";

function blocked(task) {
  assert.equal(task.status, "BLOCKED");
  assert.notEqual(task.verification.status, "verified");
  assert.notEqual(task.result.outcome, "ok");
  assert.deepEqual(task.verificationResults, []);
  assert.equal(task.verificationAttempt, 0);
}

test("a caller cannot lower the route minimum or replace its grant", () => {
  for (const [classification, minimum] of [
    ["task", "L1_DRAFT"], ["human_action", "L2_LOCAL_WRITE"],
    ["repo_action", "L3_REPO_WRITE"], ["service_action", "L4_EXTERNAL_API_WRITE"],
    ["device_action", "L5_DEPLOY_OR_DEVICE_ACTION"], ["deploy_action", "L5_DEPLOY_OR_DEVICE_ACTION"],
  ]) {
    const task = execute({ classification, permissionLevel: "L0_READ" }, "signal");
    assert.equal(task.permissionLevel, minimum);
    assert.match(task.permissionDecision, /^BLOCKED:/);
    blocked(task);
  }
  const repo = { classification: "repo_action", permissionLevel: "L4_EXTERNAL_API_WRITE" };
  for (const permissions of [{ externalApiWrite: true }, { repoWrite: true }]) {
    assert.match(execute({ ...repo, permissions }).permissionDecision, /^BLOCKED:/);
  }
  const both = { repoWrite: true, externalApiWrite: true };
  const claimed = execute({ ...repo, permissions: both });
  assert.match(claimed.permissionDecision, /^BLOCKED:/);
  blocked(claimed);
  for (const grants of [{repoWrite:true}, {externalApiWrite:true}]) {
    assert.match(createTaskExecutor(() => grants)(repo).permissionDecision, /^BLOCKED:/);
  }
  const granted = createTaskExecutor(() => both)(repo);
  assert.match(granted.permissionDecision, /^ALLOWED:/);
  assert.equal(granted.verification.method, "safe_stub");
  blocked(granted);
});

test("malformed levels and non-boolean grants cannot authorize", () => {
  for (const permissionLevel of ["", null, false, "constructor", ["L3_REPO_WRITE"], "L9_INVALID"]) {
    blocked(execute({ classification: "fact", permissionLevel, permissions: { repoWrite: true } }));
  }
  blocked(execute({ classification: "fact", permissionLevel: "L3_REPO_WRITE", permissions: { repoWrite: "true" } }));
});

test("missing evidence, invalid contracts and unknown routes cannot complete", () => {
  for (const requiredVerifiers of [["external_receipt"], ["result_outcome", "external_receipt"],
    [], null, "result_outcome", [""], [false]]) {
    blocked(execute({ classification: "fact", requiredVerifiers,
      verificationResults: [{ verifierId: "external_receipt", status: "pass" }] }));
  }
  blocked(execute({ classification: "fact", completionPolicy: "invalid" }));
  blocked(execute({ classification: "unknown" }));
  blocked(execute({ classification: "fact", completionPolicy: "any_verifier", requiredVerifiers: ["external_receipt"] }));
});

test("only the actual local outcome can satisfy a supported policy", () => {
  for (const contract of [{}, { completionPolicy: "all_verifiers", requiredVerifiers: ["result_outcome"] },
    { completionPolicy: "any_verifier", requiredVerifiers: ["external_receipt", "result_outcome"] }]) {
    const task = execute({ classification: "fact", ...contract });
    assert.equal(task.status, "COMPLETED");
    assert.equal(task.verification.status, "verified");
    assert.deepEqual(task.verificationResults.map(r => [r.verifierId, r.status]), [["result_outcome", "pass"]]);
  }
});

test("Ci Point retains unverified status and denies execution for an unknown intent", () => {
  const task = execute({ source: "ci-point", message: "What time is it?" }, "signal");
  blocked(task);
  assert.match(task.permissionDecision, /^BLOCKED:/);
  assert.deepEqual(task.verification, { status: "unverified", method: "classification_only" });
  assert.equal(task.approvalState, null);
});
