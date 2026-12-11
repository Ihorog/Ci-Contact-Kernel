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
| `CI_GROK_MAX_REQUESTS` | Positive integer, maximum 64 lifetime reservations in this journal. |
| `CI_GROK_MAX_CONCURRENT` | Positive integer, maximum 100; uncertain operations consume a slot until manually reconciled. |
| `CI_GROK_MAX_OUTPUT_TOKENS` | Positive integer, maximum 128. Input is a fixed short synthetic challenge. |
| `CI_GROK_TIMEOUT_MS` | Positive integer, maximum 30000; includes reading the bounded response. |
| `CI_GROK_REQUEST_MAX_MICROUSD` | Positive integer approved worst-case charge per request, including all provider fees and token categories, in millionths of a US dollar. |
| `CI_GROK_BUDGET_MICROUSD` | Positive integer total authorized reservation budget for this journal. |
| `CI_GROK_PRICE_BOUND_CONFIRMED` | Exact value `true` only after a trusted authority has verified that the per-request bound covers this model and bounded operation. |

The monetary limit is an **authorization/reservation ledger**, not a provider spending control or an independently verified invoice cap. It depends on the trusted configured worst-case price remaining valid; if the price, model, fees, output behavior, or provider billing assumptions cannot be bounded, do not enable it. Reservations are never automatically refunded. The runtime fails closed when configuration is absent or invalid; it does not infer a model or a price. A changed model or limit conflicts with the journal's existing policy and blocks new reservations, rather than resetting the budget. An authorized migration requires separate reconciliation and approval.

The journal uses the existing fsync-based `MemoryStore`, without modifying its semantics. Before enabling a **new, separately approved** ledger, create a private empty regular file in a private persistent canonical directory. With all writers stopped and after independently establishing that this is not an old ledger whose journal or marker was lost, explicitly initialize the marker once:

```sh
node -e 'require("./src/grokContact").provisionGrokJournal(process.env.CI_GROK_JOURNAL_PATH)'
```

This operation only accepts an existing empty file and exclusively creates `<journal>.integrity`; it never automatically creates or adopts a marker. A missing marker on a used journal, including one truncated to empty, missing journal, altered bytes, truncation, or replacement inode blocks replay and dispatch. The marker independently records device/inode, byte and record counts, and SHA-256 of the entire committed journal; it is fsynced and atomically replaced under the lock after each successful append. Both files and the lock must remain available, durably retained and protected. Never provision again to recover a missing marker: an empty file alone cannot prove it was never used. In particular, if both the marker and history are lost, the explicit provisioner cannot distinguish that situation from a genuinely new empty ledger and will initialize it if the lock is absent. Its invocation therefore requires independent trusted authorization and history verification; it is not a recovery command. Importing an old ledger, migration, restoring backups, and repair require a separately authorized reconciliation procedure; no automatic migration or reset is provided.

A per-journal atomic directory lock serializes each bounded replay and append across cooperating processes. At most 64 reservations, 128 records and 128 KiB are supported, without history eviction; excess configuration or storage fails closed. Synchronous filesystem I/O still blocks the event loop, and storage latency is not bounded. All instances **must** use the same canonical path on the same durable filesystem with reliable atomic `mkdir`/rename, append, file and directory fsync semantics. The journal's device and inode numbers must also remain identical across all participating processes, restarts and remounts. Shared mounts whose device numbers differ between hosts or change on remount are not supported; stop writers and separately reconcile and authorize migration rather than resetting the marker. Local-only or independently mounted volumes cannot coordinate. Use private filesystem permissions and access control. Vercel deployments and paths under `/tmp`, `/var/tmp`, `/dev/shm`, and `/run` are blocked; other ephemeral filesystems are the operator's responsibility. The actual orchestrator journal must be a different file; same-file paths and aliases are rejected.

Before constructing either its orchestrator or kernel, the app checks their actual configured journal paths against the Grok journal, its `.integrity` marker and its `.lock` barrier, including canonical paths and existing file identities. A collision, unresolved injected store identity, or dangling path alias aborts app creation before route mounting. The journal and sidecars must be outside the static root; static requests resolving to them through aliases are blocked. Operators must prevent concurrent filesystem changes and avoid exposing private directories through static aliases. The kernel can use a separate journal when an orchestrator is injected; both stores are checked. Objects constructed and read by callers before injection are outside this preflight boundary. Importing `src/server` and accessing its `createApp` factory does not construct the default app. The exported default Express entry point is constructed on first use with `process.env`, so configure its Grok path before that use. The app binds even an injected Grok contact to both actual stores. Each reservation, settlement and read checks their current paths and identities against the journal and sidecars; an unavailable or changed identity fails closed. Standalone `GrokContact` instances have no orchestrator context unless a main journal is supplied. The checks do not lock the Ci journals or protect against an uncooperative concurrent filesystem rename between checks; operators must prevent such mutations.

The marker is independent of the journal contents, not a remote monotonic witness or authenticated security boundary. Simultaneous rollback/deletion of both marker and journal, inode reuse with coordinated restoration, tampering by a privileged filesystem writer, incorrect filesystem durability, non-cooperating writers, or use of different paths/filesystems are outside this guarantee. Protect and independently retain the marker and journal; do not restore an older pair or recreate both to reset history. A filesystem snapshot restoring the lock along with both files cannot establish continuity on its own.

On a crash or an ambiguous write, settlement or integrity failure after acquiring the lock, it remains as a durable fail-closed reconciliation barrier; successful removal is the last operation in the critical section. Known harmless preconditions, such as an unprovisioned read or refused repeat provisioning before any write, release the lock. A stale lock can also remain after a crash following successful work. Do **not** simply remove it: even complete terminal bytes may have been written before fsync or checkpoint failure, and are not proof of durable completion. First stop all writers and separately reconcile provider state, journal, marker and storage failures; this implementation supplies no supported automatic unlock, repair, reconciliation endpoint, or authorized migration procedure. A reserved or uncertain operation is never automatically retried, including after a restart. A persistence failure after dispatch is uncertain even if the provider responded. When available, its sanitized response ID is returned with `provider_response_id_persisted: false` as unpersisted reconciliation evidence; it does not establish verification and may be lost after the response.

### Authorized interface

The existing maintainer bearer authentication protects all three routes:

* `GET /ci/maintainer/grok/status` reports enabled/configured and whether a validated result is persisted for the current model and policy. A policy conflict or unavailable journal is reported separately and never considered verified. This is historical evidence, not proof that the current key or connectivity works.
* `POST /ci/maintainer/grok/send` accepts the meaningful fields `task_id` (stable UUID), `scope` (`handshake`), and `confirm_paid_request` (boolean `true`). This confirmation is an explicit decision for the paid action by the authenticated maintainer; request-body permission maps are ignored.
* `GET /ci/maintainer/grok/result/:id` reads the existing result, even if dispatch is subsequently disabled or the provider key removed.

The UUID identifies one operation across attempts and restarts. A completed mock result is only mock evidence. A live result is `verified` only after a completed response with a valid provider response ID and the exact generated nonce is validated and persisted. Provider errors, HTTP failures, timeouts, malformed responses and output mismatches are uncertain and never replayed. HTTP success alone is not evidence. Provider bodies and exception messages are not returned or logged.

The xAI reference is <https://docs.x.ai/developers/rest-api-reference/inference/responses>. The reference could not be fetched in this execution environment; response shape, response-ID conventions, and model compatibility still require independent verification. An authorized, separately funded live challenge with a real provider response ID is required before claiming LIVE VERIFIED. No live call is part of the test suite or this task.
