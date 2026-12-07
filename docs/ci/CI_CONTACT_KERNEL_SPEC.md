# CI Contact Kernel Spec

Ci Contact Kernel is implemented as a minimal universal control core:

`signal → contact → classification → routing → permission gate → execution center → verification → memory → new signal`

The runtime is a lightweight Node.js + Express service with deterministic local stubs for unsafe external operations, plus the explicitly authorized opt-in contact below.

## CI-CONTACT-GROK-001: Grok synthetic contact

This opt-in path creates a new xAI API response; it does not access Grok UI sessions, forward Ci context, run provider tools, or use the generic skill executor/retry loop. It sends a generated synthetic nonce only. The default is disabled. No model is approved by default.

### Deployment prerequisites

Set these **server-side**, never in clients, source, logs, or artifacts:

| Variable | Requirement |
| --- | --- |
| `CI_MAINTAINER_TOKEN` | Existing maintainer authentication secret. |
| `XAI_API_KEY` | Server-side xAI secret; at least 16 characters. |
| `CI_GROK_ENABLED` | Exact value `true` to opt in. |
| `CI_GROK_ALLOWED_SCOPES` | Exact value `handshake`; no other scope is supported. |
| `CI_GROK_MODEL` | An explicitly approved model name; no default. |
| `CI_GROK_JOURNAL_PATH` | Absolute canonical path to a pre-provisioned regular journal file in an existing private, persistent directory shared by all participating instances. Do not reuse the main Ci journal. |
| `CI_GROK_MAX_REQUESTS` | Positive integer, maximum 100000 lifetime reservations in this journal. |
| `CI_GROK_MAX_CONCURRENT` | Positive integer, maximum 100; uncertain operations consume a slot until manually reconciled. |
| `CI_GROK_MAX_OUTPUT_TOKENS` | Positive integer, maximum 128. Input is a fixed short synthetic challenge. |
| `CI_GROK_TIMEOUT_MS` | Positive integer, maximum 30000; includes reading the bounded response. |
| `CI_GROK_REQUEST_MAX_MICROUSD` | Positive integer approved worst-case charge per request, including all provider fees and token categories, in millionths of a US dollar. |
| `CI_GROK_BUDGET_MICROUSD` | Positive integer total authorized reservation budget for this journal. |
| `CI_GROK_PRICE_BOUND_CONFIRMED` | Exact value `true` only after a trusted authority has verified that the per-request bound covers this model and bounded operation. |

The monetary limit is an **authorization/reservation ledger**, not a provider spending control or an independently verified invoice cap. It depends on the trusted configured worst-case price remaining valid; if the price, model, fees, output behavior, or provider billing assumptions cannot be bounded, do not enable it. Reservations are never automatically refunded. The runtime fails closed when configuration is absent or invalid; it does not infer a model or a price. A changed model or limit conflicts with the journal's existing policy and blocks new reservations, rather than resetting the budget. An authorized migration requires separate reconciliation and approval.

The journal uses the existing fsync-based `MemoryStore`, without modifying its semantics. Provision a private empty file only for a new, separately approved ledger, and durably sync it and its parent directory before enabling dispatch. A missing file fails closed; do not recreate or replace an existing journal to reset reservations. A per-journal atomic directory lock serializes each replay and append across cooperating processes; every critical section reopens the store under that lock. All instances **must** use the same canonical path on the same durable filesystem with reliable atomic `mkdir`, append, and fsync semantics. Local-only or independently mounted volumes cannot coordinate. Use private filesystem permissions and access control. Vercel deployments and paths under `/tmp`, `/var/tmp`, `/dev/shm`, and `/run` are blocked; other ephemeral filesystems are the operator's responsibility. Backups or restoring older journal copies must not be used to reset identities or budget.

On a crash while the lock is held, it remains in place and all operations fail closed. An operator must first establish that no writer is alive and inspect/reconcile the journal and provider state before removing the stale lock directory. A reserved or uncertain operation is never automatically retried, including after a restart. No reconciliation endpoint is supplied; clearing or editing reservations, resetting budget, or migrating journals requires a separate authorized procedure. A persistence failure after dispatch is uncertain even if the provider responded.

### Authorized interface

The existing maintainer bearer authentication protects all three routes:

* `GET /ci/maintainer/grok/status` reports enabled/configured and whether a validated result is persisted for the current model and policy. A policy conflict or unavailable journal is reported separately and never considered verified. This is historical evidence, not proof that the current key or connectivity works.
* `POST /ci/maintainer/grok/send` accepts the meaningful fields `task_id` (stable UUID), `scope` (`handshake`), and `confirm_paid_request` (boolean `true`). This confirmation is an explicit decision for the paid action by the authenticated maintainer; request-body permission maps are ignored.
* `GET /ci/maintainer/grok/result/:id` reads the existing result, even if dispatch is subsequently disabled or the provider key removed.

The UUID identifies one operation across attempts and restarts. A completed mock result is only mock evidence. A live result is `verified` only after a completed response with a valid provider response ID and the exact generated nonce is validated and persisted. Provider errors, HTTP failures, timeouts, malformed responses and output mismatches are uncertain and never replayed. HTTP success alone is not evidence. Provider bodies and exception messages are not returned or logged.

The xAI reference is <https://docs.x.ai/developers/rest-api-reference/inference/responses>. The reference could not be fetched in this execution environment; response shape, response-ID conventions, and model compatibility still require independent verification. An authorized, separately funded live challenge with a real provider response ID is required before claiming LIVE VERIFIED. No live call is part of the test suite or this task.
