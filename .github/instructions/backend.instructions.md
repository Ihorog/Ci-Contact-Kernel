---
applyTo: "**/*.js,**/*.mjs,**/*.cjs,**/*.ts,**/*.tsx,src/**,runtime/**,local-runtime/**,operator-node/**,connector/**"
---

# Ci backend and runtime rules

- Preserve a stable operation_id for one causal operation.
- External side effects must be idempotent where the provider supports it.
- Identity comes from authenticated context, never blindly from request-body userId.
- Keep executor and provider details behind the Ci API boundary.
- A successful external mutation must persist or return evidence.
- processing, confirm, result, and failed are distinct states.
- Legacy command routing may remain as an adapter, but new architecture must follow the Runtime contract.
