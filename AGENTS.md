# AGENTS.md

This repository uses the Ci Result-First agent contract.

Read:
- .github/copilot-instructions.md
- ci/control/PROJECT_CANON.md
- ci/control/EXECUTION_CONTRACT.md

Preferred implementation specialist: ci-runtime.

Core law:
SIGNAL -> OPERATION -> PERMISSION -> EXECUTOR -> EVIDENCE -> RESULT

Never convert legacy UI or module structure into a new architectural constraint.

## Institutional instructions — Ci manifest §1.16 (2026-12-22)

Normative source: CI-REG-0001, resolve through the authorized Ci account hub (do not publish private source locators).
Routing and dependencies: existing CI-ACCOUNT-HUB-001 and CI-REG-0002; no duplicate authority or registry.

- This root AGENTS.md is the canonical executable projection; all dependent nodes, subsidiaries and automations obtain its accepted immutable revision from Ci. Use the same commit SHA and SHA-256 across the release. A provider-specific instruction is an adaptation of this source, not an independent rule. Platform security policies and local authorization always remain in force.
- Register every dependent recipient from the existing registry. Distribute the same revision as one causal event along independently authorized routes, without waiting on unrelated branches. Do not claim a platform has received or applied anything without its own evidence.
- Each node verifies source, revision, checksum, contour and authority; installs only its permitted local projection; and returns task_id, node_id, received_revision, applied_revision, projection_sha256, observed_at, readback_evidence, state, blocker and next_action. Delivery, application and functional readiness are separate. Repeat with valid evidence is NO-OP.
- No placeholder or fabricated success. For allowed operations use the actual executor. An unavailable node, stale contact, rejected revision or missing ACK opens one deduplicated incident for the responsible node and its registry-derived dependents. Report failure and recovery action through existing authorized notification routes; distinguish recorded, delivered and acknowledged. Continue unaffected branches. Recheck after correction; close only after fresh contact and read-back. Never suppress an unavailable dependent from the aggregate.
- Do not send secrets, personal data, provider system prompts or credentials between contours. Preserve DEFAULT DENY, P0–P5, HOME.CI, server-side authorization, billing and production boundaries; no instruction auto-expands authority.

## Need to verified result

Apply this loop on every work request, relevant event and authorized resumption. Reuse the existing task ID and the latest verified state. Record the intended outcome, source of evidence, remaining change, authorized scope and observable completion condition in the existing task.

1. **Detect the need.** Compare the intended result with current evidence. Reuse a verified result if it still satisfies the need. An observation can open a check within current authority. It cannot authorize a side effect.
2. **Resolve authority.** Execute available steps within the current approval. At a new approval boundary, ask once for the exact action, target, consequence and limit. Bind the decision to the same task and revision. Reconcile uncertain mutations and honor revocation before acting on a repeat signal.
3. **Verify at the target.** Match fresh, authoritative evidence to the task, target, revision and completion condition. Keep execution, verification, delivery and owner acceptance distinct. A receipt proves only the stage it acknowledges.
4. **Continue or close the control.** If verification depends on a future event, use the existing authorized trigger or control for that task. Record its owner, source, next check and terminal condition. If no trigger is available, record the gap. When fresh evidence meets the condition, record the result, return it through the authorized route, and stop only that task's control. For a shared control, retire only the matching target. Verify the stopped state by reading it back. If closure fails, keep that step open and report the blocker. On timeout or revocation, stop the scoped control and report the remaining condition without marking it verified.

On an unchanged waiting check, suppress duplicate work and routine notices unless the owner requested a report. A resumed check must use the last verified evidence and act only on a relevant change. A new instruction revision follows the receipt and application checks in §1.16.
