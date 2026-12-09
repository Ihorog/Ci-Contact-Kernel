# Ci GitHub Execution Contract

GitHub is the repository execution and evidence surface, not the user-facing product.

Canonical route:
Ci -> CI_TASK_PACKET -> GitHub -> ci-runtime Copilot agent -> branch and PR -> Actions -> evidence -> Ci -> updated Cimeika

Task continuity:
- one real development task keeps one task_id;
- new context for the same task updates the same issue or PR;
- do not create parallel work unless the target materially changes;
- completion requires evidence, not merely a generated patch.

CI_TASK_PACKET fields:
- task_id
- intent
- current_state
- target_state
- scope
- constraints
- permissions
- acceptance
- evidence_required
- references

CI_UPDATE_PACKET fields:
- task_id
- update_id
- observed_state
- diff
- new_constraints
- new_evidence
- requested_continuation

Evidence may include:
- PR URL and number;
- commit SHA;
- GitHub Actions result;
- produced artifact and hash;
- deployment ID or URL when applicable;
- external provider ID or verified state when the task mutates an external system.

CI GREEN does not prove an external provider mutation.

Security:
- never store provider credentials in repository files, issues, PRs, logs, or examples;
- use the smallest authority required;
- Copilot does not automatically inherit authority over external business systems.

Verified repository result =
requested diff + green required checks + causal evidence + no unresolved actionable blocker.
