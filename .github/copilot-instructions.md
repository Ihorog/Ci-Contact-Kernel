# Copilot autonomous completion policy

For any task, issue, or pull request assigned to Copilot in this repository, operate result-first and continue autonomously until the task is actually complete.

## Required loop

1. Inspect the current branch, all failing checks, and every unresolved actionable review thread.
2. Fix the root causes in the existing task/PR branch without unrelated scope expansion.
3. Run the relevant tests/builds/linters locally when available and push the fixes.
4. Re-check CI and review feedback. If new failures or actionable findings appear, fix them and repeat.
5. Completion means: required checks are green, the branch is mergeable, and actionable review threads are resolved or made obsolete by the fix.
6. When repository permissions and policy allow, leave the PR ready for merge/auto-merge. Never treat a red, conflicted, or unresolved PR as complete.

## Evidence rules

- Never label a result `verified` merely because an evidence object exists. Honor the actual verification state.
- Never claim a live device, external service, filesystem, network, payment, or deployment action succeeded without direct evidence.
- A verified-empty result is valid only when the underlying source was actually checked successfully.
- Preserve existing product canon and public behavior unless the task explicitly changes it.

## Blockers

Do not stop for routine implementation decisions. Stop only when a real external boundary prevents completion, such as unavailable credentials, required physical interaction, repository-admin permission, or an unavailable external seat/device. Report the exact blocker, the evidence for it, and the smallest action needed to unblock.

## Reviews and CI

When Copilot/Codex review finds defects or CI fails, treat that feedback as work to perform, not as a final report. Address all relevant findings, rerun verification, and continue the loop until green.

---

# Ci Runtime operating contract

This repository is a Ci execution surface. Ci is the user's single interaction point; Ci+ is the hidden operational layer between intent and a verified result.

Canonical external cycle:
INTENT -> Ci -> CONFIRM only if required -> VERIFIED RESULT

Canonical runtime cycle:
SIGNAL -> CONTEXT -> OPERATION -> PERMISSION -> EXECUTOR -> EVIDENCE -> RESULT -> UPDATED REALITY

Before substantial work read:
- ci/control/PROJECT_CANON.md
- ci/control/EXECUTION_CONTRACT.md
- AGENTS.md

Non-negotiable rules:
1. Preserve one causal task_id or operation_id across the whole task.
2. NO EVIDENCE -> NO VERIFIED COMPLETION.
3. Authorization evidence proves permission, not execution.
4. Use idempotency for external mutations when supported.
5. Never expose secrets, tokens, credentials, private keys, or raw biometric data.
6. Do not make the user choose modules, connectors, agents, queues, workflows, or technical routes.
7. Treat legacy modules and pages as compatibility projections or capability sources, not as the product architecture.
8. Prefer the smallest reversible diff.
9. Every PR must state task identity, before, after, tests, evidence, unresolved boundary, and rollback.
10. Continue the same task through CI/review feedback until green or until a real external boundary is reached.

Ci Point UX:
Passive -> Context -> Confirm -> Result
One tap unfolds the logo or selects a honeycomb cell; only a fully visible, unchanged server CONFIRM may submit bound consent with one logo tap. Otherwise explicit «Підтвердити» review remains available. Gestures never directly execute or grant authority. Two taps show or hide the clock. Three taps open Cimeika, with the Ci GPT link as fallback. Hold on the logo starts voice and does not hide the point. Point swipes scroll in the local candidate; context-field swipes navigate the honeycomb. Neither authorizes.
Do not turn Ci Point into a permanent launcher menu.

Preferred specialist: ci-runtime.
