# GitHub repository creation connection contract

`github.repository.create` is a manually requested, high-risk executor action.
It is not enabled by default and is not run by CI. It can only target the
private repository `Ihorog/ci-kernel`; caller-provided owner/name/privacy values
are rejected or ignored in favor of this fixed target.

## Authorization and operation identity

The MCP bearer token only permits access to MCP write tools. It is not approval
for an external write. Execution requires all of the following:

1. A matching request in `ResponsibilityGraph` whose action is
   `github.repository.create`, whose unit is the selected GitHub unit, and whose
   status and decision are approved.
2. The approved request's context binds the same stable `task_id`,
   `checkpoint_id`, `operation_id`, action, owner, name, and `private: true`.
3. The server-injected `verifyCiAuthorization` integration verifies that exact
   Ci task/checkpoint/intent. It must not trust a client-supplied boolean or MCP
   bearer token as the Ci authorization.
4. An injected durable idempotency store implements
   `runOnce({ key, fingerprint }, work)`. It must atomically reserve the
   operation key, reject a conflicting fingerprint, and replay the recorded
   terminal result (including an unknown/ambiguous result) rather than execute
   `work` again. The stable key is derived from the task and operation IDs.

The current standalone MCP server has no configured Ci checkpoint verifier or
durable idempotency store. Therefore this capability remains hidden or fails
closed unless those trusted server integrations are supplied. Do not replace
these boundaries with an `approval_id` lookup alone, an `authorized: true`
request field, or a process-local cache.

## Provider contract

The adapter:

1. Reads `GET /user` and requires the authenticated login to equal `Ihorog`.
2. Calls the official `POST /user/repos` endpoint with exactly
   `{"name":"ci-kernel","private":true}`.
3. Performs a separate `GET /repos/Ihorog/ci-kernel` and requires an exact
   `full_name` match and `private === true` before reporting verified state.

An HTTP 422 from creation is not treated as proof that this operation created
the repository. It is reported as `already_exists` only if the independent GET
verifies the exact private repository. A provider/network ambiguity is recorded
as unknown by the idempotency store and is never retried as a fresh POST by the
adapter. Successful repository creation does not validate the external kernel,
its contents, builds, or runtime.

Evidence contains only the task/operation identifiers, fixed repository name,
privacy flag, HTTP status codes, and verification state. Provider response
bodies, raw error messages, credentials, and authorization details are never
returned or logged.

## Credential contract

The runtime reads a GitHub credential from its secret manager/environment at
execution time; never place it in source, repository configuration, MCP
arguments, documentation, test fixtures, logs, or evidence. No credential is
requested by this feature.

For private repository creation with a fine-grained personal access token,
prefer the narrow **Repository creation: write** permission documented for
`POST /user/repos`. Do not grant the broader **Administration: write** unless
GitHub's current account/token configuration requires it. A classic PAT or
OAuth token requires the `repo` scope for private creation. The authenticated
account must still be `Ihorog`; permissions do not override the owner
allowlist.

See GitHub's official [Create a repository for the authenticated user REST
endpoint](https://docs.github.com/en/rest/repos/repos#create-a-repository-for-the-authenticated-user)
for current endpoint permissions and API behavior.

## Rollback and boundary

There is no automatic repository deletion or compensation. If the create result
is ambiguous, stop and inspect the independent provider state before any new
operation. The verified result is repository existence/privacy only; external
kernel validation is a separate task and evidence chain.
