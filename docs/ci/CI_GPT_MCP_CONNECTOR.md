# Ci+ GPT / MCP Connector

## Purpose

`/mcp/ci` is the remote MCP adapter for the Ci+ control plane.

MCP is not a second control authority. ChatGPT or another MCP client can discover and invoke a compact Ci+ surface, while permission, risk, approval, execution, evidence, and verification remain server-side in Ci+.

Production endpoint:

```text
https://ciplus.cimeika.com.ua/mcp/ci
```

Transport: stateless MCP Streamable HTTP over POST.

Supported protocol revisions:

- `2025-11-25`
- `2025-06-18`
- `2025-03-26`

GET does not open an SSE stream and returns `405`. DELETE returns `405` because this adapter does not allocate MCP sessions.

## Tool surface

### Read-only — available by default

| Tool | Ci+ route | Effect |
|---|---|---|
| `ci_status` | `GET /ci/status` | Current control-plane/runtime status |
| `ci_state` | `GET /ci/task/:id` or `GET /ci/tasks` | Task or recent state |
| `ci_verify` | `GET /ci/task/:id` | Verification/evidence projection only |

### Write — fail-closed and opt-in

| Tool | Ci+ route | Effect |
|---|---|---|
| `ci_resolve` | `POST /ci/signal` | Creates Ci+ state for classification/routing |
| `ci_execute` | `POST /ci/task/:id/run` | Requests execution of an existing Ci+ task |

Write tools are advertised only when both conditions are true:

1. `CI_MCP_WRITE_ENABLED=true`
2. request `Authorization: Bearer <CI_MCP_TOKEN>` matches the configured server secret

Otherwise the MCP surface is read-only. Direct attempts to call write tools fail without calling the Ci+ control plane.

## Authority boundary

The adapter intentionally has no tool that approves a checkpoint or grants a permission.

`ci_execute` always sends an empty request body to `/ci/task/:id/run`. Client-supplied `permissions`, approval flags, executor authority, or risk overrides are ignored and never forwarded.

Therefore the authority chain remains:

```text
MCP client
  -> /mcp/ci
  -> Ci+ task/signal facade
  -> Ci+ policy / risk / approval
  -> authorized executor
  -> verification / evidence
```

## Runtime configuration

```text
CI_CONTROL_PLANE_URL=https://ciplus.cimeika.com.ua
CI_MCP_WRITE_ENABLED=false
CI_MCP_TOKEN=
CI_MCP_ALLOWED_ORIGINS=https://chatgpt.com,https://chat.openai.com,https://platform.openai.com
```

`CI_MCP_WRITE_ENABLED=false` is the safe default.

`CI_MCP_TOKEN` is required only for write mode. It must be a dedicated secret and must not reuse executor credentials, the Keenetic upstream token, or another service token.

`CI_MCP_ALLOWED_ORIGINS` is a comma-separated browser Origin allowlist. Requests without an Origin header are accepted for server-to-server MCP clients.

## Deployment

### Cloudflare

`src/workerWithCiMcp.mjs` wraps the existing `src/worker.mjs`.

It intercepts only `/mcp/ci` and delegates every other route to the existing Worker unchanged. It re-exports `VodyanyiState`, preserving the existing Durable Object binding/migration.

Control-plane calls from the MCP adapter are dispatched directly to the underlying Worker in-process, avoiding a public self-request loop.

### Vercel

`src/ciMcpServer.js` is a small Express transport for `/mcp/ci`.

`vercel.json` routes `/mcp/ci` to this transport and preserves the existing `src/server.js` fallback for all other routes.

## Security invariants

1. Ci+ remains the only control authority.
2. MCP write is disabled unless explicitly enabled server-side.
3. Write additionally requires a dedicated bearer token.
4. The MCP bearer token is never forwarded to `/ci/*`.
5. The MCP client cannot grant itself Ci+ permissions.
6. The MCP client cannot approve or reject checkpoints through this adapter.
7. `ci_execute` cannot forward client permission overrides.
8. Browser Origin is allowlisted.
9. Request bodies are capped at 64 KiB.
10. Read tools are annotated read-only; execution is annotated destructive/open-world so compatible clients can apply confirmation UX.

## Acceptance contract

Automated tests verify:

- MCP initialization and protocol negotiation;
- read-only default tool discovery;
- dual write gate (server flag + bearer token);
- status/state/verification route mapping;
- direct unauthorized write calls fail without upstream calls;
- client permission escalation is stripped from `ci_execute`;
- unexpected browser origins are rejected.

## ChatGPT activation state

The server endpoint and client-plan availability are separate facts.

Do not mark ChatGPT write integration as active until:

1. `/mcp/ci` is deployed and live-tested;
2. the target ChatGPT account/workspace exposes custom MCP/developer-mode connection capability appropriate to the requested operations;
3. the connector passes live `initialize`, `tools/list`, a read call, and the intended authorized write/confirmation flow.

## CI-MCP-INDEPENDENCE-001 · ROOT #76

The Worker dispatches MCP reads directly to its own control plane. Orange is
only relevant for a requested local operation. A successful `ci_status`
reports contact and the public task count scope. It cannot establish Orange,
CIHUB or provider health. A bound private store is not evidence of a completed task.

### Process recovery

For Worker writes, keep the original `signal.signalId` (1–128 letters, digits,
periods, underscores, colons or hyphens) and signal across retries. Do not use a
connection or JSON-RPC ID. Authorized `ci_resolve` returns the committed task.
A different payload under the same ID fails. For existing non-delegated tasks,
`ci_execute` reads the recorded outcome and cannot re-run a provider.
For a narrow, independently approved repository review task, the authenticated
private-owner transport may claim an existing grant once. An MCP caller never
issues a grant, changes its scope, or marks a provider operation complete. The seven-day retention window matches
the task policy. After expiry do not automatically submit the operation again.

Private tasks use separate SQLite objects under the existing
`CI_LINK_SNAPSHOTS` binding. Authenticated MCP and Link have distinct namespaces.
Link callers should supply a stable top-level `signalId` for intent retries.
The legacy public task API still uses isolate memory without `CI_MEMORY_KV`.
Public state cannot recover private tasks. Losing the private binding blocks
MCP writes. Authenticated `ci_status` queries the existing SQLite process object
without creating tables or changing records, and reports `durableStorage: true`
only on a successful query, with `taskCountScope: private-mcp`. Public `ci_status`
continues to describe only its public store. A failed private query returns an
error instead of substituting public state. No change to the production write flag or secrets is required for
public contact.

### Neuro API

POST `/ci/neuro` with `{"intent":"@Ci Шо в нас"}` for a public status read.
The built-in phrase matcher dispatches to the same MCP handler. It performs no
model inference. Browser origins under HTTPS cimeika.com.ua and its subdomains
may use this status route unless an explicit origin allowlist overrides it.

POST `/ci/neuro/admin` with `{"tool":"ci_state","arguments":{}}` to use the
Kazkar role. It can call the existing MCP tool set within its existing gates.
Requires the active MCP write authorization and a Cloudflare Access app JWT
signed with a trusted key. The server must pin `CI_ACCESS_ISSUER`, `CI_ACCESS_AUD`,
`CI_ACCESS_JWKS` (public JWKS JSON, refresh on key rotation) and the exact
`CI_KAZKAR_EMAIL` privately. Missing configuration denies access. Do not use a
client-provided email, role or domain as authorization. No Access app or
credentials are provisioned by this change.

### Release evidence

On 2026-12-13, the JS module in active version
`69c1da50-7d4e-4b68-8b4e-3c0deb7a6446` and the Wrangler dry run of
`76ab87a` had identical SHA-256
`283ec30b82c46ffaea965ad7594cb7c7d2fa3e2a1e221dc1f34bb6284ed742fa`.
This compares Worker code only. Both configured routes matched.

The repository catalog previously listed only ci-plus. The Ci package used
a different OAuth endpoint, lacked a ChatGPT app mapping and was version
0.1.0. Do not replace a private 0.1.23 installation with that snapshot.
Reconcile the private release and its actual registered app ID before rollout.
A Codex catalog entry alone cannot supply a ChatGPT tool.

Run `npm test` for isolated workerd coverage. The existing deployment verifier
checks the private binding. Neither check establishes public GPT access.
After approval and deployment, in a fresh GPT session with Orange and CIHUB
confirmed offline, send `@Ci Шо в нас`. Record the actual ci_status invocation,
the Worker timestamp and the corresponding answer. Keep the task open until
this chain is observed. Merging these Worker paths triggers the main deploy workflow.


### CI.AUTH.GATEWAY — task-bound repository review delegation

The owner-only browser page at `/mcp/ci/private/delegation?task_id=...` displays
the exact existing task, repository, source revision, patch SHA-256 and bounded
review scope. The existing private Cloudflare Access session is required on all
three routes (page, challenge, verify), but it is **not** a write grant.

The challenge and verification POSTs use same-origin JSON requests. The server
generates an unpredictable, five-minute, single-use challenge bound to the
canonical existing task revision and independent owner passkey. The private
SQLite process store consumes the challenge before verification, persists only a
verified grant and authenticator counter, and never stores the raw assertion,
biometrics, private key or provider credential. SimpleWebAuthn verifies the
signature, RP ID, origin, exact challenge, user presence and user verification;
cross-origin assertions are rejected. A changed task requires a fresh ceremony.

The single trust input is `CI_AUTH_GATEWAY_OWNER_PASSKEY`, a server-provisioned
JSON record with base64url `id`, base64url COSE `publicKey`, integer `counter`,
`rpID: "ciplus.cimeika.com.ua"`, and
`origin: "https://ciplus.cimeika.com.ua"`. These are public credential
parameters verified at independent owner enrollment. The owner-held private
key must remain in the authenticator. Do not generate a key for the owner,
import an unverified browser-provided public key, or expose an MCP enrollment
or approval tool. The candidate deliberately does not self-enroll: without an
independently enrolled and provisioned credential, every challenge and
verification fails closed with HTTP 503. The current email-only Access login
does not provide that independent enrollment authority.

The earlier draft's additional RSA issuer is unnecessary when the server
directly verifies the trusted owner-held WebAuthn key. There is one grant path,
one private process store, no duplicate authorization authority.

An accepted grant has L3 review scope only, lasts at most five minutes, permits
one use, excludes merge and deploy, is verified but unclaimed, and is not
completed. Only the already authenticated private-owner execution request can
claim it once; SQLite allocates the lease and fencing token before any external
executor action. A replay or ambiguous response never authorizes a second write.
An expired claimed lease requires reconciliation, not automatic re-execution.
The external executor must still verify provider permissions, current revision,
lease, exact review-branch scope and resulting provider evidence.

This review candidate does not deploy or provision the independent owner
credential or the external executor/provider verifier. Local tests use
disposable authentic cryptographic fixtures, not the owner's real credential.
Do not merge or deploy until the real enrollment path and runtime verification
of those prerequisites are established.
