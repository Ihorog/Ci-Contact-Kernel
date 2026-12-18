# CI-NEURA-001 | read-only dependency monitor

This is an opt-in extension to ResponsibilityGraph. No new endpoint, storage
service, scheduled job, credentials or write execution. No production boot
changes. No Android delivery or external settlement is asserted.

## Local verification

Run node --test test/control.plane.test.js test/neura.test.js from the root.
For the separate product route regression, use Node 24 and run
bash scripts/neura-moment-check.sh /path/to/trusted/local/checkout
in an isolated test environment without secrets. It compiles the real webhook
and verification decision bodies using that checkout's existing test harness.
The database, signatures and provider are doubles. One artifact must survive
a duplicate event, then revocation must block verification.

To check a private map, pipe JSON with a map property (parsed CI-NEURA-001
YAML) into node scripts/neura-check.cjs. Never commit this input or its output.
Optional snapshots.link and snapshots.private are fresh ci_status objects
from trusted readers, not HTTP input. Derive snapshots.storageRead.sameTask
by comparing the actual ci_state ID against ci_verify.task_id for an existing
verified read. Include its status and verification.status as verification.
This checks a point-in-time observation, not restart durability or an attestation.
An absent snapshot is unmeasured. A blocked result is diagnostic, not a write.

## Host integration

Use loadMap(map) in src/ci/neuraMap.js or an existing ResponsibilityGraph.
Supply graph.registerAdapter(provider, { observe }) before calling
graph.monitorChanges({scope, hub, mapTask, ttlMs}). Use an isolated graph
and trusted bus per scope. The optional mapTask callback accepts only taskId,
from and to. Resolve a known operation via a trusted binding, returning
{unitId, revision} or null. Revisions are monotonic per unit in this process.
A task event invalidates a reading, never authorizes or proves an outcome.
An adapter receives a copy of the unit and a frozen request. After independently
checking the source it can return {status, evidence: {...request, unitId,
verified: true, ref}}. Keep ref opaque and nonempty. Do not echo a client claim.
The paymentReader helper accepts isolated sandbox proofs only.

Listen to neura.result or neura.rejected. The root status describes that unit
only. Inspect all returned blockers. Use monitor.report(id) to check expiry on
demand. Emit a new revision on revocation or expiry. There is no polling.
Only explicit operational relationships propagate. Containment, ownership,
documentation, redirects and path-specific routes are not hard dependencies.
Use monitor.close() at shutdown. Cache and revision guards are process-local.
A fresh process requires new evidence. Reuse never grants execution permission.
Rollback: detach the monitor or revert the feature commit.
